import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type {
  Adapter,
  ApplyResult,
  BotRuntimeRemovalInfo,
  BotRuntimeRemovalResult,
  DriftFinding,
  HistoryEntry,
  ModelCatalogEntry,
  ModelCatalogInfo,
  OwnerAction,
  PlanAction,
  PromptLookup,
  RuntimeBot,
  RuntimeContainerInfo,
  RuntimeJob,
  RuntimeMountInfo,
  RuntimeSecret,
  RuntimeSnapshot,
  RestartInfo,
  RestartResult,
  WatchBotSignals,
  WatchContainerSignal,
  WatchSignals,
} from "./adapter.ts";
import { resolveAgentConfigForBot } from "./agent-config.ts";
import { isValidCron } from "./cron.ts";
import { sanitizeSignalsFile } from "./docker.ts";
import type { CommandRunner } from "./docker.ts";
import { resolveSkillsForBot } from "./skills.ts";
import { writeFileInPlace } from "./inplace.ts";
import { mcpConfigsEqual, mcpRuntimeConfigForBot, normalizeMcpRuntimeConfig } from "./mcp.ts";
import {
  buildOrcaRuntime,
  ORCA_AGENT_CONFIG_TARGET,
  ORCA_RUNTIME_TEMPLATES_DIR,
  runtimeDriftChanges,
} from "./orca-runtime.ts";
import type { OrcaRuntimeBuild, OrcaRuntimeSummary } from "./orca-runtime.ts";
import { driftFindings, hashPrompt, hashSecret, PlanError, planFold } from "./plan.ts";
import { resolveJobModelPolicies, resolveModelPolicies } from "./policy.ts";
import type {
  BotJobSpec,
  Fold,
  JobPrecheckSpec,
  McpEnvEntry,
  McpRuntimeConfig,
  McpRuntimeServer,
  ModelPolicy,
  RuntimeAgentConfig,
} from "./types.ts";
import { compareText, isOutside } from "./util.ts";

export interface OrcaAdapterOptions {
  root: string;
  secretsDir?: string;
  runner?: CommandRunner;
  clock?: () => Date;
  actor?: string;
  /** Explicit container names; when omitted containers are discovered by labels. */
  containers?: string[];
  /** Runtime CLI binary name inside the container (default: orca-ide). */
  orcaBin?: string;
  /** User used for in-container commands when Config.User is empty (default: node). */
  runtimeUser?: string;
  /** Agent id used to query the model catalog when bot entries omit one. */
  agent?: string;
  /** Optional recipe -> base image reference map for runtime.image.recipe. */
  images?: Record<string, string>;
  /** Directory containing the generic runtime templates (Dockerfile.bot, wrappers). */
  templatesDir?: string;
}

interface OrcaLocalState {
  version: 1;
  name: string;
  adapter: string;
  placement?: string;
  modelPolicy: ModelPolicy;
  mcp?: McpRuntimeConfig;
  sharedModel?: string;
  skills?: Array<{ name: string; access: "read-only" | "read-write"; sha256: string }>;
  runtimeSpec?: OrcaRuntimeSummary;
  runtimeSpecSha256?: string;
}

interface ContainerEntry {
  name: string;
  bots: string[];
  labels: Record<string, string>;
}

interface ContainerInspect {
  name: string;
  running: boolean;
  hostname?: string;
  user: string;
  labels: Record<string, string>;
  mounts: RuntimeMountInfo[];
  image?: string;
  restart?: string;
  shmSize?: number;
  memoryMax?: number;
  memorySwapMax?: number;
  env?: Record<string, string>;
  ports?: string[];
  command?: string[];
}

interface BotListEntry {
  id?: string;
  name: string;
  agent?: string;
  chatsHome: boolean;
}

interface AutomationRecord {
  id: string;
  name: string;
  ownerOverride: boolean;
  raw: Record<string, unknown>;
}

interface ParsedOpencodeConfig {
  model: string | null;
  mcp: McpRuntimeConfig;
}

interface CatalogAccumulator {
  models: Map<string, ModelCatalogEntry>;
  fetchedAt: string | null;
  errors: string[];
}

function parseCatalogEntry(raw: Record<string, unknown>): ModelCatalogEntry | null {
  if (typeof raw.id !== "string" || raw.id.trim().length === 0) return null;
  const entry: ModelCatalogEntry = {
    id: raw.id.trim(),
    efforts: [],
    defaultEffort: null,
  };
  if (typeof raw.label === "string") entry.label = raw.label;
  if (Array.isArray(raw.efforts)) {
    const seen = new Set<string>();
    for (const effort of raw.efforts) {
      if (typeof effort === "string" && effort.length > 0 && !seen.has(effort)) {
        seen.add(effort);
        entry.efforts.push({ value: effort });
      } else if (
        isRecord(effort) &&
        typeof effort.value === "string" &&
        effort.value.length > 0 &&
        !seen.has(effort.value)
      ) {
        seen.add(effort.value);
        entry.efforts.push(
          typeof effort.label === "string"
            ? { value: effort.value, label: effort.label }
            : { value: effort.value },
        );
      }
    }
  }
  const defaultEffort = raw.declaredDefaultEffort ?? raw.defaultEffort;
  if (typeof defaultEffort === "string" && defaultEffort.length > 0) {
    entry.defaultEffort = defaultEffort;
  }
  if (typeof raw.isDefault === "boolean") entry.isDefault = raw.isDefault;
  return entry;
}

function effortSupportedByModel(
  info: ModelCatalogInfo | undefined,
  model: string,
  effort: string,
): boolean {
  if (info === undefined) return true;
  const entry = info.models.find((candidate) => candidate.id === model);
  if (entry === undefined || entry.efforts.length === 0) return true;
  return entry.efforts.some((candidate) => candidate.value === effort);
}

const DEFAULT_AGENT_CONFIG_PATH = ORCA_AGENT_CONFIG_TARGET;
const DEFAULT_ORCA_HOME = "/home/node/.orca";
const DEFAULT_RUNTIME_USER = "node";
const DEFAULT_ORCA_BIN = "orca-ide";
const ORCA_IMAGE_RECIPE = "orca-runtime";
const SECRET_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;
const TOOL_PROBE_SCRIPT = [
  "printf 'gh=%s\\n' \"$(command -v gh >/dev/null 2>&1 && echo 1 || echo 0)\"",
  "printf 'git=%s\\n' \"$(command -v git >/dev/null 2>&1 && echo 1 || echo 0)\"",
  "printf 'node=%s\\n' \"$(node --version 2>/dev/null || true)\"",
  "printf 'curl=%s\\n' \"$(command -v curl >/dev/null 2>&1 && echo 1 || echo 0)\"",
  "printf 'playwright-cli=%s\\n' \"$(command -v playwright-cli >/dev/null 2>&1 && echo 1 || echo 0)\"",
  "printf 'pandoc=%s\\n' \"$(command -v pandoc >/dev/null 2>&1 && echo 1 || echo 0)\"",
  "printf 'pdftotext=%s\\n' \"$(command -v pdftotext >/dev/null 2>&1 && echo 1 || echo 0)\"",
  "printf 'charterfold-python=%s\\n' \"$(test -x /opt/charterfold/venv/bin/python && echo 1 || echo 0)\"",
  "printf 'skills=%s\\n' \"$(test -d /home/node/.agents/skills && echo 1 || echo 0)\"",
].join("; ");

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseLabels(raw: unknown): Record<string, string> {
  if (isRecord(raw)) {
    const labels: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === "string") labels[key] = value;
    }
    return labels;
  }
  if (typeof raw !== "string") return {};
  const labels: Record<string, string> = {};
  for (const part of raw.split(",")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    labels[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return labels;
}

function botsFromLabels(labels: Record<string, string>): string[] {
  const names: string[] = [];
  for (const key of ["charterfold.bot", "charterfold.bots"]) {
    const value = labels[key];
    if (value === undefined) continue;
    for (const part of value.split(",")) {
      const name = part.trim();
      if (name.length > 0 && !names.includes(name)) names.push(name);
    }
  }
  return names.sort(compareText);
}

function atomicWrite(file: string, data: string, mode: number): void {
  const target = path.resolve(file);
  const dir = path.dirname(target);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, data, { mode });
  chmodSync(temp, mode);
  renameSync(temp, target);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new PlanError(`Invalid JSON from Orca runtime: ${errorMessage(error)}`);
  }
}

function firstLine(text: string): string {
  return (text.trim().split("\n")[0] ?? "").slice(0, 200);
}

function scrubHostPaths(message: string, roots: string[]): string {
  let text = message;
  const sorted = [...new Set(roots.filter((root) => root.length > 1))].sort(
    (a, b) => b.length - a.length,
  );
  for (const root of sorted) {
    text = text.split(root).join("<path>");
  }
  text = text.replace(
    /(^|[\s"'`(=:,])\/[^\s"'`),:]+/g,
    "$1<host-path>",
  );
  return firstLine(text);
}

function isProvisionedByCharterfold(bot: Fold["bots"][number]): boolean {
  const runtime = bot.spec.runtime;
  if (
    runtime.container !== undefined ||
    runtime.ports !== undefined ||
    runtime.volumes !== undefined ||
    runtime.env !== undefined ||
    runtime.secretBindings !== undefined
  ) {
    return true;
  }
  const image = runtime.image;
  if (image === undefined) return false;
  if (image.override?.base !== undefined) return true;
  return image.recipe !== ORCA_IMAGE_RECIPE;
}

function parsePortBindings(raw: unknown): string[] | undefined {
  if (!isRecord(raw)) return undefined;
  const ports: string[] = [];
  for (const [containerPortRaw, bindings] of Object.entries(raw)) {
    const slash = containerPortRaw.indexOf("/");
    const containerPort = slash >= 0 ? containerPortRaw.slice(0, slash) : containerPortRaw;
    const protocol = slash >= 0 ? containerPortRaw.slice(slash + 1) : "tcp";
    if (!Array.isArray(bindings)) continue;
    for (const binding of bindings) {
      if (!isRecord(binding)) continue;
      const hostPort = typeof binding.HostPort === "string" ? binding.HostPort : "";
      if (hostPort.length === 0) continue;
      const hostIp = typeof binding.HostIp === "string" && binding.HostIp.length > 0 ? binding.HostIp : "";
      ports.push(
        `${hostIp.length > 0 ? `${hostIp}:` : ""}${hostPort}:${containerPort}/${protocol}`,
      );
    }
  }
  return ports.sort(compareText);
}

function parseEnvArray(raw: unknown): Record<string, string> | undefined {
  if (!Array.isArray(raw)) return undefined;
  const env: Record<string, string> = {};
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const index = entry.indexOf("=");
    if (index <= 0) continue;
    env[entry.slice(0, index)] = entry.slice(index + 1);
  }
  return env;
}

function parseStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  if (!raw.every((entry) => typeof entry === "string")) return undefined;
  return [...(raw as string[])];
}

function normalizeOrcaSchedule(value: unknown): string {
  if (typeof value !== "string") return "";
  const raw = value.trim();
  if (raw.length === 0) return "";
  if (isValidCron(raw)) return raw;
  const text = raw.replace(/^RRULE:/i, "");
  const parts = new Map<string, string>();
  for (const piece of text.split(";")) {
    const index = piece.indexOf("=");
    if (index <= 0) continue;
    parts.set(piece.slice(0, index).trim().toUpperCase(), piece.slice(index + 1).trim().toUpperCase());
  }
  const freq = parts.get("FREQ");
  const minute = parts.get("BYMINUTE") ?? "0";
  const hour = parts.get("BYHOUR") ?? "0";
  const dayMap: Record<string, string> = {
    SU: "0",
    MO: "1",
    TU: "2",
    WE: "3",
    TH: "4",
    FR: "5",
    SA: "6",
  };
  if (freq === "HOURLY" && !parts.has("BYHOUR")) return `${minute} * * * *`;
  if (freq === "DAILY") return `${minute} ${hour} * * *`;
  if (freq === "WEEKLY" && parts.has("BYDAY")) {
    const days = (parts.get("BYDAY") as string)
      .split(",")
      .map((code) => dayMap[code.trim()] ?? "")
      .filter((entry) => entry.length > 0)
      .join(",");
    if (days.length > 0) return `${minute} ${hour} * * ${days}`;
  }
  return raw;
}

function parseRunsIn(value: unknown): "new" | "existing" | undefined {
  if (value === "new") return "new";
  if (value === "existing") return "existing";
  if (typeof value === "string" && value.startsWith("chat")) return "existing";
  return undefined;
}

function runsInFlag(value: "new" | "existing" | undefined): string {
  return value === "existing" ? "chat" : "new";
}

