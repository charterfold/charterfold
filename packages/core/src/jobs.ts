import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { createPatch } from "diff";
import { parseDocument, stringify } from "yaml";
import type { HistoryEntry, JobMutationAction } from "./adapter.ts";
import { loadFold, resolvePrompt } from "./fold.ts";
import type { EditOptions } from "./edit.ts";
import { hashPrompt, PlanError } from "./plan.ts";
import { resolveModelPolicies } from "./policy.ts";
import { parseBotSpec } from "./spec.ts";
import type { BotJobSpec, Fold, JobPrecheckSpec, LoadedBot } from "./types.ts";
import { compareText, isOutside } from "./util.ts";

export interface JobAutomation {
  bot: string;
  job: string;
  schedule: string;
  prompt: string;
  timezone: string | null;
  agent: string | null;
  model: string | null;
  effort: string | null;
  runsIn: "new" | "existing";
  precheck: JobPrecheckSpec | null;
  enabled: boolean;
  effectiveModel: string | null;
  modelSource: string;
  effectiveEffort: string | null;
  effortSource: string | null;
  promptSha256: string | null;
}

export interface JobPatch {
  schedule?: string;
  prompt?: string;
  timezone?: string | null;
  agent?: string | null;
  model?: string | null;
  effort?: string | null;
  runsIn?: "new" | "existing" | null;
  precheck?: JobPrecheckSpec | null;
  enabled?: boolean | null;
  promptContent?: string;
}

export interface JobCreateInput extends JobPatch {
  bot: string;
  job: string;
  schedule: string;
  prompt: string;
}

export type JobMutationRequest =
  | ({ action: "create" } & JobCreateInput)
  | ({ action: "update"; bot: string; job: string } & JobPatch)
  | { action: "delete"; bot: string; job: string };

export interface JobPreviewResult {
  action: JobMutationAction;
  bot: string;
  job: string;
  changed: boolean;
  changes: string[];
  before: JobAutomation | null;
  after: JobAutomation | null;
  patch: string | null;
  promptPatch: string | null;
  oldSha256: string | null;
  newSha256: string | null;
  promptOldSha256: string | null;
  promptNewSha256: string | null;
}

export interface JobMutationResult extends JobPreviewResult {
  backup?: string;
  backups: string[];
  timestamp: string;
}

interface RawBotDoc {
  fold: Fold;
  root: string;
  rootReal: string;
  bot: LoadedBot;
  specFile: string;
  specRelativePath: string;
  source: string;
  raw: Record<string, unknown>;
}

interface PromptChange {
  declared: string;
  path: string;
  existed: boolean;
  oldContent: string | null;
  newContent: string;
  changed: boolean;
}

