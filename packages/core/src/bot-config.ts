import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { createPatch } from "diff";
import { stringify as stringifyYaml } from "yaml";
import type { HistoryEntry } from "./adapter.ts";
import { loadFold } from "./fold.ts";
import { hashPrompt, hashSecret, PlanError } from "./plan.ts";
import { parseBotSpec } from "./spec.ts";
import {
  loadSkillsLibrary,
  saveSkillsLibrary,
  serializeSkillsLibrary,
} from "./skills.ts";
import type {
  BotSpec,
  ModelPolicy,
  RuntimeContainerSpec,
  RuntimeImageSpec,
  RuntimePortSpec,
  RuntimeSecretBinding,
  RuntimeVolumeSpec,
} from "./types.ts";
import { isOutside } from "./util.ts";

export interface EditableBotConfig {
  name: string;
  metadata: {
    repo?: string;
    forge?: string;
    gitHost?: string;
    identity?: string;
    githubIdentity?: string;
  };
  runtime: {
    adapter: string;
    placement?: string;
    botName?: string;
    image?: RuntimeImageSpec;
    container?: RuntimeContainerSpec;
    ports?: RuntimePortSpec[];
    volumes?: RuntimeVolumeSpec[];
    env?: Record<string, string>;
    secrets?: string[];
    secretBindings?: RuntimeSecretBinding[];
  };
  modelPolicy: ModelPolicy;
  mcpServers: NonNullable<BotSpec["mcp"]>["servers"];
  skills: Array<{ name: string; access: "read-only" | "read-write" }>;
  specSha256: string;
}

export interface BotConfigUpdateRequest {
  metadata: EditableBotConfig["metadata"];
  runtime: EditableBotConfig["runtime"];
  modelPolicy: ModelPolicy;
  mcpServers: EditableBotConfig["mcpServers"];
  skills?: Array<{ name: string; access: "read-only" | "read-write" }>;
  /** Write-only secret values; never returned, logged, or stored in history. */
  secretValues?: Array<{ name: string; value: string }>;
  expectedSpecSha256?: string;
}

export interface BotConfigFilePreview {
  path: string;
  kind: "bot" | "skills";
  changed: boolean;
  oldSha256: string | null;
  newSha256: string;
  patch: string | null;
}

export interface BotConfigSecretPreview {
  name: string;
  source: string;
  willWrite: boolean;
  sha256: string | null;
}

export interface BotConfigPreviewResult {
  ok: true;
  preview: true;
  bot: string;
  changed: boolean;
  files: BotConfigFilePreview[];
  secrets: BotConfigSecretPreview[];
  findings: Array<{ code: string; severity: "warning"; message: string; field?: string }>;
  specSha256: string;
}

export interface BotConfigUpdateResult extends Omit<BotConfigPreviewResult, "preview" | "ok"> {
  ok: true;
  preview: false;
  timestamp: string;
  backup?: string;
  secretsChanged: number;
}

function resolveSecretSource(
  secretsDir: string,
  bot: string,
  name: string,
): string {
  const root = path.resolve(secretsDir);
  const target = path.resolve(root, "bots", bot, name);
  if (isOutside(root, target)) {
    throw new PlanError(`Secret source path escapes secretsDir: ${name}`);
  }
  return target;
}

