import {
  accessSync,
  appendFileSync,
  chmodSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { parseDocument } from "yaml";
import type {
  Adapter,
  BotRuntimeRemovalInfo,
  HistoryEntry,
} from "./adapter.ts";
import { hashPrompt, PlanError } from "./plan.ts";
import {
  parseSkillsLibrary,
  serializeSkillsLibrary,
  SKILLS_FILENAME,
  type SkillAccess,
  type SkillDefinition,
} from "./skills.ts";
import { compareText, isOutside } from "./util.ts";

export class BotNotFoundError extends Error {
  readonly bot: string;
  constructor(bot: string) {
    super(`Bot "${bot}" not found in fold`);
    this.name = "BotNotFoundError";
    this.bot = bot;
  }
}

export type RemoveBotFileKind = "spec" | "charter" | "job-prompt" | "skills";

export interface RemoveBotFileEntry {
  /** Path relative to the fold root. */
  path: string;
  kind: RemoveBotFileKind;
  action: "remove" | "update";
  /** Job name for job prompt files. */
  job?: string;
  /** Whether the file currently exists. */
  exists: boolean;
  /** Whether the current content will be backed up under fold-backups/. */
  backup: boolean;
  /** SHA-256 of the current content (null when the file is missing). */
  sha256: string | null;
  /** SHA-256 of the replacement content for "update" entries (skills.yaml). */
  newSha256?: string;
}

export interface RemoveBotSkillGrant {
  skill: string;
  access: SkillAccess;
}

export interface RemoveBotSecretSource {
  name: string;
  /** Path relative to the secrets directory; values are never read. */
  source: string;
  declared: boolean;
  exists: boolean;
}

export interface RemoveBotPromptDir {
  /** Path relative to the fold root. */
  path: string;
  exists: boolean;
  willPrune: boolean;
}

export type RemoveBotRuntimeAction = "remove" | "keep" | "none" | "blocked" | "unsupported";

export interface RemoveBotRuntimePlan {
  /** Whether the operator asked to remove the live runtime. */
  remove: boolean;
  /** Active adapter id, or null when no adapter was configured. */
  adapter: string | null;
  exists: boolean;
  action: RemoveBotRuntimeAction;
  container?: string;
  running?: boolean;
  sharedWith?: string[];
  message?: string;
}

export interface RemoveBotRuntimeResult extends RemoveBotRuntimePlan {
  removed: boolean;
  /** Runtime-state backups relative to the state root. */
  backups: string[];
}

export interface RemoveBotSecretsPlan {
  /** Whether the operator asked to delete per-bot secret source files. */
  remove: boolean;
  /** Whether a secrets directory was configured for inspection. */
  configured: boolean;
  /** Directory relative to the secrets directory: bots/<bot>. */
  dir: string;
  files: RemoveBotSecretSource[];
  /** Number of existing secret source files. */
  count: number;
  message?: string;
}

export interface RemoveBotSecretsResult extends RemoveBotSecretsPlan {
  deleted: boolean;
  /** Deleted secret source paths relative to the secrets directory. */
  deletedFiles: string[];
}

export interface RemoveBotSummary {
  files: number;
  removed: number;
  backups: number;
  skillGrants: number;
  secretFiles: number;
  runtime: RemoveBotRuntimeAction;
}

export interface RemoveBotPreviewResult {
  ok: true;
  preview: true;
  bot: string;
  changed: true;
  files: RemoveBotFileEntry[];
  /** Existing files that will be deleted. */
  removed: string[];
  /** Existing files that will be backed up before removal/update. */
  backupFiles: string[];
  skillGrants: RemoveBotSkillGrant[];
  promptDir: RemoveBotPromptDir;
  secrets: RemoveBotSecretsPlan;
  runtime: RemoveBotRuntimePlan;
  summary: RemoveBotSummary;
}

export interface RemoveBotResult {
  ok: true;
  preview: false;
  bot: string;
  timestamp: string;
  files: RemoveBotFileEntry[];
  removed: string[];
  /** Backup paths relative to the state root (fold + runtime state backups). */
  backups: string[];
  skillGrants: RemoveBotSkillGrant[];
  promptDir: RemoveBotPromptDir;
  secrets: RemoveBotSecretsResult;
  runtime: RemoveBotRuntimeResult;
  summary: RemoveBotSummary;
}

export interface RemoveBotPreviewOptions {
  secretsDir?: string;
  /** Active runtime adapter; when supplied, the live runtime is inspected. */
  adapter?: Adapter;
  /** Remove the bot's live runtime/container (default true). */
  removeRuntime?: boolean;
  /** Delete per-bot secret source files (default true). */
  removeSecrets?: boolean;
}

export interface RemoveBotOptions extends RemoveBotPreviewOptions {
  stateRoot: string;
  actor?: string;
  now?: Date;
}

interface DeclaredPrompt {
  declared: string;
  kind: "charter" | "job-prompt";
  job?: string;
}

interface PlannedFile {
  entry: RemoveBotFileEntry;
  absolute: string;
}

interface FoldRemovalPlan {
  bot: string;
  root: string;
  files: PlannedFile[];
  removedExisting: string[];
  skillGrants: RemoveBotSkillGrant[];
  skills?: {
    absolute: string;
    content: string;
    oldSha256: string;
    newSha256: string;
  };
  promptDir: RemoveBotPromptDir;
  declaredSecrets: string[];
}

const SECRET_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function timestampStamp(when: Date): string {
  return when.toISOString().replace(/[:.]/g, "-");
}

function fsErrorDetail(error: unknown): string {
  if (error instanceof Error) return error.message.split(", ")[0] ?? error.message;
  return String(error);
}

function atomicWrite(file: string, data: string, mode: number): void {
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(temp, data, { mode });
    chmodSync(temp, mode);
    renameSync(temp, file);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // Best-effort temp cleanup; surface the original write error.
    }
    throw error;
  }
}