interface MutationPlan {
  action: JobMutationAction;
  bot: string;
  job: string;
  doc: RawBotDoc;
  oldSource: string;
  newSource: string;
  before: JobAutomation | null;
  after: JobAutomation | null;
  changes: string[];
  changed: boolean;
  patch: string | null;
  prompt?: PromptChange;
  promptPatch: string | null;
  oldSha256: string | null;
  newSha256: string | null;
  promptOldSha256: string | null;
  promptNewSha256: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function timestampStamp(when: Date): string {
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

function clonePrecheck(precheck: JobPrecheckSpec | undefined): JobPrecheckSpec | null {
  if (precheck === undefined) return null;
  const copy: JobPrecheckSpec = { command: precheck.command };
  if (precheck.args !== undefined) copy.args = [...precheck.args];
  if (precheck.timeoutSeconds !== undefined) copy.timeoutSeconds = precheck.timeoutSeconds;
  return copy;
}

function normalizePrecheck(precheck: JobPrecheckSpec | undefined): string {
  if (precheck === undefined) return "null";
  return JSON.stringify({
    command: precheck.command,
    args: [...(precheck.args ?? [])],
    timeoutSeconds: precheck.timeoutSeconds ?? null,
  });
}

function normalizedJob(job: BotJobSpec): Record<string, unknown> {
  return {
    schedule: job.schedule,
    prompt: job.prompt,
    timezone: job.timezone ?? null,
    agent: job.agent ?? null,
    model: job.model ?? null,
    effort: job.effort ?? null,
    runsIn: job.runsIn ?? "new",
    precheck: normalizePrecheck(job.precheck),
    enabled: job.enabled ?? true,
  };
}

function jobView(
  botName: string,
  job: BotJobSpec,
  fold: Fold,
  promptSha: string | null,
): JobAutomation {
  const botPolicy = resolveModelPolicies(fold).find((entry) => entry.bot === botName);
  const effectiveModel = job.model ?? botPolicy?.model ?? null;
  const modelSource =
    job.model !== undefined ? "job-exception" : (botPolicy?.source ?? "unresolved");
  const effectiveEffort = job.effort ?? botPolicy?.effort ?? null;
  const effortSource =
    job.effort !== undefined
      ? "job-exception"
      : botPolicy?.effort != null
        ? botPolicy.source === "shared"
          ? "shared"
          : "bot-exception"
        : null;
  const precheck = clonePrecheck(job.precheck);
  return {
    bot: botName,
    job: job.name,
    schedule: job.schedule,
    prompt: job.prompt,
    timezone: job.timezone ?? null,
    agent: job.agent ?? null,
    model: job.model ?? null,
    effort: job.effort ?? null,
    runsIn: job.runsIn ?? "new",
    precheck,
    enabled: job.enabled ?? true,
    effectiveModel,
    modelSource,
    effectiveEffort,
    effortSource,
    promptSha256: promptSha,
  };
}

function promptShaForBot(bot: LoadedBot, jobName: string): string | null {
  const loaded = bot.prompts.jobs.find((job) => job.name === jobName);
  if (loaded === undefined || loaded.prompt.path === null) return null;
  return hashPrompt(readFileSync(loaded.prompt.path, "utf8"));
}

function requireValidFold(foldRoot: string): Fold {
  const fold = loadFold(foldRoot);
  if (!fold.ok) {
    throw new PlanError("Cannot edit jobs of an invalid fold; run 'charterfold validate' first");
  }
  return fold;
}

function findBot(fold: Fold, botName: string): LoadedBot {
  const bot = fold.bots.find((entry) => entry.name === botName);
  if (bot === undefined) {
    throw new PlanError(`Bot "${botName}" not found in fold`);
  }
  return bot;
}

function readRawDoc(fold: Fold, botName: string): RawBotDoc {
  const bot = findBot(fold, botName);
  const root = path.resolve(fold.root);
  const rootReal = realpathSync.native(root);
  const source = readFileSync(bot.specFile, "utf8");
  const document = parseDocument(source, { strict: true });
  if (document.errors.length > 0) {
    throw new PlanError(`Invalid YAML in ${bot.specRelativePath}`);
  }
  const raw = document.toJS() as unknown;
  if (!isRecord(raw)) throw new PlanError(`Invalid bot spec in ${bot.specRelativePath}`);
  if (!isRecord(raw.prompts)) throw new PlanError(`Invalid prompts mapping in ${bot.specRelativePath}`);
  if (raw.prompts.jobs === undefined) raw.prompts.jobs = [];
  if (!Array.isArray(raw.prompts.jobs)) {
    throw new PlanError(`Invalid prompts.jobs list in ${bot.specRelativePath}`);
  }
  return {
    fold,
    root,
    rootReal,
    bot,
    specFile: bot.specFile,
    specRelativePath: bot.specRelativePath,
    source,
    raw,
  };
}

function rawJobs(doc: RawBotDoc): Record<string, unknown>[] {
  return (doc.raw.prompts as { jobs: unknown[] }).jobs as Record<string, unknown>[];
}

function rawJobToSpec(raw: Record<string, unknown>): BotJobSpec {
  return raw as unknown as BotJobSpec;
}

function safeMissingPromptPath(root: string, rootReal: string, declared: string): string {
  if (declared.includes("\0")) throw new PlanError("Prompt path contains a NUL byte");
  if (path.isAbsolute(declared) || path.win32.isAbsolute(declared)) {
    throw new PlanError(`Absolute prompt path is not allowed: ${declared}`);
  }
  const candidate = path.resolve(root, declared);
  if (isOutside(root, candidate)) {
    throw new PlanError(`Prompt path escapes the fold root: ${declared}`);
  }
  let parent = path.dirname(candidate);
  while (!existsSync(parent) && parent !== path.dirname(parent)) {
    parent = path.dirname(parent);
  }
  const parentReal = realpathSync.native(parent);
  if (isOutside(rootReal, parentReal)) {
    throw new PlanError(`Prompt path resolves outside the fold root: ${declared}`);
  }
  return candidate;
}

function validatePromptReference(
  doc: RawBotDoc,
  declared: string,
  field: string,
  allowMissing: boolean,
): { path: string; missing: boolean } {
  if (allowMissing && !existsSync(path.resolve(doc.root, declared))) {
    return { path: safeMissingPromptPath(doc.root, doc.rootReal, declared), missing: true };
  }
  const findings: import("./types.ts").Finding[] = [];
  const resolved = resolvePrompt(
    doc.root,
    doc.rootReal,
    declared,
    doc.bot.name,
    field,
    findings,
  );
  if (findings.some((finding) => finding.severity === "error") || resolved.path === null) {
    throw new PlanError(
      findings.map((finding) => finding.message).join("; ") || `Prompt path is invalid: ${declared}`,
    );
  }
  return { path: resolved.path, missing: false };
}

function applyJobPatch(
  base: Record<string, unknown>,
  patch: JobPatch,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...base };
  const setString = (key: string): void => {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      const value = (patch as Record<string, unknown>)[key];
      if (value === null) delete next[key];
      else if (value !== undefined) next[key] = value;
    }
  };
  for (const key of ["schedule", "prompt", "timezone", "agent", "model", "effort", "runsIn", "enabled"]) {
    setString(key);
  }
  if (Object.prototype.hasOwnProperty.call(patch, "precheck")) {
    if (patch.precheck === null || patch.precheck === undefined) {
      delete next.precheck;
    } else {
      next.precheck = {
        ...patch.precheck,
        ...(patch.precheck.args !== undefined ? { args: [...patch.precheck.args] } : {}),
      };
    }
  }
  return next;
}