function specToRaw(spec: BotSpec): Record<string, unknown> {
  const metadata: Record<string, unknown> = { name: spec.metadata.name };
  for (const key of ["repo", "forge", "gitHost", "identity", "githubIdentity"] as const) {
    const value = spec.metadata[key];
    if (value !== undefined) metadata[key] = value;
  }
  const runtime: Record<string, unknown> = { adapter: spec.runtime.adapter };
  for (const key of ["placement", "botName", "secrets", "image", "container", "ports", "volumes", "env", "secretBindings"] as const) {
    const value = spec.runtime[key];
    if (value !== undefined) runtime[key] = value;
  }
  const raw: Record<string, unknown> = {
    apiVersion: "bots/v1alpha1",
    kind: "Bot",
    metadata,
    runtime,
    modelPolicy: spec.modelPolicy,
    prompts: {
      charter: spec.prompts.charter,
      ...(spec.prompts.jobs.length > 0
        ? {
            jobs: spec.prompts.jobs.map((job) => {
              const entry: Record<string, unknown> = {
                name: job.name,
                schedule: job.schedule,
                prompt: job.prompt,
              };
              for (const key of ["timezone", "agent", "model", "effort", "runsIn", "precheck", "enabled"] as const) {
                const value = job[key];
                if (value !== undefined) entry[key] = value;
              }
              return entry;
            }),
          }
        : {}),
    },
  };
  if (spec.monitoring !== undefined) raw.monitoring = spec.monitoring;
  if (spec.mcp !== undefined) {
    const servers: Record<string, unknown> = {};
    for (const server of spec.mcp.servers) {
      const env: Record<string, unknown> = {};
      for (const entry of server.env) {
        env[entry.key] = entry.secret !== undefined ? { secret: entry.secret } : { value: entry.value ?? "" };
      }
      servers[server.name] = {
        ...(server.command !== undefined ? { command: server.command } : {}),
        ...(server.args.length > 0 ? { args: server.args } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
        ...(server.enabled === false ? { enabled: false } : {}),
      };
    }
    raw.mcp = { servers };
  }
  return raw;
}

function configFromSpec(
  spec: BotSpec,
  skills: Array<{ name: string; access: "read-only" | "read-write" }>,
  specSha256: string,
): EditableBotConfig {
  const metadata: EditableBotConfig["metadata"] = {};
  for (const key of ["repo", "forge", "gitHost", "identity", "githubIdentity"] as const) {
    if (spec.metadata[key] !== undefined) metadata[key] = spec.metadata[key];
  }
  const runtime: EditableBotConfig["runtime"] = { adapter: spec.runtime.adapter };
  if (spec.runtime.placement !== undefined) runtime.placement = spec.runtime.placement;
  if (spec.runtime.botName !== undefined) runtime.botName = spec.runtime.botName;
  if (spec.runtime.image !== undefined) runtime.image = spec.runtime.image;
  if (spec.runtime.container !== undefined) runtime.container = spec.runtime.container;
  if (spec.runtime.ports !== undefined) runtime.ports = spec.runtime.ports;
  if (spec.runtime.volumes !== undefined) runtime.volumes = spec.runtime.volumes;
  if (spec.runtime.env !== undefined) runtime.env = spec.runtime.env;
  if (spec.runtime.secrets !== undefined) runtime.secrets = spec.runtime.secrets;
  if (spec.runtime.secretBindings !== undefined) runtime.secretBindings = spec.runtime.secretBindings;
  return {
    name: spec.metadata.name,
    metadata,
    runtime,
    modelPolicy: spec.modelPolicy,
    mcpServers: spec.mcp?.servers ?? [],
    skills,
    specSha256,
  };
}

export function getBotConfig(foldRootInput: string, botName: string): EditableBotConfig {
  const foldRoot = path.resolve(foldRootInput);
  const fold = loadFold(foldRoot);
  if (!fold.ok) {
    const first = fold.findings.find((finding) => finding.severity === "error");
    throw new PlanError(`Cannot edit config of an invalid fold${first !== undefined ? `: ${first.message}` : ""}`);
  }
  const bot = fold.bots.find((entry) => entry.name === botName);
  if (bot === undefined) throw new PlanError(`Bot "${botName}" not found in fold`);
  const specFile = path.join(foldRoot, bot.specRelativePath);
  const content = readFileSync(specFile, "utf8");
  const library = loadSkillsLibrary(foldRoot);
  const skills = library.skills
    .map((skill) => {
      const grant = skill.grants.find((entry) => entry.bot === botName);
      return grant !== undefined ? { name: skill.name, access: grant.access } : null;
    })
    .filter((entry): entry is { name: string; access: "read-only" | "read-write" } => entry !== null);
  return configFromSpec(bot.spec, skills, hashPrompt(content));
}

interface PlannedConfigUpdate {
  spec: BotSpec;
  specContent: string;
  oldSpecContent: string;
  specPath: string;
  specRelativePath: string;
  files: BotConfigFilePreview[];
  secrets: BotConfigSecretPreview[];
  secretValues: Map<string, string>;
  skillsChanged: boolean;
  nextSkills: ReturnType<typeof loadSkillsLibrary>["skills"] | null;
  findings: BotConfigPreviewResult["findings"];
  changed: boolean;
}

function planBotConfigUpdate(
  foldRootInput: string,
  botName: string,
  request: BotConfigUpdateRequest,
  options: { stateRoot: string; secretsDir?: string },
): PlannedConfigUpdate {
  const foldRoot = path.resolve(foldRootInput);
  const fold = loadFold(foldRoot);
  if (!fold.ok) {
    const first = fold.findings.find((finding) => finding.severity === "error");
    throw new PlanError(`Cannot edit config of an invalid fold${first !== undefined ? `: ${first.message}` : ""}`);
  }
  const bot = fold.bots.find((entry) => entry.name === botName);
  if (bot === undefined) throw new PlanError(`Bot "${botName}" not found in fold`);
  const specRelativePath = bot.specRelativePath;
  const specPath = path.resolve(foldRoot, specRelativePath);
  if (isOutside(foldRoot, specPath)) throw new PlanError("Bot spec path escapes the fold root");
  const oldSpecContent = readFileSync(specPath, "utf8");
  const oldSpecSha = hashPrompt(oldSpecContent);
  if (
    request.expectedSpecSha256 !== undefined &&
    request.expectedSpecSha256 !== oldSpecSha
  ) {
    throw new PlanError(`Bot "${botName}" changed since it was loaded; reload and re-run preview`);
  }

  const metadata = request.metadata ?? {};
  const runtime = request.runtime ?? {};
  const raw = specToRaw({
    ...bot.spec,
    metadata: {
      name: botName,
      ...(metadata.repo !== undefined && metadata.repo.trim() !== ""
        ? { repo: metadata.repo.trim() }
        : {}),
      ...(metadata.forge !== undefined && metadata.forge.trim() !== ""
        ? { forge: metadata.forge.trim() }
        : {}),
      ...(metadata.gitHost !== undefined && metadata.gitHost.trim() !== ""
        ? { gitHost: metadata.gitHost.trim() }
        : {}),
      ...(metadata.identity !== undefined && metadata.identity.trim() !== ""
        ? { identity: metadata.identity.trim() }
        : {}),
      ...(metadata.githubIdentity !== undefined && metadata.githubIdentity.trim() !== ""
        ? { githubIdentity: metadata.githubIdentity.trim() }
        : {}),
    },
    runtime: {
      adapter: runtime.adapter ?? bot.spec.runtime.adapter,
      ...(runtime.placement !== undefined && runtime.placement.trim() !== ""
        ? { placement: runtime.placement.trim() }
        : {}),
      ...(runtime.botName !== undefined && runtime.botName.trim() !== ""
        ? { botName: runtime.botName.trim() }
        : {}),
      ...(runtime.secrets !== undefined ? { secrets: runtime.secrets } : {}),
      ...(runtime.image !== undefined ? { image: runtime.image } : {}),
      ...(runtime.container !== undefined ? { container: runtime.container } : {}),
      ...(runtime.ports !== undefined ? { ports: runtime.ports } : {}),
      ...(runtime.volumes !== undefined ? { volumes: runtime.volumes } : {}),
      ...(runtime.env !== undefined ? { env: runtime.env } : {}),
      ...(runtime.secretBindings !== undefined
        ? { secretBindings: runtime.secretBindings }
        : {}),
    },
    modelPolicy: request.modelPolicy ?? bot.spec.modelPolicy,
    prompts: bot.spec.prompts,
    ...(bot.spec.monitoring !== undefined ? { monitoring: bot.spec.monitoring } : {}),
    ...(request.mcpServers !== undefined
      ? { mcp: { servers: request.mcpServers } }
      : bot.spec.mcp !== undefined
        ? { mcp: bot.spec.mcp }
        : {}),
  });
  // Rebuild raw from specToRaw on the constructed values by replacing metadata/runtime/mcp.
  const builtRaw = {
    ...specToRaw(bot.spec),
    metadata: (raw as Record<string, unknown>).metadata,
    runtime: (raw as Record<string, unknown>).runtime,
    modelPolicy: (raw as Record<string, unknown>).modelPolicy,
    ...((raw as Record<string, unknown>).mcp !== undefined
      ? { mcp: (raw as Record<string, unknown>).mcp }
      : {}),
  };
  const parsed = parseBotSpec(builtRaw, botName);
  const errors = parsed.findings.filter((finding) => finding.severity === "error");
  if (errors.length > 0) {
    throw new PlanError(errors.map((finding) => finding.message).join("; "));
  }
  const newSpec = parsed.spec as BotSpec;
  const declaredSecrets = new Set(newSpec.runtime.secrets ?? []);
  for (const server of newSpec.mcp?.servers ?? []) {
    for (const env of server.env) {
      if (env.secret !== undefined && !declaredSecrets.has(env.secret)) {
        throw new PlanError(
          `MCP server "${server.name}" env "${env.key}" references undeclared secret "${env.secret}"`,
        );
      }
    }
  }
  const specContent = `${stringifyYaml(builtRaw, { lineWidth: 0 })}`;
  const normalizedSpecContent = specContent.endsWith("\n") ? specContent : `${specContent}\n`;
  const newSpecSha = hashPrompt(normalizedSpecContent);

  const secretValues = new Map<string, string>();
  for (const entry of request.secretValues ?? []) {
    if (typeof entry.name !== "string" || typeof entry.value !== "string") {
      throw new PlanError("secretValues entries need a name and value");
    }
    if (!declaredSecrets.has(entry.name)) {
      throw new PlanError(`Secret "${entry.name}" is not declared in runtime.secrets`);
    }
    if (secretValues.has(entry.name)) {
      throw new PlanError(`Duplicate secret value for "${entry.name}"`);
    }
    secretValues.set(entry.name, entry.value);
  }
  if (secretValues.size > 0 && options.secretsDir === undefined) {
    throw new PlanError("secretsDir is required to write secret values");
  }
  const secrets: BotConfigSecretPreview[] = [];
  for (const name of [...(newSpec.runtime.secrets ?? [])].sort()) {
    const value = secretValues.get(name);
    if (value !== undefined) {
      const source = resolveSecretSource(options.secretsDir as string, botName, name);
      // Validate confinement through the real path of an existing ancestor.
      let ancestor = path.dirname(source);
      while (!existsSync(ancestor)) ancestor = path.dirname(ancestor);
      const realAncestor = awaitRealpath(ancestor);
      const realSecretsRoot = awaitRealpath(path.resolve(options.secretsDir as string));
      if (isOutside(realSecretsRoot, realAncestor)) {
        throw new PlanError(`Secret source path escapes secretsDir: ${name}`);
      }
      secrets.push({
        name,
        source: `bots/${botName}/${name}`,
        willWrite: true,
        sha256: hashSecret(Buffer.from(value, "utf8")),
      });
    } else {
      secrets.push({
        name,
        source: `bots/${botName}/${name}`,
        willWrite: false,
        sha256: null,
      });
    }
  }

  const library = loadSkillsLibrary(foldRoot);
  let nextSkills: ReturnType<typeof loadSkillsLibrary>["skills"] | null = null;
  let skillsChanged = false;
  let skillsFilePreview: BotConfigFilePreview | null = null;
  if (request.skills !== undefined) {
    const libNames = new Set(library.skills.map((skill) => skill.name));
    const seen = new Set<string>();
    for (const grant of request.skills) {
      if (!libNames.has(grant.name)) throw new PlanError(`Skill "${grant.name}" is not in the skills library`);
      if (grant.access !== "read-only" && grant.access !== "read-write") {
        throw new PlanError("Skill grant access must be read-only or read-write");
      }
      if (seen.has(grant.name)) throw new PlanError(`Duplicate skill grant "${grant.name}"`);
      seen.add(grant.name);
    }
    const updated = library.skills.map((skill) => {
      const grant = request.skills?.find((entry) => entry.name === skill.name);
      const existing = skill.grants.find((entry) => entry.bot === botName);
      if (grant === undefined) {
        return existing === undefined
          ? skill
          : { ...skill, grants: skill.grants.filter((entry) => entry.bot !== botName) };
      }
      if (existing === undefined) {
        return { ...skill, grants: [...skill.grants, { bot: botName, access: grant.access }] };
      }
      if (existing.access === grant.access) return skill;
      return {
        ...skill,
        grants: skill.grants.map((entry) =>
          entry.bot === botName ? { bot: botName, access: grant.access } : entry,
        ),
      };
    });
    const nextContent = serializeSkillsLibrary(updated);
    const skillsPath = path.join(foldRoot, "skills.yaml");
    const oldSkillsContent = existsSync(skillsPath) ? readFileSync(skillsPath, "utf8") : "";
    if (nextContent !== oldSkillsContent) {
      skillsChanged = true;
      nextSkills = updated;
      skillsFilePreview = {
        path: "skills.yaml",
        kind: "skills",
        changed: true,
        oldSha256: oldSkillsContent === "" ? null : hashPrompt(oldSkillsContent),
        newSha256: hashPrompt(nextContent),
        patch: createPatch("skills.yaml", oldSkillsContent, nextContent),
      };
    }
  }

  const specChanged = normalizedSpecContent !== oldSpecContent;
  const files: BotConfigFilePreview[] = [
    {
      path: specRelativePath,
      kind: "bot",
      changed: specChanged,
      oldSha256: oldSpecSha,
      newSha256: newSpecSha,
      patch: specChanged
        ? createPatch(specRelativePath, oldSpecContent, normalizedSpecContent)
        : null,
    },
  ];
  if (skillsFilePreview !== null) files.push(skillsFilePreview);
  return {
    spec: newSpec,
    specContent: normalizedSpecContent,
    oldSpecContent,
    specPath,
    specRelativePath,
    files,
    secrets,
    secretValues,
    skillsChanged,
    nextSkills,
    findings: parsed.findings.filter((finding) => finding.severity === "warning").map((finding) => ({
      code: finding.code,
      severity: "warning" as const,
      message: finding.message,
      ...(finding.field !== undefined ? { field: finding.field } : {}),
    })),
    changed: specChanged || skillsChanged || secretValues.size > 0,
  };
}

import { realpathSync } from "node:fs";
function awaitRealpath(target: string): string {
  if (!existsSync(target)) return path.resolve(target);
  return realpathSync.native(target);
}

function atomicWrite(file: string, content: string, mode: number): void {
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, content, { mode });
  chmodSync(temp, mode);
  renameSync(temp, file);
}