function appendHistory(stateRoot: string, entry: HistoryEntry): void {
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  const file = path.join(stateRoot, "history.jsonl");
  appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

function backupFile(
  stateRoot: string,
  relative: string,
  sourceFile: string,
  when: Date,
): string {
  const stateRootResolved = path.resolve(stateRoot);
  const rel = path.posix.join("fold-backups", timestampStamp(when), relative);
  const target = path.resolve(stateRootResolved, rel);
  if (isOutside(stateRootResolved, target)) {
    throw new PlanError("Backup path escapes the state root");
  }
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  chmodSync(path.dirname(target), 0o700);
  writeFileSync(target, readFileSync(sourceFile), { mode: 0o600 });
  chmodSync(target, 0o600);
  return rel;
}

function confineDeclaredPath(foldRoot: string, declared: string, label: string): string {
  if (declared.includes("\0")) throw new PlanError(`${label} contains a NUL byte`);
  if (path.isAbsolute(declared) || path.win32.isAbsolute(declared)) {
    throw new PlanError(`${label} must be relative to the fold root: ${declared}`);
  }
  const root = path.resolve(foldRoot);
  const candidate = path.resolve(root, declared);
  if (isOutside(root, candidate)) {
    throw new PlanError(`${label} escapes the fold root: ${declared}`);
  }
  const rootReal = realpathSync.native(root);
  let ancestor = candidate;
  const exists = existsSync(ancestor);
  while (!existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  const ancestorReal = realpathSync.native(ancestor);
  if (isOutside(rootReal, ancestorReal)) {
    throw new PlanError(`${label} resolves through a symlink outside the fold root: ${declared}`);
  }
  if (exists) {
    const linkStats = lstatSync(candidate);
    if (linkStats.isSymbolicLink()) {
      throw new PlanError(`${label} must not be a symlink: ${declared}`);
    }
    if (!statSync(candidate).isFile()) {
      throw new PlanError(`${label} must be a regular file: ${declared}`);
    }
  }
  return candidate;
}

interface DiscoveredSpec {
  file: string;
  relative: string;
  raw: Record<string, unknown>;
}

function discoverBotSpec(foldRoot: string, botName: string): DiscoveredSpec {
  const botsDir = path.join(foldRoot, "bots");
  let entries;
  try {
    entries = readdirSync(botsDir, { withFileTypes: true });
  } catch (error) {
    throw new PlanError(
      `Cannot read bots directory to remove bot "${botName}": ${fsErrorDetail(error)}`,
    );
  }
  const candidates = entries
    .filter((entry) => (entry.isFile() || entry.isSymbolicLink()) && /\.ya?ml$/i.test(entry.name))
    .map((entry) => entry.name)
    .sort(compareText);
  let invalidMatchingStem: string | undefined;
  for (const fileName of candidates) {
    const relative = `bots/${fileName}`;
    const file = path.join(botsDir, fileName);
    let source: string;
    try {
      source = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    let document;
    try {
      document = parseDocument(source, { strict: true });
    } catch {
      if (fileName.replace(/\.ya?ml$/i, "") === botName) invalidMatchingStem = relative;
      continue;
    }
    if (document.errors.length > 0) {
      if (fileName.replace(/\.ya?ml$/i, "") === botName) invalidMatchingStem = relative;
      continue;
    }
    let raw: unknown;
    try {
      raw = document.toJS();
    } catch {
      continue;
    }
    if (!isRecord(raw) || !isRecord(raw.metadata)) continue;
    if (raw.metadata.name === botName) {
      confineDeclaredPath(foldRoot, relative, `Spec path for bot "${botName}"`);
      return { file, relative, raw };
    }
  }
  if (invalidMatchingStem !== undefined) {
    throw new PlanError(
      `Bot spec ${invalidMatchingStem} is not valid YAML; fix or remove it manually`,
    );
  }
  throw new BotNotFoundError(botName);
}

function declaredPrompts(raw: Record<string, unknown>, botName: string): DeclaredPrompt[] {
  const prompts = raw.prompts;
  if (!isRecord(prompts)) {
    throw new PlanError(`Bot "${botName}" has no prompts mapping in its spec`);
  }
  const declared: DeclaredPrompt[] = [];
  if (typeof prompts.charter !== "string" || prompts.charter.trim() === "") {
    throw new PlanError(`Bot "${botName}" has no declared charter prompt path`);
  }
  declared.push({ declared: prompts.charter.trim(), kind: "charter" });
  if (Array.isArray(prompts.jobs)) {
    for (const job of prompts.jobs) {
      if (!isRecord(job)) continue;
      if (typeof job.prompt !== "string" || job.prompt.trim() === "") continue;
      declared.push({
        declared: job.prompt.trim(),
        kind: "job-prompt",
        ...(typeof job.name === "string" && job.name.trim() !== "" ? { job: job.name } : {}),
      });
    }
  }
  return declared;
}

function declaredSecretNames(raw: Record<string, unknown>): string[] {
  if (!isRecord(raw.runtime) || !Array.isArray(raw.runtime.secrets)) return [];
  return raw.runtime.secrets.filter(
    (entry): entry is string => typeof entry === "string" && SECRET_NAME_RE.test(entry),
  );
}

function collectSecretSources(
  botName: string,
  declared: string[],
  secretsDir: string | undefined,
): RemoveBotSecretSource[] {
  const byName = new Map<string, RemoveBotSecretSource>();
  const secretsRoot = secretsDir !== undefined ? path.resolve(secretsDir) : undefined;
  const botSecretDir =
    secretsRoot !== undefined ? path.join(secretsRoot, "bots", botName) : undefined;
  const insideBotDir = (dir: string): boolean => {
    if (secretsRoot === undefined) return false;
    try {
      const secretsReal = existsSync(secretsRoot)
        ? realpathSync.native(secretsRoot)
        : path.dirname(realpathSync.native(existsSync(dir) ? dir : secretsRoot));
      if (existsSync(dir)) {
        const dirReal = realpathSync.native(dir);
        if (!isOutside(secretsReal, dirReal)) return true;
        // A symlinked bot dir that points outside the secrets dir is never followed.
        return false;
      }
      return !isOutside(secretsReal, realpathSync.native(secretsRoot));
    } catch {
      return false;
    }
  };
  const confine = (name: string): string | null => {
    if (secretsRoot === undefined || botSecretDir === undefined) return null;
    if (!SECRET_NAME_RE.test(name)) return null;
    const candidate = path.resolve(botSecretDir, name);
    if (isOutside(botSecretDir, candidate)) return null;
    return candidate;
  };
  for (const name of declared) {
    const target = confine(name);
    let exists = false;
    if (target !== null && existsSync(target)) {
      try {
        if (insideBotDir(botSecretDir!)) {
          const botReal = realpathSync.native(botSecretDir!);
          const targetReal = realpathSync.native(target);
          exists = !isOutside(botReal, targetReal) && statSync(targetReal).isFile();
        }
      } catch {
        exists = false;
      }
    }
    byName.set(name, {
      name,
      source: `bots/${botName}/${name}`,
      declared: true,
      exists,
    });
  }
  if (botSecretDir !== undefined && existsSync(botSecretDir) && insideBotDir(botSecretDir)) {
    try {
      const dirStats = lstatSync(botSecretDir);
      if (!dirStats.isSymbolicLink() && dirStats.isDirectory()) {
        const dirReal = realpathSync.native(botSecretDir);
        for (const entry of readdirSync(botSecretDir, { withFileTypes: true })) {
          if (byName.has(entry.name)) continue;
          if (!entry.isFile() && !entry.isSymbolicLink()) continue;
          if (!SECRET_NAME_RE.test(entry.name)) continue;
          const sourcePath = path.join(botSecretDir, entry.name);
          let exists = false;
          try {
            const sourceReal = realpathSync.native(sourcePath);
            exists = !isOutside(dirReal, sourceReal) && statSync(sourceReal).isFile();
          } catch {
            exists = false;
          }
          byName.set(entry.name, {
            name: entry.name,
            source: `bots/${botName}/${entry.name}`,
            declared: false,
            exists,
          });
        }
      }
    } catch {
      // Missing or unreadable secret directory: nothing extra to report.
    }
  }
  return [...byName.values()].sort((a, b) => compareText(a.name, b.name));
}

function prunePlan(
  foldRoot: string,
  botName: string,
  removedExisting: string[],
): RemoveBotPromptDir {
  const relative = path.posix.join("prompts", botName);
  const absolute = path.resolve(foldRoot, relative);
  if (isOutside(path.resolve(foldRoot), absolute) || !existsSync(absolute)) {
    return { path: relative, exists: false, willPrune: false };
  }
  const stats = lstatSync(absolute);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    return { path: relative, exists: false, willPrune: false };
  }
  try {
    const rootReal = realpathSync.native(foldRoot);
    const dirReal = realpathSync.native(absolute);
    if (isOutside(rootReal, dirReal)) {
      return { path: relative, exists: false, willPrune: false };
    }
    const entries = readdirSync(absolute);
    const removedSet = new Set(removedExisting);
    const willPrune = entries.every((entry) =>
      removedSet.has(path.posix.join(relative, entry)),
    );
    return { path: relative, exists: true, willPrune };
  } catch {
    return { path: relative, exists: false, willPrune: false };
  }
}

function planFoldRemoval(foldRootInput: string, botName: string): FoldRemovalPlan {
  const root = path.resolve(foldRootInput);
  if (typeof botName !== "string" || botName.trim() === "") {
    throw new PlanError("bot name is required");
  }
  const spec = discoverBotSpec(root, botName);
  const specSha = hashPrompt(readFileSync(spec.file, "utf8"));
  const planned: PlannedFile[] = [
    {
      entry: {
        path: spec.relative,
        kind: "spec",
        action: "remove",
        exists: true,
        backup: true,
        sha256: specSha,
      },
      absolute: spec.file,
    },
  ];
  const seen = new Set<string>([spec.relative]);

  for (const prompt of declaredPrompts(spec.raw, botName)) {
    const absolute = confineDeclaredPath(root, prompt.declared, "Prompt path");
    const relative = path.relative(root, absolute).split(path.sep).join("/");
    if (seen.has(relative)) continue;
    seen.add(relative);
    const exists = existsSync(absolute);
    planned.push({
      entry: {
        path: relative,
        kind: prompt.kind,
        action: "remove",
        ...(prompt.job !== undefined ? { job: prompt.job } : {}),
        exists,
        backup: exists,
        sha256: exists ? hashPrompt(readFileSync(absolute, "utf8")) : null,
      },
      absolute,
    });
  }

  const skillGrants: RemoveBotSkillGrant[] = [];
  let skills: FoldRemovalPlan["skills"];
  const skillsFile = path.join(root, SKILLS_FILENAME);
  if (existsSync(skillsFile)) {
    let parsedLibrary: SkillDefinition[] | null = null;
    try {
      const document = parseDocument(readFileSync(skillsFile, "utf8"), { strict: true });
      if (document.errors.length > 0) {
        throw new Error(document.errors[0].message);
      }
      const parsed = parseSkillsLibrary(document.toJS() as unknown);
      const errors = parsed.findings.filter((finding) => finding.severity === "error");
      if (errors.length > 0) throw new Error(errors.map((finding) => finding.message).join("; "));
      parsedLibrary = parsed.skills;
    } catch (error) {
      throw new PlanError(
        `Cannot safely remove "${botName}" because ${SKILLS_FILENAME} is invalid: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    const updated = parsedLibrary.map((skill) => {
      const dropped: RemoveBotSkillGrant[] = [];
      const grants = skill.grants.filter((grant) => {
        if (grant.bot !== botName) return true;
        dropped.push({ skill: skill.name, access: grant.access });
        return false;
      });
      for (const grant of dropped) skillGrants.push(grant);
      return { ...skill, grants };
    });
    if (skillGrants.length > 0) {
      const oldContent = readFileSync(skillsFile, "utf8");
      const newContent = serializeSkillsLibrary(updated);
      const oldSha256 = hashPrompt(oldContent);
      const newSha256 = hashPrompt(newContent);
      skills = { absolute: skillsFile, content: newContent, oldSha256, newSha256 };
      planned.push({
        entry: {
          path: SKILLS_FILENAME,
          kind: "skills",
          action: "update",
          exists: true,
          backup: true,
          sha256: oldSha256,
          newSha256,
        },
        absolute: skillsFile,
      });
    }
  }

  const removedExisting = planned
    .filter((file) => file.entry.action === "remove" && file.entry.exists)
    .map((file) => file.entry.path);
  const promptDir = prunePlan(root, botName, removedExisting);
  return {
    bot: botName,
    root,
    files: planned,
    removedExisting,
    skillGrants,
    ...(skills !== undefined ? { skills } : {}),
    promptDir,
    declaredSecrets: declaredSecretNames(spec.raw),
  };
}

interface RuntimeInspection {
  info: BotRuntimeRemovalInfo;
  removable: boolean;
}

async function inspectRuntimeRemoval(
  adapter: Adapter | undefined,
  botName: string,
): Promise<RuntimeInspection> {
  if (adapter === undefined) {
    return {
      info: { bot: botName, adapter: "", exists: false },
      removable: false,
    };
  }
  if (typeof adapter.runtimeRemovalInfo === "function") {
    try {
      const info = await adapter.runtimeRemovalInfo(botName);
      return { info, removable: typeof adapter.removeBotRuntime === "function" };
    } catch (error) {
      return {
        info: {
          bot: botName,
          adapter: adapter.id,
          exists: false,
          reason: `Cannot inspect the live runtime for "${botName}": ${
            error instanceof Error ? error.message : String(error)
          }`,
        },
        removable: typeof adapter.removeBotRuntime === "function",
      };
    }
  }
  // Fallback for adapters without a dedicated removal hook: inspect the snapshot.
  let snapshot;
  try {
    snapshot = await adapter.inspect();
  } catch (error) {
    return {
      info: {
        bot: botName,
        adapter: adapter.id,
        exists: false,
        reason: `Cannot inspect the live runtime for "${botName}": ${
          error instanceof Error ? error.message : String(error)
        }`,
      },
      removable: false,
    };
  }
  const live = snapshot.bots.find((bot) => bot.name === botName);
  if (live === undefined) {
    return { info: { bot: botName, adapter: adapter.id, exists: false }, removable: false };
  }
  const sharedWith = (live.container?.bots ?? []).filter((name) => name !== botName);
  const reason =
    sharedWith.length > 0
      ? `Container "${live.container?.name ?? "unknown"}" is shared with other bots (${sharedWith.join(", ")}); refusing to remove it. Remove the other bots first.`
      : `Runtime removal is not supported by the ${adapter.id} adapter`;
  const info: BotRuntimeRemovalInfo = {
    bot: botName,
    adapter: adapter.id,
    exists: true,
    ...(live.container?.name !== undefined ? { container: live.container.name } : {}),
    ...(live.container?.running !== undefined ? { running: live.container.running } : {}),
    ...(sharedWith.length > 0 ? { sharedWith } : {}),
    reason,
  };
  return { info, removable: sharedWith.length === 0 && typeof adapter.removeBotRuntime === "function" };
}

function runtimePlanFromInspection(
  inspection: RuntimeInspection,
  adapter: Adapter | undefined,
  removeRuntime: boolean,
): RemoveBotRuntimePlan {
  const { info, removable } = inspection;
  const base: RemoveBotRuntimePlan = {
    remove: removeRuntime,
    adapter: adapter?.id ?? null,
    exists: info.exists,
    action: "none",
    ...(info.container !== undefined ? { container: info.container } : {}),
    ...(info.running !== undefined ? { running: info.running } : {}),
    ...(info.sharedWith !== undefined ? { sharedWith: info.sharedWith } : {}),
  };
  if (adapter === undefined) {
    return {
      ...base,
      action: removeRuntime && info.reason !== undefined ? "unsupported" : removeRuntime ? "none" : "keep",
      message: info.reason ?? "No runtime adapter selected for removal",
    };
  }
  if (!removeRuntime) {
    return {
      ...base,
      action: info.exists ? "keep" : "none",
      message: info.exists
        ? `Live runtime kept (${info.container ?? "runtime state"})`
        : "No live runtime found",
    };
  }
  if (!info.exists) {
    return {
      ...base,
      action: info.reason !== undefined ? "blocked" : "none",
      message: info.reason ?? "No live runtime found",
    };
  }
  if (info.reason !== undefined || !removable) {
    return {
      ...base,
      action: !removable && info.reason === undefined ? "unsupported" : "blocked",
      message:
        info.reason ??
        `Runtime removal is not supported by the ${adapter.id} adapter`,
    };
  }
  return {
    ...base,
    action: "remove",
    message:
      info.container !== undefined
        ? `Container "${info.container}" will be removed`
        : "Live runtime state will be removed",
  };
}

function secretsPlanFromSources(
  botName: string,
  declared: string[],
  secretsDir: string | undefined,
  removeSecrets: boolean,
): RemoveBotSecretsPlan {
  const configured = secretsDir !== undefined;
  const files = collectSecretSources(botName, declared, secretsDir);
  const count = files.filter((file) => file.exists).length;
  const plan: RemoveBotSecretsPlan = {
    remove: removeSecrets,
    configured,
    dir: `bots/${botName}`,
    files,
    count,
  };
  if (!configured) {
    return { ...plan, message: "No secrets directory configured; per-bot secret sources were not inspected" };
  }
  if (count === 0) {
    return { ...plan, message: "No per-bot secret source files found" };
  }
  return {
    ...plan,
    message: removeSecrets
      ? `${count} per-bot secret source file${count === 1 ? "" : "s"} will be deleted`
      : `${count} per-bot secret source file${count === 1 ? "" : "s"} kept`,
  };
}

function buildSummary(
  files: RemoveBotFileEntry[],
  removed: string[],
  backups: number,
  skillGrants: RemoveBotSkillGrant[],
  secrets: RemoveBotSecretsPlan,
  runtime: RemoveBotRuntimePlan,
): RemoveBotSummary {
  return {
    files: files.length,
    removed: removed.length,
    backups,
    skillGrants: skillGrants.length,
    secretFiles: secrets.count,
    runtime: runtime.action,
  };
}

function previewPayload(
  fold: FoldRemovalPlan,
  secrets: RemoveBotSecretsPlan,
  runtime: RemoveBotRuntimePlan,
): RemoveBotPreviewResult {
  const files = fold.files.map((file) => file.entry);
  const backupFiles = files
    .filter((file) => file.exists && file.backup)
    .map((file) => file.path);
  return {
    ok: true,
    preview: true,
    bot: fold.bot,
    changed: true,
    files,
    removed: [...fold.removedExisting],
    backupFiles,
    skillGrants: [...fold.skillGrants],
    promptDir: { ...fold.promptDir },
    secrets,
    runtime,
    summary: buildSummary(files, fold.removedExisting, backupFiles.length, fold.skillGrants, secrets, runtime),
  };
}

export async function previewRemoveBot(
  foldRoot: string,
  botName: string,
  options: RemoveBotPreviewOptions = {},
): Promise<RemoveBotPreviewResult> {
  const fold = planFoldRemoval(foldRoot, botName);
  const removeRuntime = options.removeRuntime !== false;
  const removeSecrets = options.removeSecrets !== false;
  const inspection = await inspectRuntimeRemoval(options.adapter, botName);
  const runtime = runtimePlanFromInspection(inspection, options.adapter, removeRuntime);
  const secrets = secretsPlanFromSources(botName, fold.declaredSecrets, options.secretsDir, removeSecrets);
  return previewPayload(fold, secrets, runtime);
}

function assertWritableDir(dir: string, label: string, action: string): void {
  try {
    accessSync(dir, fsConstants.W_OK | fsConstants.X_OK);
  } catch (error) {
    throw new PlanError(
      `Cannot ${action} ${label}: directory is not writable (${fsErrorDetail(error)}). Nothing was removed.`,
    );
  }
}

function confineSecretBotDir(
  secretsDir: string,
  botName: string,
): { root: string; dir: string } | null {
  const root = path.resolve(secretsDir);
  const dir = path.resolve(root, "bots", botName);
  if (isOutside(root, dir)) {
    throw new PlanError(`Secret source directory escapes the secrets root: bots/${botName}`);
  }
  if (!existsSync(dir)) return null;
  const stats = lstatSync(dir);
  if (stats.isSymbolicLink()) {
    throw new PlanError(`Secret source directory must not be a symlink: bots/${botName}`);
  }
  if (!stats.isDirectory()) {
    throw new PlanError(`Secret source path is not a directory: bots/${botName}`);
  }
  const rootReal = existsSync(root) ? realpathSync.native(root) : root;
  const dirReal = realpathSync.native(dir);
  if (isOutside(rootReal, dirReal)) {
    throw new PlanError(
      `Secret source directory resolves outside the secrets root: bots/${botName}`,
    );
  }
  return { root, dir };
}

export async function removeBot(
  foldRootInput: string,
  botName: string,
  options: RemoveBotOptions,
): Promise<RemoveBotResult> {
  const fold = planFoldRemoval(foldRootInput, botName);
  const when = options.now ?? new Date();
  const actor = options.actor ?? process.env.USER ?? "unknown";
  const timestamp = when.toISOString();
  const removeRuntime = options.removeRuntime !== false;
  const removeSecrets = options.removeSecrets !== false;
  const inspection = await inspectRuntimeRemoval(options.adapter, botName);
  const runtimePlan = runtimePlanFromInspection(inspection, options.adapter, removeRuntime);
  const secretsPlan = secretsPlanFromSources(
    botName,
    fold.declaredSecrets,
    options.secretsDir,
    removeSecrets,
  );

  if (removeRuntime && runtimePlan.exists && (runtimePlan.action === "blocked" || runtimePlan.action === "unsupported")) {
    throw new PlanError(
      runtimePlan.message ?? `Cannot remove the live runtime for "${botName}"`,
    );
  }
  if (removeRuntime && runtimePlan.action === "remove" && options.adapter?.removeBotRuntime === undefined) {
    throw new PlanError(`Runtime removal is not supported by the ${options.adapter?.id ?? "selected"} adapter`);
  }

  // Preflight fold writes before touching anything.
  for (const file of fold.files) {
    if (file.entry.action === "remove" && file.entry.exists) {
      assertWritableDir(path.dirname(file.absolute), file.entry.path, "modify");
    }
  }
  if (fold.skills !== undefined) {
    assertWritableDir(path.dirname(fold.skills.absolute), SKILLS_FILENAME, "modify");
  }

  // Preflight secret-source deletion.
  let secretDirToDelete: string | null = null;
  const existingSecretSources = secretsPlan.files.filter((file) => file.exists);
  if (secretsPlan.remove && secretsPlan.count > 0 && options.secretsDir !== undefined) {
    const confined = confineSecretBotDir(options.secretsDir, botName);
    if (confined !== null) {
      assertWritableDir(
        path.dirname(confined.dir),
        `secret source directory bots/${botName}`,
        "delete",
      );
      assertWritableDir(confined.dir, `secret source files under bots/${botName}`, "delete");
      secretDirToDelete = confined.dir;
    }
  }

  // Fold file backups happen before any mutation so a later failure still leaves a restore point.
  const backups: string[] = [];
  for (const file of fold.files) {
    if (!file.entry.exists || !file.entry.backup) continue;
    try {
      backups.push(backupFile(options.stateRoot, file.entry.path, file.absolute, when));
    } catch (error) {
      throw new PlanError(
        `Cannot back up ${file.entry.path} before removing "${fold.bot}": ${
          error instanceof Error ? error.message : String(error)
        }. Nothing was removed.`,
      );
    }
  }

  // 1. Live runtime / container removal.
  let runtimeResult: RemoveBotRuntimeResult = { ...runtimePlan, removed: false, backups: [] };
  if (
    removeRuntime &&
    runtimePlan.action === "remove" &&
    options.adapter?.removeBotRuntime !== undefined
  ) {
    try {
      const removed = await options.adapter.removeBotRuntime(fold.bot);
      runtimeResult = {
        ...runtimePlan,
        removed: removed.removed,
        backups: removed.backups ?? [],
        ...(removed.container !== undefined ? { container: removed.container } : {}),
      };
      if (runtimeResult.backups.length > 0) backups.push(...runtimeResult.backups);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new PlanError(
        `Cannot remove the live runtime for "${fold.bot}": ${detail}. Fold files and secret sources were left intact.`,
      );
    }
  }

  // 2. Per-bot secret source files.
  const secretResult: RemoveBotSecretsResult = {
    ...secretsPlan,
    deleted: false,
    deletedFiles: [],
  };
  if (secretDirToDelete !== null && secretsPlan.remove && existingSecretSources.length > 0) {
    try {
      rmSync(secretDirToDelete, { recursive: true, force: true });
      secretResult.deleted = true;
      secretResult.deletedFiles = existingSecretSources.map((file) => file.source);
    } catch (error) {
      throw new PlanError(
        `Cannot delete secret source files under bots/${fold.bot}: ${fsErrorDetail(error)}. ${
          runtimeResult.removed ? "The live runtime was removed. " : ""
        }Fold files were left intact; fix the permissions and retry.`,
      );
    }
  }

  // 3. Fold desired state: skills.yaml, spec, prompts, empty prompt dir.
  if (fold.skills !== undefined) {
    try {
      atomicWrite(fold.skills.absolute, fold.skills.content, 0o644);
    } catch (error) {
      throw new PlanError(
        `Cannot update ${SKILLS_FILENAME}: ${fsErrorDetail(error)}. Affected files were backed up; remaining fold state and secret files were left in place.`,
      );
    }
  }

  for (const file of fold.files) {
    if (file.entry.action !== "remove" || !file.entry.exists) continue;
    try {
      unlinkSync(file.absolute);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new PlanError(
        `Cannot remove ${file.entry.path}: ${fsErrorDetail(error)}. Backups are under fold-backups/; remaining files were left in place.`,
      );
    }
  }

  if (fold.promptDir.willPrune) {
    try {
      rmdirSync(path.join(fold.root, fold.promptDir.path));
    } catch {
      // Another file arrived or the directory is gone; leave it alone.
    }
  }

  const files = fold.files.map((file) => file.entry);
  const removed = [...fold.removedExisting];
  const recordedPaths = [
    ...removed,
    ...(fold.skills !== undefined ? [SKILLS_FILENAME] : []),
  ];
  const entry: HistoryEntry = {
    timestamp,
    actor,
    action: "remove-bot",
    changedBots: [fold.bot],
    actions: [],
    backups,
    bot: fold.bot,
    files: recordedPaths,
    fileHashes: files
      .filter((file) => file.sha256 !== null && recordedPaths.includes(file.path))
      .map((file) => ({ path: file.path, sha256: file.sha256 as string })),
    ...(fold.skillGrants.length > 0 ? { skillGrants: fold.skillGrants } : {}),
    ...(secretResult.deletedFiles.length > 0
      ? { removedSecrets: secretResult.deletedFiles }
      : {}),
    ...(runtimeResult.removed
      ? {
          runtimeRemoved: {
            adapter: runtimeResult.adapter ?? "unknown",
            ...(runtimeResult.container !== undefined
              ? { container: runtimeResult.container }
              : {}),
          },
        }
      : {}),
  };
  appendHistory(options.stateRoot, entry);

  return {
    ok: true,
    preview: false,
    bot: fold.bot,
    timestamp,
    files,
    removed,
    backups,
    skillGrants: [...fold.skillGrants],
    promptDir: { ...fold.promptDir },
    secrets: secretResult,
    runtime: runtimeResult,
    summary: buildSummary(files, removed, backups.length, fold.skillGrants, secretResult, runtimeResult),
  };
}
