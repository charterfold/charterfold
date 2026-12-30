import type { EditOptions, PromptEditResult, PromptSelector } from "./edit.ts";
import { editPrompt, previewPromptEdit, readPromptContent } from "./edit.ts";
import { loadFold } from "./fold.ts";
import { PlanError } from "./plan.ts";
import { EFFORT_RE } from "./policy.ts";
import { compareText } from "./util.ts";

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;

export type RewriteTarget = "charter" | "job";
export type RewriteTargetScope = "charter" | "job" | "both";

export interface RewriteRequest {
  /** Bot names to include; omitted means every bot in the fold. */
  bots?: string[];
  /** Which prompt kinds to rewrite; defaults to "both". */
  target?: RewriteTargetScope;
  /** Optional job-name filter when target is "job" or "both". */
  jobs?: string[];
  /** Operator instruction for the rewrite. */
  instruction: string;
  /** Explicit model policy override; defaults to the fold's shared policy. */
  model?: string;
  /** Explicit effort override for the rewrite model. */
  effort?: string | null;
}

export interface RewriteModelPolicy {
  model: string;
  effort: string | null;
  source: "request" | "shared";
}

export interface RewritePromptInput {
  bot: string;
  target: RewriteTarget;
  job?: string;
  declared: string;
  content: string;
  instruction: string;
  model: string;
  effort: string | null;
}

export interface RewriteProviderOptions {
  onDelta?: (delta: string) => void;
  signal?: AbortSignal;
}

export interface RewriteProvider {
  rewrite(
    input: RewritePromptInput,
    options?: RewriteProviderOptions,
  ): Promise<string> | string;
}

export interface RewriteProposal {
  bot: string;
  target: RewriteTarget;
  job?: string;
  declared: string;
  oldSha256: string;
  newSha256: string;
  changed: boolean;
  patch: string | null;
  proposedContent: string;
}

export interface RewriteApplyProposal {
  bot: string;
  target: RewriteTarget;
  job?: string;
  proposedContent: string;
  /** When present, the current prompt hash must match before anything is written. */
  oldSha256?: string;
}

export interface RewriteResult {
  modelPolicy: RewriteModelPolicy;
  instruction: string;
  proposals: RewriteProposal[];
  summary: { total: number; changed: number; unchanged: number };
}

export interface RewriteApplyResult {
  results: PromptEditResult[];
  changedBots: string[];
  summary: { total: number; changed: number; unchanged: number };
}

export type RewriteProgressEvent =
  | {
      type: "start";
      total: number;
      modelPolicy: RewriteModelPolicy;
      instruction: string;
    }
  | {
      type: "target-start";
      index: number;
      total: number;
      bot: string;
      target: RewriteTarget;
      job?: string;
      declared: string;
    }
  | {
      type: "delta";
      index: number;
      total: number;
      bot: string;
      target: RewriteTarget;
      job?: string;
      delta: string;
    }
  | {
      type: "target-complete";
      index: number;
      total: number;
      bot: string;
      target: RewriteTarget;
      job?: string;
      declared: string;
      changed: boolean;
      oldSha256: string;
      newSha256: string;
    }
  | { type: "complete"; result: RewriteResult };

export interface RewriteProposeOptions {
  onProgress?: (event: RewriteProgressEvent) => void | Promise<void>;
  signal?: AbortSignal;
}

interface ResolvedRewriteTarget {
  bot: string;
  target: RewriteTarget;
  job?: string;
  declared: string;
  content: string;
  sha256: string;
}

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
    throw new PlanError(
      "model is required when the fold has no shared model policy",
    );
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

