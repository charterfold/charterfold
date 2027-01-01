import { spawn } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { stringify } from "yaml";
import type { Adapter, ApplyResult, BotRuntimeRemovalInfo, BotRuntimeRemovalResult, DriftFinding, HistoryEntry, PlanAction, RestartInfo, RestartResult, RestoreResult, RuntimeBot, RuntimeJob, RuntimeProvisioningSnapshot, RuntimeSnapshot, WatchSignals } from "./adapter.ts";
import { resolveAgentConfigForBot } from "./agent-config.ts";
import { writeFileInPlace } from "./inplace.ts";
import { mcpRuntimeConfigForBot } from "./mcp.ts";
import { driftFindings, hashPrompt, hashSecret, PlanError, planFold } from "./plan.ts";
import { resolveSkillsForBot } from "./skills.ts";
import { readWatchSignalsFile } from "./signals.ts";
import type { SecretStatusRow } from "./local.ts";
import { secretScopeFor } from "./secrets.ts";
import type { BotJobSpec, Fold, JobPrecheckSpec, LoadedBot, McpRuntimeConfig, ModelPolicy, RuntimeAgentConfig, RuntimePortSpec, RuntimeSecretBinding, RuntimeVolumeSpec } from "./types.ts";
import { compareText, isOutside } from "./util.ts";

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CommandRunner {
  run(
    command: string,
    args: string[],
    options?: {
      stdin?: string | Buffer;
      timeoutMs?: number;
      cwd?: string;
      env?: Record<string, string>;
    },
  ): Promise<CommandResult>;
}

/** Executes commands on the control host without a shell (no secret argv). */
export class LocalCommandRunner implements CommandRunner {
  run(
    command: string,
    args: string[],
    options: {
      stdin?: string | Buffer;
      timeoutMs?: number;
      cwd?: string;
      env?: Record<string, string>;
    } = {},
  ): Promise<CommandResult> {
    return new Promise((resolve) => {
      const child = spawn(command, args, {
        stdio: ["pipe", "pipe", "pipe"],
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        ...(options.env !== undefined
          ? { env: { ...process.env, ...options.env } }
          : {}),
      });
      let stdout = "";
      let stderr = "";
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (result: CommandResult): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        resolve(result);
      };
      if (options.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          child.kill("SIGKILL");
          finish({ exitCode: 124, stdout, stderr: `${stderr}command timed out` });
        }, options.timeoutMs);
      }
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", (error) => {
        finish({ exitCode: 127, stdout, stderr: `${stderr}${error.message}` });
      });
      child.on("close", (code) => {
        finish({ exitCode: code ?? 1, stdout, stderr });
      });
      if (options.stdin !== undefined) child.stdin?.end(options.stdin);
      else child.stdin?.end();
    });
  }
}

interface LocalJobState {
  name: string;
  schedule: string;
  prompt: string;
  timezone?: string;
  agent?: string;
  model?: string;
  effort?: string;
  runsIn?: "new" | "existing";
  precheck?: JobPrecheckSpec;
  enabled?: boolean;
}

interface DockerSkillSummary {
  name: string;
  access: "read-only" | "read-write";
  sha256: string;
}

interface DockerRuntimeSummary {
  image: string;
  container: Record<string, unknown>;
  ports: string[];
  volumes: string[];
  env: Record<string, string>;
  secretBindings: RuntimeSecretBinding[];
  skills?: DockerSkillSummary[];
}

interface DockerBotState {
  version: 1;
  name: string;
  adapter: string;
  placement?: string;
  modelPolicy: ModelPolicy;
  charter: string;
  jobs: LocalJobState[];
  mcp?: McpRuntimeConfig;
  agentConfig?: RuntimeAgentConfig;
  runtimeSpec?: DockerRuntimeSummary;
  sharedModel?: string;
  skills?: DockerSkillSummary[];
}

export interface DockerAdapterOptions {
  /** Adapter id used for plan matching; defaults to "docker". */
  id?: "docker" | "ssh";
  /** Local state/runtime root where per-bot dirs and Compose files are generated. */
  root: string;
  secretsDir?: string;
  /** Remote runtime root used with the SSH/rsync runner. */
  remoteRoot?: string;
  /** Command runner for SSH/rsync/compose deployment. Omit for generated-dir-only mode. */
  runner?: CommandRunner;
  /** Optional recipe -> image reference map for runtime.image.recipe. */
  images?: Record<string, string>;
  clock?: () => Date;
  actor?: string;
}

const AGENT_CONFIG_FILENAME = "agent-config.json";
const COMPOSE_FILENAME = "compose.yaml";
const MANIFEST_FILENAME = "env-at-startup.list";
const DEFAULT_IMAGES: Record<string, string> = {
  "example-runtime": "example/runtime-base:1.2.3",
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clonePrecheckState(precheck: JobPrecheckSpec | undefined): JobPrecheckSpec | undefined {
  if (precheck === undefined) return undefined;
  const copy: JobPrecheckSpec = { command: precheck.command };
  if (precheck.args !== undefined) copy.args = [...precheck.args];
  if (precheck.timeoutSeconds !== undefined) copy.timeoutSeconds = precheck.timeoutSeconds;
  return copy;
}

function jobStateFromSpec(job: BotJobSpec, promptDeclared: string): LocalJobState {
  const state: LocalJobState = {
    name: job.name,
    schedule: job.schedule,
    prompt: promptDeclared,
    runsIn: job.runsIn ?? "new",
    enabled: job.enabled ?? true,
  };
  if (job.timezone !== undefined) state.timezone = job.timezone;
  if (job.agent !== undefined) state.agent = job.agent;
  if (job.model !== undefined) state.model = job.model;
  if (job.effort !== undefined) state.effort = job.effort;
  const precheck = clonePrecheckState(job.precheck);
  if (precheck !== undefined) state.precheck = precheck;
  return state;
}

function storedFile(botDir: string, declared: string): string {
  const filesRoot = path.join(botDir, "files");
  const target = path.resolve(filesRoot, declared);
  if (isOutside(filesRoot, target)) {
    throw new Error(`Stored prompt path escapes bot files: ${declared}`);
  }
  return target;
}

function storedPromptSha(botDir: string, declared: string): string | null {
  const target = storedFile(botDir, declared);
  if (!existsSync(target) || !statSync(target).isFile()) return null;
  return hashPrompt(readFileSync(target, "utf8"));
}

function secretFile(botDir: string, secret: string): string {
  const secretsRoot = path.join(botDir, "secrets");
  const target = path.resolve(secretsRoot, secret);
  if (isOutside(secretsRoot, target)) {
    throw new Error(`Secret path escapes bot secrets directory: ${secret}`);
  }
  return target;
}

function readState(botDir: string, expectedName: string): DockerBotState {
  const stateFile = path.join(botDir, "state.json");
  if (!existsSync(stateFile)) {
    throw new Error(`Invalid container runtime state for bot "${expectedName}": missing state.json`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(stateFile, "utf8"));
  } catch (error) {
    throw new Error(`Invalid container runtime state for bot "${expectedName}": ${errorMessage(error)}`);
  }
  if (
    !isRecord(raw) ||
    raw.version !== 1 ||
    raw.name !== expectedName ||
    typeof raw.adapter !== "string" ||
    typeof raw.charter !== "string" ||
    !Array.isArray(raw.jobs)
  ) {
    throw new Error(`Invalid container runtime state for bot "${expectedName}"`);
  }
  return raw as unknown as DockerBotState;
}

function atomicWrite(file: string, data: string | Buffer, mode: number): void {
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, data, { mode });
  chmodSync(temp, mode);
  renameSync(temp, file);
}