function createRawJob(input: JobCreateInput): Record<string, unknown> {
  const job: Record<string, unknown> = {
    name: input.job,
    schedule: input.schedule,
    prompt: input.prompt,
  };
  const optional: Array<keyof JobPatch> = [
    "timezone",
    "agent",
    "model",
    "effort",
    "runsIn",
    "enabled",
  ];
  for (const key of optional) {
    const value = input[key];
    if (value !== undefined && value !== null) job[key] = value;
  }
  if (input.precheck !== undefined && input.precheck !== null) {
    job.precheck = {
      ...input.precheck,
      ...(input.precheck.args !== undefined ? { args: [...input.precheck.args] } : {}),
    };
  }
  return job;
}

function buildMutation(foldRoot: string, request: JobMutationRequest): MutationPlan {
  if (request.bot.trim() === "" || request.job.trim() === "") {
    throw new PlanError("bot and job are required");
  }
  if (
    request.action === "delete" &&
    Object.prototype.hasOwnProperty.call(request, "promptContent")
  ) {
    throw new PlanError("promptContent cannot be supplied when deleting a job");
  }
  const fold = requireValidFold(foldRoot);
  const doc = readRawDoc(fold, request.bot);
  const oldSource = doc.source;
  const jobs = rawJobs(doc);
  const beforeRaw = jobs.find((entry) => entry.name === request.job);
  const beforeJob =
    beforeRaw !== undefined
      ? jobView(doc.bot.name, rawJobToSpec(beforeRaw), fold, promptShaForBot(doc.bot, request.job))
      : null;

  const fieldChanges: string[] = [];
  let afterJobRaw: Record<string, unknown> | undefined;
  let promptContent: string | undefined;
  let botSpecChanged = false;

  if (request.action === "create") {
    if (beforeRaw !== undefined) {
      throw new PlanError(`Job "${request.job}" already exists on bot "${request.bot}"`);
    }
    if (typeof request.schedule !== "string" || typeof request.prompt !== "string") {
      throw new PlanError("schedule and prompt are required when creating a job");
    }
    afterJobRaw = createRawJob(request);
    jobs.push(afterJobRaw);
    promptContent = request.promptContent;
    botSpecChanged = true;
  } else if (request.action === "update") {
    if (beforeRaw === undefined) {
      throw new PlanError(`Job "${request.job}" not found on bot "${request.bot}"`);
    }
    afterJobRaw = applyJobPatch(beforeRaw, request);
    afterJobRaw.name = request.job;
    const beforeNorm = normalizedJob(rawJobToSpec(beforeRaw));
    const afterNorm = normalizedJob(rawJobToSpec(afterJobRaw));
    for (const key of Object.keys(beforeNorm)) {
      if (JSON.stringify(beforeNorm[key]) !== JSON.stringify(afterNorm[key])) {
        fieldChanges.push(key);
      }
    }
    if (fieldChanges.length > 0) {
      const index = jobs.indexOf(beforeRaw);
      jobs[index] = afterJobRaw;
      botSpecChanged = true;
    }
    promptContent = request.promptContent;
  } else {
    if (beforeRaw === undefined) {
      throw new PlanError(`Job "${request.job}" not found on bot "${request.bot}"`);
    }
    const index = jobs.indexOf(beforeRaw);
    jobs.splice(index, 1);
    afterJobRaw = undefined;
    botSpecChanged = true;
  }

  const parsed = parseBotSpec(doc.raw, doc.bot.name);
  const errorFindings = parsed.findings.filter((finding) => finding.severity === "error");
  if (errorFindings.length > 0 || parsed.spec === null) {
    throw new PlanError(
      errorFindings.map((finding) => `${finding.field ?? "job"}: ${finding.message}`).join("; ") ||
        "Invalid job definition",
    );
  }

  const candidateSpec = parsed.spec;
  let prompt: PromptChange | undefined;
  if (request.action !== "delete" && afterJobRaw !== undefined) {
    const afterSpec = rawJobToSpec(afterJobRaw);
    const fieldIndex = candidateSpec.prompts.jobs.findIndex((job) => job.name === request.job);
    const resolved = validatePromptReference(
      doc,
      afterSpec.prompt,
      `prompts.jobs[${Math.max(fieldIndex, 0)}].prompt`,
      promptContent !== undefined,
    );
    if (promptContent !== undefined) {
      const oldContent =
        !resolved.missing && existsSync(resolved.path)
          ? readFileSync(resolved.path, "utf8")
          : null;
      prompt = {
        declared: afterSpec.prompt,
        path: resolved.path,
        existed: !resolved.missing,
        oldContent,
        newContent: promptContent,
        changed: oldContent !== promptContent,
      };
    }
  }

  const promptChanged = request.action !== "delete" && prompt !== undefined && prompt.changed;
  if (request.action === "update" && promptChanged) fieldChanges.push("promptContent");
  const changes =
    request.action === "create"
      ? ["create"]
      : request.action === "delete"
        ? ["delete"]
        : fieldChanges.sort(compareText);

  const changed =
    request.action === "create" || request.action === "delete"
      ? true
      : botSpecChanged || promptChanged;
  const newSource = botSpecChanged && changed
    ? (() => {
        const rendered = stringify(doc.raw);
        return rendered.endsWith("\n") ? rendered : `${rendered}\n`;
      })()
    : oldSource;

  const afterJob =
    request.action === "delete"
      ? null
      : changed && afterJobRaw !== undefined
        ? jobView(
            doc.bot.name,
            rawJobToSpec(afterJobRaw),
            fold,
            prompt !== undefined
              ? hashPrompt(prompt.newContent)
              : promptShaForRawJob(doc, afterJobRaw),
          )
        : beforeJob;

  const patch =
    changed && botSpecChanged
      ? createPatch(doc.specRelativePath, oldSource, newSource, "", "")
      : null;
  const promptPatch =
    promptChanged && prompt !== undefined
      ? createPatch(
          `${doc.bot.name}/${prompt.declared}`,
          prompt.oldContent ?? "",
          prompt.newContent,
          "",
          "",
        )
      : null;

  return {
    action: request.action,
    bot: doc.bot.name,
    job: request.job,
    doc,
    oldSource,
    newSource,
    before: beforeJob,
    after: afterJob,
    changes,
    changed,
    patch,
    prompt: promptChanged ? prompt : undefined,
    promptPatch,
    oldSha256: changed && botSpecChanged ? hashPrompt(oldSource) : null,
    newSha256: changed && botSpecChanged ? hashPrompt(newSource) : null,
    promptOldSha256:
      promptChanged && prompt !== undefined && prompt.oldContent !== null
        ? hashPrompt(prompt.oldContent)
        : null,
    promptNewSha256:
      promptChanged && prompt !== undefined ? hashPrompt(prompt.newContent) : null,
  };
}

