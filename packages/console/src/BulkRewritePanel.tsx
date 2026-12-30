import { useState } from "react";

export interface BulkRewriteBot {
  name: string;
  jobs?: Array<{ name: string }>;
}

export interface BulkRewriteCatalogModel {
  id: string;
  efforts: Array<{ value: string; label?: string }>;
  defaultEffort: string | null;
}

export interface BulkRewriteCatalog {
  models: BulkRewriteCatalogModel[];
}

interface RewriteModelPolicy {
  model: string;
  effort: string | null;
  source: "request" | "shared";
}

interface RewriteProposal {
  bot: string;
  target: "charter" | "job";
  job?: string;
  declared: string;
  oldSha256: string;
  newSha256: string;
  changed: boolean;
  patch: string | null;
  proposedContent: string;
}

interface RewriteResult {
  modelPolicy: RewriteModelPolicy;
  instruction: string;
  proposals: RewriteProposal[];
  summary: { total: number; changed: number; unchanged: number };
}

type RewriteProgressEvent =
  | { type: "start"; total: number; modelPolicy: RewriteModelPolicy; instruction: string }
  | {
      type: "target-start";
      index: number;
      total: number;
      bot: string;
      target: "charter" | "job";
      job?: string;
      declared: string;
    }
  | {
      type: "delta";
      index: number;
      total: number;
      bot: string;
      target: "charter" | "job";
      job?: string;
      delta: string;
    }
  | {
      type: "target-complete";
      index: number;
      total: number;
      bot: string;
      target: "charter" | "job";
      job?: string;
      declared: string;
      changed: boolean;
      oldSha256: string;
      newSha256: string;
    }
  | { type: "complete"; result: RewriteResult }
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
  type: "add" | "del" | "hunk" | "ctx";
  text: string;
}

function parsePatch(patch: string | null): DiffLine[] {
  if (patch === null) return [];
  const lines: DiffLine[] = [];
  for (const raw of patch.split("\n")) {
    if (raw.startsWith("--- ") || raw.startsWith("+++ ")) continue;
    if (raw.startsWith("@@")) lines.push({ type: "hunk", text: raw });
    else if (raw.startsWith("+")) lines.push({ type: "add", text: raw });
    else if (raw.startsWith("-")) lines.push({ type: "del", text: raw });
    else lines.push({ type: "ctx", text: raw });
  }
  return lines;
}

function proposalKey(proposal: { bot: string; target: string; job?: string }): string {
  return `${proposal.bot}:${proposal.target}:${proposal.job ?? ""}`;
}

function proposalLabel(proposal: { target: "charter" | "job"; job?: string }): string {
  return proposal.target === "charter" ? "SOUL.md" : proposal.job ?? "job";
}

function Patch({ patch }: { patch: string | null }) {
  const lines = parsePatch(patch);
  if (lines.length === 0) return <p className="muted small">No line changes.</p>;
  return (
    <div className="diff-code rewrite-patch" role="region" aria-label="Proposed rewrite diff">
      {lines.map((line, index) => (
        <div className={`diff-line diff-${line.type}`} key={index}>
          <span className="diff-num">{index + 1}</span>
          <span className="diff-text">{line.text || " "}</span>
        </div>
      ))}
    </div>
  );
}