function writeStoredPrompt(botDir: string, declared: string, content: string): void {
  const target = storedFile(botDir, declared);
  const directory = path.dirname(target);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  atomicWrite(target, content, 0o600);
}

function resolveImageRef(bot: LoadedBot, images: Record<string, string>): string {
  const spec = bot.spec.runtime.image;
  if (spec === undefined) {
    return images["example-runtime"] ?? DEFAULT_IMAGES["example-runtime"];
  }
  if (spec.override?.base !== undefined) return spec.override.base;
  return images[spec.recipe] ?? DEFAULT_IMAGES[spec.recipe] ?? spec.recipe;
}

function normalizedContainer(bot: LoadedBot): Record<string, unknown> {
  const container = bot.spec.runtime.container ?? {};
  const name = container.name ?? `${bot.name}-runtime`;
  const commandParts: string[] = [];
  if (container.command !== undefined) commandParts.push(container.command);
  if (container.args !== undefined) commandParts.push(...container.args);
  const summary: Record<string, unknown> = {
    name,
    hostname: container.hostname ?? name,
    user: container.user ?? "node",
    restart: container.restart ?? "unless-stopped",
  };
  if (container.instanceId !== undefined) summary.instanceId = container.instanceId;
  if (container.shmSize !== undefined) summary.shmSize = container.shmSize;
  if (container.memoryMax !== undefined) summary.memoryMax = container.memoryMax;
  if (container.memorySwapMax !== undefined) summary.memorySwapMax = container.memorySwapMax;
  if (commandParts.length > 0) summary.command = commandParts;
  return summary;
}

function normalizedPorts(bot: LoadedBot): string[] {
  return (bot.spec.runtime.ports ?? [])
    .map((port) => {
      const bind = port.bind !== undefined ? `${port.bind}:` : "";
      return `${bind}${port.publish}:${port.target}/${port.protocol ?? "tcp"}`;
    })
    .sort(compareText);
}

function normalizedVolumes(bot: LoadedBot): string[] {
  return (bot.spec.runtime.volumes ?? []).map(
    (volume) => `${volume.source}:${volume.target}${volume.readOnly ? ":ro" : ""}`,
  );
}

function normalizedEnv(bot: LoadedBot): Record<string, string> {
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(bot.spec.runtime.env ?? {}).sort(compareText)) {
    sorted[key] = (bot.spec.runtime.env as Record<string, string>)[key];
  }
  return sorted;
}

function normalizedBindings(bot: LoadedBot): RuntimeSecretBinding[] {
  return [...(bot.spec.runtime.secretBindings ?? [])]
    .sort((a, b) => compareText(a.secret, b.secret))
    .map((binding) => ({ ...binding }));
}

function hashSkillDirectory(root: string): string {
  const files: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      compareText(a.name, b.name),
    )) {
      const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, relative);
      else if (entry.isFile()) files.push(`${relative}:${hashSecret(readFileSync(full))}`);
    }
  };
  walk(root, "");
  return hashPrompt(files.join("\n"));
}

function desiredSkillState(fold: Fold, botName: string): DockerSkillSummary[] {
  const library = { skills: fold.skills ?? [], findings: [] };
  const skills: DockerSkillSummary[] = [];
  for (const resolved of resolveSkillsForBot(library, botName)) {
    skills.push({
      name: resolved.name,
      access: resolved.access,
      sha256: hashSkillDirectory(resolved.path),
    });
  }
  return skills.sort((a, b) => compareText(a.name, b.name));
}

interface BuiltRuntime {
  summary: DockerRuntimeSummary;
  compose: string;
  composeSha256: string;
  manifest: string;
}

