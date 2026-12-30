import {
  chmodSync,
  mkdirSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { EditOptions, PromptEditResult, PromptSelector } from "./edit.ts";
import { editPrompt, previewPromptEdit, readPromptContent } from "./edit.ts";
import { loadFold } from "./fold.ts";
import { PlanError } from "./plan.ts";
import { EFFORT_RE } from "./policy.ts";
import { compareText } from "./util.ts";

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const MAX_TOKENS_LIMIT = 1_000_000;
const RUN_LOG_LIMIT = 50;

export type RewriteMode = "inspect" | "rewrite";
export type RewriteTarget = "charter" | "job";
export type RewriteTargetScope = "charter" | "job" | "both";

export interface RewriteRequest {
  mode?: RewriteMode;
  /** Bot names to include; omitted means every bot in the fold. */
  bots?: string[];
  /** Which prompt kinds to process; defaults to "both". */
  target?: RewriteTargetScope;
  /** Optional job-name filter when target is "job" or "both". */
  jobs?: string[];
  /** Operator instruction for the rewrite/inspect pass. */
  instruction: string;
  /** Explicit model policy override; defaults to the fold's shared policy. */
  model?: string;
  /** Explicit effort override for the model. */
  effort?: string | null;
  /** Optional max output tokens; omitted/null lets the provider/model default apply. */
  maxTokens?: number | null;
}

export interface RewriteModelPolicy {
  model: string;
  effort: string | null;
  source: "request" | "shared";
}

export interface RewriteMessage {
  role: "system" | "user";
  content: string;
}

export interface RewriteTargetInput {
  bot: string;
  target: RewriteTarget;
  job?: string;
  automationId?: string;
  declared: string;
  content: string;
  sha256: string;
}

export interface RewriteBotInput {
  bot: string;
  metadata?: { repo?: string };
  mode: RewriteMode;
  instruction: string;
  model: string;
  effort: string | null;
  maxTokens: number | null;
  targets: Array<{
    target: RewriteTarget;
    job?: string;
    automationId?: string;
    declared: string;
    content: string;
  }>;
  charterReference?: string;
  messages: RewriteMessage[];
}

export interface RewriteProviderItem {
  target: RewriteTarget | "soul" | "automation";
  job?: string;
  automationId?: string;
  summary?: string;
  issues?: string[];
  suggestions?: string[];
  changes?: string[];
  content?: string;
}

export interface RewriteUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface RewriteProviderResult {
  summary?: string;
  items: RewriteProviderItem[];
  usage?: RewriteUsage | null;
}

export interface RewriteProviderOptions {
  onDelta?: (delta: string) => void;
  signal?: AbortSignal;
}

export interface RewriteProvider {
  complete(
    input: RewriteBotInput,
    options?: RewriteProviderOptions,
  ): Promise<RewriteProviderResult> | RewriteProviderResult;
}

export interface RewriteTargetResult {
  bot: string;
  target: RewriteTarget;
  job?: string;
  automationId?: string;
  declared: string;
  ok: boolean;
  error?: string;
  summary: string;
  issues: string[];
  suggestions: string[];
  changes: string[];
  changed: boolean;
  unchanged: boolean;
  oldSha256: string;
  newSha256: string | null;
  originalBytes: number;
  proposedBytes: number;
  originalContent: string;
  proposedContent: string | null;
  patch: string | null;
  usage?: RewriteUsage | null;
}

export interface RewriteBotResult {
  bot: string;
  ok: boolean;
  error?: string;
  summary: string;
  items: RewriteTargetResult[];
  usage?: RewriteUsage | null;
}

export interface RewriteResult {
  mode: RewriteMode;
  target: RewriteTargetScope;
  modelPolicy: RewriteModelPolicy;
  instruction: string;
  maxTokens: number | null;
  bots: RewriteBotResult[];
  summary: {
    totalBots: number;
    totalTargets: number;
    ok: number;
    failed: number;
    changed: number;
    unchanged: number;
  };
}

export interface RewriteApplyProposal {
  bot: string;
  target: RewriteTarget;
  job?: string;
  proposedContent: string;
  /** When present, the current prompt hash must match before anything is written. */
  oldSha256?: string;
}

export interface RewriteApplyResult {
  results: PromptEditResult[];
  changedBots: string[];
  summary: { total: number; changed: number; unchanged: number };
}

export type RewriteProgressEvent =
  | {
      type: "start";
      totalBots: number;
      totalTargets: number;
      mode: RewriteMode;
      modelPolicy: RewriteModelPolicy;
      instruction: string;
      maxTokens: number | null;
    }
  | {
      type: "bot-start";
      index: number;
      totalBots: number;
      bot: string;
      targets: Array<{ target: RewriteTarget; job?: string; declared: string }>;
    }
  | { type: "delta"; index: number; totalBots: number; bot: string; delta: string }
  | { type: "bot-complete"; index: number; totalBots: number; result: RewriteBotResult }
  | { type: "complete"; result: RewriteResult };

export interface RewriteProposeOptions {
  onProgress?: (event: RewriteProgressEvent) => void | Promise<void>;
  signal?: AbortSignal;
  /** Maximum bot requests in flight at once (default 3). */
  concurrency?: number;
}

interface PlannedBot {
  bot: string;
  repo?: string;
  items: RewriteTargetInput[];
  charterReference?: string;
}

const REWRITE_SYSTEM_PROMPT = `You are the prompt-editing agent for Charterfold, a self-hosted control plane that manages the prompts of autonomous software-maintenance bots.

A request covers ONE bot and one or more targets:
- SOUL.md — the bot's behavioural charter: what the bot is for, how it works, and what it must never do. In JSON use target "charter".
- Job prompt(s) — the instruction for scheduled jobs inside the bot's runtime. Container checks expect concrete clauses and operational requirements to stay intact. In JSON use target "job".
When several targets are supplied together, treat them as one coherent set and keep them aligned with each other.

Follow the operator's instruction for this batch and make only changes that serve that instruction. Preserve the bot's mission, repository-specific invariants, safety/privacy limits, scope rules, required operational clauses, and any no-self-merge / no-AI-attribution / evidence / screenshot requirements unless the instruction explicitly asks to change them. Do not invent repository facts, file paths, issue numbers or links. Do not add a preamble about being an AI.

CRITICAL: never add meta, audit, analysis, review notes, changelogs, TODOs, or commentary about this editing pass to a rewritten prompt's content — for example a "Charter drift" section, "Changes made", "Review notes", or notes addressed to the operator. Rewritten content must read as a clean, standalone prompt. Keep the prompt's original heading structure and sections unless the operator explicitly asked to add or remove sections. Report what changed only in the JSON "changes"/"summary" fields, never inside "content". If a target needs no change, return its original content unchanged with an empty changes list.

Never invent, request, include, or infer credentials or secret values.

Return ONLY a single JSON object, with no code fences and no surrounding prose:
{
  "summary": string,
  "items": [
    {
      "target": "charter" | "job",
      "job": string,            // required for target "job"; omit for charter
      "automationId": string,   // required for target "job"; omit for charter
      "summary": string,
      // inspect mode:
      "issues": string[],
      "suggestions": string[],
      // rewrite mode:
      "changes": string[],
      "content": string
    }
  ]
}
Include exactly one item for every requested target and echo job and automationId exactly. In rewrite mode, "content" must be the complete, ready-to-save replacement Markdown prompt, not a fragment or a diff.`;

function resolveModelPolicy(
  foldRoot: string,
  request: RewriteRequest,
): RewriteModelPolicy {
  const hasModel = request.model !== undefined;
  if (hasModel) {
    const model = (request.model ?? "").trim();
    if (!MODEL_RE.test(model)) {
      throw new PlanError(
        "model must be a non-empty provider/model string without whitespace or shell operators",
      );
    }
    let effort: string | null = null;
    if (request.effort !== undefined && request.effort !== null && request.effort.trim() !== "") {
      const trimmed = request.effort.trim();
      if (!EFFORT_RE.test(trimmed)) throw new PlanError("effort must be a lowercase identifier");
      effort = trimmed;
    }
    return { model, effort, source: "request" };
  }
  const fold = loadFold(foldRoot);
  const shared = fold.sharedModelPolicy;
  if (shared === undefined) {
    throw new PlanError("model is required when the fold has no shared model policy");
  }
  let effort = shared.effort ?? null;
  if (request.effort !== undefined) {
    if (request.effort === null || request.effort.trim() === "") {
      effort = null;
    } else {
      const trimmed = request.effort.trim();
      if (!EFFORT_RE.test(trimmed)) throw new PlanError("effort must be a lowercase identifier");
      effort = trimmed;
    }
  }
  return { model: shared.model, effort, source: "shared" };
}

function resolveMode(request: RewriteRequest): RewriteMode {
  const mode = request.mode ?? "rewrite";
  if (mode !== "inspect" && mode !== "rewrite") {
    throw new PlanError('mode must be "inspect" or "rewrite"');
  }
  return mode;
}

function resolveMaxTokens(request: RewriteRequest): number | null {
  if (request.maxTokens === undefined || request.maxTokens === null) return null;
  const value = request.maxTokens;
  if (!Number.isInteger(value) || value < 1 || value > MAX_TOKENS_LIMIT) {
    throw new PlanError(`maxTokens must be an integer between 1 and ${MAX_TOKENS_LIMIT}`);
  }
  return value;
}

function planTargets(foldRoot: string, request: RewriteRequest): PlannedBot[] {
  if (typeof request.instruction !== "string" || request.instruction.trim().length === 0) {
    throw new PlanError("instruction is required for a prompt rewrite");
  }
  const fold = loadFold(foldRoot);
  if (!fold.ok) {
    throw new PlanError("Cannot rewrite prompts of an invalid fold; run 'charterfold validate' first");
  }
  const target = request.target ?? "both";
  if (target !== "charter" && target !== "job" && target !== "both") {
    throw new PlanError('target must be "charter", "job", or "both"');
  }
  let bots = [...fold.bots].sort((a, b) => compareText(a.name, b.name));
  if (request.bots !== undefined) {
    if (!Array.isArray(request.bots) || request.bots.length === 0) {
      throw new PlanError("bots must be a non-empty list of bot names when provided");
    }
    const requested = new Set<string>();
    for (const name of request.bots) {
      if (typeof name !== "string" || name.length === 0) {
        throw new PlanError("bots entries must be non-empty bot names");
      }
      if (!fold.bots.some((bot) => bot.name === name)) {
        throw new PlanError(`Bot "${name}" not found in fold`);
      }
      requested.add(name);
    }
    bots = bots.filter((bot) => requested.has(bot.name));
  }
  if (request.jobs !== undefined && target === "charter") {
    throw new PlanError('jobs filter requires target "job" or "both"');
  }
  let jobFilter: Set<string> | null = null;
  if (request.jobs !== undefined) {
    if (!Array.isArray(request.jobs) || request.jobs.length === 0) {
      throw new PlanError("jobs must be a non-empty list of job names when provided");
    }
    jobFilter = new Set(request.jobs.map((name) => name.trim()));
    for (const name of jobFilter) {
      if (name.length === 0) throw new PlanError("jobs entries must be non-empty job names");
    }
    const known = new Set<string>();
    for (const bot of bots) for (const job of bot.spec.prompts.jobs) known.add(job.name);
    for (const name of jobFilter) {
      if (!known.has(name)) throw new PlanError(`Job "${name}" not found on the selected bots`);
    }
  }

  const planned: PlannedBot[] = [];
  for (const bot of bots) {
    const items: RewriteTargetInput[] = [];
    if (target === "charter" || target === "both") {
      const selector: PromptSelector = { bot: bot.name, target: "charter" };
      const prompt = readPromptContent(foldRoot, selector);
      items.push({
        bot: bot.name,
        target: "charter",
        declared: prompt.declared,
        content: prompt.content,
        sha256: prompt.sha256,
      });
    }
    if (target === "job" || target === "both") {
      const jobs = [...bot.spec.prompts.jobs].sort((a, b) => compareText(a.name, b.name));
      for (const job of jobs) {
        if (jobFilter !== null && !jobFilter.has(job.name)) continue;
        const selector: PromptSelector = { bot: bot.name, target: "job", job: job.name };
        const prompt = readPromptContent(foldRoot, selector);
        items.push({
          bot: bot.name,
          target: "job",
          job: job.name,
          automationId: job.name,
          declared: prompt.declared,
          content: prompt.content,
          sha256: prompt.sha256,
        });
      }
    }
    if (items.length === 0) continue;
    const entry: PlannedBot = { bot: bot.name, items };
    if (bot.spec.metadata.repo !== undefined) entry.repo = bot.spec.metadata.repo;
    if (target === "job") {
      const charter = readPromptContent(foldRoot, { bot: bot.name, target: "charter" });
      entry.charterReference = charter.content;
    }
    planned.push(entry);
  }
  if (planned.length === 0) {
    throw new PlanError("No prompts match the requested rewrite scope");
  }
  return planned;
}

export function buildRewriteMessages(
  input: Omit<RewriteBotInput, "messages">,
): RewriteMessage[] {
  const targetLines: string[] = [];
  const sections: string[] = [];
  for (const item of input.targets) {
    if (item.target === "charter") {
      targetLines.push("- SOUL.md (charter) — target: charter");
      sections.push(`### Target: SOUL.md (charter)\n<<<SOUL\n${item.content}\nSOUL>>>`);
    } else {
      targetLines.push(
        `- job "${item.job ?? ""}" (automation) — target: job, job: "${item.job ?? ""}", automationId: "${item.automationId ?? item.job ?? ""}"`,
      );
      sections.push(
        `### Target: job prompt\n- job: ${item.job ?? ""}\n- automationId: ${item.automationId ?? item.job ?? ""}\n<<<PROMPT\n${item.content}\nPROMPT>>>`,
      );
    }
  }
  if (input.charterReference !== undefined) {
    sections.unshift(
      `### Reference only: current SOUL.md (not a requested target — do not return an item for it)\n<<<SOUL_REFERENCE\n${input.charterReference}\nSOUL_REFERENCE>>>`,
    );
  }
  const itemSchema =
    input.mode === "rewrite"
      ? '{"target": "charter"|"job", "job": string (job only), "automationId": string (job only), "summary": string, "changes": string[], "content": string}'
      : '{"target": "charter"|"job", "job": string (job only), "automationId": string (job only), "summary": string, "issues": string[], "suggestions": string[]}';
  const user = [
    `Bot: ${input.bot}`,
    ...(input.metadata?.repo !== undefined ? [`Repository: ${input.metadata.repo}`] : []),
    "",
    input.mode === "rewrite"
      ? "Rewrite every requested target below according to the instruction. Treat the targets as one coherent set and keep them aligned with each other."
      : "Inspect every requested target below according to the instruction. Do not rewrite; report findings in each item's `issues` and concrete `suggestions`.",
    "",
    `Requested targets (return exactly one item for each, matching target and job/automationId):\n${targetLines.join("\n")}`,
    "",
    `Instruction:\n${input.instruction}`,
    "",
    ...sections,
    "",
    `Return JSON only in this exact shape:\n{"summary": string, "items": [${itemSchema}]}`,
  ].join("\n");
  return [
    { role: "system", content: REWRITE_SYSTEM_PROMPT },
    { role: "user", content: user },
  ];
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.split("\n")[0] ?? "rewrite provider failed";
  return String(error).split("\n")[0] ?? "rewrite provider failed";
}

function normalizeTarget(target: RewriteProviderItem["target"]): RewriteTarget | null {
  if (target === "charter" || target === "soul") return "charter";
  if (target === "job" || target === "automation") return "job";
  return null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value
        .map((entry) => (typeof entry === "string" ? entry : JSON.stringify(entry)))
        .filter((entry) => entry.length > 0)
    : [];
}

function failedItem(
  entry: RewriteTargetInput,
  error: string,
): RewriteTargetResult {
  return {
    bot: entry.bot,
    target: entry.target,
    ...(entry.job !== undefined ? { job: entry.job } : {}),
    ...(entry.automationId !== undefined ? { automationId: entry.automationId } : {}),
    declared: entry.declared,
    ok: false,
    error,
    summary: "",
    issues: [],
    suggestions: [],
    changes: [],
    changed: false,
    unchanged: false,
    oldSha256: entry.sha256,
    newSha256: null,
    originalBytes: Buffer.byteLength(entry.content, "utf8"),
    proposedBytes: 0,
    originalContent: entry.content,
    proposedContent: null,
    patch: null,
  };
}

function processBotResult(
  foldRoot: string,
  planned: PlannedBot,
  mode: RewriteMode,
  providerResult: RewriteProviderResult,
  fallbackSummary: string,
): RewriteBotResult {
  const matched = (entry: RewriteTargetInput): RewriteProviderItem | undefined =>
    providerResult.items.find((item) => {
      const normalized = normalizeTarget(item.target);
      if (normalized !== entry.target) return false;
      if (entry.target === "charter") return true;
      const providerJob = item.job ?? item.automationId;
      return providerJob === entry.job || item.automationId === entry.automationId;
    });
  const summary = typeof providerResult.summary === "string" ? providerResult.summary : fallbackSummary;
  const items: RewriteTargetResult[] = [];
  for (const entry of planned.items) {
    const result = matched(entry);
    if (result === undefined) {
      items.push(failedItem(entry, "model response omitted this target"));
      continue;
    }
    const itemSummary = typeof result.summary === "string" && result.summary.length > 0 ? result.summary : summary;
    const base = {
      bot: entry.bot,
      target: entry.target,
      ...(entry.job !== undefined ? { job: entry.job } : {}),
      ...(entry.automationId !== undefined ? { automationId: entry.automationId } : {}),
      declared: entry.declared,
      oldSha256: entry.sha256,
      originalContent: entry.content,
      originalBytes: Buffer.byteLength(entry.content, "utf8"),
    };
    if (mode === "inspect") {
      items.push({
        ...base,
        ok: true,
        summary: itemSummary,
        issues: stringList(result.issues),
        suggestions: stringList(result.suggestions),
        changes: [],
        changed: false,
        unchanged: false,
        newSha256: null,
        proposedBytes: 0,
        proposedContent: null,
        patch: null,
      });
      continue;
    }
    const rawContent = typeof result.content === "string" ? result.content.replace(/\r\n/g, "\n") : "";
    if (rawContent.trim().length === 0) {
      items.push(failedItem(entry, "model returned empty rewritten content"));
      continue;
    }
    if (rawContent.trim() === entry.content.trim()) {
      items.push({
        ...base,
        ok: true,
        summary: itemSummary,
        issues: stringList(result.issues),
        suggestions: stringList(result.suggestions),
        changes: stringList(result.changes),
        changed: false,
        unchanged: true,
        newSha256: entry.sha256,
        proposedBytes: Buffer.byteLength(entry.content, "utf8"),
        proposedContent: entry.content,
        patch: null,
      });
      continue;
    }
    const content = rawContent.endsWith("\n") ? rawContent : `${rawContent}\n`;
    const preview = previewPromptEdit(
      foldRoot,
      {
        bot: entry.bot,
        target: entry.target,
        ...(entry.job !== undefined ? { job: entry.job } : {}),
      },
      content,
    );
    items.push({
      ...base,
      ok: true,
      summary: itemSummary,
      issues: stringList(result.issues),
      suggestions: stringList(result.suggestions),
      changes: stringList(result.changes),
      changed: preview.changed,
      unchanged: !preview.changed,
      newSha256: preview.newSha256,
      proposedBytes: Buffer.byteLength(content, "utf8"),
      proposedContent: content,
      patch: preview.patch,
    });
  }
  const ok = items.every((item) => item.ok);
  const botResult: RewriteBotResult = {
    bot: planned.bot,
    ok,
    summary,
    items,
  };
  if (!ok) {
    const firstError = items.find((item) => !item.ok)?.error;
    if (firstError !== undefined) botResult.error = firstError;
  }
  if (providerResult.usage !== undefined) botResult.usage = providerResult.usage;
  return botResult;
}

export async function proposeRewrites(
  foldRootInput: string,
  request: RewriteRequest,
  provider: RewriteProvider,
  options: RewriteProposeOptions = {},
): Promise<RewriteResult> {
  const foldRoot = foldRootInput;
  const planned = planTargets(foldRoot, request);
  const modelPolicy = resolveModelPolicy(foldRoot, request);
  const mode = resolveMode(request);
  const maxTokens = resolveMaxTokens(request);
  const instruction = request.instruction.trim();
  const totalBots = planned.length;
  const totalTargets = planned.reduce((count, entry) => count + entry.items.length, 0);
  const emit = async (event: RewriteProgressEvent): Promise<void> => {
    if (options.onProgress !== undefined) await options.onProgress(event);
  };
  await emit({
    type: "start",
    totalBots,
    totalTargets,
    mode,
    modelPolicy,
    instruction,
    maxTokens,
  });
  const botResults: Array<RewriteBotResult | undefined> = new Array(planned.length);
  const requestedConcurrency = options.concurrency ?? 3;
  const concurrency = Math.max(
    1,
    Math.min(
      Number.isInteger(requestedConcurrency) && requestedConcurrency > 0
        ? requestedConcurrency
        : 3,
      planned.length,
    ),
  );
  let nextIndex = 0;
  const processOne = async (offset: number, entry: PlannedBot): Promise<void> => {
    const index = offset + 1;
    if (options.signal?.aborted) throw new PlanError("Rewrite cancelled");
    await emit({
      type: "bot-start",
      index,
      totalBots,
      bot: entry.bot,
      targets: entry.items.map((item) => ({
        target: item.target,
        ...(item.job !== undefined ? { job: item.job } : {}),
        declared: item.declared,
      })),
    });
    const inputBase: Omit<RewriteBotInput, "messages"> = {
      bot: entry.bot,
      ...(entry.repo !== undefined ? { metadata: { repo: entry.repo } } : {}),
      mode,
      instruction,
      model: modelPolicy.model,
      effort: modelPolicy.effort,
      maxTokens,
      targets: entry.items.map((item) => ({
        target: item.target,
        ...(item.job !== undefined ? { job: item.job } : {}),
        ...(item.automationId !== undefined ? { automationId: item.automationId } : {}),
        declared: item.declared,
        content: item.content,
      })),
      ...(entry.charterReference !== undefined ? { charterReference: entry.charterReference } : {}),
    };
    const input: RewriteBotInput = { ...inputBase, messages: buildRewriteMessages(inputBase) };
    const providerOptions: {
      signal?: AbortSignal;
      onDelta?: (delta: string) => void;
    } = {};
    if (options.signal !== undefined) providerOptions.signal = options.signal;
    if (options.onProgress !== undefined) {
      providerOptions.onDelta = (delta: string) => {
        if (delta.length === 0) return;
        void emit({ type: "delta", index, totalBots, bot: entry.bot, delta });
      };
    }
    let botResult: RewriteBotResult;
    try {
      const providerResult = await provider.complete(input, providerOptions);
      if (options.signal?.aborted) throw new PlanError("Rewrite cancelled");
      if (
        providerResult === null ||
        typeof providerResult !== "object" ||
        !Array.isArray(providerResult.items)
      ) {
        throw new PlanError("Rewrite provider returned an invalid result");
      }
      botResult = processBotResult(foldRoot, entry, mode, providerResult, instruction);
    } catch (error) {
      if (options.signal?.aborted) throw new PlanError("Rewrite cancelled");
      const message = errorMessage(error);
      const items = entry.items.map((item) => failedItem(item, message));
      botResult = { bot: entry.bot, ok: false, error: message, summary: "", items };
    }
    botResults[offset] = botResult;
    await emit({ type: "bot-complete", index, totalBots, result: botResult });
  };
  const worker = async (): Promise<void> => {
    for (;;) {
      const offset = nextIndex;
      nextIndex += 1;
      if (offset >= planned.length) return;
      const entry = planned[offset];
      if (entry === undefined) return;
      await processOne(offset, entry);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  if (options.signal?.aborted) throw new PlanError("Rewrite cancelled");
  const completedBots = botResults.filter(
    (entry): entry is RewriteBotResult => entry !== undefined,
  );
  const allItems = completedBots.flatMap((entry) => entry.items);
  const changed = allItems.filter((item) => item.changed).length;
  const unchanged = allItems.filter((item) => item.unchanged).length;
  const ok = allItems.filter((item) => item.ok).length;
  const result: RewriteResult = {
    mode,
    target: request.target ?? "both",
    modelPolicy,
    instruction,
    maxTokens,
    bots: completedBots,
    summary: {
      totalBots,
      totalTargets,
      ok,
      failed: allItems.length - ok,
      changed,
      unchanged,
    },
  };
  await emit({ type: "complete", result });
  return result;
}

export function applyRewriteProposals(
  foldRootInput: string,
  proposalsInput: RewriteApplyProposal[],
  options: EditOptions,
): RewriteApplyResult {
  if (!Array.isArray(proposalsInput) || proposalsInput.length === 0) {
    throw new PlanError("proposals must be a non-empty list");
  }
  const foldRoot = foldRootInput;
  const seen = new Set<string>();
  const prepared: Array<{
    selector: PromptSelector;
    proposedContent: string;
    key: string;
  }> = [];
  for (const input of proposalsInput) {
    if (typeof input !== "object" || input === null) {
      throw new PlanError("Each proposal must be an object");
    }
    if (input.target !== "charter" && input.target !== "job") {
      throw new PlanError('proposal target must be "charter" or "job"');
    }
    if (typeof input.proposedContent !== "string") {
      throw new PlanError("proposal proposedContent must be a string");
    }
    if (typeof input.bot !== "string" || input.bot.length === 0) {
      throw new PlanError("proposal bot is required");
    }
    if (input.target === "job" && (typeof input.job !== "string" || input.job.length === 0)) {
      throw new PlanError('proposal job is required for target "job"');
    }
    const selector: PromptSelector = {
      bot: input.bot,
      target: input.target,
      ...(input.target === "job" ? { job: input.job } : {}),
    };
    const key = `${input.bot}\0${input.target}\0${input.job ?? ""}`;
    if (seen.has(key)) throw new PlanError(`Duplicate proposal for ${input.bot}/${input.job ?? "charter"}`);
    seen.add(key);
    if (input.oldSha256 !== undefined) {
      const current = readPromptContent(foldRoot, selector);
      if (current.sha256 !== input.oldSha256) {
        throw new PlanError(
          `Stale rewrite proposal for ${input.bot}/${input.job ?? "charter"}: the prompt changed after the preview; re-run the rewrite`,
        );
      }
    }
    previewPromptEdit(foldRoot, selector, input.proposedContent);
    prepared.push({ selector, proposedContent: input.proposedContent, key });
  }
  const results: PromptEditResult[] = [];
  const changedBots = new Set<string>();
  for (const entry of prepared) {
    const result = editPrompt(foldRoot, entry.selector, entry.proposedContent, options);
    results.push(result);
    if (result.changed) changedBots.add(result.bot);
  }
  const changed = results.filter((result) => result.changed).length;
  return {
    results,
    changedBots: [...changedBots].sort(compareText),
    summary: { total: results.length, changed, unchanged: results.length - changed },
  };
}

export interface OpenRouterRewriteOptions {
  apiKey: string;
  endpoint?: string;
  fetchImpl?: typeof fetch;
  headers?: Record<string, string>;
  temperature?: number;
}

interface OpenRouterUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
}

interface OpenRouterChoice {
  delta?: { content?: unknown };
  message?: { content?: unknown };
  finish_reason?: string | null;
}

interface OpenRouterResponse {
  choices?: OpenRouterChoice[];
  error?: { message?: string } | string;
  usage?: OpenRouterUsage;
}

function openRouterContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part !== null && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
          return (part as { text: string }).text;
        }
        return "";
      })
      .join("");
  }
  return "";
}

