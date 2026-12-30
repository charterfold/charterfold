import { useRef, useState } from "react";

export interface BulkRewriteBot {
  name: string;
  jobs?: Array<{ name: string }>;
}

export interface BulkRewriteCatalogModel {
  id: string;
  efforts: Array<{ value: string; label?: string }>;
  defaultEffort: string | null;
  isDefault?: boolean;
}

export interface BulkRewriteCatalog {
  models: BulkRewriteCatalogModel[];
}

interface RewriteModelPolicy {
  model: string;
  effort: string | null;
  source: "request" | "shared";
}

interface RewriteTargetResult {
  bot: string;
  target: "charter" | "job";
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
}

interface RewriteBotResult {
  bot: string;
  ok: boolean;
  error?: string;
  summary: string;
  items: RewriteTargetResult[];
}

interface RewriteResult {
  mode: "inspect" | "rewrite";
  target: "charter" | "job" | "both";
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

type RewriteProgressEvent =
  | {
      type: "start";
      totalBots: number;
      totalTargets: number;
      mode: "inspect" | "rewrite";
      modelPolicy: RewriteModelPolicy;
      instruction: string;
      maxTokens: number | null;
    }
  | {
      type: "bot-start";
      index: number;
      totalBots: number;
      bot: string;
      targets: Array<{ target: "charter" | "job"; job?: string; declared: string }>;
    }
  | { type: "delta"; index: number; totalBots: number; bot: string; delta: string }
  | { type: "bot-complete"; index: number; totalBots: number; result: RewriteBotResult }
  | { type: "complete"; result: RewriteResult }
  | { type: "cancelled" }
  | { type: "error"; error: string };

interface ApplyResult {
  ok: boolean;
  changedBots: string[];
  results: Array<{ bot: string; job?: string; declared: string; changed: boolean; backup?: string }>;
  summary: { total: number; changed: number; unchanged: number };
}

interface Props {
  bots: BulkRewriteBot[];
  sharedModel: string | null;
  sharedEffort: string | null;
  catalog: BulkRewriteCatalog | null;
  apiFetch: (url: string, init?: RequestInit) => Promise<Response>;
  onApplied: () => Promise<void>;
  onClose: () => void;
}

interface DiffLine {
  type: "add" | "del" | "ctx";
  text: string;
}

function lineDiff(original: string, proposed: string): DiffLine[] {
  const a = original.split("\n");
  const b = proposed.split("\n");
  const n = a.length;
  const m = b.length;
  if (n * m > 1_500_000) {
    return [
      ...a.map((line) => ({ type: "del" as const, text: `-${line}` })),
      ...b.map((line) => ({ type: "add" as const, text: `+${line}` })),
    ];
  }
  const dp: number[][] = Array.from({ length: n + 1 }, () =>
    new Array<number>(m + 1).fill(0),
  );
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const lines: DiffLine[] = [{ type: "ctx", text: "@@" }];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      lines.push({ type: "ctx", text: ` ${a[i]}` });
      i += 1;
      j += 1;
    } else if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) {
      lines.push({ type: "add", text: `+${b[j]}` });
      j += 1;
    } else {
      lines.push({ type: "del", text: `-${a[i]}` });
      i += 1;
    }
  }
  return lines;
}

function proposalKey(item: { bot: string; target: string; job?: string }): string {
  return `${item.bot}:${item.target}:${item.job ?? ""}`;
}

function proposalLabel(item: { target: "charter" | "job"; job?: string }): string {
  return item.target === "charter" ? "SOUL.md" : item.job ?? "job";
}