function parsePrecheck(raw: unknown): JobPrecheckSpec | undefined {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === "string") {
    const command = raw.trim();
    return command.length > 0 ? { command } : undefined;
  }
  if (!isRecord(raw) || typeof raw.command !== "string" || raw.command.trim().length === 0) {
    return undefined;
  }
  const precheck: JobPrecheckSpec = { command: raw.command.trim() };
  if (Array.isArray(raw.args) && raw.args.every((arg) => typeof arg === "string")) {
    precheck.args = [...(raw.args as string[])];
  }
  if (typeof raw.timeoutSeconds === "number") {
    precheck.timeoutSeconds = raw.timeoutSeconds;
  } else if (typeof raw.timeout === "number") {
    precheck.timeoutSeconds = raw.timeout;
  }
  return precheck;
}

function parseMcpValue(raw: string): { secret?: string; value?: string } {
  const match = /^\{secret:([a-zA-Z0-9._-]+)\}$/.exec(raw);
  if (match !== null) return { secret: match[1] };
  return { value: raw };
}

function parseMcpFromOpencode(doc: Record<string, unknown>): McpRuntimeConfig {
  const root = isRecord(doc.mcp) ? doc.mcp : undefined;
  const map = root !== undefined && isRecord(root.servers) ? root.servers : root;
  const servers: McpRuntimeServer[] = [];
  const disabled: string[] = [];
  if (map === undefined) return { servers, disabled };
  for (const name of Object.keys(map).sort(compareText)) {
    const entry = map[name];
    if (!isRecord(entry)) continue;
    if (entry.enabled === false) {
      disabled.push(name);
      continue;
    }
    if (typeof entry.type === "string" && entry.type !== "local") continue;
    let command = "";
    let args: string[] = [];
    if (
      Array.isArray(entry.command) &&
      entry.command.length > 0 &&
      entry.command.every((part) => typeof part === "string")
    ) {
      const parts = entry.command as string[];
      command = parts[0];
      args = parts.slice(1);
    } else if (typeof entry.command === "string") {
      command = entry.command;
      if (
        Array.isArray(entry.args) &&
        entry.args.every((part) => typeof part === "string")
      ) {
        args = [...(entry.args as string[])];
      }
    }
    if (command.length === 0) continue;
    const env: McpEnvEntry[] = [];
    if (isRecord(entry.environment)) {
      for (const key of Object.keys(entry.environment).sort(compareText)) {
        const value = entry.environment[key];
        if (typeof value !== "string") continue;
        const parsed = parseMcpValue(value);
        if (parsed.secret !== undefined) env.push({ key, secret: parsed.secret });
        else env.push({ key, value: parsed.value ?? "" });
      }
    }
    servers.push({ name, command, args, env });
  }
  return normalizeMcpRuntimeConfig({ servers, disabled });
}

function parseOpencodeConfig(content: string): ParsedOpencodeConfig {
  const raw = parseJson(content);
  if (!isRecord(raw)) {
    throw new PlanError("OpenCode agent config is not a JSON object");
  }
  return {
    model: typeof raw.model === "string" ? raw.model : null,
    mcp: parseMcpFromOpencode(raw),
  };
}

function mergeOpencodeConfig(existingText: string, desired: ParsedOpencodeConfig): string {
  const raw = parseJson(existingText);
  if (!isRecord(raw)) {
    throw new PlanError("Existing OpenCode agent config is not a JSON object");
  }
  raw.model = desired.model;
  const desiredConfig = normalizeMcpRuntimeConfig(desired.mcp);
  const existingConfig = parseMcpFromOpencode(raw);
  if (!mcpConfigsEqual(existingConfig, desiredConfig)) {
    const root = isRecord(raw.mcp) ? raw.mcp : undefined;
    let target: Record<string, unknown>;
    let nested = false;
    if (root !== undefined && isRecord(root.servers)) {
      target = root.servers;
      nested = true;
    } else if (root !== undefined) {
      target = root;
    } else {
      target = {};
      raw.mcp = target;
    }
    const desiredNames = new Set(desiredConfig.servers.map((server) => server.name));
    for (const name of Object.keys(target)) {
      if (desiredNames.has(name)) continue;
      const existingEntry = target[name];
      const entryType = isRecord(existingEntry) && typeof existingEntry.type === "string"
        ? existingEntry.type
        : "local";
      // Preserve non-local (remote/url) entries the adapter does not manage.
      if (entryType === "local") delete target[name];
    }
    for (const server of desiredConfig.servers) {
      const existing = target[server.name];
      const current: Record<string, unknown> = isRecord(existing) ? existing : {};
      const next: Record<string, unknown> = {
        ...current,
        type: "local",
        command: [server.command, ...server.args],
      };
      if (server.env.length > 0) {
        const environment: Record<string, string> = {};
        for (const entry of [...server.env].sort((a, b) => compareText(a.key, b.key))) {
          environment[entry.key] =
            entry.secret !== undefined ? `{secret:${entry.secret}}` : (entry.value ?? "");
        }
        next.environment = environment;
      } else {
        delete next.environment;
      }
      if (current.enabled === false) next.enabled = true;
      if (JSON.stringify(current) !== JSON.stringify(next)) target[server.name] = next;
    }
    if (nested && root !== undefined) root.servers = target;
  }
  return `${JSON.stringify(raw, null, 2)}\n`;
}

function safeSlug(value: string): string {
  const slug = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.length > 0 ? slug : "job";
}

function jobPromptDeclared(
  botName: string,
  jobName: string,
  used: Set<string>,
): string {
  const base = `prompts/${botName}/${safeSlug(jobName)}.md`;
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = base.replace(/\.md$/, `-${suffix}.md`);
    suffix++;
  }
  used.add(candidate);
  return candidate;
}

/**
 * Orca runtime adapter. Live inspection uses the real container CLI:
 * `docker ps`/`docker inspect` for container identity and mounts, and
 * `docker exec -u <runtime-user> <container> orca-ide …` for bots, automations,
 * model catalog and prompt/config files. Tests use an injected fake runner and
 * never touch a live host.
 */
export class OrcaAdapter implements Adapter {
  readonly id = "orca";
  private readonly root: string;
  private readonly runner: CommandRunner;
  private readonly clock: () => Date;
  private readonly actor: string;
  private readonly explicitContainers?: string[];
  private readonly orcaBin: string;
  private readonly runtimeUser: string;
  private readonly defaultAgent: string;
  private readonly secretsDir: string | undefined;
  private readonly images: Record<string, string>;
  private readonly templatesDir: string;
  private lastCatalogInfo: ModelCatalogInfo | undefined;
  private readonly botLocations = new Map<
    string,
    { container: string; user: string; promptRoot: string }
  >();

  constructor(options: OrcaAdapterOptions) {
    this.root = path.resolve(options.root);
    if (options.runner === undefined) {
      throw new PlanError("OrcaAdapter requires an injected command runner");
    }
    this.runner = options.runner;
    this.clock = options.clock ?? (() => new Date());
    this.actor = options.actor ?? process.env.USER ?? "unknown";
    if (options.containers !== undefined) this.explicitContainers = [...options.containers];
    this.orcaBin = options.orcaBin ?? DEFAULT_ORCA_BIN;
    this.runtimeUser = options.runtimeUser ?? DEFAULT_RUNTIME_USER;
    this.defaultAgent = options.agent ?? "opencode";
    this.secretsDir = options.secretsDir !== undefined ? path.resolve(options.secretsDir) : undefined;
    this.images = { ...(options.images ?? {}) };
    this.templatesDir = path.resolve(options.templatesDir ?? ORCA_RUNTIME_TEMPLATES_DIR);
  }

  private execArgs(
    container: string,
    user: string,
    args: string[],
  ): string[] {
    return ["exec", "-u", user, container, this.orcaBin, ...args];
  }

  private async execOrcaJson(
    container: string,
    user: string,
    args: string[],
    description: string,
  ): Promise<Record<string, unknown>> {
    const result = await this.runner.run("docker", this.execArgs(container, user, args));
    if (result.exitCode !== 0) {
      throw new PlanError(
        `Cannot ${description} in container "${container}": ${firstLine(result.stderr || result.stdout)}`,
      );
    }
    const raw = parseJson(result.stdout);
    if (!isRecord(raw)) {
      throw new PlanError(`Invalid Orca ${description} output for "${container}"`);
    }
    if (raw.ok === false) {
      throw new PlanError(
        `Cannot ${description} in container "${container}": ${firstLine(result.stdout)}`,
      );
    }
    return raw;
  }

  private async readContainerFile(
    container: string,
    user: string,
    filePath: string,
  ): Promise<string | null> {
    const result = await this.runner.run("docker", [
      "exec",
      "-u",
      user,
      container,
      "cat",
      filePath,
    ]);
    if (result.exitCode !== 0) return null;
    return result.stdout;
  }