export function buildDockerRuntime(
  bot: LoadedBot,
  images: Record<string, string> = {},
  skills: DockerSkillSummary[] = [],
): BuiltRuntime {
  const image = resolveImageRef(bot, images);
  const container = normalizedContainer(bot);
  const ports = normalizedPorts(bot);
  const userVolumes = normalizedVolumes(bot);
  const userEnv = normalizedEnv(bot);
  const secretBindings = normalizedBindings(bot);

  const volumes: string[] = [];
  const volumeTargets = new Set<string>();
  const addVolume = (source: string, target: string, readOnly: boolean): void => {
    if (volumeTargets.has(target)) return;
    volumeTargets.add(target);
    volumes.push(`${source}:${target}${readOnly ? ":ro" : ""}`);
  };
  for (const volume of bot.spec.runtime.volumes ?? []) {
    addVolume(volume.source, volume.target, volume.readOnly === true);
  }
  addVolume("./agent-config.json", "/home/node/.config/opencode/opencode.json", true);
  addVolume("./files", "/home/node/.charterfold/files", true);
  for (const skill of skills) {
    addVolume(
      `./skills/${skill.name}`,
      `/home/node/.agents/skills/${skill.name}`,
      skill.access === "read-only",
    );
  }

  const derivedEnv: Record<string, string> = { ...userEnv };
  const manifestLines: string[] = [];
  const secretTargets = new Map<string, string>();
  const bindingBySecret = new Map(secretBindings.map((binding) => [binding.secret, binding]));

  for (const binding of secretBindings) {
    const target = path.posix.join(binding.targetDir, binding.fileName);
    secretTargets.set(binding.secret, target);
    addVolume(`./secrets/${binding.secret}`, target, true);
    if (binding.consumer === "env-at-startup" && binding.envName !== undefined) {
      manifestLines.push(`${binding.envName}=${target}`);
      derivedEnv.CHARTERFOLD_SECRET_ENV_MANIFEST = "/run/charterfold/env-at-startup.list";
    } else if (binding.consumer === "wrapper") {
      const kind = binding.wrapperKind ?? "gh-git";
      if (kind === "gh" || kind === "gh-git") derivedEnv.CHARTERFOLD_GH_TOKEN_FILE = target;
      if (kind === "git" || kind === "gh-git") derivedEnv.CHARTERFOLD_GIT_TOKEN_FILE = target;
    } else if (binding.consumer === "ssh-deploy-key") {
      derivedEnv.CHARTERFOLD_SSH_KEY_FILE = target;
      if (binding.knownHostsSecret !== undefined) {
        const knownBinding = bindingBySecret.get(binding.knownHostsSecret);
        const knownTarget =
          secretTargets.get(binding.knownHostsSecret) ??
          (knownBinding !== undefined
            ? path.posix.join(knownBinding.targetDir, knownBinding.fileName)
            : `/run/secrets/${binding.knownHostsSecret}`);
        if (!volumeTargets.has(knownTarget)) {
          addVolume(`./secrets/${binding.knownHostsSecret}`, knownTarget, true);
        }
        derivedEnv.CHARTERFOLD_SSH_KNOWN_HOSTS_FILE = knownTarget;
      }
    }
  }
  if (manifestLines.length > 0) {
    addVolume(
      `./${MANIFEST_FILENAME}`,
      "/run/charterfold/env-at-startup.list",
      true,
    );
  }
  if (typeof container.instanceId === "string" && derivedEnv.INSTANCE_ID === undefined) {
    derivedEnv.INSTANCE_ID = container.instanceId;
  }
  const environment: Record<string, string> = {};
  for (const key of Object.keys(derivedEnv).sort(compareText)) {
    environment[key] = derivedEnv[key];
  }

  const service: Record<string, unknown> = {
    image,
    container_name: container.name,
    hostname: container.hostname,
    user: container.user,
    restart: container.restart,
  };
  if (container.shmSize !== undefined) service.shm_size = container.shmSize;
  if (container.memoryMax !== undefined) service.mem_limit = container.memoryMax;
  if (container.memorySwapMax !== undefined) service.memswap_limit = container.memorySwapMax;
  if (Array.isArray(container.command) && container.command.length > 0) {
    service.command = container.command;
  }
  if (ports.length > 0) service.ports = ports;
  if (volumes.length > 0) service.volumes = volumes;
  if (Object.keys(environment).length > 0) service.environment = environment;

  const composeDoc = { services: { [bot.name]: service } };
  const composeBody = stringify(composeDoc);
  const compose = `# Generated by Charterfold - do not edit by hand.\n${composeBody}`;
  const manifest = manifestLines.length > 0 ? `${manifestLines.join("\n")}\n` : "";
  const summary: DockerRuntimeSummary = {
    image,
    container,
    ports,
    volumes: userVolumes,
    env: userEnv,
    secretBindings,
    ...(skills.length > 0 ? { skills } : {}),
  };
  return { summary, compose, composeSha256: hashPrompt(compose), manifest };
}

function provisioningFromSummary(summary: DockerRuntimeSummary): RuntimeProvisioningSnapshot {
  const containerRaw = summary.container;
  const container: NonNullable<RuntimeProvisioningSnapshot["container"]> = {};
  for (const key of ["name", "hostname", "instanceId", "user", "restart", "shmSize", "memoryMax", "memorySwapMax"] as const) {
    const value = containerRaw[key];
    if (typeof value === "string") {
      (container as Record<string, unknown>)[key] = value;
    }
  }
  if (Array.isArray(containerRaw.command)) {
    const parts = containerRaw.command.filter((entry): entry is string => typeof entry === "string");
    if (parts.length > 0) {
      container.command = parts[0];
      if (parts.length > 1) container.args = parts.slice(1);
    }
  }
  const ports: RuntimePortSpec[] = [];
  for (const port of summary.ports) {
    const [address, protocolRaw] = port.split("/");
    const protocol = protocolRaw === "udp" ? "udp" : "tcp";
    const parts = address.split(":");
    if (parts.length === 3) {
      const publish = Number(parts[1]);
      const target = Number(parts[2]);
      if (Number.isInteger(publish) && Number.isInteger(target)) {
        ports.push({ bind: parts[0], publish, target, protocol });
      }
    } else if (parts.length === 2) {
      const publish = Number(parts[0]);
      const target = Number(parts[1]);
      if (Number.isInteger(publish) && Number.isInteger(target)) {
        ports.push({ publish, target, protocol });
      }
    }
  }
  const volumes: RuntimeVolumeSpec[] = [];
  for (const volume of summary.volumes) {
    const readOnly = volume.endsWith(":ro");
    const body = readOnly ? volume.slice(0, -3) : volume;
    const parts = body.split(":");
    if (parts.length >= 2) {
      const source = parts[0];
      const target = parts[1];
      volumes.push({
        type: source.startsWith("/") ? "bind" : "volume",
        source,
        target,
        ...(readOnly ? { readOnly: true } : {}),
      });
    }
  }
  const provisioning: RuntimeProvisioningSnapshot = {
    image: { recipe: "example-runtime", override: { base: summary.image } },
    container,
    ports,
    volumes,
    env: { ...summary.env },
    secretBindings: summary.secretBindings.map((binding) => ({ ...binding })),
  };
  return provisioning;
}

function runtimeSummaryChanges(
  desired: DockerRuntimeSummary,
  live: DockerRuntimeSummary | undefined,
): string[] {
  if (live === undefined) {
    return ["image", "container", "ports", "volumes", "env", "secretBindings", "skills"];
  }
  const changes: string[] = [];
  for (const key of ["image", "container", "ports", "volumes", "env", "secretBindings", "skills"] as const) {
    if (JSON.stringify(desired[key]) !== JSON.stringify(live[key])) changes.push(key);
  }
  return changes;
}

export function sanitizeSignalsFile(file: string, adapterId: string): WatchSignals {
  const signals = readWatchSignalsFile(file, adapterId);
  return signals ?? { adapter: adapterId, bots: [] };
}

/**
 * Docker/SSH adapter that generates per-bot runtime directories and Compose
 * files locally and, when a runner is supplied, syncs them over SSH with
 * rsync --inplace and runs `docker compose` on the target host. Secret values
 * are only written to 0600 files, never argv/compose/logs.
 */
