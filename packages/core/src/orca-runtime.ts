import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import { resolveAgentConfigForBot } from "./agent-config.ts";
import type { CommandRunner } from "./docker.ts";
import { hashPrompt, hashSecret, PlanError } from "./plan.ts";
import { secretScopeFor } from "./secrets.ts";
import type {
  Fold,
  LoadedBot,
  RuntimeAgentConfig,
  RuntimeContainerSpec,
  RuntimeSecretBinding,
  RuntimeVolumeSpec,
} from "./types.ts";
import { compareText, isOutside } from "./util.ts";

export const ORCA_RUNTIME_TEMPLATES_DIR = path.resolve(
  fileURLToPath(new URL("../../../templates/runtime", import.meta.url)),
);
export const ORCA_AGENT_CONFIG_TARGET = "/home/node/.config/opencode/opencode.json";
export const ORCA_HOME_TARGET = "/home/node/.orca";
export const ORCA_ENV_MANIFEST_TARGET = "/run/charterfold/env-at-startup.list";

const AGENT_CONFIG_FILENAME = "agent-config.json";
const COMPOSE_FILENAME = "compose.yaml";
const MANIFEST_FILENAME = "env-at-startup.list";
const RUNTIME_WRAPPER_FILES = [
  "gh-wrapper.sh",
  "git-credential-helper.sh",
  "load-secret-env.sh",
  "entrypoint.sh",
];
const DEFAULT_ORCA_IMAGES: Record<string, string> = {
  "example-runtime": "example/runtime-base:1.2.3",
  "orca-runtime": "example/runtime-base:1.2.3",
};
const FORBIDDEN_BIND_PREFIXES = [
  "/etc",
  "/bin",
  "/sbin",
  "/usr",
  "/lib",
  "/lib64",
  "/proc",
  "/sys",
  "/dev",
  "/boot",
  "/root",
];

export const DEFAULT_ORCA_IMAGES_MAP = DEFAULT_ORCA_IMAGES;
export const ORCA_AGENT_CONFIG_FILENAME = AGENT_CONFIG_FILENAME;
export const ORCA_COMPOSE_FILENAME = COMPOSE_FILENAME;
export const ORCA_MANIFEST_FILENAME = MANIFEST_FILENAME;
export const ORCA_RUNTIME_WRAPPER_FILES = RUNTIME_WRAPPER_FILES;

export interface OrcaRuntimeSummary {
  recipe: string;
  baseImage: string;
  finalBaseImage: string;
  tools: string[];
  image: string;
  container: Record<string, unknown>;
  ports: string[];
  volumes: string[];
  mounts: Array<{ source: string; target: string; readOnly: boolean }>;
  env: Record<string, string>;
  environment: Record<string, string>;
  labels: Record<string, string>;
  secretBindings: RuntimeSecretBinding[];
  secretFingerprints: Record<string, string>;
  composeSha256: string;
}

export interface OrcaRuntimeManagedFile {
  absolute: string;
  /** Relative to the Orca bot state directory when inside it, else a safe label. */
  relative: string;
  content: string;
  mode: number;
  /** Seed only when the file is absent; never clobber existing content. */
  seedOnly?: boolean;
  /** Backup relative path under `<state>/backups/<bot>/<stamp>/` (non-secret only). */
  backupRelative?: string;
}

export interface OrcaRuntimeSecretFile {
  name: string;
  source: string;
  target: string;
  relative: string;
  backupRelative?: never;
  mode: number;
}

export interface OrcaRuntimeBuild {
  summary: OrcaRuntimeSummary;
  compose: string;
  composeSha256: string;
  manifest: string;
  manifestLines: string[];
  agentConfig: {
    profile: RuntimeAgentConfig["profile"];
    content: string;
    sha256: string | null;
    model: string | null;
    servers: string[];
    disabled: string[];
  };
  imageBuild: {
    contextDir: string;
    relativeContextDir: string;
    imageTag: string;
    baseRef: string;
    finalBaseRef: string;
    tools: string[];
    baseToolsTag?: string;
    baseDockerfile?: string;
    dockerfile: string;
    contextFiles: Array<{ relative: string; content: string }>;
  };
  files: OrcaRuntimeManagedFile[];
  hostDirs: Array<{ absolute: string; relative: string; mode: number }>;
  secretFiles: OrcaRuntimeSecretFile[];
}