function resolveTargets(foldRoot: string, request: RewriteRequest): ResolvedRewriteTarget[] {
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
  const jobFilter =
    request.jobs !== undefined ? new Set(request.jobs.map((name) => name.trim())) : null;
  if (jobFilter !== null) {
    if (request.jobs === undefined || request.jobs.length === 0) {
      throw new PlanError("jobs must be a non-empty list of job names when provided");
    }
    const known = new Set<string>();
    for (const bot of bots) for (const job of bot.spec.prompts.jobs) known.add(job.name);
    for (const name of jobFilter) {
      if (name.length === 0) throw new PlanError("jobs entries must be non-empty job names");
      if (!known.has(name)) throw new PlanError(`Job "${name}" not found on the selected bots`);
    }
  }

  const entries: ResolvedRewriteTarget[] = [];
  for (const bot of bots) {
    if (target === "charter" || target === "both") {
      const selector: PromptSelector = { bot: bot.name, target: "charter" };
      const prompt = readPromptContent(foldRoot, selector);
      entries.push({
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
        entries.push({
          bot: bot.name,
          target: "job",
          job: job.name,
          declared: prompt.declared,
          content: prompt.content,
          sha256: prompt.sha256,
        });
      }
    }
  }
  if (entries.length === 0) {
    throw new PlanError("No prompts match the requested rewrite scope");
  }
  return entries;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.split("\n")[0] ?? "rewrite provider failed";
  return String(error).split("\n")[0] ?? "rewrite provider failed";
}

export async function proposeRewrites(
  foldRootInput: string,
  request: RewriteRequest,
  provider: RewriteProvider,
  options: RewriteProposeOptions = {},
): Promise<RewriteResult> {
  const foldRoot = foldRootInput;
  const targets = resolveTargets(foldRoot, request);
  const modelPolicy = resolveModelPolicy(foldRoot, request);
  const instruction = request.instruction.trim();
  const total = targets.length;
  const emit = async (event: RewriteProgressEvent): Promise<void> => {
    if (options.onProgress !== undefined) await options.onProgress(event);
  };
  await emit({ type: "start", total, modelPolicy, instruction });
  const proposals: RewriteProposal[] = [];
  for (const [offset, entry] of targets.entries()) {
    const index = offset + 1;
    await emit({
      type: "target-start",
      index,
      total,
      bot: entry.bot,
      target: entry.target,
      ...(entry.job !== undefined ? { job: entry.job } : {}),
      declared: entry.declared,
    });
    const input: RewritePromptInput = {
      bot: entry.bot,
      target: entry.target,
      ...(entry.job !== undefined ? { job: entry.job } : {}),
      declared: entry.declared,
      content: entry.content,
      instruction,
      model: modelPolicy.model,
      effort: modelPolicy.effort,
    };
    let proposedContent: string;
    const providerOptions: {
      signal?: AbortSignal;
      onDelta?: (delta: string) => void;
    } = {};
    if (options.signal !== undefined) providerOptions.signal = options.signal;
    if (options.onProgress !== undefined) {
      providerOptions.onDelta = (delta: string) => {
        if (delta.length === 0) return;
        void emit({
          type: "delta",
          index,
          total,
          bot: entry.bot,
          target: entry.target,
          ...(entry.job !== undefined ? { job: entry.job } : {}),
          delta,
        });
      };
    }
    try {
      proposedContent = await provider.rewrite(input, providerOptions);
    } catch (error) {
      throw new PlanError(
        `Rewrite provider failed for ${entry.bot}/${entry.job ?? "charter"}: ${errorMessage(error)}`,
      );
    }
    if (typeof proposedContent !== "string") {
      throw new PlanError(
        `Rewrite provider returned non-text output for ${entry.bot}/${entry.job ?? "charter"}`,
      );
    }
    const preview = previewPromptEdit(
      foldRoot,
      {
        bot: entry.bot,
        target: entry.target,
        ...(entry.job !== undefined ? { job: entry.job } : {}),
      },
      proposedContent,
    );
    const proposal: RewriteProposal = {
      bot: entry.bot,
      target: entry.target,
      ...(entry.job !== undefined ? { job: entry.job } : {}),
      declared: entry.declared,
      oldSha256: preview.oldSha256,
      newSha256: preview.newSha256,
      changed: preview.changed,
      patch: preview.patch,
      proposedContent,
    };
    proposals.push(proposal);
    await emit({
      type: "target-complete",
      index,
      total,
      bot: entry.bot,
      target: entry.target,
      ...(entry.job !== undefined ? { job: entry.job } : {}),
      declared: entry.declared,
      changed: proposal.changed,
      oldSha256: proposal.oldSha256,
      newSha256: proposal.newSha256,
    });
  }
  const changed = proposals.filter((proposal) => proposal.changed).length;
  const result: RewriteResult = {
    modelPolicy,
    instruction,
    proposals,
    summary: { total, changed, unchanged: total - changed },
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
  maxTokens?: number;
  temperature?: number;
}

const SYSTEM_PROMPT = [
  "You rewrite bot prompts for a self-hosted agent control plane.",
  "Follow the operator instruction carefully.",
  "Return only the rewritten Markdown prompt text, with no code fences, preamble, or commentary.",
  "Never invent, request, include, or infer credentials or secret values.",
].join(" ");

interface OpenRouterMessageDelta {
  choices?: Array<{ delta?: { content?: string | null }; message?: { content?: string | null } }>;
  error?: { message?: string };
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
    async rewrite(input, providerOptions = {}) {
      const userContent = [
        `Bot: ${input.bot}`,
        `Prompt kind: ${input.target === "charter" ? "charter (SOUL.md)" : `job ${input.job ?? ""}`}`,
        `Prompt file: ${input.declared}`,
        `Instruction: ${input.instruction}`,
        "",
        "Current prompt:",
        "<<<PROMPT",
        input.content,
        "PROMPT>>>",
      ].join("\n");
      const streaming = providerOptions.onDelta !== undefined;
      const body: Record<string, unknown> = {
        model: input.model,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: userContent },
        ],
        stream: streaming,
      };
      if (input.effort !== null) body.reasoning = { effort: input.effort };
      if (options.maxTokens !== undefined) body.max_tokens = options.maxTokens;
      if (options.temperature !== undefined) body.temperature = options.temperature;
      const headers: Record<string, string> = {
        "content-type": "application/json",
        authorization: `Bearer ${options.apiKey}`,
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
        if (error instanceof Error && error.name === "AbortError") throw new PlanError("Rewrite cancelled");
        throw new PlanError("OpenRouter request failed");
      }
      if (!response.ok) {
        throw new PlanError(`OpenRouter request failed with status ${response.status}`);
      }
      if (streaming) {
        if (response.body === null) throw new PlanError("OpenRouter returned an empty stream");
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let content = "";
        const processLine = (line: string) => {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) return;
          const data = trimmed.slice("data:".length).trim();
          if (data.length === 0 || data === "[DONE]") return;
          let parsed: OpenRouterMessageDelta;
          try {
            parsed = JSON.parse(data) as OpenRouterMessageDelta;
          } catch {
            return;
          }
          if (parsed.error?.message !== undefined) {
            throw new PlanError("OpenRouter stream returned an error");
          }
          const delta = parsed.choices?.[0]?.delta?.content;
          if (typeof delta === "string" && delta.length > 0) {
            content += delta;
            providerOptions.onDelta?.(delta);
          }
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
        return content;
      }
      let parsed: OpenRouterMessageDelta;
      try {
        parsed = (await response.json()) as OpenRouterMessageDelta;
      } catch {
        throw new PlanError("OpenRouter returned invalid JSON");
      }
      const content = parsed.choices?.[0]?.message?.content;
      if (typeof content !== "string") {
        throw new PlanError("OpenRouter returned no prompt content");
      }
      return content;
    },
  };
}