export default function BulkRewritePanel({
  bots,
  sharedModel,
  sharedEffort,
  catalog,
  apiFetch,
  onApplied,
  onClose,
}: Props) {
  const [selectedBots, setSelectedBots] = useState<string[]>(() => bots.map((bot) => bot.name));
  const [target, setTarget] = useState<"both" | "charter" | "job">("both");
  const [instruction, setInstruction] = useState("");
  const [model, setModel] = useState(
    sharedModel ?? catalog?.models[0]?.id ?? "",
  );
  const [effort, setEffort] = useState(sharedEffort ?? "");
  const [running, setRunning] = useState(false);
  const [progressLabel, setProgressLabel] = useState<string | null>(null);
  const [streamText, setStreamText] = useState("");
  const [progressLog, setProgressLog] = useState<string[]>([]);
  const [result, setResult] = useState<RewriteResult | null>(null);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [confirming, setConfirming] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const catalogModels = catalog?.models ?? [];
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

  async function runRewrite() {
    if (instruction.trim() === "" || selectedBots.length === 0) return;
    setRunning(true);
    setError(null);
    setMessage(null);
    setResult(null);
    setSelected({});
    setConfirming(false);
    setStreamText("");
    setProgressLog([]);
    setProgressLabel(null);
    try {
      const body: Record<string, unknown> = {
        bots: selectedBots,
        target,
        instruction,
      };
      if (model.trim() !== "") body.model = model.trim();
      if (effort.trim() !== "") body.effort = effort.trim();
      const response = await apiFetch("/api/prompt/rewrite/stream", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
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
          setProgressLabel(`0/${event.total} prompts · ${event.modelPolicy.model}`);
          setProgressLog((lines) => [
            ...lines,
            `start ${event.total} prompts via ${event.modelPolicy.model} (${event.modelPolicy.source})`,
          ]);
        } else if (event.type === "target-start") {
          const label = `${event.bot}/${event.job ?? "charter"}`;
          setProgressLabel(`${event.index - 1}/${event.total} complete · writing ${label}`);
          setStreamText("");
          setProgressLog((lines) => [...lines, `start ${label}`]);
        } else if (event.type === "delta") {
          setStreamText((current) => current + event.delta);
        } else if (event.type === "target-complete") {
          const label = `${event.bot}/${event.job ?? "charter"}`;
          setProgressLog((lines) => [
            ...lines,
            `done ${label} ${event.changed ? "changed" : "unchanged"}`,
          ]);
        } else if (event.type === "complete") {
          setResult(event.result);
          const nextSelected: Record<string, boolean> = {};
          for (const proposal of event.result.proposals) {
            if (proposal.changed) nextSelected[proposalKey(proposal)] = true;
          }
          setSelected(nextSelected);
          setProgressLabel(`${event.result.summary.total} prompts reviewed`);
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
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRunning(false);
    }
  }

  async function applySelected() {
    if (result === null) return;
    const chosen = result.proposals.filter(
      (proposal) => proposal.changed && selected[proposalKey(proposal)] === true,
    );
    if (chosen.length === 0) return;
    setApplying(true);
    setError(null);
    setMessage(null);
    try {
      const response = await apiFetch("/api/prompt/rewrite/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          confirm: true,
          proposals: chosen.map((proposal) => ({
            bot: proposal.bot,
            target: proposal.target,
            ...(proposal.job !== undefined ? { job: proposal.job } : {}),
            proposedContent: proposal.proposedContent,
            oldSha256: proposal.oldSha256,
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
      setMessage(
        `Applied ${data.summary.changed} prompt${data.summary.changed === 1 ? "" : "s"}${backupCount > 0 ? ` · ${backupCount} backup${backupCount === 1 ? "" : "s"}` : ""}. Live apply stays explicit in Review.`,
      );
      setConfirming(false);
      setResult(null);
      setSelected({});
      await onApplied();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setApplying(false);
    }
  }

  const selectedCount =
    result === null
      ? 0
      : result.proposals.filter(
          (proposal) => proposal.changed && selected[proposalKey(proposal)] === true,
        ).length;

  return (
    <section className="panel rewrite-panel" aria-label="Bulk prompt rewrite">
      <div className="panel-head rewrite-head">
        <div>
          <span className="eyebrow">Review-gated</span>
          <h2>Bulk prompt rewrite</h2>
          <p className="muted small">
            Propose rewritten charters and job prompts with your model policy. Nothing writes until you approve the diffs.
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
                  {value === "both" ? "Charter + jobs" : value === "charter" ? "Charters" : "Jobs"}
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
        </div>

        <div className="rewrite-run-row">
          <button
            type="button"
            className="btn primary"
            onClick={() => void runRewrite()}
            disabled={running || applying || instruction.trim() === "" || selectedBots.length === 0}
          >
            {running ? "Rewriting…" : "Preview rewrites"}
          </button>
          <span className="muted small">
            {selectedBots.length} bot{selectedBots.length === 1 ? "" : "s"} selected · {target === "both" ? "charters and jobs" : target === "charter" ? "charters only" : "jobs only"}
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

      {(running || progressLog.length > 0) && (
        <div className="rewrite-progress" aria-live="polite">
          <div className="rewrite-progress-head">
            <strong>{progressLabel ?? "Preparing rewrite…"}</strong>
            {running && <span className="muted small">Streaming progress…</span>}
          </div>
          {progressLog.length > 0 && (
            <ul className="rewrite-log">
              {progressLog.slice(-4).map((line, index) => (
                <li key={index} className="muted small">{line}</li>
              ))}
            </ul>
          )}
          {running && streamText !== "" && (
            <pre className="rewrite-stream" aria-label="Streaming rewrite output">{streamText}</pre>
          )}
        </div>
      )}

      {result !== null && (
        <div className="rewrite-proposals">
          <div className="rewrite-proposals-head">
            <div>
              <strong>{result.summary.changed} proposed change{result.summary.changed === 1 ? "" : "s"}</strong>
              <span className="muted small">
                {" "}
                · {result.summary.total} prompts · {result.modelPolicy.model}
                {result.modelPolicy.effort ? ` (${result.modelPolicy.effort})` : ""} · policy {result.modelPolicy.source}
              </span>
            </div>
            {result.summary.changed > 0 && (
              <button
                type="button"
                className="btn ghost small"
                onClick={() => {
                  const next: Record<string, boolean> = {};
                  for (const proposal of result.proposals) {
                    if (proposal.changed) next[proposalKey(proposal)] = selectedCount !== result.summary.changed;
                  }
                  setSelected(next);
                  setConfirming(false);
                }}
                disabled={applying}
              >
                {selectedCount === result.summary.changed ? "Clear selection" : "Select all changes"}
              </button>
            )}
          </div>

          {result.proposals.map((proposal) => {
            const key = proposalKey(proposal);
            return (
              <article
                className={`rewrite-proposal${proposal.changed ? "" : " unchanged"}`}
                key={key}
              >
                <div className="rewrite-proposal-head">
                  <label className="rewrite-select">
                    <input
                      type="checkbox"
                      checked={proposal.changed && selected[key] === true}
                      disabled={!proposal.changed || applying}
                      onChange={(event) => {
                        setSelected((current) => ({ ...current, [key]: event.target.checked }));
                        setConfirming(false);
                      }}
                    />
                    <span>
                      <strong>{proposal.bot}</strong> / {proposalLabel(proposal)}
                    </span>
                    <code>{proposal.declared}</code>
                  </label>
                  <span className={`status-badge status-${proposal.changed ? "changed" : "same"}`}>
                    {proposal.changed ? "changed" : "in sync"}
                  </span>
                </div>
                {proposal.changed && <Patch patch={proposal.patch} />}
              </article>
            );
          })}

          {result.summary.changed > 0 && (
            <div className="rewrite-apply-bar">
              <div>
                <strong>{selectedCount} of {result.summary.changed} selected</strong>
                <span className="muted small">
                  {" "}
                  Backups and history are created on save; live apply stays explicit in Review.
                </span>
              </div>
              <div className="rewrite-actions">
                {confirming && (
                  <button
                    type="button"
                    className="btn ghost small"
                    onClick={() => setConfirming(false)}
                    disabled={applying}
                  >
                    Cancel
                  </button>
                )}
                <button
                  type="button"
                  className="btn primary small"
                  onClick={() => void (confirming ? applySelected() : setConfirming(true))}
                  disabled={selectedCount === 0 || applying}
                >
                  {applying
                    ? "Applying…"
                    : confirming
                      ? `Confirm apply ${selectedCount} prompt${selectedCount === 1 ? "" : "s"}`
                      : "Review apply…"}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