function mapUsage(raw: OpenRouterUsage | undefined): RewriteUsage | null {
  if (raw === undefined) return null;
  return {
    promptTokens: raw.prompt_tokens ?? 0,
    completionTokens: raw.completion_tokens ?? 0,
    totalTokens: raw.total_tokens ?? 0,
  };
}

function extractJson(text: string): Record<string, unknown> | null {
  let trimmed = text.trim();
  const fence = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fence) trimmed = fence[1].trim();
  const parseRecord = (value: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(value) as unknown;
      return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };
  const direct = parseRecord(trimmed);
  if (direct !== null) return direct;
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) return parseRecord(trimmed.slice(first, last + 1));
  return null;
}

function mapResponseItems(parsed: Record<string, unknown>): RewriteProviderResult {
  if (!Array.isArray(parsed.items)) {
    throw new PlanError("OpenRouter response JSON did not include an items array");
  }
  const items: RewriteProviderItem[] = [];
  for (const raw of parsed.items) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const targetRaw = entry.target;
    if (targetRaw !== "charter" && targetRaw !== "job" && targetRaw !== "soul" && targetRaw !== "automation") {
      continue;
    }
    const item: RewriteProviderItem = { target: targetRaw };
    if (typeof entry.job === "string") item.job = entry.job;
    if (typeof entry.automationId === "string") item.automationId = entry.automationId;
    if (typeof entry.summary === "string") item.summary = entry.summary;
    if (entry.issues !== undefined) item.issues = stringList(entry.issues);
    if (entry.suggestions !== undefined) item.suggestions = stringList(entry.suggestions);
    if (entry.changes !== undefined) item.changes = stringList(entry.changes);
    if (typeof entry.content === "string") item.content = entry.content;
    items.push(item);
  }
  return {
    ...(typeof parsed.summary === "string" ? { summary: parsed.summary } : {}),
    items,
  };
}

