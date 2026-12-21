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
import { parse as parseYaml } from "yaml";
import type { HistoryEntry } from "./adapter.ts";
import { loadFold } from "./fold.ts";
import { hashPrompt, PlanError } from "./plan.ts";
import { EFFORT_RE, MODEL_POLICY_FILENAME } from "./policy.ts";
import type { Fold } from "./types.ts";
import { compareText, isOutside } from "./util.ts";

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;

export interface EditOptions {
  stateRoot: string;
  actor?: string;
  now?: Date;
  /** Shared effort; undefined preserves the existing value, null/empty clears it. */
  effort?: string | null;
}

export interface PromptSelector {
  bot: string;
  target: "charter" | "job";
  job?: string;
}

export interface PromptContentResult {
  bot: string;
  target: "charter" | "job";
  job?: string;
  declared: string;
  content: string;
  sha256: string;
}

export interface PromptPreviewResult {
  bot: string;
  target: "charter" | "job";
  job?: string;
  declared: string;
  changed: boolean;
  oldSha256: string;
  newSha256: string;
  patch: string | null;
}

export interface PromptEditResult extends PromptPreviewResult {
  backup?: string;
  timestamp: string;
}

export interface SharedModelEditResult {
  model: string;
  effort?: string;
  changed: boolean;
  backup?: string;
  timestamp: string;
}

function existingSharedEffort(content: string | null): string | undefined {
  if (content === null) return undefined;
  try {
    const parsed = parseYaml(content) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const shared = (parsed as Record<string, unknown>).shared;
    if (typeof shared !== "object" || shared === null || Array.isArray(shared)) return undefined;
    const effort = (shared as Record<string, unknown>).effort;
    return typeof effort === "string" && effort.trim().length > 0 ? effort.trim() : undefined;
  } catch {
    return undefined;
  }
}

function backupStamp(when: Date): string {
  return when.toISOString().replace(/[:.]/g, "-");
}