function backupFile(
  stateRoot: string,
  relative: string,
  sourceFile: string,
  when: Date,
): string | undefined {
  if (!existsSync(sourceFile)) return undefined;
  const stamp = when.toISOString().replace(/[:.]/g, "-");
  const rel = path.posix.join("fold-backups", stamp, relative);
  const target = path.resolve(stateRoot, rel);
  if (isOutside(path.resolve(stateRoot), target)) {
    throw new PlanError("Backup path escapes state root");
  }
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  chmodSync(path.dirname(target), 0o700);
  writeFileSync(target, readFileSync(sourceFile), { mode: 0o600 });
  chmodSync(target, 0o600);
  return rel;
}

function appendHistory(stateRoot: string, entry: HistoryEntry): void {
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  const file = path.join(stateRoot, "history.jsonl");
  appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

export function previewBotConfigUpdate(
  foldRoot: string,
  botName: string,
  request: BotConfigUpdateRequest,
  options: { stateRoot: string; secretsDir?: string },
): BotConfigPreviewResult {
  const plan = planBotConfigUpdate(foldRoot, botName, request, options);
  return {
    ok: true,
    preview: true,
    bot: botName,
    changed: plan.changed,
    files: plan.files,
    secrets: plan.secrets,
    findings: plan.findings,
    specSha256: hashPrompt(plan.specContent),
  };
}

export function updateBotConfig(
  foldRootInput: string,
  botName: string,
  request: BotConfigUpdateRequest,
  options: { stateRoot: string; secretsDir?: string; actor?: string; now?: Date },
): BotConfigUpdateResult {
  const foldRoot = path.resolve(foldRootInput);
  const plan = planBotConfigUpdate(foldRoot, botName, request, options);
  const when = options.now ?? new Date();
  const actor = options.actor ?? process.env.USER ?? "unknown";
  if (!plan.changed) {
    return {
      ok: true,
      preview: false,
      bot: botName,
      changed: false,
      files: plan.files,
      secrets: plan.secrets,
      findings: plan.findings,
      specSha256: hashPrompt(plan.specContent),
      timestamp: when.toISOString(),
      secretsChanged: 0,
    };
  }
  const backup = backupFile(options.stateRoot, plan.specRelativePath, plan.specPath, when);
  const mode = existsSync(plan.specPath) ? statSync(plan.specPath).mode & 0o777 : 0o644;
  atomicWrite(plan.specPath, plan.specContent, mode);
  if (plan.skillsChanged && plan.nextSkills !== null) {
    saveSkillsLibrary(foldRoot, plan.nextSkills, {
      stateRoot: options.stateRoot,
      actor,
      now: when,
    });
  }
  const writtenSecrets: Array<{ name: string; sha256: string | null; written: boolean }> = [];
  for (const secret of plan.secrets) {
    const value = plan.secretValues.get(secret.name);
    if (value === undefined) {
      writtenSecrets.push({ name: secret.name, sha256: null, written: false });
      continue;
    }
    if (options.secretsDir === undefined) {
      throw new PlanError("secretsDir is required to write secret values");
    }
    const target = resolveSecretSource(options.secretsDir, botName, secret.name);
    const dir = path.dirname(target);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    atomicWrite(target, value, 0o600);
    chmodSync(target, 0o600);
    writtenSecrets.push({ name: secret.name, sha256: secret.sha256, written: true });
  }
  appendHistory(options.stateRoot, {
    timestamp: when.toISOString(),
    actor,
    action: "edit-config",
    changedBots: [botName],
    actions: [],
    backups: backup !== undefined ? [backup] : [],
    bot: botName,
    files: plan.files.map((file) => file.path),
    oldSha256: plan.files[0]?.oldSha256 ?? undefined,
    newSha256: plan.files[0]?.newSha256,
    ...(writtenSecrets.length > 0 ? { secrets: writtenSecrets } : {}),
  });
  return {
    ok: true,
    preview: false,
    bot: botName,
    changed: true,
    files: plan.files,
    secrets: plan.secrets,
    findings: plan.findings,
    specSha256: hashPrompt(plan.specContent),
    timestamp: when.toISOString(),
    ...(backup !== undefined ? { backup } : {}),
    secretsChanged: writtenSecrets.filter((entry) => entry.written).length,
  };
}