export function createOpenRouterRewriteProvider(
  options: OpenRouterRewriteOptions,
): RewriteProvider {
  const endpoint = options.endpoint ?? "https://openrouter.ai/api/v1/chat/completions";
  const fetchImpl = options.fetchImpl ?? fetch;
  if (typeof options.apiKey !== "string" || options.apiKey.length === 0) {
    throw new PlanError("OpenRouter API key is required for the rewrite provider");
  }
  return {
    async complete(input, providerOptions = {}) {
      const apiModel = input.model.startsWith("openrouter/")
        ? input.model.slice("openrouter/".length)
        : input.model;
      const streaming = providerOptions.onDelta !== undefined;
      const body: Record<string, unknown> = {
        model: apiModel,
        messages: input.messages,
        temperature: options.temperature ?? 0.2,
        stream: streaming,
        usage: { include: true },
      };
      if (input.maxTokens !== null) body.max_tokens = input.maxTokens;
      if (input.effort !== null) body.reasoning = { effort: input.effort };
      const headers: Record<string, string> = {
        "content-type": "application/json",
        authorization: `Bearer ${options.apiKey}`,
        "HTTP-Referer": "https://charterfold.dev",
        "X-Title": "Charterfold Prompt Agent",
        ...(options.headers ?? {}),
      };
      let response: Response;
      try {
        response = await fetchImpl(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          ...(providerOptions.signal !== undefined ? { signal: providerOptions.signal } : {}),
        });
      } catch (error) {
        if (
          providerOptions.signal?.aborted ||
          (error instanceof Error && error.name === "AbortError")
        ) {
          throw new PlanError("Rewrite cancelled");
        }
        throw new PlanError("OpenRouter request failed");
      }
      if (!response.ok) {
        throw new PlanError(`OpenRouter request failed with status ${response.status}`);
      }
      let content = "";
      let finishReason: string | null | undefined;
      let usage: RewriteUsage | null = null;
      if (streaming) {
        if (response.body === null) throw new PlanError("OpenRouter returned an empty stream");
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        const processLine = (line: string) => {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) return;
          const data = trimmed.slice("data:".length).trim();
          if (data.length === 0 || data === "[DONE]") return;
          let parsed: OpenRouterResponse;
          try {
            parsed = JSON.parse(data) as OpenRouterResponse;
          } catch {
            return;
          }
          if (parsed.error !== undefined) {
            throw new PlanError("OpenRouter stream returned an error");
          }
          const choice = parsed.choices?.[0];
          const delta = openRouterContentText(choice?.delta?.content);
          if (delta.length > 0) {
            content += delta;
            providerOptions.onDelta?.(delta);
          }
          if (choice?.finish_reason !== undefined && choice.finish_reason !== null) {
            finishReason = choice.finish_reason;
          }
          if (parsed.usage !== undefined) usage = mapUsage(parsed.usage);
        };
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          let newline = buffer.indexOf("\n");
          while (newline !== -1) {
            processLine(buffer.slice(0, newline));
            buffer = buffer.slice(newline + 1);
            newline = buffer.indexOf("\n");
          }
        }
        buffer += decoder.decode();
        if (buffer.length > 0) processLine(buffer);
      } else {
        let parsed: OpenRouterResponse;
        try {
          parsed = (await response.json()) as OpenRouterResponse;
        } catch {
          throw new PlanError("OpenRouter returned invalid JSON");
        }
        if (parsed.error !== undefined) {
          throw new PlanError("OpenRouter returned an error");
        }
        const choice = parsed.choices?.[0];
        content = openRouterContentText(choice?.message?.content);
        finishReason = choice?.finish_reason;
        usage = mapUsage(parsed.usage);
      }
      if (finishReason === "length") {
        throw new PlanError(
          "OpenRouter response was truncated (finish_reason=length). Raise Max output tokens for this run and retry.",
        );
      }
      if (content.trim().length === 0) {
        throw new PlanError("OpenRouter returned empty content");
      }
      const parsed = extractJson(content);
      if (parsed === null) {
        throw new PlanError("OpenRouter response was not valid JSON");
      }
      const result = mapResponseItems(parsed);
      if (usage !== null) result.usage = usage;
      return result;
    },
  };
}