function promptShaForRawJob(doc: RawBotDoc, raw: Record<string, unknown>): string | null {
  const declared = raw.prompt;
  if (typeof declared !== "string") return null;
  // Use the validated desired prompt file when it exists, otherwise null.
  try {
    const resolved = validatePromptReference(doc, declared, "prompts.jobs.prompt", true);
    if (resolved.missing) return null;
    return hashPrompt(readFileSync(resolved.path, "utf8"));
  } catch {
    return null;
  }
}

function previewFromPlan(plan: MutationPlan): JobPreviewResult {
  return {
    action: plan.action,
    bot: plan.bot,
    job: plan.job,
    changed: plan.changed,
    changes: plan.changes,
    before: plan.before,
    after: plan.after,
    patch: plan.patch,
    promptPatch: plan.promptPatch,
    oldSha256: plan.oldSha256,
    newSha256: plan.newSha256,
    promptOldSha256: plan.promptOldSha256,
    promptNewSha256: plan.promptNewSha256,
  };
}

export function previewJobMutation(
  foldRootInput: string,
  request: JobMutationRequest,
): JobPreviewResult {
  return previewFromPlan(buildMutation(path.resolve(foldRootInput), request));
}

export function listJobs(
  foldRootInput: string,
  options: { bot?: string } = {},
): JobAutomation[] {
  const fold = requireValidFold(path.resolve(foldRootInput));
  const bots =
    options.bot !== undefined
      ? [findBot(fold, options.bot)]
      : [...fold.bots].sort((a, b) => compareText(a.name, b.name));
  const rows: JobAutomation[] = [];
  for (const bot of bots) {
    for (const job of [...bot.spec.prompts.jobs].sort((a, b) => compareText(a.name, b.name))) {
      rows.push(jobView(bot.name, job, fold, promptShaForBot(bot, job.name)));
    }
  }
  return rows;
}