export class DockerAdapter implements Adapter {
  readonly id: "docker" | "ssh";
  private readonly root: string;
  private readonly secretsDir: string | undefined;
  private readonly remoteRoot: string;
  private readonly runner: CommandRunner | undefined;
  private readonly images: Record<string, string>;
  private readonly clock: () => Date;
  private readonly actor: string;

  constructor(options: DockerAdapterOptions) {
    this.id = options.id ?? "docker";
    this.root = path.resolve(options.root);
    this.secretsDir = options.secretsDir ? path.resolve(options.secretsDir) : undefined;
    this.remoteRoot = (options.remoteRoot ?? "/var/lib/charterfold/bots").replace(/\/$/, "");
    this.runner = options.runner;
    this.images = { ...DEFAULT_IMAGES, ...(options.images ?? {}) };
    this.clock = options.clock ?? (() => new Date());
    this.actor = options.actor ?? process.env.USER ?? "unknown";
  }

  async inspect(): Promise<RuntimeSnapshot> {
    const botsDir = path.join(this.root, "bots");
    if (!existsSync(botsDir)) return { adapter: this.id, bots: [] };
    const names = readdirSync(botsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort(compareText);
    const bots: RuntimeBot[] = [];
    let sharedModel: string | undefined;
    let sharedModelConflict = false;
    for (const name of names) {
      const botDir = path.join(botsDir, name);
      const state = readState(botDir, name);
      const jobs: RuntimeJob[] = [...state.jobs]
        .sort((a, b) => compareText(a.name, b.name))
        .map((job) => {
          const runtimeJob: RuntimeJob = {
            name: job.name,
            schedule: job.schedule,
            prompt: { declared: job.prompt, sha256: storedPromptSha(botDir, job.prompt) },
          };
          if (job.timezone !== undefined) runtimeJob.timezone = job.timezone;
          if (job.agent !== undefined) runtimeJob.agent = job.agent;
          if (job.model !== undefined) runtimeJob.model = job.model;
          if (job.effort !== undefined) runtimeJob.effort = job.effort;
          if (job.runsIn !== undefined) runtimeJob.runsIn = job.runsIn;
          if (job.precheck !== undefined) runtimeJob.precheck = job.precheck;
          if (job.enabled !== undefined) runtimeJob.enabled = job.enabled;
          return runtimeJob;
        });
      const secretsDirectory = path.join(botDir, "secrets");
      const secrets = existsSync(secretsDirectory)
        ? readdirSync(secretsDirectory, { withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => ({
              name: entry.name,
              sha256: hashSecret(readFileSync(path.join(secretsDirectory, entry.name))),
            }))
            .sort((a, b) => compareText(a.name, b.name))
        : [];
      const bot: RuntimeBot = {
        name,
        adapter: state.adapter,
        modelPolicy: state.modelPolicy,
        secrets,
        prompts: {
          charter: { declared: state.charter, sha256: storedPromptSha(botDir, state.charter) },
          jobs,
        },
      };
      if (state.sharedModel !== undefined) {
        if (sharedModel === undefined) sharedModel = state.sharedModel;
        else if (sharedModel !== state.sharedModel) sharedModelConflict = true;
      }
      if (state.runtimeSpec !== undefined) {
        bot.provisioning = provisioningFromSummary(state.runtimeSpec);
      }
      if (state.placement !== undefined) bot.placement = state.placement;
      if (state.mcp !== undefined) bot.mcp = state.mcp;
      if (state.agentConfig !== undefined) {
        const configFile = path.join(botDir, AGENT_CONFIG_FILENAME);
        const sha256 =
          existsSync(configFile) && statSync(configFile).isFile()
            ? hashPrompt(readFileSync(configFile, "utf8"))
            : null;
        bot.agentConfig = { profile: state.agentConfig.profile, sha256 };
      }
      const composeFile = path.join(botDir, COMPOSE_FILENAME);
      bot.runtimeSpecSha256 =
        existsSync(composeFile) && statSync(composeFile).isFile()
          ? hashPrompt(readFileSync(composeFile, "utf8"))
          : null;
      bots.push(bot);
    }
    const snapshot: RuntimeSnapshot = { adapter: this.id, bots };
    if (sharedModel !== undefined && !sharedModelConflict) snapshot.sharedModel = sharedModel;
    return snapshot;
  }

  plan(desired: Fold, snapshot: RuntimeSnapshot): PlanAction[] {
    const baseActions = planFold(desired, snapshot, {
      secretFingerprints: this.secretFingerprints(desired),
    });
    const desiredBots = new Map(
      desired.bots
        .filter((bot) => bot.spec.runtime.adapter === snapshot.adapter)
        .map((bot) => [bot.name, bot]),
    );
    const liveBots = new Map(snapshot.bots.map((bot) => [bot.name, bot]));

    const byBot = new Map<string, PlanAction[]>();
    const order: string[] = [];
    for (const action of baseActions) {
      if (!byBot.has(action.bot)) {
        byBot.set(action.bot, []);
        order.push(action.bot);
      }
      byBot.get(action.bot)?.push(action);
    }

    const result: PlanAction[] = [];
    for (const botName of order) {
      const actions = byBot.get(botName) ?? [];
      const desiredBot = desiredBots.get(botName);
      if (desiredBot === undefined || actions.some((action) => action.kind === "remove-bot")) {
        result.push(...actions);
        continue;
      }
      const desiredSkills = desiredSkillState(desired, botName);
      const built = buildDockerRuntime(desiredBot, this.images, desiredSkills);
      const liveBot = liveBots.get(botName);
      let liveState: DockerBotState | undefined;
      try {
        liveState = readState(path.join(this.root, "bots", botName), botName);
      } catch {
        liveState = undefined;
      }
      let containerAction: Extract<PlanAction, { kind: "update-container" }> | undefined;
      if (liveBot === undefined) {
        containerAction = {
          kind: "update-container",
          bot: botName,
          mode: "create",
          changes: ["image", "container", "ports", "volumes", "env", "secretBindings", "skills"],
          composeSha256: built.composeSha256,
        };
      } else {
        const liveSummary = liveState?.runtimeSpec;
        const changes = runtimeSummaryChanges(built.summary, liveSummary);
        if (
          liveBot.runtimeSpecSha256 !== built.composeSha256 &&
          changes.length === 0
        ) {
          changes.push("compose");
        }
        if (changes.length > 0) {
          containerAction = {
            kind: "update-container",
            bot: botName,
            mode: "update",
            changes: changes.sort(compareText),
            composeSha256: built.composeSha256,
          };
        }
      }
      const filtered = actions.filter((action) => action.kind !== "no-op");
      const liveSkills = liveState?.skills ?? [];
      if (
        JSON.stringify(desiredSkills) !== JSON.stringify(liveSkills) &&
        !filtered.some((action) => action.kind === "update-skills")
      ) {
        filtered.push({ kind: "update-skills", bot: botName, skills: desiredSkills });
      }
      if (containerAction !== undefined) {
        const botIndex = filtered.findIndex(
          (action) => action.kind === "create-bot" || action.kind === "update-bot",
        );
        if (botIndex >= 0) filtered.splice(botIndex + 1, 0, containerAction);
        else filtered.unshift(containerAction);
      }
      if (filtered.length === 0) result.push({ kind: "no-op", bot: botName });
      else result.push(...filtered);
    }
    return result;
  }

  async apply(desired: Fold, actions: PlanAction[]): Promise<ApplyResult> {
    if (!desired.ok) {
      throw new PlanError("Cannot apply an invalid fold; run 'charterfold validate' first");
    }
    const actionable = actions.filter((action) => action.kind !== "no-op");
    if (actionable.length === 0) {
      return { applied: 0, backups: [], changedBots: [] };
    }
    const desiredBots = new Map(desired.bots.map((bot) => [bot.name, bot]));
    const byBot = new Map<string, PlanAction[]>();
    for (const action of actionable) {
      const list = byBot.get(action.bot) ?? [];
      list.push(action);
      byBot.set(action.bot, list);
    }
    const timestamp = this.clock().toISOString();
    const stamp = timestamp.replace(/[:.]/g, "-");
    const backups: string[] = [];
    const changedBots = new Set<string>();
    let applied = 0;

    for (const botName of [...byBot.keys()].sort(compareText)) {
      const botActions = byBot.get(botName) as PlanAction[];
      const botDir = path.join(this.root, "bots", botName);
      const existed = existsSync(botDir);
      let backupDirAbs: string | undefined;
      let stateForRemoval: DockerBotState | undefined;
      if (existed) {
        try {
          stateForRemoval = readState(botDir, botName);
        } catch {
          stateForRemoval = undefined;
        }
        const backup = this.backupBot(botName, stamp);
        if (backup !== null) {
          backups.push(backup);
          backupDirAbs = path.join(this.root, backup);
        }
      }

      if (botActions.some((action) => action.kind === "remove-bot")) {
        const placement = stateForRemoval?.placement;
        if (existed) {
          await this.remoteRemoveBot(botName, placement, botDir);
          rmSync(botDir, { recursive: true, force: true });
        }
        applied += botActions.length;
        changedBots.add(botName);
        continue;
      }

      const desiredBot = desiredBots.get(botName);
      if (desiredBot === undefined) {
        throw new PlanError(`Bot "${botName}" is not declared in the fold`);
      }
      const desiredSkills = desiredSkillState(desired, botName);
      const skillSources = new Map((desired.skills ?? []).map((skill) => [skill.name, skill]));
      mkdirSync(botDir, { recursive: true, mode: 0o700 });
      chmodSync(botDir, 0o700);

      let state: DockerBotState;
      if (existed) {
        state = readState(botDir, botName);
      } else {
        state = {
          version: 1,
          name: botName,
          adapter: desiredBot.spec.runtime.adapter,
          modelPolicy: desiredBot.spec.modelPolicy,
          charter: desiredBot.prompts.charter.declared,
          jobs: [],
        };
        if (desiredBot.spec.runtime.placement !== undefined) {
          state.placement = desiredBot.spec.runtime.placement;
        }
      }

      for (const action of botActions) {
        switch (action.kind) {
          case "create-bot":
            state.name = botName;
            state.adapter = desiredBot.spec.runtime.adapter;
            state.modelPolicy = desiredBot.spec.modelPolicy;
            if (desiredBot.spec.runtime.placement === undefined) delete state.placement;
            else state.placement = desiredBot.spec.runtime.placement;
            applied++;
            break;
          case "update-bot":
            state.adapter = desiredBot.spec.runtime.adapter;
            state.modelPolicy = desiredBot.spec.modelPolicy;
            if (desiredBot.spec.runtime.placement === undefined) delete state.placement;
            else state.placement = desiredBot.spec.runtime.placement;
            state.charter = desiredBot.prompts.charter.declared;
            applied++;
            break;
          case "write-charter": {
            const promptPath = desiredBot.prompts.charter.path;
            if (promptPath === null) throw new PlanError(`Charter prompt for "${botName}" is unresolved`);
            const content = readFileSync(promptPath, "utf8");
            if (hashPrompt(content) !== action.sha256) {
              throw new PlanError(`Stale plan for bot "${botName}" charter prompt; re-run plan`);
            }
            writeStoredPrompt(botDir, desiredBot.prompts.charter.declared, content);
            state.charter = desiredBot.prompts.charter.declared;
            applied++;
            break;
          }
          case "write-job-prompt": {
            const job = desiredBot.prompts.jobs.find((candidate) => candidate.name === action.job);
            if (job === undefined || job.prompt.path === null) {
              throw new PlanError(`Job "${action.job}" prompt for "${botName}" is unresolved`);
            }
            const content = readFileSync(job.prompt.path, "utf8");
            if (hashPrompt(content) !== action.sha256) {
              throw new PlanError(
                `Stale plan for bot "${botName}" job "${action.job}" prompt; re-run plan`,
              );
            }
            writeStoredPrompt(botDir, job.prompt.declared, content);
            applied++;
            break;
          }
          case "create-job": {
            const job = desiredBot.prompts.jobs.find((candidate) => candidate.name === action.job);
            const specJob = desiredBot.spec.prompts.jobs.find(
              (candidate) => candidate.name === action.job,
            );
            if (job === undefined || specJob === undefined) {
              throw new PlanError(`Job "${action.job}" is not declared on bot "${botName}"`);
            }
            state.jobs = state.jobs.filter((existing) => existing.name !== action.job);
            state.jobs.push(jobStateFromSpec(specJob, job.prompt.declared));
            applied++;
            break;
          }
          case "update-job": {
            const target = state.jobs.find((existing) => existing.name === action.job);
            const job = desiredBot.prompts.jobs.find((candidate) => candidate.name === action.job);
            const specJob = desiredBot.spec.prompts.jobs.find(
              (candidate) => candidate.name === action.job,
            );
            if (target === undefined) {
              throw new PlanError(`Job "${action.job}" is missing from runtime state for "${botName}"`);
            }
            if (job === undefined || specJob === undefined) {
              throw new PlanError(`Job "${action.job}" is not declared on bot "${botName}"`);
            }
            state.jobs = state.jobs.map((existing) =>
              existing.name === action.job
                ? jobStateFromSpec(specJob, job.prompt.declared)
                : existing,
            );
            applied++;
            break;
          }
          case "remove-job":
            state.jobs = state.jobs.filter((existing) => existing.name !== action.job);
            applied++;
            break;
          case "write-secret": {
            if (this.secretsDir === undefined) {
              throw new PlanError("Container adapter requires secretsDir to apply secrets");
            }
            const source = this.secretSourcePath(desired, botName, action.secret);
            if (!existsSync(source) || !statSync(source).isFile()) {
              throw new PlanError(
                `Secret source is missing for "${action.secret}" on bot "${botName}"`,
              );
            }
            const content = readFileSync(source);
            const target = secretFile(botDir, action.secret);
            const secretsRoot = path.dirname(target);
            mkdirSync(secretsRoot, { recursive: true, mode: 0o700 });
            chmodSync(secretsRoot, 0o700);
            atomicWrite(target, content, 0o600);
            applied++;
            break;
          }
          case "remove-secret": {
            const target = secretFile(botDir, action.secret);
            if (existsSync(target)) unlinkSync(target);
            applied++;
            break;
          }
          case "update-mcp":
            state.mcp = mcpRuntimeConfigForBot(desired, botName);
            applied++;
            break;
          case "update-skills": {
            const skillsRoot = path.join(botDir, "skills");
            rmSync(skillsRoot, { recursive: true, force: true });
            for (const skill of action.skills) {
              const source = skillSources.get(skill.name);
              if (source?.resolvedPath === undefined) {
                throw new PlanError(`Skill "${skill.name}" has no resolved directory`);
              }
              const target = path.join(skillsRoot, skill.name);
              mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
              cpSync(source.resolvedPath, target, { recursive: true });
            }
            state.skills = action.skills;
            applied++;
            break;
          }
          case "update-agent-config": {
            const resolved = resolveAgentConfigForBot(desired, botName);
            if (resolved.sha256 !== action.sha256 || resolved.profile !== action.profile) {
              throw new PlanError(`Stale plan for bot "${botName}" agent config; re-run plan`);
            }
            const target = path.join(botDir, AGENT_CONFIG_FILENAME);
            if (existsSync(target)) {
              if (backupDirAbs === undefined) {
                throw new PlanError(`Cannot back up existing agent config for bot "${botName}"`);
              }
              writeFileInPlace(target, resolved.content, {
                backupPath: path.join(backupDirAbs, AGENT_CONFIG_FILENAME),
              });
            } else {
              writeFileSync(target, resolved.content, { mode: 0o600 });
              chmodSync(target, 0o600);
            }
            state.agentConfig = { profile: resolved.profile, sha256: resolved.sha256 };
            applied++;
            break;
          }
          case "update-container": {
            const built = buildDockerRuntime(desiredBot, this.images, desiredSkills);
            if (built.composeSha256 !== action.composeSha256) {
              throw new PlanError(`Stale plan for bot "${botName}" container config; re-run plan`);
            }
            const manifestPath = path.join(botDir, MANIFEST_FILENAME);
            writeFileSync(manifestPath, built.manifest, { mode: 0o600 });
            chmodSync(manifestPath, 0o600);
            const composePath = path.join(botDir, COMPOSE_FILENAME);
            atomicWrite(composePath, built.compose, 0o644);
            state.runtimeSpec = built.summary;
            applied++;
            break;
          }
          case "remove-bot":
          case "no-op":
            break;
        }
      }

      if (desired.sharedModelPolicy !== undefined) {
        state.sharedModel = desired.sharedModelPolicy.model;
      } else {
        delete state.sharedModel;
      }
      atomicWrite(path.join(botDir, "state.json"), `${JSON.stringify(state, null, 2)}\n`, 0o600);
      changedBots.add(botName);
      await this.remoteDeployBot(desiredBot, botName, botDir);
    }

    const sortedChanged = [...changedBots].sort(compareText);
    this.appendHistory({
      timestamp,
      actor: this.actor,
      action: "apply",
      changedBots: sortedChanged,
      actions: actionable,
      backups,
    });
    return { applied, backups, changedBots: sortedChanged };
  }

  async verify(desired: Fold): Promise<DriftFinding[]> {
    const snapshot = await this.inspect();
    return driftFindings(this.plan(desired, snapshot));
  }

  async readPrompt(bot: string, declared: string): Promise<string | null> {
    const botDir = path.join(this.root, "bots", bot);
    if (!existsSync(botDir)) return null;
    const target = storedFile(botDir, declared);
    if (!existsSync(target) || !statSync(target).isFile()) return null;
    return readFileSync(target, "utf8");
  }

  async restartInfo(botName: string): Promise<RestartInfo> {
    const botDir = path.join(this.root, "bots", botName);
    if (!existsSync(botDir)) {
      return {
        bot: botName,
        adapter: this.id,
        supported: false,
        reason: "Container is not deployed; apply the fold to create it first.",
      };
    }
    let state: DockerBotState;
    try {
      state = readState(botDir, botName);
    } catch {
      return {
        bot: botName,
        adapter: this.id,
        supported: false,
        reason: "Container state is unavailable; deploy it first.",
      };
    }
    const container =
      typeof state.runtimeSpec?.container?.name === "string"
        ? state.runtimeSpec.container.name
        : undefined;
    if (container === undefined) {
      return {
        bot: botName,
        adapter: this.id,
        supported: false,
        reason: "Container has not been deployed; apply the fold first.",
      };
    }
    if (this.runner === undefined) {
      return {
        bot: botName,
        adapter: this.id,
        supported: false,
        container,
        reason: `Restart requires a command runner for the ${this.id} adapter.`,
      };
    }
    if (this.hostTarget(state.placement) === null) {
      return {
        bot: botName,
        adapter: this.id,
        supported: false,
        container,
        reason: "Container placement is not configured; start it on the host first.",
      };
    }
    return { bot: botName, adapter: this.id, supported: true, container, running: true };
  }

  async restartBot(botName: string): Promise<RestartResult> {
    const info = await this.restartInfo(botName);
    if (!info.supported || info.container === undefined) {
      throw new PlanError(info.reason ?? `Restart is unavailable for bot "${botName}"`);
    }
    const botDir = path.join(this.root, "bots", botName);
    const state = readState(botDir, botName);
    const target = this.hostTarget(state.placement);
    if (target === null || this.runner === undefined) {
      throw new PlanError(`Restart is unavailable for bot "${botName}"`);
    }
    await this.runChecked("ssh", [target, "docker", "restart", info.container]);
    const timestamp = this.clock().toISOString();
    this.appendHistory({
      timestamp,
      actor: this.actor,
      action: "restart-container",
      changedBots: [],
      actions: [],
      backups: [],
      bot: botName,
      container: info.container,
      outcome: "restarted",
    });
    return {
      bot: botName,
      adapter: this.id,
      container: info.container,
      restartedAt: timestamp,
    };
  }

  async runtimeRemovalInfo(botName: string): Promise<BotRuntimeRemovalInfo> {
    const botDir = path.join(this.root, "bots", botName);
    if (!existsSync(botDir)) {
      return { bot: botName, adapter: this.id, exists: false };
    }
    let state: DockerBotState | undefined;
    try {
      state = readState(botDir, botName);
    } catch {
      state = undefined;
    }
    const container =
      typeof state?.runtimeSpec?.container?.name === "string"
        ? state.runtimeSpec.container.name
        : undefined;
    return {
      bot: botName,
      adapter: this.id,
      exists: true,
      ...(container !== undefined ? { container } : {}),
    };
  }

  async removeBotRuntime(botName: string): Promise<BotRuntimeRemovalResult> {
    const botDir = path.join(this.root, "bots", botName);
    if (!existsSync(botDir)) {
      return { bot: botName, adapter: this.id, removed: false };
    }
    let state: DockerBotState | undefined;
    try {
      state = readState(botDir, botName);
    } catch {
      state = undefined;
    }
    const container =
      typeof state?.runtimeSpec?.container?.name === "string"
        ? state.runtimeSpec.container.name
        : undefined;
    const stamp = this.clock().toISOString().replace(/[:.]/g, "-");
    const backup = this.backupBot(botName, stamp);
    await this.remoteRemoveBot(botName, state?.placement, botDir);
    rmSync(botDir, { recursive: true, force: true });
    return {
      bot: botName,
      adapter: this.id,
      removed: true,
      ...(container !== undefined ? { container } : {}),
      ...(backup !== null ? { backups: [backup] } : {}),
    };
  }

  async signals(): Promise<WatchSignals> {
    return sanitizeSignalsFile(path.join(this.root, "signals.json"), this.id);
  }

  listHistory(): HistoryEntry[] {
    const file = path.join(this.root, "history.jsonl");
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line, index) => {
        try {
          return JSON.parse(line) as HistoryEntry;
        } catch {
          throw new Error(`Invalid history entry at line ${index + 1}`);
        }
      });
  }