export interface OrcaRuntimeBuildOptions {
  fold: Fold;
  bot: LoadedBot;
  root: string;
  templatesDir?: string;
  images?: Record<string, string>;
  secretsDir?: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function confined(root: string, candidate: string, label: string): string {
  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(candidate);
  if (isOutside(resolvedRoot, resolved)) {
    throw new PlanError(`Path escapes the Orca bot state directory: ${label}`);
  }
  return resolved;
}

function botRelative(root: string, botName: string, absolute: string): string {
  const botDir = path.resolve(root, "bots", botName);
  if (!isOutside(botDir, absolute)) {
    return path.relative(botDir, absolute).split(path.sep).join("/");
  }
  return absolute;
}

function assertSafeBindSource(source: string, target: string): void {
  if (source.includes("\0") || source.split("/").includes("..")) {
    throw new PlanError(`Bind volume source for "${target}" must be a safe absolute path without .. segments`);
  }
  const resolved = path.resolve(source);
  if (resolved === path.parse(resolved).root) {
    throw new PlanError(`Bind volume source for "${target}" cannot be the host root path`);
  }
  const checkForbidden = (candidate: string): void => {
    for (const prefix of FORBIDDEN_BIND_PREFIXES) {
      if (candidate === prefix || candidate.startsWith(`${prefix}/`)) {
        throw new PlanError(`Bind volume source for "${target}" resolves under a protected host directory`);
      }
    }
  };
  checkForbidden(resolved);
  const existingStats = lstatSafe(resolved);
  if (existingStats?.isSymbolicLink()) {
    throw new PlanError(`Refusing to use symlink as bind volume source for target "${target}"`);
  }
  let ancestor = path.dirname(resolved);
  while (!existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  if (existsSync(ancestor)) {
    const realAncestor = realpathSync.native(ancestor);
    if (realAncestor === path.parse(realAncestor).root) {
      // A parent under `/` is normal; only the resolved bind path itself
      // cannot be the filesystem root.
      checkForbidden(realAncestor === "/" ? "/__none__" : realAncestor);
    } else {
      checkForbidden(realAncestor);
    }
  }
}

function looksLikeSingleFileTarget(target: string): boolean {
  const base = path.posix.basename(target);
  return /\.(?:json|ya?ml|toml|conf|cfg|ini|env|txt|md|sh|list|key|pub|pem)$/i.test(base);
}

function lstatSafe(file: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function validateSingleFileSource(
  source: string,
  label: string,
): "missing" | "file" {
  const stats = lstatSafe(source);
  if (stats === undefined) return "missing";
  if (stats.isSymbolicLink()) {
    throw new PlanError(
      `Refusing to use symlink as single-file mount source for ${label}`,
    );
  }
  if (!stats.isFile()) {
    throw new PlanError(
      `Single-file mount source for ${label} must be a regular file (found a directory or special file)`,
    );
  }
  return "file";
}

function normalizeContainer(bot: LoadedBot): Record<string, unknown> {
  const container: RuntimeContainerSpec = bot.spec.runtime.container ?? {};
  const name = container.name ?? `${bot.name}-orca`;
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

function normalizePorts(bot: LoadedBot): string[] {
  return (bot.spec.runtime.ports ?? [])
    .map((port) => {
      const bind = port.bind !== undefined ? `${port.bind}:` : "";
      return `${bind}${port.publish}:${port.target}/${port.protocol ?? "tcp"}`;
    })
    .sort(compareText);
}

function normalizeVolumes(volumes: RuntimeVolumeSpec[]): string[] {
  return volumes.map((volume) => `${volume.source}:${volume.target}${volume.readOnly ? ":ro" : ""}`);
}

function normalizeEnv(env: Record<string, string> | undefined): Record<string, string> {
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(env ?? {}).sort(compareText)) {
    sorted[key] = (env as Record<string, string>)[key];
  }
  return sorted;
}

function normalizeBindings(bot: LoadedBot): RuntimeSecretBinding[] {
  return [...(bot.spec.runtime.secretBindings ?? [])]
    .sort((a, b) => compareText(a.secret, b.secret))
    .map((binding) => ({ ...binding }));
}

function resolveBaseImage(bot: LoadedBot, images: Record<string, string>): {
  recipe: string;
  baseRef: string;
  tools: string[];
} {
  const spec = bot.spec.runtime.image;
  const recipe = spec?.recipe ?? "orca-runtime";
  const tools = [...(spec?.override?.tools ?? [])];
  const baseRef =
    spec?.override?.base ?? images[recipe] ?? DEFAULT_ORCA_IMAGES[recipe] ?? recipe;
  return { recipe, baseRef, tools };
}

function readRuntimeTemplate(templatesDir: string, relative: string): string {
  const file = path.resolve(templatesDir, relative);
  if (isOutside(path.resolve(templatesDir), file)) {
    throw new PlanError(`Runtime template path escapes templates directory: ${relative}`);
  }
  if (!existsSync(file) || !statSync(file).isFile()) {
    throw new PlanError(`Runtime template is missing: ${relative}`);
  }
  return readFileSync(file, "utf8");
}

export function buildOrcaRuntime(options: OrcaRuntimeBuildOptions): OrcaRuntimeBuild {
  const { fold, bot, root } = options;
  const botName = bot.name;
  const botDir = path.resolve(root, "bots", botName);
  const templatesDir = path.resolve(options.templatesDir ?? ORCA_RUNTIME_TEMPLATES_DIR);
  const images = { ...DEFAULT_ORCA_IMAGES, ...(options.images ?? {}) };
  const secretsDir = options.secretsDir !== undefined ? path.resolve(options.secretsDir) : undefined;

  const container = normalizeContainer(bot);
  const containerName = String(container.name);
  const ports = normalizePorts(bot);
  const userEnv = normalizeEnv(bot.spec.runtime.env);
  const secretBindings = normalizeBindings(bot);
  const declaredSecrets = [...(bot.spec.runtime.secrets ?? [])].sort(compareText);
  const userVolumes = bot.spec.runtime.volumes ?? [];

  // Build context: thin per-bot Dockerfile + the generic wrapper/entrypoint
  // templates. No credentials or secret values are copied into it.
  const { recipe, baseRef, tools } = resolveBaseImage(bot, images);
  const wrapperContents = new Map<string, string>();
  for (const relative of RUNTIME_WRAPPER_FILES) {
    wrapperContents.set(relative, readRuntimeTemplate(templatesDir, relative));
  }
  const botDockerfileTemplate = readRuntimeTemplate(templatesDir, "Dockerfile.bot");
  const baseToolsTag =
    tools.length > 0
      ? `charterfold/${botName}-base:${hashPrompt(
          JSON.stringify({ baseRef, tools }),
        ).slice(0, 12)}`
      : undefined;
  const finalBaseRef = baseToolsTag ?? baseRef;
  const imageHash = hashPrompt(
    JSON.stringify({
      recipe,
      baseRef,
      finalBaseRef,
      tools,
      wrappers: [...wrapperContents.entries()].map(([name, content]) => [
        name,
        hashPrompt(content),
      ]),
    }),
  );
  const imageTag = `charterfold/${botName}-runtime:${imageHash.slice(0, 12)}`;
  const baseDockerfile =
    baseToolsTag !== undefined
      ? [
          "# syntax=docker/dockerfile:1",
          "# Generated by Charterfold: base image plus declared tool profiles.",
          `ARG BASE_IMAGE=${baseRef}`,
          "FROM ${BASE_IMAGE}",
          "USER root",
          `ARG TOOL_PROFILES=${tools.join(",")}`,
          'RUN set -eux; /opt/charterfold/profiles/install.sh "${TOOL_PROFILES}"',
          "USER node",
          "",
        ].join("\n")
      : undefined;
  const dockerfile = botDockerfileTemplate.replace(
    /^ARG BASE_IMAGE=.*$/m,
    `ARG BASE_IMAGE=${finalBaseRef}`,
  );

  // Resolve host-side managed mount sources and seed files.
  const userByTarget = new Map<string, RuntimeVolumeSpec>();
  for (const volume of userVolumes) {
    if (userByTarget.has(volume.target)) {
      throw new PlanError(`Duplicate volume target "${volume.target}"`);
    }
    userByTarget.set(volume.target, volume);
  }

  const agentConfigTarget = ORCA_AGENT_CONFIG_TARGET;
  const manifestTarget = ORCA_ENV_MANIFEST_TARGET;
  const resolveBindOrManaged = (
    target: string,
    defaultRelative: string,
    label: string,
  ): { absolute: string; relative: string; managed: boolean; userVolume?: RuntimeVolumeSpec } => {
    const user = userByTarget.get(target);
    if (user !== undefined && (user.type ?? "bind") === "bind") {
      assertSafeBindSource(user.source, target);
      const absolute = path.resolve(user.source);
      return { absolute, relative: `volume:${target}`, managed: false, userVolume: user };
    }
    const absolute = confined(botDir, path.join(botDir, defaultRelative), label);
    return { absolute, relative: defaultRelative, managed: true };
  };

  const agentConfigPath = resolveBindOrManaged(
    agentConfigTarget,
    AGENT_CONFIG_FILENAME,
    AGENT_CONFIG_FILENAME,
  );
  const manifestPath = resolveBindOrManaged(
    manifestTarget,
    MANIFEST_FILENAME,
    MANIFEST_FILENAME,
  );

  let orcaHomeSource: string;
  const userOrcaHome = userByTarget.get(ORCA_HOME_TARGET);
  if (userOrcaHome !== undefined) {
    if ((userOrcaHome.type ?? "bind") === "bind") {
      assertSafeBindSource(userOrcaHome.source, ORCA_HOME_TARGET);
      orcaHomeSource = path.resolve(userOrcaHome.source);
    } else {
      orcaHomeSource = userOrcaHome.source;
    }
  } else {
    orcaHomeSource = confined(botDir, path.join(botDir, "orca-home"), "orca-home");
  }

  const hostDirs: Array<{ absolute: string; relative: string; mode: number }> = [];
  const hostDirSeen = new Set<string>();
  const addHostDir = (absolute: string, relative: string, mode: number): void => {
    if (hostDirSeen.has(absolute)) return;
    hostDirSeen.add(absolute);
    hostDirs.push({ absolute, relative, mode });
  };
  if (orcaHomeSource.startsWith("/") && !hostDirSeen.has(orcaHomeSource)) {
    // `orca-home` is always a directory bind source (named volumes are not host dirs).
    addHostDir(orcaHomeSource, botRelative(root, botName, orcaHomeSource), 0o755);
  }
  const singleFileBindTargets = new Set<string>();
  for (const volume of userVolumes) {
    if ((volume.type ?? "bind") !== "bind") continue;
    assertSafeBindSource(volume.source, volume.target);
    const source = path.resolve(volume.source);
    if (volume.target === agentConfigTarget || volume.target === manifestTarget) {
      singleFileBindTargets.add(volume.target);
      continue;
    }
    const stats = lstatSafe(source);
    if (stats !== undefined) {
      if (stats.isSymbolicLink()) {
        throw new PlanError(
          `Refusing to use symlink as bind volume source for target "${volume.target}"`,
        );
      }
      if (stats.isFile()) {
        singleFileBindTargets.add(volume.target);
        continue;
      }
      if (!stats.isDirectory()) {
        throw new PlanError(
          `Bind volume source for target "${volume.target}" must be a file or directory`,
        );
      }
    } else if (looksLikeSingleFileTarget(volume.target)) {
      singleFileBindTargets.add(volume.target);
      continue;
    }
    addHostDir(source, `volume:${volume.target}`, 0o755);
  }

  // Agent config is rendered deterministically; seed single-file mounts only
  // when absent so existing operator/bot content is never clobbered.
  const resolvedAgent = resolveAgentConfigForBot(fold, botName);
  validateSingleFileSource(agentConfigPath.absolute, `${agentConfigTarget} (agent config)`);
  const files: OrcaRuntimeManagedFile[] = [];
  const addManagedFile = (
    absolute: string,
    relative: string,
    content: string,
    mode: number,
    options: { seedOnly?: boolean; backupRelative?: string } = {},
  ): void => {
    if (basenameForMemoryCheck(absolute)) {
      throw new PlanError("Refusing to overwrite bot-owned MEMORY.md");
    }
    files.push({
      absolute,
      relative,
      content,
      mode,
      ...(options.seedOnly === true ? { seedOnly: true } : {}),
      ...(options.backupRelative !== undefined ? { backupRelative: options.backupRelative } : {}),
    });
  };
  addManagedFile(
    agentConfigPath.absolute,
    agentConfigPath.relative,
    resolvedAgent.content,
    0o600,
    {
      seedOnly: true,
      ...(agentConfigPath.managed
        ? { backupRelative: AGENT_CONFIG_FILENAME }
        : {}),
    },
  );

  // Other user single-file binds are seeded empty only when missing.
  for (const target of [...singleFileBindTargets].sort(compareText)) {
    if (target === agentConfigTarget || target === manifestTarget) continue;
    const volume = userByTarget.get(target);
    if (volume === undefined) continue;
    const absolute = path.resolve(volume.source);
    validateSingleFileSource(absolute, `target "${target}"`);
    if (basenameForMemoryCheck(absolute)) continue;
    addManagedFile(absolute, `volume:${target}`, "", 0o600, { seedOnly: true });
  }

  // Build context files under `<bot>/image/`.
  const contextDir = confined(botDir, path.join(botDir, "image"), "image");
  const contextFiles: Array<{ relative: string; content: string }> = [];
  for (const relative of RUNTIME_WRAPPER_FILES) {
    const content = wrapperContents.get(relative) as string;
    contextFiles.push({ relative: `image/${relative}`, content });
    addManagedFile(
      confined(botDir, path.join(contextDir, relative), `image/${relative}`),
      `image/${relative}`,
      content,
      0o755,
      { backupRelative: `image/${relative}` },
    );
  }
  addManagedFile(
    confined(botDir, path.join(contextDir, "Dockerfile"), "image/Dockerfile"),
    "image/Dockerfile",
    dockerfile,
    0o644,
    { backupRelative: "image/Dockerfile" },
  );
  contextFiles.push({ relative: "image/Dockerfile", content: dockerfile });
  if (baseDockerfile !== undefined) {
    contextFiles.unshift({ relative: "image/base.Dockerfile", content: baseDockerfile });
    addManagedFile(
      confined(botDir, path.join(contextDir, "base.Dockerfile"), "image/base.Dockerfile"),
      "image/base.Dockerfile",
      baseDockerfile,
      0o644,
      { backupRelative: "image/base.Dockerfile" },
    );
  }

  // Resolve secret sources and fingerprints (hashes only) from secretsDir.
  const secretFiles: OrcaRuntimeSecretFile[] = [];
  const secretFingerprints: Record<string, string> = {};
  for (const name of declaredSecrets) {
    let source: string | undefined;
    if (secretsDir !== undefined) {
      const scope = secretScopeFor(fold, botName, name);
      const candidate =
        scope === "shared"
          ? path.join(secretsDir, "shared", name)
          : path.join(secretsDir, "bots", botName, name);
      if (isOutside(secretsDir, candidate)) {
        throw new PlanError(`Secret source path escapes secrets directory: "${name}"`);
      }
      if (!existsSync(candidate) || !statSync(candidate).isFile()) {
        throw new PlanError(`Secret source is missing for "${name}" on bot "${botName}"`);
      }
      source = candidate;
      const bytes = readFileSync(candidate);
      secretFingerprints[name] = hashSecret(bytes);
      const target = confined(botDir, path.join(botDir, "secrets", name), `secrets/${name}`);
      secretFiles.push({
        name,
        source,
        target,
        relative: `secrets/${name}`,
        mode: 0o600,
      });
    }
  }

  // Compose mounts. User volumes first, then managed mounts and secret files.
  const mounts: Array<{ source: string; target: string; readOnly: boolean }> = [];
  const volumeTargets = new Set<string>();
  const volumeStrings: string[] = [];
  const addMount = (source: string, target: string, readOnly: boolean): void => {
    if (volumeTargets.has(target)) return;
    volumeTargets.add(target);
    const mount: { source: string; target: string; readOnly: boolean } = {
      source,
      target,
      readOnly,
    };
    mounts.push(mount);
    volumeStrings.push(`${source}:${target}${readOnly ? ":ro" : ""}`);
  };
  for (const volume of userVolumes) {
    const readOnly = volume.readOnly === true;
    const type = volume.type ?? "bind";
    if (type === "volume") {
      addMount(volume.source, volume.target, readOnly);
    } else if (volume.target === agentConfigTarget || volume.target === manifestTarget) {
      const managedSource =
        volume.target === agentConfigTarget ? agentConfigPath.absolute : manifestPath.absolute;
      addMount(managedSource, volume.target, true);
    } else if (singleFileBindTargets.has(volume.target)) {
      addMount(path.resolve(volume.source), volume.target, readOnly);
    } else {
      addMount(path.resolve(volume.source), volume.target, readOnly);
    }
  }
  if (!volumeTargets.has(ORCA_HOME_TARGET)) {
    addMount(orcaHomeSource, ORCA_HOME_TARGET, false);
  }
  const agentConfigReadOnly = true;
  if (!volumeTargets.has(agentConfigTarget)) {
    addMount(agentConfigPath.absolute, agentConfigTarget, agentConfigReadOnly);
  }

  const derivedEnv: Record<string, string> = { ...userEnv };
  const manifestLines: string[] = [];
  const secretTargets = new Map<string, string>();
  const bindingBySecret = new Map(secretBindings.map((binding) => [binding.secret, binding]));
  const reservedBeforeSecrets = new Set(volumeTargets);
  for (const binding of secretBindings) {
    const target = path.posix.join(binding.targetDir, binding.fileName);
    secretTargets.set(binding.secret, target);
    if (reservedBeforeSecrets.has(target)) {
      throw new PlanError(
        `Secret binding target "${target}" for "${binding.secret}" conflicts with a declared volume`,
      );
    }
    if (secretsDir !== undefined && !secretFingerprints[binding.secret]) {
      throw new PlanError(
        `Secret source is missing for "${binding.secret}" on bot "${botName}"`,
      );
    }
    const source = path.resolve(botDir, "secrets", binding.secret);
    addMount(source, target, true);
    if (binding.consumer === "env-at-startup" && binding.envName !== undefined) {
      manifestLines.push(`${binding.envName}=${target}`);
      derivedEnv.CHARTERFOLD_SECRET_ENV_MANIFEST = ORCA_ENV_MANIFEST_TARGET;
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
          addMount(
            path.resolve(botDir, "secrets", binding.knownHostsSecret),
            knownTarget,
            true,
          );
        }
        derivedEnv.CHARTERFOLD_SSH_KNOWN_HOSTS_FILE = knownTarget;
      }
    }
  }
  if (typeof container.instanceId === "string" && derivedEnv.INSTANCE_ID === undefined) {
    derivedEnv.INSTANCE_ID = container.instanceId;
  }
  const environment: Record<string, string> = {};
  for (const key of Object.keys(derivedEnv).sort(compareText)) {
    environment[key] = derivedEnv[key];
  }

  const manifest =
    manifestLines.length > 0 ? `${manifestLines.join("\n")}\n` : "";
  validateSingleFileSource(manifestPath.absolute, `${manifestTarget} (secret manifest)`);
  if (manifestLines.length > 0 || manifestPath.managed) {
    addManagedFile(
      manifestPath.absolute,
      manifestPath.relative,
      manifest,
      0o600,
      {
        ...(manifestPath.managed ? { backupRelative: MANIFEST_FILENAME } : {}),
      },
    );
  }
  if (manifestLines.length > 0 && !volumeTargets.has(manifestTarget)) {
    addMount(manifestPath.absolute, manifestTarget, true);
  }

  const labels: Record<string, string> = {
    "charterfold.adapter": "orca",
    "charterfold.bot": botName,
    "charterfold.bots": botName,
  };
  const service: Record<string, unknown> = {
    image: imageTag,
    container_name: containerName,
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
  if (volumeStrings.length > 0) service.volumes = volumeStrings;
  if (Object.keys(environment).length > 0) service.environment = environment;
  service.labels = labels;

  const sortedMounts = [...mounts].sort(
    (a, b) => compareText(a.target, b.target) || compareText(a.source, b.source),
  );
  const composeDoc = { services: { [botName]: service } };
  const composeBody = stringify(composeDoc);
  const runtimeContentSha256 = hashPrompt(
    JSON.stringify({
      recipe,
      baseImage: baseRef,
      finalBaseImage: finalBaseRef,
      tools,
      image: imageTag,
      container,
      ports,
      volumes: normalizeVolumes(userVolumes),
      mounts: sortedMounts,
      env: userEnv,
      environment,
      labels,
      secretBindings,
      secretFingerprints,
    }),
  );
  const compose = `# Generated by Charterfold - do not edit by hand.\n# runtime-content-sha256: ${runtimeContentSha256}\n${composeBody}`;
  const composeSha256 = hashPrompt(compose);
  const composePath = confined(botDir, path.join(botDir, COMPOSE_FILENAME), COMPOSE_FILENAME);
  addManagedFile(composePath, COMPOSE_FILENAME, compose, 0o644, {
    backupRelative: COMPOSE_FILENAME,
  });

  const summary: OrcaRuntimeSummary = {
    recipe,
    baseImage: baseRef,
    finalBaseImage: finalBaseRef,
    tools,
    image: imageTag,
    container,
    ports,
    volumes: normalizeVolumes(userVolumes),
    mounts: sortedMounts,
    env: userEnv,
    environment,
    labels,
    secretBindings,
    secretFingerprints,
    composeSha256,
  };

  return {
    summary,
    compose,
    composeSha256,
    manifest,
    manifestLines,
    agentConfig: {
      profile: resolvedAgent.profile,
      content: resolvedAgent.content,
      sha256: resolvedAgent.sha256,
      model: resolvedAgent.model,
      servers: resolvedAgent.servers,
      disabled: resolvedAgent.disabled,
    },
    imageBuild: {
      contextDir,
      relativeContextDir: "image",
      imageTag,
      baseRef,
      finalBaseRef,
      tools,
      ...(baseToolsTag !== undefined ? { baseToolsTag } : {}),
      ...(baseDockerfile !== undefined ? { baseDockerfile } : {}),
      dockerfile,
      contextFiles,
    },
    files,
    hostDirs,
    secretFiles,
  };
}

function basenameForMemoryCheck(file: string): boolean {
  return path.basename(file) === "MEMORY.md";
}

function parseSizeBytes(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return undefined;
  const match = /^(\d+(?:\.\d+)?)\s*(b|k|kb|m|mb|g|gb)?$/i.exec(value.trim());
  if (match === null) return undefined;
  const amount = Number(match[1]);
  const unit = (match[2] ?? "b").toLowerCase();
  const factor =
    unit === "gb" || unit === "g"
      ? 1024 ** 3
      : unit === "mb" || unit === "m"
        ? 1024 ** 2
        : unit === "kb" || unit === "k"
          ? 1024
          : 1;
  return amount * factor;
}

export function containerSizeBytes(value: unknown): number | undefined {
  return parseSizeBytes(value);
}

export function runtimeDriftChanges(
  desired: OrcaRuntimeSummary,
  liveBot: import("./adapter.ts").RuntimeBot,
  localSummary: OrcaRuntimeSummary | undefined,
): string[] {
  const changes = new Set<string>();
  const container = liveBot.container;
  if (container === undefined) return ["container"];
  let composeChanged = false;
  if (localSummary !== undefined) {
    for (const key of ["image", "container", "ports", "volumes", "env", "secretBindings"] as const) {
      if (JSON.stringify(desired[key]) !== JSON.stringify(localSummary[key])) changes.add(key);
    }
    composeChanged = desired.composeSha256 !== localSummary.composeSha256;
  }
  if (container.name !== String(desired.container.name)) changes.add("container");
  if (container.image !== desired.image) changes.add("image");
  if (container.hostname !== desired.container.hostname) changes.add("container");
  if (
    container.user !== String(desired.container.user) &&
    !String(container.user ?? "").startsWith(`${desired.container.user}:`)
  ) {
    changes.add("container");
  }
  if (container.restart !== desired.container.restart) changes.add("container");
  if (desired.container.shmSize !== undefined) {
    const desiredShm = containerSizeBytes(desired.container.shmSize);
    if (desiredShm !== undefined && container.shmSize !== desiredShm) changes.add("container");
  }
  if (desired.container.memoryMax !== undefined) {
    const desiredMemory = containerSizeBytes(desired.container.memoryMax);
    if (desiredMemory !== undefined && container.memoryMax !== desiredMemory) {
      changes.add("container");
    }
  }
  if (desired.container.memorySwapMax !== undefined) {
    const desiredSwap = containerSizeBytes(desired.container.memorySwapMax);
    if (desiredSwap !== undefined && container.memorySwapMax !== desiredSwap) {
      changes.add("container");
    }
  }
  if (Array.isArray(desired.container.command)) {
    const liveCommand = container.command ?? [];
    if (JSON.stringify(liveCommand) !== JSON.stringify(desired.container.command)) {
      changes.add("container");
    }
  }
  if (container.labels !== undefined) {
    for (const [key, value] of Object.entries(desired.labels)) {
      if (container.labels[key] !== value) {
        changes.add("container");
        break;
      }
    }
  } else if (localSummary !== undefined || Object.keys(desired.labels).length > 0) {
    changes.add("container");
  }
  if (container.ports !== undefined) {
    if (JSON.stringify([...container.ports].sort(compareText)) !== JSON.stringify(desired.ports)) {
      changes.add("ports");
    }
  } else if (desired.ports.length > 0 || localSummary !== undefined) {
    changes.add("ports");
  }
  const liveMounts = container.mounts ?? [];
  const desiredMounts = desired.mounts;
  const mountMismatch = desiredMounts.some((wanted) => {
    const actual = liveMounts.find((mount) => mount.target === wanted.target);
    if (actual === undefined) return true;
    if (actual.readOnly !== wanted.readOnly) return true;
    if (wanted.source.startsWith("/") && path.resolve(actual.source) !== path.resolve(wanted.source)) {
      return true;
    }
    return false;
  });
  const liveExtraMounts = liveMounts.filter(
    (mount) => !desiredMounts.some((wanted) => wanted.target === mount.target),
  );
  if (mountMismatch || (localSummary !== undefined && liveExtraMounts.length > 0)) {
    const secretTargets = new Set(
      desired.secretBindings.map((binding) => path.posix.join(binding.targetDir, binding.fileName)),
    );
    const mismatchedSecretTarget = mountMismatch
      ? desiredMounts.find((wanted) => {
          if (!secretTargets.has(wanted.target)) return false;
          const actual = liveMounts.find((mount) => mount.target === wanted.target);
          return (
            actual === undefined ||
            actual.readOnly !== wanted.readOnly ||
            (wanted.source.startsWith("/") &&
              path.resolve(actual.source) !== path.resolve(wanted.source))
          );
        })
      : undefined;
    changes.add(
      mismatchedSecretTarget !== undefined && localSummary !== undefined
        ? "secretBindings"
        : "volumes",
    );
  }
  if (container.env !== undefined) {
    for (const [key, value] of Object.entries(desired.environment)) {
      if (container.env[key] !== value) {
        changes.add("env");
        break;
      }
    }
  } else if (Object.keys(desired.environment).length > 0 || localSummary !== undefined) {
    changes.add("env");
  }
  if (localSummary !== undefined && Object.keys(desired.secretFingerprints).length > 0) {
    const liveSecrets = new Map(liveBot.secrets.map((secret) => [secret.name, secret.sha256]));
    for (const [name, fingerprint] of Object.entries(desired.secretFingerprints)) {
      if (liveSecrets.get(name) !== fingerprint) {
        changes.add("secrets");
        break;
      }
    }
  }
  if (composeChanged && changes.size === 0) changes.add("compose");
  return [...changes].sort(compareText);
}

export interface OrcaProvisionRunner {
  run: CommandRunner["run"];
}

export { errorMessage };