  private parseContainerInspect(raw: unknown, fallbackName: string): ContainerInspect {
    const entry = Array.isArray(raw) ? raw[0] : raw;
    const obj = isRecord(entry) ? entry : {};
    const config = isRecord(obj.Config) ? obj.Config : {};
    const state = isRecord(obj.State) ? obj.State : {};
    const labels = {
      ...parseLabels(obj.Labels),
      ...parseLabels(config.Labels),
    };
    const mounts: RuntimeMountInfo[] = [];
    if (Array.isArray(obj.Mounts)) {
      for (const mount of obj.Mounts) {
        if (!isRecord(mount)) continue;
        if (typeof mount.Source !== "string" || typeof mount.Destination !== "string") continue;
        mounts.push({
          source: mount.Source,
          target: mount.Destination,
          readOnly: mount.RW === false,
        });
      }
    }
    const name =
      typeof obj.Name === "string" && obj.Name.length > 0
        ? obj.Name.replace(/^\//, "")
        : fallbackName;
    const info: ContainerInspect = {
      name,
      running: state.Running !== false,
      user:
        typeof config.User === "string" && config.User.length > 0
          ? config.User
          : typeof obj.User === "string" && obj.User.length > 0
            ? obj.User
            : this.runtimeUser,
      labels,
      mounts,
    };
    if (typeof config.Hostname === "string") info.hostname = config.Hostname;
    if (typeof config.Image === "string" && config.Image.length > 0) info.image = config.Image;
    else if (typeof obj.Image === "string" && obj.Image.length > 0) info.image = obj.Image;
    const hostConfig = isRecord(obj.HostConfig) ? obj.HostConfig : undefined;
    if (hostConfig !== undefined) {
      const restartPolicy = isRecord(hostConfig.RestartPolicy)
        ? hostConfig.RestartPolicy.Name
        : undefined;
      if (typeof restartPolicy === "string" && restartPolicy.length > 0) {
        info.restart = restartPolicy;
      }
      if (typeof hostConfig.ShmSize === "number") info.shmSize = hostConfig.ShmSize;
      if (typeof hostConfig.Memory === "number") info.memoryMax = hostConfig.Memory;
      if (typeof hostConfig.MemorySwap === "number") info.memorySwapMax = hostConfig.MemorySwap;
      const portBindings = parsePortBindings(hostConfig.PortBindings);
      if (portBindings !== undefined) info.ports = portBindings;
    }
    const network = isRecord(obj.NetworkSettings) ? obj.NetworkSettings : undefined;
    if (info.ports === undefined && network !== undefined) {
      const networkPorts = parsePortBindings(network.Ports);
      if (networkPorts !== undefined) info.ports = networkPorts;
    }
    const env = parseEnvArray(config.Env);
    if (env !== undefined) info.env = env;
    const command = parseStringArray(config.Cmd);
    if (command !== undefined && command.length > 0) info.command = command;
    else if (typeof config.Cmd === "string" && config.Cmd.length > 0) info.command = [config.Cmd];
    return info;
  }

  private mountFor(mounts: RuntimeMountInfo[], target: string): RuntimeMountInfo | undefined {
    return mounts.find((mount) => mount.target === target);
  }

  private isSecretMountTarget(target: string): boolean {
    const normalized = target.replace(/\/+$/, "");
    if (normalized === "/run/secrets" || normalized.endsWith("/run/secrets")) return true;
    // Custom per-bot secret directories mounted directly under /run, e.g.
    // /run/example-secrets. Only direct children named secrets or *-secrets match.
    const match = /^\/run\/([^/]+)$/.exec(normalized);
    if (match === null) return false;
    const name = match[1];
    return name === "secrets" || name.endsWith("-secrets");
  }

  /**
   * Enumerate regular files inside the container's secret bind mount source(s)
   * (`/run/secrets` and custom `/run/*-secrets` directories, or single-file
   * mounts inside those directories) on the host and return names with SHA-256
   * fingerprints only. Secret contents are never returned, logged, or passed to
   * docker commands.
   */
  private readMountedSecrets(mounts: RuntimeMountInfo[]): RuntimeSecret[] {
    const merged = new Map<string, RuntimeSecret>();
    for (const mount of mounts) {
      try {
        const normalizedTarget = mount.target.replace(/\/+$/, "");
        if (this.isSecretMountTarget(normalizedTarget)) {
          if (!existsSync(mount.source) || !statSync(mount.source).isDirectory()) continue;
          for (const entry of readdirSync(mount.source, { withFileTypes: true })) {
            if (!entry.isFile() || !SECRET_NAME_RE.test(entry.name) || merged.has(entry.name)) {
              continue;
            }
            merged.set(entry.name, {
              name: entry.name,
              sha256: hashSecret(readFileSync(path.join(mount.source, entry.name))),
            });
          }
          continue;
        }
        const parent = path.posix.dirname(normalizedTarget);
        if (!this.isSecretMountTarget(parent)) continue;
        if (!existsSync(mount.source) || !statSync(mount.source).isFile()) continue;
        const name = path.basename(mount.source);
        if (!SECRET_NAME_RE.test(name) || merged.has(name)) continue;
        merged.set(name, {
          name,
          sha256: hashSecret(readFileSync(mount.source)),
        });
      } catch {
        // Unreadable mount source: skip it; other mounts may still contribute.
        continue;
      }
    }
    return [...merged.values()].sort((a, b) => compareText(a.name, b.name));
  }

  private async probeContainerTools(container: string, user: string): Promise<string[]> {
    const result = await this.runner.run("docker", [
      "exec",
      "-u",
      user,
      container,
      "sh",
      "-c",
      TOOL_PROBE_SCRIPT,
    ]);
    if (result.exitCode !== 0) return [];
    const values = new Map<string, string>();
    for (const line of result.stdout.split("\n")) {
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      values.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
    }
    const tools: string[] = [];
    if (values.get("gh") === "1") tools.push("github-cli");
    if (values.get("git") === "1") tools.push("git");
    const nodeVersion = values.get("node") ?? "";
    const nodeMajor = /^v?([0-9]+)/.exec(nodeVersion)?.[1];
    if (nodeMajor !== undefined) tools.push(`node@${nodeMajor}`);
    if (values.get("curl") === "1") tools.push("curl");
    if (values.get("playwright-cli") === "1") tools.push("playwright-cli");
    if (values.get("pandoc") === "1" && values.get("pdftotext") === "1") {
      tools.push("document-tools");
    }
    if (values.get("charterfold-python") === "1") tools.push("python-tools");
    if (values.get("skills") === "1") tools.push("skills");
    return tools.sort(compareText);
  }

  private async readAgentConfigText(
    container: string,
    user: string,
    agentConfigPath: string,
    mounts: RuntimeMountInfo[],
  ): Promise<string | null> {
    const mount = this.mountFor(mounts, agentConfigPath);
    if (mount !== undefined && existsSync(mount.source)) {
      try {
        if (statSync(mount.source).isFile()) return readFileSync(mount.source, "utf8");
      } catch {
        // Fall through to reading inside the container.
      }
    }
    return this.readContainerFile(container, user, agentConfigPath);
  }

  private async inspectContainer(
    entry: ContainerEntry,
    catalog: CatalogAccumulator,
  ): Promise<RuntimeBot[]> {
    const inspectResult = await this.runner.run("docker", ["inspect", entry.name]);
    if (inspectResult.exitCode !== 0) return [];
    const inspect = this.parseContainerInspect(parseJson(inspectResult.stdout), entry.name);
    const labels = { ...entry.labels, ...inspect.labels };
    const containerName = inspect.name;
    if (!inspect.running) {
      const labelBots = botsFromLabels(labels);
      let fallback = labelBots.length > 0 ? labelBots : entry.bots;
      if (fallback.length === 0) {
        const homeMount = inspect.mounts.find(
          (mount) => mount.target === DEFAULT_ORCA_HOME || mount.target.endsWith("/.orca"),
        );
        if (homeMount !== undefined) {
          try {
            fallback = readdirSync(path.join(homeMount.source, "bots"), { withFileTypes: true })
              .filter((entryDir) => entryDir.isDirectory())
              .map((entryDir) => entryDir.name)
              .sort(compareText);
          } catch {
            fallback = [];
          }
        }
      }
      return fallback.map((botName) => {
        const bot: RuntimeBot = {
          name: botName,
          adapter: this.id,
          modelPolicy: this.readLocalState(botName)?.modelPolicy ?? "shared",
          secrets: this.readMountedSecrets(inspect.mounts),
          container: {
            name: containerName,
            running: false,
            hostname: inspect.hostname,
            user: inspect.user,
            bots: fallback,
            isolation: fallback.length > 1 ? "multi-bot" : "ok",
            mounts: inspect.mounts,
          },
          prompts: {
            charter: { declared: `prompts/${botName}/SOUL.md`, sha256: null },
            jobs: [],
          },
        };
        return bot;
      });
    }

    const botListRaw = await this.execOrcaJson(
      containerName,
      inspect.user,
      ["bot", "list", "--json"],
      "list Orca bots",
    );
    const resultObj = isRecord(botListRaw.result) ? botListRaw.result : {};
    const rawBots = Array.isArray(resultObj.bots) ? resultObj.bots.filter(isRecord) : [];
    const botEntries: BotListEntry[] = [];
    for (const raw of rawBots) {
      if (typeof raw.name !== "string" || raw.name.length === 0) continue;
      const chats = isRecord(raw.chats) ? raw.chats : {};
      const entryBot: BotListEntry = {
        name: raw.name,
        chatsHome: chats.home === true,
      };
      if (typeof raw.id === "string") entryBot.id = raw.id;
      if (typeof raw.agent === "string") entryBot.agent = raw.agent;
      botEntries.push(entryBot);
    }
    if (botEntries.length === 0) {
      const labelBots = botsFromLabels(labels);
      const fallback = labelBots.length > 0 ? labelBots : entry.bots;
      if (fallback.length === 0) return [];
      const mountedSecrets = this.readMountedSecrets(inspect.mounts);
      const configMount = inspect.mounts.find(
        (mount) =>
          mount.target === DEFAULT_AGENT_CONFIG_PATH || mount.target.endsWith("/opencode.json"),
      );
      const configPath = configMount?.target ?? DEFAULT_AGENT_CONFIG_PATH;
      const configText = await this.readAgentConfigText(
        containerName,
        inspect.user,
        configPath,
        inspect.mounts,
      );
      let agentConfigSha: string | null = null;
      let parsedConfig: ParsedOpencodeConfig | undefined;
      if (configText !== null) {
        agentConfigSha = hashPrompt(configText);
        try {
          parsedConfig = parseOpencodeConfig(configText);
        } catch {
          parsedConfig = undefined;
        }
      }
      return fallback.map((botName) => {
        const local = this.readLocalState(botName);
        const container: RuntimeContainerInfo = {
          name: containerName,
          running: inspect.running,
          hostname: inspect.hostname,
          user: inspect.user,
          bots: fallback,
          isolation: fallback.length > 1 ? "multi-bot" : "ok",
          agentConfigPath: configPath,
          mounts: inspect.mounts,
          ...(inspect.image !== undefined ? { image: inspect.image } : {}),
          labels,
          ...(inspect.restart !== undefined ? { restart: inspect.restart } : {}),
          ...(inspect.shmSize !== undefined ? { shmSize: inspect.shmSize } : {}),
          ...(inspect.memoryMax !== undefined ? { memoryMax: inspect.memoryMax } : {}),
          ...(inspect.memorySwapMax !== undefined ? { memorySwapMax: inspect.memorySwapMax } : {}),
          ...(inspect.env !== undefined ? { env: inspect.env } : {}),
          ...(inspect.ports !== undefined ? { ports: inspect.ports } : {}),
          ...(inspect.command !== undefined ? { command: inspect.command } : {}),
        };
        const bot: RuntimeBot = {
          name: botName,
          adapter: this.id,
          alias: botName,
          modelPolicy: local?.modelPolicy ?? "shared",
          secrets: mountedSecrets,
          prompts: {
            charter: { declared: `prompts/${botName}/SOUL.md`, sha256: null },
            jobs: [],
          },
          container,
          owner: { avatar: false, homeChat: false },
          botExists: false,
          runtimeSpecSha256:
            local?.runtimeSpec?.composeSha256 ?? local?.runtimeSpecSha256 ?? null,
        };
        if (parsedConfig !== undefined) bot.mcp = parsedConfig.mcp;
        if (agentConfigSha !== null) {
          const agentConfig: RuntimeAgentConfig = {
            profile: "opencode",
            sha256: agentConfigSha,
          };
          if (parsedConfig !== undefined) agentConfig.model = parsedConfig.model;
          bot.agentConfig = agentConfig;
        }
        if (local?.placement !== undefined) bot.placement = local.placement;
        this.botLocations.set(botName, {
          container: containerName,
          user: inspect.user,
          promptRoot: path.posix.join(DEFAULT_ORCA_HOME, "bots", botName),
        });
        return bot;
      });
    }

    const automationsRaw = await this.execOrcaJson(
      containerName,
      inspect.user,
      ["automations", "list", "--json"],
      "list Orca automations",
    );
    const automationsResult = isRecord(automationsRaw.result) ? automationsRaw.result : {};
    const allAutomations = Array.isArray(automationsResult.automations)
      ? automationsResult.automations.filter(isRecord)
      : [];

    const catalogAgent = botEntries[0].agent ?? this.defaultAgent;
    try {
      const catalogRaw = await this.execOrcaJson(
        containerName,
        inspect.user,
        ["agent", "models", "--agent", catalogAgent, "--json"],
        "read Orca model catalog",
      );
      const catalogResult = isRecord(catalogRaw.result) ? catalogRaw.result : {};
      if (Array.isArray(catalogResult.models)) {
        for (const model of catalogResult.models) {
          if (!isRecord(model)) continue;
          const entry = parseCatalogEntry(model);
          if (entry !== null) catalog.models.set(entry.id, entry);
        }
      }
      if (catalog.fetchedAt === null) {
        if (typeof catalogResult.fetchedAt === "number" && Number.isFinite(catalogResult.fetchedAt)) {
          catalog.fetchedAt = new Date(catalogResult.fetchedAt).toISOString();
        } else if (typeof catalogResult.fetchedAt === "string") {
          catalog.fetchedAt = catalogResult.fetchedAt;
        }
      }
    } catch (error) {
      catalog.errors.push(firstLine(errorMessage(error)));
    }

    const agentConfigMount = inspect.mounts.find(
      (mount) => mount.target === DEFAULT_AGENT_CONFIG_PATH || mount.target.endsWith("/opencode.json"),
    );
    const agentConfigPath = agentConfigMount?.target ?? DEFAULT_AGENT_CONFIG_PATH;
    const configText = await this.readAgentConfigText(
      containerName,
      inspect.user,
      agentConfigPath,
      inspect.mounts,
    );
    let agentConfigSha: string | null = null;
    let parsedConfig: ParsedOpencodeConfig | undefined;
    if (configText !== null) {
      agentConfigSha = hashPrompt(configText);
      try {
        parsedConfig = parseOpencodeConfig(configText);
      } catch {
        parsedConfig = undefined;
      }
    }

    const orcaHomeMount =
      inspect.mounts.find((mount) => mount.target === DEFAULT_ORCA_HOME) ??
      inspect.mounts.find((mount) => mount.target.endsWith("/.orca"));
    const orcaHome = orcaHomeMount?.target ?? DEFAULT_ORCA_HOME;
    const botFolderByName = new Map<string, string>();
    if (orcaHomeMount !== undefined) {
      try {
        const hostBotsDir = path.join(orcaHomeMount.source, "bots");
        for (const dirEntry of readdirSync(hostBotsDir, { withFileTypes: true })) {
          if (!dirEntry.isDirectory()) continue;
          let folderName = dirEntry.name;
          try {
            const botJsonPath = path.join(hostBotsDir, dirEntry.name, "bot.json");
            if (existsSync(botJsonPath)) {
              const parsed = JSON.parse(readFileSync(botJsonPath, "utf8")) as unknown;
              if (isRecord(parsed) && typeof parsed.name === "string" && parsed.name.length > 0) {
                folderName = parsed.name;
                botFolderByName.set(folderName, dirEntry.name);
              }
            }
          } catch {
            // Fall back to the directory name.
          }
          if (!botFolderByName.has(dirEntry.name)) {
            botFolderByName.set(dirEntry.name, dirEntry.name);
          }
          if (!botFolderByName.has(folderName)) {
            botFolderByName.set(folderName, dirEntry.name);
          }
        }
      } catch {
        // Host-side directory listing is optional; fall back to ls in the container.
      }
    }
    if (botEntries.some((bot) => !botFolderByName.has(bot.name))) {
      const ls = await this.runner.run("docker", [
        "exec",
        "-u",
        inspect.user,
        containerName,
        "ls",
        "-1",
        path.posix.join(orcaHome, "bots"),
      ]);
      if (ls.exitCode === 0) {
        for (const line of ls.stdout.split("\n")) {
          const folderName = line.trim();
          if (folderName.length === 0 || botFolderByName.has(folderName)) continue;
          let mappedName = folderName;
          const botJsonText = await this.readContainerFile(
            containerName,
            inspect.user,
            path.posix.join(orcaHome, "bots", folderName, "bot.json"),
          );
          if (botJsonText !== null) {
            try {
              const parsed = parseJson(botJsonText);
              if (isRecord(parsed) && typeof parsed.name === "string" && parsed.name.length > 0) {
                mappedName = parsed.name;
              }
            } catch {
              mappedName = folderName;
            }
          }
          botFolderByName.set(folderName, folderName);
          botFolderByName.set(mappedName, folderName);
        }
      }
    }
    const mountedSecrets = this.readMountedSecrets(inspect.mounts);
    const tools = await this.probeContainerTools(containerName, inspect.user);
    const botNames = botEntries.map((bot) => bot.name).sort(compareText);
    const bots: RuntimeBot[] = [];

    for (const botInfo of botEntries) {
      const folderName = botFolderByName.get(botInfo.name) ?? botInfo.name;
      const botDir = path.posix.join(orcaHome, "bots", folderName);
      const charterPath = path.posix.join(botDir, "SOUL.md");
      const charterText = await this.readContainerFile(containerName, inspect.user, charterPath);
      let avatar = false;
      const botJsonText = await this.readContainerFile(
        containerName,
        inspect.user,
        path.posix.join(botDir, "bot.json"),
      );
      if (botJsonText !== null) {
        try {
          const botJson = parseJson(botJsonText);
          if (isRecord(botJson)) {
            const avatarValue = botJson.avatar;
            avatar =
              avatarValue === true ||
              (typeof avatarValue === "string" && avatarValue.trim().length > 0) ||
              (isRecord(avatarValue) && Object.keys(avatarValue).length > 0);
          }
        } catch {
          avatar = false;
        }
      }

      const botAutomations = allAutomations.filter((automation) => {
        const bot = isRecord(automation.bot) ? automation.bot : {};
        if (botInfo.id === undefined || typeof bot.botId !== "string") return true;
        return bot.botId === botInfo.id;
      });
      const usedPromptDeclared = new Set<string>();
      const jobs: RuntimeJob[] = botAutomations.map((automation) => {
        const bot = isRecord(automation.bot) ? automation.bot : {};
        const agentSetup = isRecord(bot.agentSetup) ? bot.agentSetup : {};
        const launch = isRecord(agentSetup.launch) ? agentSetup.launch : {};
        const options = isRecord(launch.options) ? launch.options : {};
        const name = typeof automation.name === "string" ? automation.name : "";
        const promptText = typeof automation.prompt === "string" ? automation.prompt : "";
        const job: RuntimeJob = {
          name,
          schedule: normalizeOrcaSchedule(automation.rrule),
          prompt: {
            declared: jobPromptDeclared(botInfo.name, name, usedPromptDeclared),
            sha256: hashPrompt(promptText),
          },
        };
        if (typeof automation.timezone === "string") job.timezone = automation.timezone;
        const agent = typeof automation.agentId === "string" ? automation.agentId : agentSetup.agent;
        if (typeof agent === "string") job.agent = agent;
        if (typeof launch.model === "string") job.model = launch.model;
        if (typeof options.effort === "string") job.effort = options.effort;
        const runsIn = parseRunsIn(bot.runsIn);
        if (runsIn !== undefined) job.runsIn = runsIn;
        const precheck = parsePrecheck(automation.precheck);
        if (precheck !== undefined) job.precheck = precheck;
        if (typeof automation.enabled === "boolean") job.enabled = automation.enabled;
        if (typeof automation.id === "string") job.automationId = automation.id;
        if (automation.ownerOverride === true) job.ownerOverride = true;
        return job;
      });
      jobs.sort((a, b) => compareText(a.name, b.name));

      const local = this.readLocalState(botInfo.name);
      const container: RuntimeContainerInfo = {
        name: containerName,
        running: inspect.running,
        hostname: inspect.hostname,
        user: inspect.user,
        bots: botNames,
        isolation: botNames.length > 1 ? "multi-bot" : "ok",
        agentConfigPath,
        promptRoot: botDir,
        mounts: inspect.mounts,
        ...(inspect.image !== undefined ? { image: inspect.image } : {}),
        labels,
        ...(inspect.restart !== undefined ? { restart: inspect.restart } : {}),
        ...(inspect.shmSize !== undefined ? { shmSize: inspect.shmSize } : {}),
        ...(inspect.memoryMax !== undefined ? { memoryMax: inspect.memoryMax } : {}),
        ...(inspect.memorySwapMax !== undefined ? { memorySwapMax: inspect.memorySwapMax } : {}),
        ...(inspect.env !== undefined ? { env: inspect.env } : {}),
        ...(inspect.ports !== undefined ? { ports: inspect.ports } : {}),
        ...(inspect.command !== undefined ? { command: inspect.command } : {}),
      };
      const bot: RuntimeBot = {
        name: botInfo.name,
        adapter: this.id,
        alias: botInfo.name,
        modelPolicy: local?.modelPolicy ?? "shared",
        secrets: mountedSecrets,
        prompts: {
          charter: {
            declared: `prompts/${botInfo.name}/SOUL.md`,
            sha256: charterText === null ? null : hashPrompt(charterText),
          },
          jobs,
        },
        container,
        owner: {
          avatar,
          homeChat: botInfo.chatsHome,
        },
      };
      if (local?.runtimeSpec !== undefined) {
        bot.runtimeSpecSha256 = local.runtimeSpec.composeSha256;
      }
      if (parsedConfig !== undefined) bot.mcp = parsedConfig.mcp;
      if (agentConfigSha !== null) {
        const agentConfig: RuntimeAgentConfig = {
          profile: "opencode",
          sha256: agentConfigSha,
        };
        if (parsedConfig !== undefined) agentConfig.model = parsedConfig.model;
        bot.agentConfig = agentConfig;
      }
      if (local?.placement !== undefined) bot.placement = local.placement;
      if (tools.length > 0) {
        bot.provisioning = {
          image: {
            recipe: ORCA_IMAGE_RECIPE,
            override: { tools },
          },
        };
      }
      this.botLocations.set(botInfo.name, {
        container: containerName,
        user: inspect.user,
        promptRoot: botDir,
      });
      bots.push(bot);
    }
    return bots;
  }

  async inspect(): Promise<RuntimeSnapshot> {
    const ps = await this.runner.run("docker", ["ps", "--format", "{{json .}}"]);
    if (ps.exitCode === 127 || /not found|ENOENT/i.test(ps.stderr)) {
      this.lastCatalogInfo = {
        models: [],
        source: this.id,
        fetchedAt: null,
        error: "docker CLI is not available on the control host",
      };
      return { adapter: this.id, bots: [], modelCatalogInfo: this.lastCatalogInfo };
    }
    if (ps.exitCode !== 0) {
      throw new PlanError(`Cannot list Orca containers: ${firstLine(ps.stderr || ps.stdout)}`);
    }
    const entries = this.parseContainers(ps.stdout);
    const explicit =
      this.explicitContainers !== undefined ? new Set(this.explicitContainers) : undefined;
    const candidates = entries.filter((entry) => {
      if (explicit !== undefined) return explicit.has(entry.name);
      if (entry.bots.length > 0) return true;
      return entry.labels["com.docker.compose.service"] === "orca";
    });
    const bots: RuntimeBot[] = [];
    const catalog: CatalogAccumulator = { models: new Map(), fetchedAt: null, errors: [] };
    const observedModels = new Set<string>();
    const observedEfforts = new Set<string>();
    this.botLocations.clear();
    for (const entry of candidates) {
      const containerBots = await this.inspectContainer(entry, catalog);
      for (const bot of containerBots) {
        if (bot.agentConfig?.model !== undefined && bot.agentConfig.model !== null) {
          observedModels.add(bot.agentConfig.model);
        }
        for (const job of bot.prompts.jobs) {
          if (job.effort !== undefined) observedEfforts.add(job.effort);
        }
        bots.push(bot);
      }
    }
    bots.sort((a, b) => compareText(a.name, b.name));
    const snapshot: RuntimeSnapshot = { adapter: this.id, bots };
    const sharedModel = observedModels.size === 1 ? [...observedModels][0] : undefined;
    const sharedEffort = observedEfforts.size === 1 ? [...observedEfforts][0] : undefined;
    const models = [...catalog.models.values()].sort((a, b) => compareText(a.id, b.id));
    if (models.length > 0) snapshot.modelCatalog = models.map((model) => model.id);
    let catalogInfo: ModelCatalogInfo | undefined;
    if (candidates.length > 0 || catalog.errors.length > 0) {
      const error =
        catalog.errors.length > 0
          ? catalog.errors.join("; ")
          : models.length === 0
            ? "no models returned by the Orca runtime"
            : null;
      catalogInfo = {
        models,
        source: this.id,
        fetchedAt: catalog.fetchedAt,
        error,
      };
      snapshot.modelCatalogInfo = catalogInfo;
    }
    this.lastCatalogInfo = catalogInfo;
    if (sharedModel !== undefined) snapshot.sharedModel = sharedModel;
    if (sharedEffort !== undefined && observedModels.size === 1) {
      snapshot.sharedEffort = sharedEffort;
    }
    return snapshot;
  }

  private desiredSkillsFor(
    desired: Fold,
    botName: string,
  ): Array<{ name: string; access: "read-only" | "read-write"; sha256: string }> {
    const library = { skills: desired.skills ?? [], findings: [] };
    const skills = resolveSkillsForBot(library, botName).map((resolved) => {
      const files: string[] = [];
      const walk = (dir: string, prefix: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
          compareText(a.name, b.name),
        )) {
          const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full, relative);
          else if (entry.isFile()) files.push(`${relative}:${hashPrompt(readFileSync(full, "utf8"))}`);
        }
      };
      walk(resolved.path, "");
      return {
        name: resolved.name,
        access: resolved.access,
        sha256: hashPrompt(files.join("\n")),
      };
    });
    return skills.sort((a, b) => compareText(a.name, b.name));
  }

  private agentConfigNeedsUpdate(
    desired: Fold,
    botName: string,
    liveBot: RuntimeBot,
  ): boolean {
    const desiredAgent = resolveAgentConfigForBot(desired, botName);
    const desiredMcp = mcpRuntimeConfigForBot(desired, botName);
    const liveAgent = liveBot.agentConfig;
    if (liveAgent === undefined) return true;
    if (liveAgent.profile !== desiredAgent.profile) return true;
    if (liveAgent.model !== desiredAgent.model) return true;
    if (!mcpConfigsEqual(liveBot.mcp, desiredMcp)) return true;
    return false;
  }

  private buildRuntime(desired: Fold, bot: Fold["bots"][number]): OrcaRuntimeBuild {
    try {
      return buildOrcaRuntime({
        fold: desired,
        bot,
        root: this.root,
        ...(this.secretsDir !== undefined ? { secretsDir: this.secretsDir } : {}),
        images: this.images,
        templatesDir: this.templatesDir,
      });
    } catch (error) {
      if (error instanceof PlanError) throw error;
      throw new PlanError(
        `Cannot build Orca runtime for "${bot.name}": ${scrubHostPaths(errorMessage(error), [
          this.root,
          this.secretsDir ?? "",
          this.templatesDir,
        ])}`,
      );
    }
  }

  private pendingOwnerPlanActions(
    botName: string,
    options: { includeCreate: boolean; includePair: boolean },
  ): PlanAction[] {
    const actions: PlanAction[] = [];
    if (options.includeCreate) {
      actions.push({
        kind: "owner-action",
        bot: botName,
        action: "create-bot",
        status: "pending",
        message: `Bot card for "${botName}" must be accepted or created in the Orca UI after pairing`,
      });
    }
    if (options.includePair) {
      actions.push({
        kind: "owner-action",
        bot: botName,
        action: "pair-environment",
        status: "pending",
        message: `Pair the provisioned container for "${botName}" as an Orca environment from the owner's desktop; pairing links/codes are never printed`,
      });
    }
    actions.push({
      kind: "owner-action",
      bot: botName,
      action: "set-avatar",
      status: "pending",
      message: `Avatar for "${botName}" is an owner-only action in the Orca UI`,
    });
    actions.push({
      kind: "owner-action",
      bot: botName,
      action: "init-home-chat",
      status: "pending",
      message: `Home chat initialization for "${botName}" is an owner-only action in the Orca UI`,
    });
    return actions;
  }

  plan(desired: Fold, snapshot: RuntimeSnapshot): PlanAction[] {
    const liveBots = new Map(snapshot.bots.map((bot) => [bot.name, bot]));
    const base = planFold(desired, snapshot, {}).filter(
      (action) => action.kind !== "write-secret" && action.kind !== "remove-secret",
    );
    const desiredBots = new Map(
      desired.bots
        .filter((bot) => bot.spec.runtime.adapter === this.id)
        .map((bot) => [bot.name, bot]),
    );
    const actionsFor = (name: string): PlanAction[] => base.filter((action) => action.bot === name);
    const result: PlanAction[] = [];
    const botNames = [
      ...new Set([
        ...base.map((action) => action.bot),
        ...desiredBots.keys(),
        ...snapshot.bots
          .filter((bot) => desiredBots.has(bot.name) || bot.adapter === this.id)
          .map((bot) => bot.name),
      ]),
    ].sort(compareText);
    for (const botName of botNames) {
      const desiredBot = desiredBots.get(botName);
      if (desiredBot === undefined) {
        result.push(...actionsFor(botName));
        continue;
      }
      const liveBot = liveBots.get(botName);
      if (liveBot === undefined) {
        const create = actionsFor(botName).find((action) => action.kind === "create-bot");
        if (create !== undefined) result.push(create);
        const built = this.buildRuntime(desired, desiredBot);
        result.push({
          kind: "update-container",
          bot: botName,
          mode: "create",
          changes: [
            "image",
            "container",
            "ports",
            "volumes",
            "env",
            "secretBindings",
            "secrets",
          ].sort(compareText),
          composeSha256: built.composeSha256,
        });
        result.push(
          ...this.pendingOwnerPlanActions(botName, { includeCreate: true, includePair: true }),
        );
        continue;
      }
      const localState = this.readLocalState(botName);
      if (liveBot.botExists === false) {
        const built = this.buildRuntime(desired, desiredBot);
        const changes = runtimeDriftChanges(built.summary, liveBot, localState?.runtimeSpec);
        if (changes.length > 0) {
          result.push({
            kind: "update-container",
            bot: botName,
            mode: "update",
            changes,
            composeSha256: built.composeSha256,
          });
        }
        result.push(
          ...this.pendingOwnerPlanActions(botName, { includeCreate: true, includePair: true }),
        );
        continue;
      }
      const actions = actionsFor(botName)
        .filter((action) => action.kind !== "no-op" && action.kind !== "create-bot")
        .map((action): PlanAction => {
          if (action.kind === "update-job" || action.kind === "remove-job") {
            const liveJob = liveBot.prompts.jobs.find((job) => job.name === action.job);
            if (liveJob?.automationId !== undefined) {
              return { ...action, automationId: liveJob.automationId };
            }
          }
          if (action.kind === "write-job-prompt") {
            const liveJob = liveBot.prompts.jobs.find((job) => job.name === action.job);
            if (liveJob?.automationId !== undefined) {
              return { ...action, automationId: liveJob.automationId };
            }
          }
          return action;
        });
      const desiredAgent = resolveAgentConfigForBot(desired, botName);
      const needsAgentConfig = this.agentConfigNeedsUpdate(desired, botName, liveBot);
      const filtered: PlanAction[] = [];
      let insertedAgentConfig = false;
      for (const action of actions) {
        if (action.kind === "update-agent-config") {
          if (needsAgentConfig) filtered.push(action);
          insertedAgentConfig = true;
          continue;
        }
        filtered.push(action);
      }
      if (needsAgentConfig && !insertedAgentConfig) {
        filtered.push({
          kind: "update-agent-config",
          bot: botName,
          profile: desiredAgent.profile,
          mode: liveBot.agentConfig === undefined ? "create" : "update",
          sha256: desiredAgent.sha256,
          model: desiredAgent.model,
          servers: desiredAgent.servers,
          disabled: desiredAgent.disabled,
        });
      }
      const desiredSkillsForBot = this.desiredSkillsFor(desired, botName);
      if (
        JSON.stringify(desiredSkillsForBot) !== JSON.stringify(localState?.skills ?? [])
      ) {
        filtered.push({ kind: "update-skills", bot: botName, skills: desiredSkillsForBot });
      }
      if (localState?.runtimeSpec !== undefined || isProvisionedByCharterfold(desiredBot)) {
        const built = this.buildRuntime(desired, desiredBot);
        const changes = runtimeDriftChanges(built.summary, liveBot, localState?.runtimeSpec);
        if (changes.length > 0) {
          filtered.unshift({
            kind: "update-container",
            bot: botName,
            mode: "update",
            changes,
            composeSha256: built.composeSha256,
          });
        }
      }
      if (liveBot.container?.isolation === "multi-bot") {
        // Reported by verify; never silently split a shared container.
      }
      if (liveBot.owner !== undefined) {
        if (!liveBot.owner.avatar) {
          filtered.push({
            kind: "owner-action",
            bot: botName,
            action: "set-avatar",
            status: "pending",
            message: `Avatar for "${botName}" is an owner-only action in the Orca UI`,
          });
        }
        if (!liveBot.owner.homeChat) {
          filtered.push({
            kind: "owner-action",
            bot: botName,
            action: "init-home-chat",
            status: "pending",
            message: `Home chat initialization for "${botName}" is an owner-only action in the Orca UI`,
          });
        }
      }
      if (filtered.length === 0) result.push({ kind: "no-op", bot: botName });
      else result.push(...filtered);
    }
    return result;
  }

  private async applyOrcaProvisioning(
    desired: Fold,
    desiredBot: Fold["bots"][number],
    action: Extract<PlanAction, { kind: "update-container" }>,
    context: {
      liveBot?: RuntimeBot;
      backupFile?: (relative: string, absolute: string) => void;
    },
  ): Promise<OrcaRuntimeSummary> {
    const botName = desiredBot.name;
    const built = this.buildRuntime(desired, desiredBot);
    if (built.composeSha256 !== action.composeSha256) {
      throw new PlanError(
        `Stale plan for bot "${botName}" container config; re-run plan`,
      );
    }
    const containerName = String(built.summary.container.name);
    if (
      context.liveBot?.container !== undefined &&
      context.liveBot.container.name !== containerName
    ) {
      throw new PlanError(
        `Changing the container name for bot "${botName}" from "${context.liveBot.container.name}" to "${containerName}" is unsupported; remove and re-provision the bot`,
      );
    }
    const declaredSecrets = desiredBot.spec.runtime.secrets ?? [];
    if (declaredSecrets.length > 0 && this.secretsDir === undefined) {
      throw new PlanError(
        `Orca container provisioning requires --secrets-dir to materialize declared secrets for bot "${botName}"`,
      );
    }
    for (const binding of built.summary.secretBindings) {
      if (!built.secretFiles.some((entry) => entry.name === binding.secret)) {
        throw new PlanError(
          `Orca container provisioning requires a secret source for "${binding.secret}" on bot "${botName}"`,
        );
      }
    }
    const lstatIfExists = (file: string): ReturnType<typeof lstatSync> | undefined => {
      try {
        return lstatSync(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    };
    const checkNoSymlinkComponents = (baseDir: string, target: string, label: string): void => {
      const resolvedBase = path.resolve(baseDir);
      const resolvedTarget = path.resolve(target);
      if (isOutside(resolvedBase, resolvedTarget)) return;
      const baseStats = lstatIfExists(resolvedBase);
      if (baseStats?.isSymbolicLink()) {
        throw new PlanError(`Refusing to traverse symlink for ${label}`);
      }
      const parts = path.relative(resolvedBase, resolvedTarget).split(path.sep).filter(Boolean);
      let current = resolvedBase;
      for (const part of parts) {
        current = path.join(current, part);
        const stats = lstatIfExists(current);
        if (stats === undefined) break;
        if (stats.isSymbolicLink()) {
          throw new PlanError(`Refusing to traverse symlink for ${label}`);
        }
      }
    };
    for (const dir of built.hostDirs) {
      const stats = lstatIfExists(dir.absolute);
      if (stats === undefined) continue;
      if (stats.isSymbolicLink()) {
        throw new PlanError(
          `Refusing to use symlink as host data path for ${dir.relative}`,
        );
      }
      if (!stats.isDirectory()) {
        throw new PlanError(
          `Host data path for ${dir.relative} exists and is not a directory`,
        );
      }
    }
    for (const file of built.files) {
      if (path.basename(file.absolute) === "MEMORY.md") {
        throw new PlanError("Refusing to overwrite bot-owned MEMORY.md");
      }
      const stats = lstatIfExists(file.absolute);
      if (stats === undefined) continue;
      if (stats.isSymbolicLink()) {
        throw new PlanError(`Refusing to write through symlink for ${file.relative}`);
      }
      if (!stats.isFile()) {
        throw new PlanError(
          `Cannot write ${file.relative}: path exists and is not a regular file`,
        );
      }
    }
    const botDirForChecks = path.resolve(this.root, "bots", botName);
    for (const file of built.files) {
      if (!isOutside(botDirForChecks, file.absolute)) {
        checkNoSymlinkComponents(botDirForChecks, file.absolute, file.relative);
      }
    }
    for (const secret of built.secretFiles) {
      if (!existsSync(secret.source) || !statSync(secret.source).isFile()) {
        throw new PlanError(
          `Secret source is missing for "${secret.name}" on bot "${botName}"`,
        );
      }
      const stats = lstatIfExists(secret.target);
      if (stats === undefined) continue;
      if (stats.isSymbolicLink()) {
        throw new PlanError(`Refusing to write through symlink for ${secret.relative}`);
      }
      if (!stats.isFile()) {
        throw new PlanError(
          `Cannot write ${secret.relative}: path exists and is not a regular file`,
        );
      }
      checkNoSymlinkComponents(botDirForChecks, secret.target, secret.relative);
    }

    const botDir = path.resolve(this.root, "bots", botName);
    const composePath = path.resolve(botDir, "compose.yaml");
    const secretDir = path.resolve(botDir, "secrets");
    const undo: Array<() => void> = [];
    const trackDir = (dir: string, mode: number): void => {
      const missing: string[] = [];
      let current = dir;
      while (!existsSync(current)) {
        missing.unshift(current);
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
      }
      for (const entry of missing) {
        mkdirSync(entry, { mode });
        chmodSync(entry, mode);
        undo.push(() => {
          try {
            rmdirSync(entry);
          } catch {
            // Not empty or already gone; keep the directory.
          }
        });
      }
    };
    const writeTracked = (
      absolute: string,
      data: string | Buffer,
      mode: number,
      options: {
        display: string;
        seedOnly?: boolean;
        backupRelative?: string;
      },
    ): void => {
      const stats = lstatIfExists(absolute);
      if (stats !== undefined) {
        if (stats.isSymbolicLink()) {
          throw new PlanError(`Refusing to write through symlink for ${options.display}`);
        }
        if (!stats.isFile()) {
          throw new PlanError(
            `Cannot write ${options.display}: path exists and is not a regular file`,
          );
        }
      }
      if (options.seedOnly === true && stats !== undefined) return;
      if (stats !== undefined && options.backupRelative !== undefined) {
        context.backupFile?.(options.backupRelative, absolute);
      }
      const previous =
        stats !== undefined
          ? { data: readFileSync(absolute), mode: statSync(absolute).mode & 0o777 }
          : undefined;
      const parent = path.dirname(absolute);
      const insideBot = !isOutside(botDir, absolute);
      trackDir(parent, insideBot ? 0o700 : 0o755);
      const temp = `${absolute}.tmp-${process.pid}-${Date.now()}`;
      writeFileSync(temp, data, { mode });
      chmodSync(temp, mode);
      renameSync(temp, absolute);
      undo.push(() => {
        if (previous === undefined) {
          if (existsSync(absolute)) unlinkSync(absolute);
          return;
        }
        const restore = `${absolute}.restore-${process.pid}-${Date.now()}`;
        writeFileSync(restore, previous.data, { mode: previous.mode });
        chmodSync(restore, previous.mode);
        renameSync(restore, absolute);
      });
    };

    let composeAttempted = false;
    const secretValuesToRedact: string[] = [];
    const redactSecrets = (text: string): string => {
      let output = text;
      for (const value of secretValuesToRedact) {
        if (value.length >= 4) output = output.split(value).join("<secret>");
      }
      return output;
    };
    const scrubRoots = [
      this.root,
      botDir,
      built.imageBuild.contextDir,
      composePath,
      ...(this.secretsDir !== undefined ? [this.secretsDir] : []),
      this.templatesDir,
      ...built.hostDirs.map((dir) => dir.absolute),
      ...built.files.map((file) => file.absolute),
      ...built.secretFiles.flatMap((secret) => [secret.source, secret.target]),
    ];
    try {
      trackDir(botDir, 0o700);
      chmodSync(botDir, 0o700);
      for (const dir of built.hostDirs) {
        trackDir(dir.absolute, dir.mode);
      }
      for (const file of built.files) {
        writeTracked(file.absolute, file.content, file.mode, {
          display: file.relative,
          ...(file.seedOnly === true ? { seedOnly: true } : {}),
          ...(file.backupRelative !== undefined
            ? { backupRelative: file.backupRelative }
            : {}),
        });
      }
      if (built.secretFiles.length > 0) {
        trackDir(secretDir, 0o700);
        chmodSync(secretDir, 0o700);
        for (const secret of built.secretFiles) {
          const data = readFileSync(secret.source);
          const textValue = data.toString("utf8").trim();
          if (textValue.length > 0) secretValuesToRedact.push(textValue);
          writeTracked(secret.target, data, secret.mode, { display: secret.relative });
        }
      }

      const runStep = async (
        step: string,
        relative: string,
        args: string[],
      ): Promise<void> => {
        const result = await this.runner.run("docker", args);
        if (result.exitCode !== 0) {
          const detail = firstLine(result.stderr || result.stdout) || `exit ${result.exitCode}`;
          throw new PlanError(
            `Orca provisioning failed at ${step} (${relative}): ${redactSecrets(scrubHostPaths(detail, scrubRoots))}`,
          );
        }
      };
      const image = built.imageBuild;
      if (image.baseToolsTag !== undefined) {
        await runStep("base image build", "image/base.Dockerfile", [
          "build",
          "-f",
          path.resolve(image.contextDir, "base.Dockerfile"),
          "--build-arg",
          `BASE_IMAGE=${image.baseRef}`,
          ...(image.tools.length > 0
            ? ["--build-arg", `TOOL_PROFILES=${image.tools.join(",")}`]
            : []),
          "-t",
          image.baseToolsTag,
          image.contextDir,
        ]);
      }
      await runStep("per-bot image build", "image/Dockerfile", [
        "build",
        "-f",
        path.resolve(image.contextDir, "Dockerfile"),
        "--build-arg",
        `BASE_IMAGE=${image.finalBaseRef}`,
        "-t",
        image.imageTag,
        image.contextDir,
      ]);
      composeAttempted = true;
      await runStep("container start", "compose.yaml", [
        "compose",
        "-f",
        composePath,
        "up",
        "-d",
        "--remove-orphans",
        "--force-recreate",
      ]);
    } catch (error) {
      for (const step of [...undo].reverse()) {
        try {
          step();
        } catch {
          // Best-effort rollback; surface the original failure below.
        }
      }
      if (composeAttempted) {
        try {
          if (context.liveBot !== undefined) {
            await this.runner.run("docker", [
              "compose",
              "-f",
              composePath,
              "up",
              "-d",
              "--remove-orphans",
            ]);
          } else {
            await this.runner.run("docker", ["rm", "-f", containerName]);
          }
        } catch {
          // Best-effort cleanup; the original failure is more actionable.
        }
      }
      const message = error instanceof PlanError ? error.message : errorMessage(error);
      throw new PlanError(redactSecrets(scrubHostPaths(message, scrubRoots)));
    }
    return built.summary;
  }

  async apply(desired: Fold, actions: PlanAction[]): Promise<ApplyResult> {
    if (!desired.ok) {
      throw new PlanError("Cannot apply an invalid fold; run 'charterfold validate' first");
    }
    const actionable = actions.filter((action) => action.kind !== "no-op");
    if (actionable.length === 0) return { applied: 0, backups: [], changedBots: [] };
    const snapshot = await this.inspect();
    this.validateModelCatalog(desired, snapshot);
    const policies = new Map(resolveModelPolicies(desired).map((policy) => [policy.bot, policy]));
    const liveBots = new Map(snapshot.bots.map((bot) => [bot.name, bot]));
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
    const ownerActions: OwnerAction[] = [];
    let applied = 0;

    for (const botName of [...byBot.keys()].sort(compareText)) {
      const botActions = byBot.get(botName) as PlanAction[];
      const liveBot = liveBots.get(botName);
      const desiredBot = desiredBots.get(botName);

      const ownerFromAction = (action: Extract<PlanAction, { kind: "owner-action" }>): void => {
        if (ownerActions.some((entry) => entry.bot === action.bot && entry.action === action.action)) {
          return;
        }
        ownerActions.push({
          bot: action.bot,
          action: action.action,
          status: "pending",
          message: action.message,
        });
      };

      if (liveBot === undefined || liveBot.container === undefined) {
        for (const action of botActions) {
          if (action.kind === "owner-action") ownerFromAction(action);
          else if (action.kind === "create-bot") {
            if (desiredBot !== undefined) {
              applied++;
              changedBots.add(botName);
            }
            if (!ownerActions.some((entry) => entry.bot === botName && entry.action === "create-bot")) {
              ownerActions.push({
                bot: botName,
                action: "create-bot",
                status: "pending",
                message: `Bot card for "${botName}" must be accepted or created in the Orca UI after pairing`,
              });
            }
          } else if (action.kind === "update-container" && desiredBot !== undefined) {
            const summary = await this.applyOrcaProvisioning(desired, desiredBot, action, {});
            const nextState: OrcaLocalState = {
              version: 1,
              name: botName,
              adapter: desiredBot.spec.runtime.adapter,
              modelPolicy: desiredBot.spec.modelPolicy,
              runtimeSpec: summary,
              runtimeSpecSha256: summary.composeSha256,
            };
            if (desiredBot.spec.runtime.placement !== undefined) {
              nextState.placement = desiredBot.spec.runtime.placement;
            }
            if (desired.sharedModelPolicy !== undefined) {
              nextState.sharedModel = desired.sharedModelPolicy.model;
            }
            atomicWrite(
              path.join(this.root, "bots", botName, "state.json"),
              `${JSON.stringify(nextState, null, 2)}\n`,
              0o600,
            );
            applied++;
            changedBots.add(botName);
          } else if (action.kind === "remove-bot") {
            // No live container to delete; clean up any local state and count it.
            const localDir = path.join(this.root, "bots", botName);
            if (existsSync(localDir)) rmSync(localDir, { recursive: true, force: true });
            applied++;
            changedBots.add(botName);
          }
        }
        continue;
      }
      if (desiredBot === undefined) {
        if (botActions.some((action) => action.kind === "remove-bot")) {
          const removal = await this.removeOrcaBotRuntime(botName, liveBot);
          if (removal.removed) {
            applied++;
            changedBots.add(botName);
          }
        }
        continue;
      }
      const containerName = liveBot.container.name;
      const user = liveBot.container.user ?? this.runtimeUser;
      const agentConfigPath = liveBot.container.agentConfigPath ?? DEFAULT_AGENT_CONFIG_PATH;
      const botHome = liveBot.container.promptRoot ?? path.posix.join(
        (liveBot.container.mounts ?? []).find(
          (mount) => mount.target === DEFAULT_ORCA_HOME || mount.target.endsWith("/.orca"),
        )?.target ?? DEFAULT_ORCA_HOME,
        "bots",
        liveBot.alias ?? botName,
      );
      let state = this.readLocalState(botName);
      let stateChanged = false;
      let backupDirAbs: string | undefined;
      const backupRelDir = path.posix.join("backups", botName, stamp);
      let mutationSeen = false;
      const ensureBackupDir = (): string => {
        if (backupDirAbs === undefined) {
          let candidate = path.join(this.root, backupRelDir);
          let suffix = 2;
          while (existsSync(candidate)) {
            candidate = path.join(this.root, `${backupRelDir}-${suffix}`);
            suffix++;
          }
          mkdirSync(candidate, { recursive: true, mode: 0o700 });
          chmodSync(candidate, 0o700);
          backupDirAbs = candidate;
          backups.push(path.relative(this.root, candidate).split(path.sep).join("/"));
        }
        return backupDirAbs;
      };
      const backupText = (relative: string, text: string): void => {
        const dir = ensureBackupDir();
        const target = path.join(dir, relative);
        mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        chmodSync(path.dirname(target), 0o700);
        writeFileSync(target, text, { mode: 0o600 });
        chmodSync(target, 0o600);
      };
      const backupLocalFile = (relative: string, absolute: string): void => {
        if (!existsSync(absolute) || !statSync(absolute).isFile()) return;
        const dir = ensureBackupDir();
        const target = path.join(dir, relative);
        mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        chmodSync(path.dirname(target), 0o700);
        writeFileSync(target, readFileSync(absolute), { mode: 0o600 });
        chmodSync(target, 0o600);
      };
      const backupRelative = async (remotePath: string, relative: string): Promise<string | null> => {
        const cat = await this.runner.run("docker", [
          "exec",
          "-u",
          user,
          containerName,
          "cat",
          remotePath,
        ]);
        if (cat.exitCode !== 0) return null;
        backupText(relative, cat.stdout);
        return cat.stdout;
      };
      const writeContainerFile = async (
        remotePath: string,
        content: string,
        relative: string,
      ): Promise<void> => {
        if (path.posix.basename(remotePath) === "MEMORY.md") {
          throw new PlanError("Refusing to overwrite bot-owned MEMORY.md");
        }
        await backupRelative(remotePath, relative);
        const result = await this.runner.run(
          "docker",
          ["exec", "-i", "-u", user, containerName, "tee", remotePath],
          { stdin: content },
        );
        if (result.exitCode !== 0) {
          throw new PlanError(
            `Cannot write ${remotePath} in container "${containerName}": ${firstLine(result.stderr || result.stdout)}`,
          );
        }
      };
      const readAutomations = async (): Promise<AutomationRecord[]> => {
        const raw = await this.execOrcaJson(
          containerName,
          user,
          ["automations", "list", "--json"],
          "list Orca automations",
        );
        const result = isRecord(raw.result) ? raw.result : {};
        const list = Array.isArray(result.automations) ? result.automations : [];
        return list.map((entry, index) => {
          if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.name !== "string") {
            throw new PlanError(`Invalid automation entry at index ${index}`);
          }
          return {
            id: entry.id,
            name: entry.name,
            ownerOverride: entry.ownerOverride === true,
            raw: entry,
          };
        });
      };
      const findAutomation = async (
        jobName: string,
        expectedId?: string,
      ): Promise<AutomationRecord | null> => {
        const list = await readAutomations();
        const matches = list.filter((entry) => entry.name === jobName);
        if (matches.length > 1) {
          throw new PlanError(`Ambiguous automations named "${jobName}" on bot "${botName}"`);
        }
        const live = matches[0];
        if (live === undefined) return null;
        if (live.ownerOverride) {
          throw new PlanError(
            `Automation "${jobName}" on bot "${botName}" is owner-overridden; refusing to edit`,
          );
        }
        if (expectedId !== undefined && live.id !== expectedId) {
          throw new PlanError(
            `Automation ID churn for "${jobName}" on bot "${botName}" (expected ${expectedId}, found ${live.id}); re-run plan`,
          );
        }
        return live;
      };
      const alias = liveBot.alias ?? desiredBot.spec.runtime.botName ?? botName;
      const jobPolicies = new Map(
        resolveJobModelPolicies(desired)
          .filter((policy) => policy.bot === botName)
          .map((policy) => [policy.job, policy]),
      );
      const effectiveJobModel = (jobName: string): string =>
        jobPolicies.get(jobName)?.model ?? policies.get(botName)?.model ?? "";
      const effectiveJobEffort = (jobName: string): string | null =>
        jobPolicies.get(jobName)?.effort ?? null;
      const runCli = async (
        args: string[],
        description: string,
      ): Promise<Record<string, unknown> | null> => {
        const result = await this.runner.run(
          "docker",
          ["exec", "-u", user, containerName, this.orcaBin, ...args],
        );
        if (result.exitCode !== 0) {
          throw new PlanError(
            `Cannot ${description} in container "${containerName}": ${firstLine(result.stderr || result.stdout)}`,
          );
        }
        const trimmed = result.stdout.trim();
        if (trimmed.length === 0) return null;
        const parsed = parseJson(result.stdout);
        if (isRecord(parsed) && parsed.ok === false) {
          throw new PlanError(
            `Cannot ${description} in container "${containerName}": ${firstLine(result.stdout)}`,
          );
        }
        return isRecord(parsed) ? parsed : null;
      };
      const precheckArgs = (job: BotJobSpec): string[] => {
        if (job.precheck === undefined) return ["--precheck", ""];
        if ((job.precheck.args ?? []).length > 0) {
          throw new PlanError(
            `Orca CLI --precheck accepts a single command string; precheck args for job "${job.name}" are unsupported`,
          );
        }
        const args = ["--precheck", job.precheck.command];
        if (job.precheck.timeoutSeconds !== undefined) {
          args.push("--precheck-timeout", String(job.precheck.timeoutSeconds));
        }
        return args;
      };
      const updateAutomationArgs = (
        automationId: string,
        job: BotJobSpec,
        changes: string[],
      ): string[] => {
        const args = ["automations", "edit", automationId];
        const changed = new Set(changes);
        if (changed.has("schedule")) args.push("--trigger", job.schedule);
        if (changed.has("timezone") && job.timezone !== undefined) {
          args.push("--timezone", job.timezone);
        }
        if (changed.has("runsIn")) {
          args.push("--runs-in", runsInFlag(job.runsIn ?? "new"));
        }
        if (changed.has("agent") && job.agent !== undefined) {
          args.push("--agent", job.agent);
        }
        if (changed.has("model") || changed.has("effort")) {
          if (changed.has("model")) args.push("--model", effectiveJobModel(job.name));
          if (changed.has("effort")) {
            const effort = effectiveJobEffort(job.name);
            if (effort !== null) args.push("--effort", effort);
          }
        }
        if (changed.has("enabled")) args.push(job.enabled === false ? "--disabled" : "--enabled");
        if (changed.has("precheck")) args.push(...precheckArgs(job));
        args.push("--json");
        return args;
      };
      const createAutomationArgs = (job: BotJobSpec, promptContent: string): string[] => {
        const args = [
          "automations",
          "create",
          "--bot",
          alias,
          "--name",
          job.name,
          "--trigger",
          job.schedule,
          "--prompt",
          promptContent,
        ];
        if (job.timezone !== undefined) args.push("--timezone", job.timezone);
        if (job.agent !== undefined) args.push("--agent", job.agent);
        args.push("--model", effectiveJobModel(job.name));
        const effort = effectiveJobEffort(job.name);
        if (effort !== null) args.push("--effort", effort);
        args.push("--runs-in", runsInFlag(job.runsIn ?? "new"));
        args.push(...precheckArgs(job));
        args.push(job.enabled === false ? "--disabled" : "--enabled");
        args.push("--json");
        return args;
      };

      for (const action of botActions) {
        if (action.kind !== "owner-action" && action.kind !== "create-bot") mutationSeen = true;
        switch (action.kind) {
          case "owner-action":
            ownerFromAction(action);
            break;
          case "create-bot":
            if (!ownerActions.some((entry) => entry.bot === botName && entry.action === "create-bot")) {
              ownerActions.push({
                bot: botName,
                action: "create-bot",
                status: "pending",
                message: `Bot identity/container for "${botName}" must be created in the Orca UI`,
              });
            }
            break;
          case "update-bot": {
            const next: OrcaLocalState = {
              version: 1,
              name: botName,
              adapter: desiredBot.spec.runtime.adapter,
              modelPolicy: desiredBot.spec.modelPolicy,
            };
            if (desiredBot.spec.runtime.placement !== undefined) {
              next.placement = desiredBot.spec.runtime.placement;
            }
            if (state?.mcp !== undefined) next.mcp = state.mcp;
            state = next;
            stateChanged = true;
            applied++;
            break;
          }
          case "update-mcp": {
            const next: OrcaLocalState = state ?? {
              version: 1,
              name: botName,
              adapter: desiredBot.spec.runtime.adapter,
              modelPolicy: desiredBot.spec.modelPolicy,
            };
            next.mcp = mcpRuntimeConfigForBot(desired, botName);
            state = next;
            stateChanged = true;
            applied++;
            break;
          }
          case "update-skills": {
            const skillSources = new Map(
              (desired.skills ?? []).map((skill) => [skill.name, skill]),
            );
            for (const skill of action.skills) {
              const source = skillSources.get(skill.name);
              if (source?.resolvedPath === undefined) {
                throw new PlanError(`Skill "${skill.name}" has no resolved directory`);
              }
              const skillsParent = "/home/node/.agents/skills";
              const target = `${skillsParent}/${skill.name}`;
              const mkdir = await this.runner.run("docker", [
                "exec",
                "-u",
                user,
                containerName,
                "mkdir",
                "-p",
                skillsParent,
              ]);
              if (mkdir.exitCode !== 0) {
                throw new PlanError(
                  `Cannot create skills directory in container "${containerName}": ${firstLine(mkdir.stderr || mkdir.stdout)}`,
                );
              }
              await this.runner.run("docker", [
                "exec",
                "-u",
                user,
                containerName,
                "chmod",
                "-R",
                "u+w",
                target,
              ]);
              await this.runner.run("docker", [
                "exec",
                "-u",
                user,
                containerName,
                "rm",
                "-rf",
                target,
              ]);
              const copied = await this.runner.run("docker", [
                "cp",
                source.resolvedPath,
                `${containerName}:${target}`,
              ]);
              if (copied.exitCode !== 0) {
                throw new PlanError(
                  `Cannot copy skill "${skill.name}" into container "${containerName}": ${firstLine(copied.stderr || copied.stdout)}`,
                );
              }
              if (skill.access === "read-only") {
                await this.runner.run("docker", [
                  "exec",
                  "-u",
                  user,
                  containerName,
                  "chmod",
                  "-R",
                  "a-w",
                  target,
                ]);
              }
            }
            const next: OrcaLocalState = state ?? {
              version: 1,
              name: botName,
              adapter: desiredBot.spec.runtime.adapter,
              modelPolicy: desiredBot.spec.modelPolicy,
            };
            next.skills = action.skills;
            state = next;
            stateChanged = true;
            applied++;
            break;
          }
          case "write-charter": {
            const promptPath = desiredBot.prompts.charter.path;
            if (promptPath === null) throw new PlanError(`Charter prompt for "${botName}" is unresolved`);
            const content = readFileSync(promptPath, "utf8");
            if (hashPrompt(content) !== action.sha256) {
              throw new PlanError(`Stale plan for bot "${botName}" charter prompt; re-run plan`);
            }
            const remotePath = path.posix.join(botHome, "SOUL.md");
            const relative = path.posix.join("files", desiredBot.prompts.charter.declared);
            await writeContainerFile(remotePath, content, relative);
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
            const live = await findAutomation(action.job, action.automationId);
            if (live === null) {
              if (action.mode === "create") {
                // create-job sends the inline prompt in the create invocation.
                break;
              }
              throw new PlanError(
                `Automation "${action.job}" is missing on bot "${botName}"; re-run plan`,
              );
            }
            const oldPrompt = typeof live.raw.prompt === "string" ? live.raw.prompt : "";
            backupText(
              path.posix.join("automations", `${safeSlug(action.job)}.md`),
              oldPrompt,
            );
            await runCli(
              ["automations", "edit", live.id, "--prompt", content, "--json"],
              `update automation "${action.job}" prompt`,
            );
            applied++;
            break;
          }
          case "update-agent-config": {
            const resolved = resolveAgentConfigForBot(desired, botName);
            if (resolved.sha256 !== action.sha256 || resolved.profile !== action.profile) {
              throw new PlanError(`Stale plan for bot "${botName}" agent config; re-run plan`);
            }
            const mount = this.mountFor(liveBot.container.mounts ?? [], agentConfigPath);
            if (mount === undefined || mount.source.length === 0) {
              throw new PlanError(
                `Agent config "${agentConfigPath}" on "${containerName}" is not backed by a host bind mount; refusing to overwrite`,
              );
            }
            let existingText: string;
            try {
              existingText = readFileSync(mount.source, "utf8");
            } catch (error) {
              throw new PlanError(
                `Cannot read host agent config for "${botName}": ${firstLine(errorMessage(error))}`,
              );
            }
            const desiredMcp = mcpRuntimeConfigForBot(desired, botName);
            const nextText = mergeOpencodeConfig(existingText, {
              model: resolved.model,
              mcp: desiredMcp,
            });
            const dir = ensureBackupDir();
            writeFileInPlace(mount.source, nextText, {
              backupPath: path.join(dir, "agent-config.json"),
            });
            applied++;
            break;
          }
          case "create-job": {
            const job = desiredBot.spec.prompts.jobs.find((entry) => entry.name === action.job);
            const prompt = desiredBot.prompts.jobs.find((entry) => entry.name === action.job);
            if (job === undefined || prompt === undefined || prompt.prompt.path === null) {
              throw new PlanError(`Job "${action.job}" is not declared on bot "${botName}"`);
            }
            const existing = await findAutomation(action.job);
            if (existing !== null) {
              throw new PlanError(
                `Automation "${action.job}" already exists on bot "${botName}"; re-run plan`,
              );
            }
            const content = readFileSync(prompt.prompt.path, "utf8");
            await runCli(
              createAutomationArgs(job, content),
              `create automation "${action.job}"`,
            );
            applied++;
            break;
          }
          case "update-job": {
            const job = desiredBot.spec.prompts.jobs.find((entry) => entry.name === action.job);
            if (job === undefined) {
              throw new PlanError(`Job "${action.job}" is not declared on bot "${botName}"`);
            }
            const live = await findAutomation(action.job, action.automationId);
            if (live === null) {
              throw new PlanError(
                `Automation "${action.job}" is missing on bot "${botName}"; re-run plan`,
              );
            }
            await runCli(
              updateAutomationArgs(live.id, job, action.changes),
              `update automation "${action.job}"`,
            );
            applied++;
            break;
          }
          case "remove-job": {
            const live = await findAutomation(action.job, action.automationId);
            if (live === null) break;
            await runCli(
              ["automations", "remove", live.id, "--json"],
              `remove automation "${action.job}"`,
            );
            applied++;
            break;
          }
          case "write-secret":
          case "remove-secret":
            // Secret values stay deployment-managed; never touched by Orca adapter.
            break;
          case "update-container": {
            const summary = await this.applyOrcaProvisioning(desired, desiredBot, action, {
              liveBot,
              backupFile: backupLocalFile,
            });
            const next: OrcaLocalState = state ?? {
              version: 1,
              name: botName,
              adapter: desiredBot.spec.runtime.adapter,
              modelPolicy: desiredBot.spec.modelPolicy,
            };
            next.adapter = desiredBot.spec.runtime.adapter;
            next.modelPolicy = desiredBot.spec.modelPolicy;
            if (desiredBot.spec.runtime.placement === undefined) delete next.placement;
            else next.placement = desiredBot.spec.runtime.placement;
            next.runtimeSpec = summary;
            next.runtimeSpecSha256 = summary.composeSha256;
            state = next;
            stateChanged = true;
            applied++;
            break;
          }
          case "remove-bot":
            // Handled before the per-action loop (removes the dedicated container).
            break;
          case "no-op":
            break;
        }
      }

      if (stateChanged && state !== undefined) {
        if (desired.sharedModelPolicy !== undefined) {
          state.sharedModel = desired.sharedModelPolicy.model;
        } else {
          delete state.sharedModel;
        }
        const stateFile = path.join(this.root, "bots", botName, "state.json");
        if (existsSync(stateFile) && mutationSeen) {
          const dir = ensureBackupDir();
          const target = path.join(dir, "state.json");
          mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
          writeFileSync(target, readFileSync(stateFile), { mode: 0o600 });
          chmodSync(target, 0o600);
        }
        atomicWrite(stateFile, `${JSON.stringify(state, null, 2)}\n`, 0o600);
      }
      if (mutationSeen) changedBots.add(botName);
    }

    const sortedChanged = [...changedBots].sort(compareText);
    if (applied > 0 || backups.length > 0) {
      this.appendHistory({
        timestamp,
        actor: this.actor,
        action: "apply",
        changedBots: sortedChanged,
        actions: actionable,
        backups,
      });
    }
    const result: ApplyResult = { applied, backups, changedBots: sortedChanged };
    if (ownerActions.length > 0) {
      result.ownerActions = ownerActions.sort((a, b) => compareText(a.bot, b.bot) || compareText(a.action, b.action));
    }
    return result;
  }

  async verify(desired: Fold): Promise<DriftFinding[]> {
    const snapshot = await this.inspect();
    const actions = this.plan(desired, snapshot);
    const findings = driftFindings(actions);
    const liveBots = new Map(snapshot.bots.map((bot) => [bot.name, bot]));
    for (const bot of desired.bots) {
      if (bot.spec.runtime.adapter !== this.id) continue;
      const live = liveBots.get(bot.name);
      if (live === undefined) continue;
      if (live.container?.isolation === "multi-bot") {
        findings.push({
          bot: bot.name,
          code: "drift.isolation",
          message: `Container "${live.container.name}" hosts multiple bots (${live.container.bots.join(", ")})`,
        });
      }
      if (live.container?.running === false) {
        findings.push({
          bot: bot.name,
          code: "drift.container-not-running",
          message: `Container "${live.container.name}" is not running`,
        });
      }
      if (
        bot.spec.runtime.botName !== undefined &&
        live.alias !== undefined &&
        live.alias !== bot.spec.runtime.botName
      ) {
        findings.push({
          bot: bot.name,
          code: "drift.bot-alias",
          message: `Runtime bot alias "${live.alias}" differs from declared runtime.botName "${bot.spec.runtime.botName}"`,
        });
      }
      const catalog = snapshot.modelCatalog;
      const catalogInfo = snapshot.modelCatalogInfo;
      if (catalog !== undefined) {
        const policy = resolveModelPolicies(desired).find((entry) => entry.bot === bot.name);
        if (policy?.model != null && !catalog.includes(policy.model)) {
          findings.push({
            bot: bot.name,
            code: "drift.model-not-in-catalog",
            message: `Model "${policy.model}" is not in the container model catalog`,
          });
        }
        if (
          policy?.model != null &&
          policy.effort != null &&
          !effortSupportedByModel(catalogInfo, policy.model, policy.effort)
        ) {
          findings.push({
            bot: bot.name,
            code: "drift.effort-not-supported",
            message: `Effort "${policy.effort}" is not supported by model "${policy.model}"`,
          });
        }
        for (const jobPolicy of resolveJobModelPolicies(desired).filter(
          (entry) => entry.bot === bot.name,
        )) {
          if (jobPolicy.model != null && !catalog.includes(jobPolicy.model)) {
            findings.push({
              bot: bot.name,
              code: "drift.model-not-in-catalog",
              message: `Model "${jobPolicy.model}" for job "${jobPolicy.job}" is not in the container model catalog`,
            });
          }
          if (
            jobPolicy.model != null &&
            jobPolicy.effort != null &&
            !effortSupportedByModel(catalogInfo, jobPolicy.model, jobPolicy.effort)
          ) {
            findings.push({
              bot: bot.name,
              code: "drift.effort-not-supported",
              message: `Effort "${jobPolicy.effort}" for job "${jobPolicy.job}" is not supported by model "${jobPolicy.model}"`,
            });
          }
        }
      }
      for (const liveJob of live.prompts.jobs) {
        if (!liveJob.ownerOverride) continue;
        if (bot.spec.prompts.jobs.some((job) => job.name === liveJob.name)) {
          findings.push({
            bot: bot.name,
            code: "drift.owner-overridden",
            message: `Automation "${liveJob.name}" is owner-overridden; Charterfold will not edit it`,
          });
        }
      }
    }
    return findings;
  }

  async restartInfo(botName: string): Promise<RestartInfo> {
    let snapshot: RuntimeSnapshot;
    try {
      snapshot = await this.inspect();
    } catch (error) {
      return {
        bot: botName,
        adapter: this.id,
        supported: false,
        reason: `Cannot inspect containers: ${firstLine(errorMessage(error))}`,
      };
    }
    const live = snapshot.bots.find((bot) => bot.name === botName);
    if (live?.container === undefined) {
      return {
        bot: botName,
        adapter: this.id,
        supported: false,
        reason: "Container is not running or could not be found; start it on the host first.",
      };
    }
    if (!live.container.running) {
      return {
        bot: botName,
        adapter: this.id,
        supported: false,
        container: live.container.name,
        running: false,
        reason: "Container is not running; start it on the host first.",
      };
    }
    return {
      bot: botName,
      adapter: this.id,
      supported: true,
      container: live.container.name,
      running: true,
    };
  }

  async restartBot(botName: string): Promise<RestartResult> {
    const info = await this.restartInfo(botName);
    if (!info.supported || info.container === undefined) {
      throw new PlanError(info.reason ?? `Restart is unavailable for bot "${botName}"`);
    }
    const result = await this.runner.run("docker", ["restart", info.container]);
    if (result.exitCode !== 0) {
      throw new PlanError(
        `Cannot restart container "${info.container}": ${firstLine(result.stderr || result.stdout)}`,
      );
    }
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

  private async removeOrcaBotRuntime(
    botName: string,
    liveBot: RuntimeBot,
  ): Promise<{ removed: boolean; container?: string }> {
    const container = liveBot.container;
    if (container === undefined) {
      const localDir = path.join(this.root, "bots", botName);
      if (existsSync(localDir)) rmSync(localDir, { recursive: true, force: true });
      return { removed: false };
    }
    const sharedWith = container.bots.filter((name) => name !== botName);
    if (container.isolation === "multi-bot" || sharedWith.length > 0) {
      throw new PlanError(
        `Container "${container.name}" is shared with other bots (${sharedWith.join(", ") || "multiple bots"}); refusing to remove it. Remove the other bots first.`,
      );
    }
    const result = await this.runner.run("docker", ["rm", "-f", container.name]);
    if (result.exitCode !== 0) {
      throw new PlanError(
        `Cannot remove container "${container.name}": ${firstLine(result.stderr || result.stdout)}`,
      );
    }
    const localDir = path.join(this.root, "bots", botName);
    if (existsSync(localDir)) rmSync(localDir, { recursive: true, force: true });
    return { removed: true, container: container.name };
  }

  async runtimeRemovalInfo(botName: string): Promise<BotRuntimeRemovalInfo> {
    let snapshot: RuntimeSnapshot;
    try {
      snapshot = await this.inspect();
    } catch (error) {
      return {
        bot: botName,
        adapter: this.id,
        exists: false,
        reason: `Cannot inspect containers: ${firstLine(errorMessage(error))}`,
      };
    }
    const live = snapshot.bots.find((bot) => bot.name === botName);
    if (live?.container === undefined) {
      return { bot: botName, adapter: this.id, exists: false };
    }
    const sharedWith = live.container.bots.filter((name) => name !== botName);
    const info: BotRuntimeRemovalInfo = {
      bot: botName,
      adapter: this.id,
      exists: true,
      container: live.container.name,
      running: live.container.running,
    };
    if (sharedWith.length > 0) {
      info.sharedWith = sharedWith;
      info.reason = `Container "${live.container.name}" is shared with other bots (${sharedWith.join(", ")}); refusing to remove it. Remove the other bots first.`;
    }
    return info;
  }

  async removeBotRuntime(botName: string): Promise<BotRuntimeRemovalResult> {
    const snapshot = await this.inspect();
    const live = snapshot.bots.find((bot) => bot.name === botName);
    if (live === undefined) {
      return { bot: botName, adapter: this.id, removed: false };
    }
    const removal = await this.removeOrcaBotRuntime(botName, live);
    return {
      bot: botName,
      adapter: this.id,
      ...removal,
    };
  }

  async readPrompt(bot: string, declared: string, lookup?: PromptLookup): Promise<string | null> {
    let location = this.botLocations.get(bot);
    if (location === undefined) {
      await this.inspect();
      location = this.botLocations.get(bot);
      if (location === undefined) return null;
    }
    if (lookup?.target === "charter") {
      return this.readContainerFile(
        location.container,
        location.user,
        path.posix.join(location.promptRoot, "SOUL.md"),
      );
    }
    if (lookup?.target === "job" && lookup.job !== undefined) {
      const raw = await this.execOrcaJson(
        location.container,
        location.user,
        ["automations", "list", "--json"],
        "list Orca automations",
      );
      const result = isRecord(raw.result) ? raw.result : {};
      const list = Array.isArray(result.automations) ? result.automations.filter(isRecord) : [];
      const automation = list.find((entry) => entry.name === lookup.job);
      if (automation === undefined) return null;
      return typeof automation.prompt === "string" ? automation.prompt : null;
    }
    return this.readContainerFile(
      location.container,
      location.user,
      path.posix.join(location.promptRoot, declared),
    );
  }

  async signals(): Promise<WatchSignals> {
    const fixture = sanitizeSignalsFile(path.join(this.root, "signals.json"), this.id);
    let snapshot: RuntimeSnapshot;
    try {
      snapshot = await this.inspect();
    } catch (error) {
      const message = firstLine(errorMessage(error));
      const errors = [
        ...(fixture.errors ?? []),
        { code: "orca-signals-inspect", message },
      ];
      const result: WatchSignals = { adapter: this.id, bots: fixture.bots, errors };
      if (fixture.modelCatalogInfo !== undefined) result.modelCatalogInfo = fixture.modelCatalogInfo;
      else if (this.lastCatalogInfo !== undefined) result.modelCatalogInfo = this.lastCatalogInfo;
      return result;
    }
    const catalog = snapshot.modelCatalog;
    const liveBots: WatchBotSignals[] = snapshot.bots.map((bot) => {
      const signal: WatchBotSignals = {
        name: bot.name,
        alive: bot.container?.running === true,
      };
      if (bot.agentConfig !== undefined) {
        signal.agentConfigModel = bot.agentConfig.model ?? null;
        if (bot.agentConfig.model !== undefined && bot.agentConfig.model !== null) {
          signal.model = bot.agentConfig.model;
        }
      }
      if (bot.container !== undefined) {
        const container: WatchContainerSignal = {
          name: bot.container.name,
          running: bot.container.running,
          bots: [...bot.container.bots],
          isolation: bot.container.isolation,
        };
        if (bot.container.mounts !== undefined) {
          container.mounts = bot.container.mounts.map((mount) => ({
            source: mount.source,
            target: mount.target,
            readOnly: mount.readOnly,
          }));
        }
        signal.container = container;
      }
      signal.automations = bot.prompts.jobs.map((job) => ({
        name: job.name,
        ...(job.automationId !== undefined ? { id: job.automationId } : {}),
        ...(job.enabled !== undefined ? { enabled: job.enabled } : {}),
        ...(job.ownerOverride === true ? { ownerOverride: true } : {}),
      }));
      if (catalog !== undefined) signal.modelCatalog = [...catalog];
      if (bot.owner !== undefined) {
        signal.owner = { homeChat: bot.owner.homeChat, avatar: bot.owner.avatar };
      }
      return signal;
    });
    const merged = new Map(liveBots.map((bot) => [bot.name, bot]));
    for (const override of fixture.bots) {
      const existing = merged.get(override.name);
      merged.set(override.name, existing === undefined ? override : { ...existing, ...override });
    }
    const result: WatchSignals = {
      adapter: this.id,
      bots: [...merged.values()].sort((a, b) => compareText(a.name, b.name)),
    };
    if (fixture.modelCatalogInfo !== undefined) result.modelCatalogInfo = fixture.modelCatalogInfo;
    else if (snapshot.modelCatalogInfo !== undefined) result.modelCatalogInfo = snapshot.modelCatalogInfo;
    else if (this.lastCatalogInfo !== undefined) result.modelCatalogInfo = this.lastCatalogInfo;
    const errors = [...(fixture.errors ?? [])];
    if (
      result.bots.length === 0 &&
      snapshot.modelCatalogInfo?.error !== undefined &&
      snapshot.modelCatalogInfo.error !== null
    ) {
      errors.push({
        code: "orca-signals-unavailable",
        message: firstLine(snapshot.modelCatalogInfo.error),
      });
    }
    if (errors.length > 0) result.errors = errors;
    return result;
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

  private validateModelCatalog(desired: Fold, snapshot: RuntimeSnapshot): void {
    const catalog = snapshot.modelCatalog;
    if (catalog === undefined) return;
    const catalogInfo = snapshot.modelCatalogInfo;
    const validateEffort = (label: string, model: string, effort: string): void => {
      if (effortSupportedByModel(catalogInfo, model, effort)) return;
      const entry = catalogInfo?.models.find((candidate) => candidate.id === model);
      const supported = entry?.efforts.map((candidate) => candidate.value).join(", ") ?? "";
      throw new PlanError(
        `Effort "${effort}" for ${label} is not supported by model "${model}"${supported.length > 0 ? ` (supported: ${supported})` : ""}`,
      );
    };
    for (const bot of desired.bots) {
      if (bot.spec.runtime.adapter !== this.id) continue;
      const policy = resolveModelPolicies(desired).find((entry) => entry.bot === bot.name);
      if (policy?.model != null && !catalog.includes(policy.model)) {
        throw new PlanError(
          `Model "${policy.model}" for bot "${bot.name}" is not in the container model catalog`,
        );
      }
      if (policy?.model != null && policy.effort != null) {
        validateEffort(`bot "${bot.name}"`, policy.model, policy.effort);
      }
      for (const jobPolicy of resolveJobModelPolicies(desired).filter(
        (entry) => entry.bot === bot.name,
      )) {
        if (jobPolicy.model != null && !catalog.includes(jobPolicy.model)) {
          throw new PlanError(
            `Model "${jobPolicy.model}" for bot "${bot.name}" job "${jobPolicy.job}" is not in the container model catalog`,
          );
        }
        if (
          jobPolicy.model != null &&
          jobPolicy.effort != null &&
          (jobPolicy.effortSource === "job-exception" ||
            jobPolicy.model !== policy?.model ||
            jobPolicy.effort !== policy?.effort)
        ) {
          validateEffort(
            `bot "${bot.name}" job "${jobPolicy.job}"`,
            jobPolicy.model,
            jobPolicy.effort,
          );
        }
      }
    }
  }

  private parseContainers(stdout: string): ContainerEntry[] {
    const entries: ContainerEntry[] = [];
    for (const line of stdout.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      const parsed = parseJson(trimmed);
      if (!isRecord(parsed)) continue;
      const rawNames = typeof parsed.Names === "string" ? parsed.Names : "";
      const name = rawNames.split(",")[0]?.trim().replace(/^\//, "") ?? "";
      if (name.length === 0) continue;
      const labels = parseLabels(parsed.Labels);
      const bots = botsFromLabels(labels);
      entries.push({ name, bots, labels });
    }
    return entries.sort((a, b) => compareText(a.name, b.name));
  }

  private readLocalState(botName: string): OrcaLocalState | undefined {
    const file = path.join(this.root, "bots", botName, "state.json");
    if (!existsSync(file)) return undefined;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (!isRecord(raw) || raw.version !== 1 || raw.name !== botName) return undefined;
      return raw as unknown as OrcaLocalState;
    } catch {
      return undefined;
    }
  }

  private appendHistory(entry: HistoryEntry): void {
    const file = path.join(this.root, "history.jsonl");
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
  }
}