function Diff({ original, proposed }: { original: string; proposed: string }) {
  const lines = lineDiff(original, proposed);
  const added = lines.filter((line) => line.type === "add").length;
  const removed = lines.filter((line) => line.type === "del").length;
  return (
    <div className="diff-card">
      <div className="diff-head">
        <span className="diff-eyebrow">
          CURRENT <span aria-hidden="true">→</span> PROPOSED
        </span>
        <span className="diff-stat">
          {added} added · {removed} removed
        </span>
      </div>
      <div className="diff-code rewrite-patch" role="region" aria-label="Proposed rewrite diff">
        {lines.map((line, index) => (
          <div
            className={`diff-line diff-${line.type === "ctx" ? "ctx" : line.type}`}
            key={index}
          >
            <span className="diff-num">{index + 1}</span>
            <span className="diff-text">{line.text || " "}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

const STARTERS: Array<{
  label: string;
  mode: "inspect" | "rewrite";
  target: "both" | "charter" | "job";
  instruction: string;
}> = [
  {
    label: "Audit all prompts",
    mode: "inspect",
    target: "both",
    instruction:
      "Audit every selected prompt for drift, contradictions, missing safety or operational requirements, and unclear instructions. Report concrete issues and suggestions.",
  },
  {
    label: "Tighten & clarify",
    mode: "rewrite",
    target: "both",
    instruction:
      "Tighten and clarify each selected prompt: remove redundancy, make instructions concrete and unambiguous, and preserve the bot's mission, invariants, safety limits and required operational clauses.",
  },
  {
    label: "Align shared rules",
    mode: "rewrite",
    target: "both",
    instruction:
      "Align the selected prompts so shared safety rules, scope constraints and operational requirements are consistent across the charter and job prompts without changing the bot's mission.",
  },
  {
    label: "Fix charter drift",
    mode: "rewrite",
    target: "both",
    instruction:
      "Fix charter drift: align each charter with its job prompts so they describe the same mission, rules, safety constraints and operational requirements.",
  },
];

export default function BulkRewritePanel({
  bots,
  sharedModel,
  sharedEffort,
  catalog,
  apiFetch,
  onApplied,
  onClose,
}: Props) {
  const catalogModels = catalog?.models ?? [];
  const defaultModel =
    sharedModel ??
    catalogModels.find((entry) => entry.isDefault)?.id ??
    catalogModels[0]?.id ??
    "";
  const [selectedBots, setSelectedBots] = useState<string[]>(() => bots.map((bot) => bot.name));
  const [mode, setMode] = useState<"inspect" | "rewrite">("rewrite");
  const [target, setTarget] = useState<"both" | "charter" | "job">("both");
  const [instruction, setInstruction] = useState("");
  const [model, setModel] = useState(defaultModel);
  const [effort, setEffort] = useState(sharedEffort ?? "");
  const [maxTokensInput, setMaxTokensInput] = useState("");
  const [running, setRunning] = useState(false);
  const [runBots, setRunBots] = useState<string[]>([]);
  const [completedBots, setCompletedBots] = useState<Record<string, RewriteBotResult>>({});
  const [activeBot, setActiveBot] = useState<string | null>(null);
  const [progressLabel, setProgressLabel] = useState<string | null>(null);
  const [progressLog, setProgressLog] = useState<string[]>([]);
  const [streamingChars, setStreamingChars] = useState(0);
  const [result, setResult] = useState<RewriteResult | null>(null);
  const [cancelled, setCancelled] = useState(false);
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [tabByBot, setTabByBot] = useState<Record<string, string>>({});
  const [appliedKeys, setAppliedKeys] = useState<Record<string, boolean>>({});
  const [pendingApplyKey, setPendingApplyKey] = useState<string | null>(null);
  const [applyAllConfirming, setApplyAllConfirming] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const catalogModel = catalogModels.find((entry) => entry.id === model);
  const efforts = catalogModel?.efforts ?? [];

  function toggleBot(name: string) {
    setSelectedBots((current) =>
      current.includes(name) ? current.filter((entry) => entry !== name) : [...current, name],
    );
  }

  function chooseModel(next: string) {
    setModel(next);
    const entry = catalogModels.find((candidate) => candidate.id === next);
    if (entry === undefined) return;
    if (entry.efforts.length === 0) setEffort("");
    else if (effort !== "" && !entry.efforts.some((candidate) => candidate.value === effort)) {
      setEffort(entry.defaultEffort ?? "");
    }
  }

  function applyStarter(starter: (typeof STARTERS)[number]) {
    setMode(starter.mode);
    setTarget(starter.target);
    setInstruction(starter.instruction);
    setError(null);
    setMessage(null);
  }

  function initializeEdits(botResults: RewriteBotResult[]) {
    setEdits((current) => {
      const next = { ...current };
      for (const bot of botResults) {
        for (const item of bot.items) {
          if (item.changed && item.proposedContent !== null) {
            const key = proposalKey(item);
            if (next[key] === undefined) next[key] = item.proposedContent;
          }
        }
      }
      return next;
    });
    setTabByBot((current) => {
      const next = { ...current };
      for (const bot of botResults) {
        if (next[bot.bot] !== undefined) continue;
        const first = bot.items[0];
        if (first !== undefined) next[bot.bot] = proposalKey(first);
      }
      return next;
    });
  }

  async function runRewrite() {
    if (instruction.trim() === "" || selectedBots.length === 0) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setCancelled(false);
    setError(null);
    setMessage(null);
    setResult(null);
    setCompletedBots({});
    setEdits({});
    setTabByBot({});
    setAppliedKeys({});
    setPendingApplyKey(null);
    setApplyAllConfirming(false);
    setProgressLog([]);
    setProgressLabel(null);
    setStreamingChars(0);
    setActiveBot(null);
    const runBotList = [...selectedBots];
    setRunBots(runBotList);
    const completedLocal: Record<string, RewriteBotResult> = {};
    try {
      const body: Record<string, unknown> = {
        bots: runBotList,
        target,
        mode,
        instruction,
      };
      if (model.trim() !== "") body.model = model.trim();
      if (effort.trim() !== "") body.effort = effort.trim();
      if (maxTokensInput.trim() !== "") body.maxTokens = Number(maxTokensInput.trim());
      const response = await apiFetch("/api/prompt/rewrite/stream", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (response.status === 401) throw new Error("Authentication required");
      if (!response.ok) {
        const data = (await response.json().catch(() => null)) as { error?: string } | null;
        throw new Error(data?.error ?? `Rewrite failed (${response.status})`);
      }
      if (response.body === null) throw new Error("Rewrite stream was empty");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const handleEvent = (event: RewriteProgressEvent) => {
        if (event.type === "start") {
          setProgressLabel(`0/${event.totalBots} bots returned`);
          setProgressLog((lines) => [
            ...lines,
            `start ${event.mode} · ${event.totalBots} bot${event.totalBots === 1 ? "" : "s"} · ${event.modelPolicy.model}`,
          ]);
        } else if (event.type === "bot-start") {
          setActiveBot(event.bot);
          setStreamingChars(0);
          setProgressLabel(
            `${Object.keys(completedLocal).length}/${event.totalBots} bots returned · running ${event.bot}`,
          );
          setProgressLog((lines) => [
            ...lines,
            `request ${event.bot} (${event.targets.length} target${event.targets.length === 1 ? "" : "s"})`,
          ]);
        } else if (event.type === "delta") {
          setStreamingChars((current) => current + event.delta.length);
        } else if (event.type === "bot-complete") {
          completedLocal[event.result.bot] = event.result;
          setCompletedBots({ ...completedLocal });
          setActiveBot(null);
          initializeEdits([event.result]);
          setProgressLabel(`${Object.keys(completedLocal).length}/${event.totalBots} bots returned`);
          setProgressLog((lines) => [
            ...lines,
            `done ${event.result.bot} ${event.result.ok ? "ok" : "failed"}`,
          ]);
        } else if (event.type === "complete") {
          setResult(event.result);
          initializeEdits(event.result.bots);
          setProgressLabel(`${event.result.summary.totalBots}/${event.result.summary.totalBots} bots returned`);
        } else if (event.type === "cancelled") {
          setCancelled(true);
        } else if (event.type === "error") {
          setError(event.error);
        }
      };
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line !== "") handleEvent(JSON.parse(line) as RewriteProgressEvent);
          newline = buffer.indexOf("\n");
        }
      }
      buffer += decoder.decode();
      const last = buffer.trim();
      if (last !== "") handleEvent(JSON.parse(last) as RewriteProgressEvent);
    } catch (caught) {
      if (controller.signal.aborted || (caught instanceof Error && caught.name === "AbortError")) {
        setCancelled(true);
        setProgressLog((lines) => [...lines, "cancelled — completed bot cards kept"]);
      } else {
        setError(caught instanceof Error ? caught.message : String(caught));
      }
    } finally {
      abortRef.current = null;
      setRunning(false);
      setActiveBot(null);
      if (controller.signal.aborted) {
        // Drop pending cards, keeping only bots that already returned.
        setRunBots(runBotList.filter((name) => completedLocal[name] !== undefined));
      }
    }
  }

  function cancelRun() {
    abortRef.current?.abort();
  }

  function allProposals(): RewriteTargetResult[] {
    const source = result?.bots ?? Object.values(completedBots);
    return source.flatMap((bot) => bot.items);
  }

  function pendingApplyItems(): RewriteTargetResult[] {
    return allProposals().filter(
      (item) =>
        item.changed &&
        item.proposedContent !== null &&
        appliedKeys[proposalKey(item)] !== true,
    );
  }

  function contentFor(item: RewriteTargetResult): string {
    return edits[proposalKey(item)] ?? item.proposedContent ?? item.originalContent;
  }

  async function applyItems(items: RewriteTargetResult[]) {
    if (items.length === 0) return;
    setApplying(true);
    setError(null);
    setMessage(null);
    try {
      const response = await apiFetch("/api/prompt/rewrite/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          confirm: true,
          proposals: items.map((item) => ({
            bot: item.bot,
            target: item.target,
            ...(item.job !== undefined ? { job: item.job } : {}),
            proposedContent: contentFor(item),
            oldSha256: item.oldSha256,
          })),
        }),
      });
      const data = (await response.json().catch(() => null)) as
        | (ApplyResult & { error?: string })
        | null;
      if (!response.ok || data === null) {
        throw new Error(data?.error ?? `Apply failed (${response.status})`);
      }
      const backupCount = data.results.filter((entry) => entry.backup !== undefined).length;
      setAppliedKeys((current) => {
        const next = { ...current };
        for (const item of items) next[proposalKey(item)] = true;
        return next;
      });
      setPendingApplyKey(null);
      setApplyAllConfirming(false);
      setMessage(
        `Applied ${data.summary.changed} prompt${data.summary.changed === 1 ? "" : "s"}${backupCount > 0 ? ` · ${backupCount} backup${backupCount === 1 ? "" : "s"}` : ""}. Live apply stays explicit in Review.`,
      );
      await onApplied();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setApplying(false);
    }
  }

  const cards: Array<{ bot: string; result?: RewriteBotResult; pending: boolean }> = (() => {
    if (result !== null) {
      return result.bots.map((bot) => ({ bot: bot.bot, result: bot, pending: false }));
    }
    const names = cancelled
      ? runBots.filter((name) => completedBots[name] !== undefined)
      : runBots;
    return names.map((name) => ({
      bot: name,
      ...(completedBots[name] !== undefined ? { result: completedBots[name] } : {}),
      pending: completedBots[name] === undefined,
    }));
  })();

  const pending = pendingApplyItems();
  const changedTotal = allProposals().filter(
    (item) => item.changed && item.proposedContent !== null,
  ).length;

  return (
    <section className="panel rewrite-panel" aria-label="Bulk prompt rewrite">
      <div className="panel-head rewrite-head">
        <div>
          <span className="eyebrow">Review-gated</span>
          <h2>Prompt agent</h2>
          <p className="muted small">
            Inspect findings or propose rewrites across charters and job prompts with your model policy. One request per bot; nothing writes until you apply.
          </p>
        </div>
        <button type="button" className="btn ghost small" onClick={onClose} disabled={running || applying}>
          Close
        </button>
      </div>

      <div className="rewrite-form">
        <div className="rewrite-field rewritebots">
          <span className="field-label">Bots</span>
          <div className="rewrite-bot-chips">
            {bots.map((bot) => {
              const checked = selectedBots.includes(bot.name);
              return (
                <label key={bot.name} className={`rewrite-chip${checked ? " selected" : ""}`}>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => toggleBot(bot.name)}
                    disabled={running || applying}
                  />
                  <span>{bot.name}</span>
                </label>
              );
            })}
          </div>
        </div>

        <div className="rewrite-field">
          <span className="field-label">Mode</span>
          <div className="segment" role="tablist" aria-label="Prompt agent mode">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "inspect"}
              className={mode === "inspect" ? "active" : ""}
              onClick={() => setMode("inspect")}
              disabled={running || applying}
            >
              Inspect only
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "rewrite"}
              className={mode === "rewrite" ? "active" : ""}
              onClick={() => setMode("rewrite")}
              disabled={running || applying}
            >
              Propose rewrites
            </button>
          </div>
        </div>

        <div className="rewrite-field-row">
          <div className="rewrite-field">
            <span className="field-label">Scope</span>
            <div className="segment" role="tablist" aria-label="Rewrite target scope">
              {(["both", "charter", "job"] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  role="tab"
                  aria-selected={target === value}
                  className={target === value ? "active" : ""}
                  onClick={() => setTarget(value)}
                  disabled={running || applying}
                >
                  {value === "both" ? "Charters + jobs" : value === "charter" ? "Charters" : "Jobs"}
                </button>
              ))}
            </div>
          </div>
          <div className="rewrite-field">
            <span className="field-label">Model</span>
            {catalogModels.length > 0 ? (
              <select
                aria-label="Rewrite model"
                value={model}
                onChange={(event) => chooseModel(event.target.value)}
                disabled={running || applying}
              >
                {model !== "" && !catalogModels.some((entry) => entry.id === model) && (
                  <option value={model}>{model} (not in catalog)</option>
                )}
                {catalogModels.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.id}
                  </option>
                ))}
              </select>
            ) : (
              <input
                aria-label="Rewrite model"
                placeholder={sharedModel ?? "provider/model"}
                value={model}
                onChange={(event) => setModel(event.target.value)}
                disabled={running || applying}
              />
            )}
            <select
              aria-label="Rewrite effort"
              value={effort}
              onChange={(event) => setEffort(event.target.value)}
              disabled={running || applying || (catalogModels.length > 0 && efforts.length === 0)}
            >
              <option value="">No effort override</option>
              {effort !== "" && !efforts.some((entry) => entry.value === effort) && (
                <option value={effort}>{effort} (not in catalog)</option>
              )}
              {efforts.map((entry) => (
                <option key={entry.value} value={entry.value}>
                  {entry.label ?? entry.value}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="rewrite-field">
          <label className="field-label" htmlFor="rewrite-instruction">
            Instruction
          </label>
          <textarea
            id="rewrite-instruction"
            className="rewrite-instruction"
            rows={3}
            placeholder="e.g. Tighten the charter, remove duplicated guardrails, keep the tone and safety rules."
            value={instruction}
            onChange={(event) => setInstruction(event.target.value)}
            disabled={running || applying}
          />
          <div className="rewrite-starters" aria-label="Starter instructions">
            {STARTERS.map((starter) => (
              <button
                key={starter.label}
                type="button"
                className="btn ghost small"
                onClick={() => applyStarter(starter)}
                disabled={running || applying}
              >
                {starter.label}
              </button>
            ))}
          </div>
        </div>

        <div className="rewrite-field rewrite-max-tokens">
          <label className="field-label" htmlFor="rewrite-max-tokens">
            Max output tokens
          </label>
          <input
            id="rewrite-max-tokens"
            type="number"
            min={1}
            max={1000000}
            placeholder="Provider default"
            value={maxTokensInput}
            onChange={(event) => setMaxTokensInput(event.target.value)}
            disabled={running || applying}
          />
        </div>

        <div className="rewrite-run-row">
          <div className="rewrite-actions">
            <button
              type="button"
              className="btn primary"
              onClick={() => void runRewrite()}
              disabled={running || applying || instruction.trim() === "" || selectedBots.length === 0}
            >
              {running
                ? "Running…"
                : mode === "inspect"
                  ? "Run inspect"
                  : "Propose rewrites"}
            </button>
            {running && (
              <button type="button" className="btn ghost" onClick={cancelRun}>
                Cancel run
              </button>
            )}
          </div>
          <span className="muted small">
            {selectedBots.length} bot{selectedBots.length === 1 ? "" : "s"} selected ·{" "}
            {target === "both"
              ? "charters and jobs"
              : target === "charter"
                ? "charters only"
                : "jobs only"}{" "}
            · 1 request per bot
          </span>
        </div>
      </div>

      {error !== null && (
        <div className="alert error rewrite-alert" role="alert">
          {error}
        </div>
      )}
      {message !== null && (
        <p className="success small rewrite-alert" role="status">
          {message}
        </p>
      )}
      {cancelled && (
        <p className="draft-banner" role="status">
          Run cancelled. Completed bot cards are kept; pending bots were dropped and their requests aborted.
        </p>
      )}

      {(running || progressLog.length > 0) && (
        <div className="rewrite-progress" aria-live="polite">
          <div className="rewrite-progress-head">
            <strong>{progressLabel ?? "Preparing run…"}</strong>
            {running && (
              <span className="muted small">
                {activeBot !== null
                  ? `streaming ${activeBot}${streamingChars > 0 ? ` · ${streamingChars} chars` : ""}`
                  : "waiting for next bot"}
              </span>
            )}
          </div>
          {progressLog.length > 0 && (
            <ul className="rewrite-log">
              {progressLog.slice(-5).map((line, index) => (
                <li key={index} className="muted small">
                  {line}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {cards.length > 0 && (
        <div className="rewrite-cards">
          {cards.map(({ bot: botName, result: botResult }) => {
            if (botResult === undefined) {
              const isActive = activeBot === botName;
              return (
                <article className="panel rewrite-card" key={botName}>
                  <div className="rewrite-card-head">
                    <div>
                      <strong>{botName}</strong>
                      <span className="muted small">
                        {" "}
                        · {isActive ? "running request…" : "queued · 1 request"}
                      </span>
                    </div>
                    <span className="status-badge status-changed">{isActive ? "running" : "queued"}</span>
                  </div>
                </article>
              );
            }
            const activeKey =
              tabByBot[botResult.bot] ??
              (botResult.items[0] !== undefined ? proposalKey(botResult.items[0]) : "");
            const activeItem =
              botResult.items.find((item) => proposalKey(item) === activeKey) ?? botResult.items[0];
            return (
              <article className="panel rewrite-card" key={botResult.bot}>
                <div className="rewrite-card-head">
                  <div>
                    <strong>{botResult.bot}</strong>
                    <span className="muted small">
                      {" "}
                      · {botResult.items.length} target{botResult.items.length === 1 ? "" : "s"} · 1 request
                      {botResult.summary ? ` · ${botResult.summary}` : ""}
                    </span>
                  </div>
                  <span
                    className={`status-badge status-${botResult.ok ? "same" : "changed"}`}
                  >
                    {botResult.ok ? "returned" : "failed"}
                  </span>
                </div>
                {botResult.error !== undefined && (
                  <div className="alert error rewrite-card-error" role="alert">
                    {botResult.error}
                  </div>
                )}
                {botResult.items.length > 0 && (
                  <>
                    <div className="rewrite-tabs" role="tablist" aria-label={`Targets for ${botResult.bot}`}>
                      {botResult.items.map((item) => {
                        const key = proposalKey(item);
                        return (
                          <button
                            key={key}
                            type="button"
                            role="tab"
                            aria-selected={activeItem !== undefined && proposalKey(activeItem) === key}
                            className={`rewrite-tab${activeItem !== undefined && proposalKey(activeItem) === key ? " active" : ""}`}
                            onClick={() =>
                              setTabByBot((current) => ({ ...current, [botResult.bot]: key }))
                            }
                          >
                            {proposalLabel(item)}
                            {item.changed && <span className="tab-dot" />}
                          </button>
                        );
                      })}
                    </div>
                    {activeItem !== undefined && (
                      <div className="rewrite-target">
                        <div className="rewrite-proposal-head">
                          <div>
                            <strong>{proposalLabel(activeItem)}</strong>
                            <span className="muted small"> · {activeItem.declared}</span>
                          </div>
                          <span
                            className={`status-badge status-${activeItem.ok ? (activeItem.changed ? "changed" : "same") : "missing-desired"}`}
                          >
                            {!activeItem.ok
                              ? "failed"
                              : activeItem.changed
                                ? "changed"
                                : activeItem.unchanged
                                  ? "in sync"
                                  : mode === "inspect" || result?.mode === "inspect"
                                    ? "inspected"
                                    : "unchanged"}
                          </span>
                        </div>
                        {activeItem.error !== undefined && (
                          <div className="alert error rewrite-card-error" role="alert">
                            {activeItem.error}
                          </div>
                        )}
                        {activeItem.summary !== "" && (
                          <p className="rewrite-summary">{activeItem.summary}</p>
                        )}
                        {activeItem.issues.length > 0 && (
                          <div className="rewrite-findings">
                            <span className="field-label">Issues</span>
                            <ul>
                              {activeItem.issues.map((issue, index) => (
                                <li key={index}>{issue}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {activeItem.suggestions.length > 0 && (
                          <div className="rewrite-findings">
                            <span className="field-label">Suggestions</span>
                            <ul>
                              {activeItem.suggestions.map((suggestion, index) => (
                                <li key={index}>{suggestion}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {activeItem.changes.length > 0 && (
                          <div className="rewrite-findings">
                            <span className="field-label">Changes</span>
                            <ul>
                              {activeItem.changes.map((change, index) => (
                                <li key={index}>{change}</li>
                              ))}
                            </ul>
                          </div>
                        )}
                        {activeItem.changed && activeItem.proposedContent !== null && (
                          <div className="rewrite-edit">
                            <span className="field-label">Proposed prompt (editable)</span>
                            <textarea
                              className="rewrite-proposal-text"
                              aria-label={`Proposed prompt for ${botResult.bot}/${proposalLabel(activeItem)}`}
                              rows={12}
                              value={contentFor(activeItem)}
                              onChange={(event) => {
                                setEdits((current) => ({
                                  ...current,
                                  [proposalKey(activeItem)]: event.target.value,
                                }));
                                setPendingApplyKey(null);
                                setApplyAllConfirming(false);
                              }}
                              disabled={applying || appliedKeys[proposalKey(activeItem)] === true}
                            />
                            <Diff
                              original={activeItem.originalContent}
                              proposed={contentFor(activeItem)}
                            />
                            <div className="rewrite-target-actions">
                              {appliedKeys[proposalKey(activeItem)] === true ? (
                                <span className="success small">Applied to desired state.</span>
                              ) : pendingApplyKey === proposalKey(activeItem) ? (
                                <>
                                  <span className="muted small">
                                    Confirm apply — backs up the current prompt and records history.
                                  </span>
                                  <button
                                    type="button"
                                    className="btn ghost small"
                                    onClick={() => setPendingApplyKey(null)}
                                    disabled={applying}
                                  >
                                    Cancel
                                  </button>
                                  <button
                                    type="button"
                                    className="btn primary small"
                                    onClick={() => void applyItems([activeItem])}
                                    disabled={applying}
                                  >
                                    {applying ? "Applying…" : "Confirm apply"}
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  className="btn primary small"
                                  onClick={() => {
                                    setPendingApplyKey(proposalKey(activeItem));
                                    setApplyAllConfirming(false);
                                  }}
                                  disabled={applying}
                                >
                                  Apply…
                                </button>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </>
                )}
              </article>
            );
          })}
        </div>
      )}

      {pending.length > 0 && (
        <div className="rewrite-apply-bar">
          <div>
            <strong>
              {pending.length} of {changedTotal} proposed change{changedTotal === 1 ? "" : "s"} pending
            </strong>
            <span className="muted small">
              {" "}
              Apply saves to the fold with backups/history; live apply stays explicit in Review.
            </span>
          </div>
          <div className="rewrite-actions">
            {applyAllConfirming ? (
              <>
                <span className="muted small">Confirm apply all {pending.length}?</span>
                <button
                  type="button"
                  className="btn ghost small"
                  onClick={() => setApplyAllConfirming(false)}
                  disabled={applying}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn primary small"
                  onClick={() => void applyItems(pending)}
                  disabled={applying}
                >
                  {applying ? "Applying…" : `Confirm apply all ${pending.length}`}
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn primary small"
                onClick={() => {
                  setApplyAllConfirming(true);
                  setPendingApplyKey(null);
                }}
                disabled={applying}
              >
                Apply all proposed ({pending.length})…
              </button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