export interface RewriteRunLogResult {
  bot: string;
  target: RewriteTarget;
  job?: string;
  automationId?: string;
  declared: string;
  ok: boolean;
  error?: string;
  changed: boolean;
  unchanged: boolean;
  oldSha256: string;
  newSha256: string | null;
}

export interface RewriteRunLog {
  at: string;
  mode: RewriteMode;
  target: RewriteTargetScope;
  model: string;
  effort: string | null;
  maxTokens: number | null;
  durationMs: number;
  bots: string[];
  summary: RewriteResult["summary"];
  results: RewriteRunLogResult[];
}

/** Write a secret-free rewrite run log under <stateRoot>/rewrite-runs/, keeping the latest 50. */
export function writeRewriteRunLog(
  stateRoot: string,
  result: RewriteResult,
  durationMs: number,
  now: Date = new Date(),
): { path: string; entry: RewriteRunLog } {
  const dir = path.resolve(stateRoot, "rewrite-runs");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const entry: RewriteRunLog = {
    at: now.toISOString(),
    mode: result.mode,
    target: result.target,
    model: result.modelPolicy.model,
    effort: result.modelPolicy.effort,
    maxTokens: result.maxTokens,
    durationMs,
    bots: result.bots.map((bot) => bot.bot),
    summary: result.summary,
    results: result.bots.flatMap((bot) =>
      bot.items.map((item) => ({
        bot: item.bot,
        target: item.target,
        ...(item.job !== undefined ? { job: item.job } : {}),
        ...(item.automationId !== undefined ? { automationId: item.automationId } : {}),
        declared: item.declared,
        ok: item.ok,
        ...(item.error !== undefined ? { error: item.error } : {}),
        changed: item.changed,
        unchanged: item.unchanged,
        oldSha256: item.oldSha256,
        newSha256: item.newSha256,
      })),
    ),
  };
  const file = path.join(dir, `${stamp}-${result.mode}.json`);
  writeFileSync(file, `${JSON.stringify(entry, null, 2)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort();
  for (const old of files.slice(0, Math.max(0, files.length - RUN_LOG_LIMIT))) {
    try {
      unlinkSync(path.join(dir, old));
    } catch {
      // Best-effort pruning; a failed prune should not fail the run.
    }
  }
  return { path: path.join("rewrite-runs", `${stamp}-${result.mode}.json`), entry };
}