  async restoreBackup(bot: string, backupRelative?: string): Promise<RestoreResult> {
    const botBackupsRoot = path.join(this.root, "backups", bot);
    if (!existsSync(botBackupsRoot)) throw new PlanError(`No backups found for bot "${bot}"`);
    let backupRel: string;
    if (backupRelative !== undefined) {
      const candidate = path.resolve(this.root, backupRelative);
      const relative = path.relative(botBackupsRoot, candidate);
      if (isOutside(botBackupsRoot, candidate) || relative === "") {
        throw new PlanError(`Backup path is outside backups for bot "${bot}"`);
      }
      if (!existsSync(candidate) || !statSync(candidate).isDirectory()) {
        throw new PlanError(`Backup not found: ${backupRelative}`);
      }
      backupRel = path.relative(this.root, candidate).split(path.sep).join("/");
    } else {
      const directories = readdirSync(botBackupsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort(compareText);
      if (directories.length === 0) throw new PlanError(`No backups found for bot "${bot}"`);
      backupRel = path.posix.join("backups", bot, directories[directories.length - 1]);
    }
    const backupDir = path.join(this.root, backupRel);
    const backupState = path.join(backupDir, "state.json");
    if (!existsSync(backupState)) throw new PlanError(`Backup is missing state.json: ${backupRel}`);
    const botDir = path.join(this.root, "bots", bot);
    mkdirSync(botDir, { recursive: true, mode: 0o700 });
    chmodSync(botDir, 0o700);
    atomicWrite(path.join(botDir, "state.json"), readFileSync(backupState, "utf8"), 0o600);
    const liveFiles = path.join(botDir, "files");
    rmSync(liveFiles, { recursive: true, force: true });
    const backupFiles = path.join(backupDir, "files");
    if (existsSync(backupFiles)) cpSync(backupFiles, liveFiles, { recursive: true });
    const backupAgentConfig = path.join(backupDir, AGENT_CONFIG_FILENAME);
    const liveAgentConfig = path.join(botDir, AGENT_CONFIG_FILENAME);
    if (existsSync(backupAgentConfig)) {
      cpSync(backupAgentConfig, liveAgentConfig);
      chmodSync(liveAgentConfig, 0o600);
    } else if (existsSync(liveAgentConfig)) unlinkSync(liveAgentConfig);
    const timestamp = this.clock().toISOString();
    this.appendHistory({
      timestamp,
      actor: this.actor,
      action: "restore",
      changedBots: [bot],
      actions: [],
      backups: [backupRel],
      bot,
      backup: backupRel,
    });
    return { bot, backup: backupRel, actor: this.actor, timestamp };
  }

  async secretStatus(fold: Fold): Promise<SecretStatusRow[]> {
    const snapshot = await this.inspect();
    const liveBots = new Map(snapshot.bots.map((bot) => [bot.name, bot]));
    const rows: SecretStatusRow[] = [];
    const desiredByBot = new Map<string, Set<string>>();
    for (const bot of [...fold.bots].sort((a, b) => compareText(a.name, b.name))) {
      const names = [...(bot.spec.runtime.secrets ?? [])].sort(compareText);
      desiredByBot.set(bot.name, new Set(names));
      const liveBot = liveBots.get(bot.name);
      for (const name of names) {
        const scope = secretScopeFor(fold, bot.name, name);
        let sourceStatus: SecretStatusRow["sourceStatus"] = "unconfigured";
        let sourceSha256: string | null = null;
        if (this.secretsDir !== undefined) {
          const source = this.secretSourcePath(fold, bot.name, name);
          if (existsSync(source) && statSync(source).isFile()) {
            sourceStatus = "present";
            sourceSha256 = hashSecret(readFileSync(source));
          } else sourceStatus = "missing";
        }
        const liveSecret = liveBot?.secrets.find((entry) => entry.name === name);
        const runtimeStatus: SecretStatusRow["runtimeStatus"] =
          liveSecret !== undefined ? "present" : "missing";
        const runtimeSha256 = liveSecret?.sha256 ?? null;
        let status: SecretStatusRow["status"];
        if (sourceStatus === "missing") status = "missing-source";
        else if (sourceStatus === "unconfigured") status = "unconfigured";
        else if (runtimeStatus === "missing") status = "missing-runtime";
        else if (sourceSha256 === runtimeSha256) status = "in-sync";
        else status = "rotate";
        const row: SecretStatusRow = {
          bot: bot.name,
          name,
          scope,
          sourceStatus,
          sourceSha256,
          runtimeStatus,
          runtimeSha256,
          status,
        };
        const binding = bot.spec.runtime.secretBindings?.find((entry) => entry.secret === name);
        if (binding !== undefined) row.binding = { ...binding };
        rows.push(row);
      }
    }
    for (const liveBot of [...snapshot.bots].sort((a, b) => compareText(a.name, b.name))) {
      const desired = desiredByBot.get(liveBot.name) ?? new Set<string>();
      for (const secret of [...liveBot.secrets].sort((a, b) => compareText(a.name, b.name))) {
        if (desired.has(secret.name)) continue;
        rows.push({
          bot: liveBot.name,
          name: secret.name,
          scope: "orphan",
          sourceStatus: "undeclared",
          sourceSha256: null,
          runtimeStatus: "present",
          runtimeSha256: secret.sha256,
          status: "orphan",
        });
      }
    }
    rows.sort((a, b) => compareText(a.bot, b.bot) || compareText(a.name, b.name));
    return rows;
  }

  private secretSourcePath(fold: Fold, botName: string, secretName: string): string {
    if (this.secretsDir === undefined) {
      throw new PlanError("Container adapter requires secretsDir to resolve secret sources");
    }
    const scope = secretScopeFor(fold, botName, secretName);
    const candidate =
      scope === "shared"
        ? path.join(this.secretsDir, "shared", secretName)
        : path.join(this.secretsDir, "bots", botName, secretName);
    if (isOutside(this.secretsDir, candidate)) {
      throw new PlanError(`Secret source path escapes secrets directory: "${secretName}"`);
    }
    return candidate;
  }

  private secretFingerprints(fold: Fold): Record<string, Record<string, string>> | undefined {
    if (this.secretsDir === undefined) return undefined;
    const fingerprints: Record<string, Record<string, string>> = {};
    for (const bot of fold.bots) {
      const names = bot.spec.runtime.secrets ?? [];
      if (names.length === 0) continue;
      const botFingerprints: Record<string, string> = {};
      for (const name of names) {
        const source = this.secretSourcePath(fold, bot.name, name);
        if (!existsSync(source) || !statSync(source).isFile()) {
          throw new PlanError(`Secret source is missing for "${name}" on bot "${bot.name}"`);
        }
        botFingerprints[name] = hashSecret(readFileSync(source));
      }
      fingerprints[bot.name] = botFingerprints;
    }
    return fingerprints;
  }

  private appendHistory(entry: HistoryEntry): void {
    const file = path.join(this.root, "history.jsonl");
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
  }

  private backupBot(botName: string, stamp: string): string | null {
    const botDir = path.join(this.root, "bots", botName);
    if (!existsSync(botDir)) return null;
    let backupDir = path.join(this.root, "backups", botName, stamp);
    let suffix = 2;
    while (existsSync(backupDir)) {
      backupDir = path.join(this.root, "backups", botName, `${stamp}-${suffix}`);
      suffix++;
    }
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    chmodSync(backupDir, 0o700);
    const stateFile = path.join(botDir, "state.json");
    if (existsSync(stateFile)) cpSync(stateFile, path.join(backupDir, "state.json"));
    const filesDir = path.join(botDir, "files");
    if (existsSync(filesDir)) cpSync(filesDir, path.join(backupDir, "files"), { recursive: true });
    const skillsDir = path.join(botDir, "skills");
    if (existsSync(skillsDir)) cpSync(skillsDir, path.join(backupDir, "skills"), { recursive: true });
    for (const name of [AGENT_CONFIG_FILENAME, COMPOSE_FILENAME, MANIFEST_FILENAME]) {
      const source = path.join(botDir, name);
      if (existsSync(source) && statSync(source).isFile()) {
        cpSync(source, path.join(backupDir, name));
      }
    }
    return path.relative(this.root, backupDir).split(path.sep).join("/");
  }

  private hostTarget(placement: string | undefined): string | null {
    if (placement === undefined) return null;
    if (placement.startsWith("host:")) {
      const target = placement.slice("host:".length);
      return target.length > 0 ? target : null;
    }
    return placement;
  }

  private async runChecked(command: string, args: string[]): Promise<void> {
    if (this.runner === undefined) return;
    const result = await this.runner.run(command, args);
    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout).trim().split("\n")[0] ?? "";
      throw new PlanError(
        `Remote command failed (${command} exit ${result.exitCode})${detail ? `: ${detail}` : ""}`,
      );
    }
  }

  private async remoteDeployBot(bot: LoadedBot, botName: string, botDir: string): Promise<void> {
    if (this.runner === undefined) return;
    const target = this.hostTarget(bot.spec.runtime.placement);
    if (target === null) {
      throw new PlanError(
        `Container adapter requires runtime.placement "host:<target>" to deploy bot "${botName}"`,
      );
    }
    const remoteBotDir = `${this.remoteRoot}/${botName}`;
    await this.runChecked("rsync", [
      "-a",
      "--delete",
      "--inplace",
      `${botDir}/`,
      `${target}:${remoteBotDir}/`,
    ]);
    await this.runChecked("ssh", [
      target,
      "docker",
      "compose",
      "-f",
      `${remoteBotDir}/${COMPOSE_FILENAME}`,
      "up",
      "-d",
      "--remove-orphans",
    ]);
  }

  private async remoteRemoveBot(
    botName: string,
    placement: string | undefined,
    _botDir: string,
  ): Promise<void> {
    if (this.runner === undefined) return;
    const target = this.hostTarget(placement);
    if (target === null) return;
    const remoteBotDir = `${this.remoteRoot}/${botName}`;
    await this.runChecked("ssh", [
      target,
      "docker",
      "compose",
      "-f",
      `${remoteBotDir}/${COMPOSE_FILENAME}`,
      "down",
      "--remove-orphans",
    ]);
    const managed = [
      "compose.yaml",
      "agent-config.json",
      "env-at-startup.list",
      "state.json",
      "files",
      "secrets",
      "skills",
    ].map((name) => `${remoteBotDir}/${name}`);
    await this.runChecked("ssh", [target, "rm", "-rf", ...managed]);
  }
}