export function getJob(foldRootInput: string, botName: string, jobName: string): JobAutomation {
  const fold = requireValidFold(path.resolve(foldRootInput));
  const bot = findBot(fold, botName);
  const job = bot.spec.prompts.jobs.find((entry) => entry.name === jobName);
  if (job === undefined) {
    throw new PlanError(`Job "${jobName}" not found on bot "${botName}"`);
  }
  return jobView(bot.name, job, fold, promptShaForBot(bot, jobName));
}

function applyPlan(plan: MutationPlan, options: EditOptions): JobMutationResult {
  const when = options.now ?? new Date();
  const actor = options.actor ?? process.env.USER ?? "unknown";
  const timestamp = when.toISOString();
  if (!plan.changed) {
    return { ...previewFromPlan(plan), backups: [], timestamp };
  }

  const backups: string[] = [];
  if (plan.oldSource !== plan.newSource) {
    const botBackup = backupFile(
      options.stateRoot,
      plan.doc.specRelativePath,
      plan.doc.specFile,
      when,
    );
    if (botBackup !== undefined) backups.push(botBackup);
  }
  if (plan.prompt !== undefined) {
    const promptBackup = backupFile(
      options.stateRoot,
      path.posix.join(plan.bot, plan.prompt.declared),
      plan.prompt.path,
      when,
    );
    if (promptBackup !== undefined) backups.push(promptBackup);
  }

  if (plan.prompt !== undefined) {
    mkdirSync(path.dirname(plan.prompt.path), { recursive: true });
    const mode = plan.prompt.existed ? statSync(plan.prompt.path).mode & 0o777 : 0o644;
    atomicWrite(plan.prompt.path, plan.prompt.newContent, mode === 0 ? 0o644 : mode);
  }

  if (plan.oldSource !== plan.newSource) {
    const botMode = statSync(plan.doc.specFile).mode & 0o777;
    atomicWrite(plan.doc.specFile, plan.newSource, botMode === 0 ? 0o644 : botMode);
  }

  const targetDeclared = plan.prompt?.declared ?? plan.after?.prompt ?? plan.before?.prompt ?? undefined;
  const entry: HistoryEntry = {
    timestamp,
    actor,
    action: "edit-job",
    changedBots: [plan.bot],
    actions: [],
    backups,
    bot: plan.bot,
    job: plan.job,
    jobAction: plan.action,
    changes: plan.changes,
  };
  if (targetDeclared !== undefined) entry.declared = targetDeclared;
  if (plan.oldSha256 !== null) entry.oldSha256 = plan.oldSha256;
  if (plan.newSha256 !== null) entry.newSha256 = plan.newSha256;
  if (plan.promptOldSha256 !== null) entry.promptOldSha256 = plan.promptOldSha256;
  if (plan.promptNewSha256 !== null) entry.promptNewSha256 = plan.promptNewSha256;
  appendHistory(options.stateRoot, entry);

  const result: JobMutationResult = {
    ...previewFromPlan(plan),
    backups,
    timestamp,
  };
  if (backups.length > 0) result.backup = backups[0];
  return result;
}

export function createJob(
  foldRootInput: string,
  input: JobCreateInput,
  options: EditOptions,
): JobMutationResult {
  const plan = buildMutation(path.resolve(foldRootInput), { action: "create", ...input });
  if (!plan.changed) throw new PlanError(`Job "${input.job}" already exists on bot "${input.bot}"`);
  return applyPlan(plan, options);
}

export function updateJob(
  foldRootInput: string,
  botName: string,
  jobName: string,
  patch: JobPatch,
  options: EditOptions,
): JobMutationResult {
  const plan = buildMutation(path.resolve(foldRootInput), {
    action: "update",
    bot: botName,
    job: jobName,
    ...patch,
  });
  return applyPlan(plan, options);
}

export function deleteJob(
  foldRootInput: string,
  botName: string,
  jobName: string,
  options: EditOptions,
): JobMutationResult {
  const plan = buildMutation(path.resolve(foldRootInput), {
    action: "delete",
    bot: botName,
    job: jobName,
  });
  return applyPlan(plan, options);
}