function atomicWrite(file: string, data: string, mode: number): void {
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, data, { mode });
  chmodSync(temp, mode);
  renameSync(temp, file);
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
): string | undefined {
  if (!existsSync(sourceFile)) return undefined;
  const stateRootResolved = path.resolve(stateRoot);
  const rel = path.posix.join("fold-backups", backupStamp(when), relative);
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

function resolvePrompt(fold: Fold, selector: PromptSelector): {
  bot: string;
  target: "charter" | "job";
  job?: string;
  declared: string;
  path: string;
} {
  if (!fold.ok) {
    throw new PlanError("Cannot edit prompts of an invalid fold; run 'charterfold validate' first");
  }
  const bot = fold.bots.find((entry) => entry.name === selector.bot);
  if (bot === undefined) {
    throw new PlanError(`Bot "${selector.bot}" not found in fold`);
  }
  if (selector.target === "charter") {
    const resolved = bot.prompts.charter;
    if (resolved.path === null) {
      throw new PlanError(`Charter prompt for bot "${bot.name}" is unresolved`);
    }
    return {
      bot: bot.name,
      target: "charter",
      declared: resolved.declared,
      path: resolved.path,
    };
  }
  if (selector.target === "job") {
    if (selector.job === undefined) {
      throw new PlanError('job is required for prompt target "job"');
    }
    const job = bot.prompts.jobs.find((candidate) => candidate.name === selector.job);
    if (job === undefined) {
      throw new PlanError(`Job "${selector.job}" not found on bot "${bot.name}"`);
    }
    if (job.prompt.path === null) {
      throw new PlanError(`Job "${job.name}" prompt for bot "${bot.name}" is unresolved`);
    }
    return {
      bot: bot.name,
      target: "job",
      job: job.name,
      declared: job.prompt.declared,
      path: job.prompt.path,
    };
  }
  throw new PlanError("Unsupported prompt target");
}

export function editSharedModel(
  foldRootInput: string,
  modelInput: string,
  options: EditOptions,
): SharedModelEditResult {
  const model = modelInput.trim();
  if (!MODEL_RE.test(model)) {
    throw new PlanError(
      "model must be a non-empty provider/model string without whitespace or shell operators",
    );
  }
  const foldRoot = path.resolve(foldRootInput);
  const when = options.now ?? new Date();
  const actor = options.actor ?? process.env.USER ?? "unknown";
  const target = path.join(foldRoot, MODEL_POLICY_FILENAME);
  const oldContent = existsSync(target) ? readFileSync(target, "utf8") : null;
  let effort: string | undefined;
  if (options.effort === undefined) {
    effort = existingSharedEffort(oldContent);
  } else if (options.effort !== null && options.effort.trim().length > 0) {
    const trimmed = options.effort.trim();
    if (!EFFORT_RE.test(trimmed)) {
      throw new PlanError("effort must be a lowercase identifier");
    }
    effort = trimmed;
  }
  const content = `apiVersion: policy/v1alpha1\nkind: ModelPolicy\nshared:\n  model: ${model}\n${effort !== undefined ? `  effort: ${effort}\n` : ""}`;
  if (oldContent === content) {
    return {
      model,
      ...(effort !== undefined ? { effort } : {}),
      changed: false,
      timestamp: when.toISOString(),
    };
  }
  const backup =
    oldContent !== null
      ? backupFile(options.stateRoot, MODEL_POLICY_FILENAME, target, when)
      : undefined;
  atomicWrite(target, content, 0o644);
  let changedBots: string[] = [];
  try {
    const fold = loadFold(foldRoot);
    changedBots = fold.bots
      .filter((bot) => bot.spec.modelPolicy === "shared")
      .map((bot) => bot.name)
      .sort(compareText);
  } catch {
    changedBots = [];
  }
  appendHistory(options.stateRoot, {
    timestamp: when.toISOString(),
    actor,
    action: "edit-model",
    changedBots,
    actions: [],
    backups: backup !== undefined ? [backup] : [],
    model,
    ...(effort !== undefined ? { effort } : {}),
  });
  const result: SharedModelEditResult = {
    model,
    ...(effort !== undefined ? { effort } : {}),
    changed: true,
    timestamp: when.toISOString(),
  };
  if (backup !== undefined) result.backup = backup;
  return result;
}

export function readPromptContent(
  foldRootInput: string,
  selector: PromptSelector,
): PromptContentResult {
  const foldRoot = path.resolve(foldRootInput);
  const fold = loadFold(foldRoot);
  const ref = resolvePrompt(fold, selector);
  const content = readFileSync(ref.path, "utf8");
  const result: PromptContentResult = {
    bot: ref.bot,
    target: ref.target,
    declared: ref.declared,
    content,
    sha256: hashPrompt(content),
  };
  if (ref.job !== undefined) result.job = ref.job;
  return result;
}

export function previewPromptEdit(
  foldRootInput: string,
  selector: PromptSelector,
  newContent: string,
): PromptPreviewResult {
  const current = readPromptContent(foldRootInput, selector);
  const newSha256 = hashPrompt(newContent);
  const changed = current.sha256 !== newSha256;
  const patch = changed
    ? createPatch(`${current.bot}/${current.declared}`, current.content, newContent, "", "")
    : null;
  const result: PromptPreviewResult = {
    bot: current.bot,
    target: current.target,
    declared: current.declared,
    changed,
    oldSha256: current.sha256,
    newSha256,
    patch,
  };
  if (current.job !== undefined) result.job = current.job;
  return result;
}

export function editPrompt(
  foldRootInput: string,
  selector: PromptSelector,
  newContent: string,
  options: EditOptions,
): PromptEditResult {
  const foldRoot = path.resolve(foldRootInput);
  const preview = previewPromptEdit(foldRoot, selector, newContent);
  const when = options.now ?? new Date();
  const actor = options.actor ?? process.env.USER ?? "unknown";
  if (!preview.changed) {
    return { ...preview, timestamp: when.toISOString() };
  }
  const fold = loadFold(foldRoot);
  const ref = resolvePrompt(fold, selector);
  const backup = backupFile(
    options.stateRoot,
    path.posix.join(ref.bot, ref.declared),
    ref.path,
    when,
  );
  const mode = statSync(ref.path).mode & 0o777;
  atomicWrite(ref.path, newContent, mode === 0 ? 0o644 : mode);
  const entry: HistoryEntry = {
    timestamp: when.toISOString(),
    actor,
    action: "edit-prompt",
    changedBots: [ref.bot],
    actions: [],
    backups: backup !== undefined ? [backup] : [],
    bot: ref.bot,
    target: ref.target,
    declared: ref.declared,
    oldSha256: preview.oldSha256,
    newSha256: preview.newSha256,
  };
  if (ref.job !== undefined) entry.job = ref.job;
  appendHistory(options.stateRoot, entry);
  const result: PromptEditResult = { ...preview, timestamp: when.toISOString() };
  if (backup !== undefined) result.backup = backup;
  return result;
}
