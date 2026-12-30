import { useEffect, useRef, useState } from "react";
import { apiFetch } from "./api.ts";
import DiffView from "./DiffView.tsx";
import {
  buildJobCreateRequest,
  defaultPromptPath,
  emptyJobDraft,
  validateJobCreateDraft,
} from "./jobForm.ts";
import type { ExistingJobRef, JobCreateDraft, JobCreatePayload } from "./jobForm.ts";

interface JobPreviewResponse {
  ok: boolean;
  action: "create" | "update" | "delete";
  bot: string;
  job: string;
  changed: boolean;
  changes: string[];
  before: unknown;
  after: unknown;
  patch: string | null;
  promptPatch: string | null;
  error?: string;
}

interface JobCreateResponse extends JobPreviewResponse {
  backup?: string;
  backups?: string[];
  timestamp?: string;
}

interface NewAutomationFormProps {
  bot: string;
  existingJobs: ExistingJobRef[];
  modelIds: string[];
  effortIds: string[];
  onClose: () => void;
  onCreated: (jobName: string, backup: string | null) => Promise<void> | void;
}

type Step = "edit" | "review";
type Busy = "preview" | "create" | null;

export default function NewAutomationForm({
  bot,
  existingJobs,
  modelIds,
  effortIds,
  onClose,
  onCreated,
}: NewAutomationFormProps) {
  const [draft, setDraft] = useState<JobCreateDraft>(() => emptyJobDraft());
  const [promptTouched, setPromptTouched] = useState(false);
  const [step, setStep] = useState<Step>("edit");
  const [preview, setPreview] = useState<JobPreviewResponse | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState<Busy>(null);
  const firstFieldRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    firstFieldRef.current?.focus();
  }, []);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape" && busy === null) onClose();
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [busy, onClose]);

  function updateDraft(patch: Partial<JobCreateDraft>, touchPrompt = false) {
    setDraft((current) => {
      const next: JobCreateDraft = { ...current, ...patch };
      if (patch.job !== undefined && !promptTouched && !touchPrompt) {
        next.prompt = defaultPromptPath(next.job);
      }
      return next;
    });
    if (patch.prompt !== undefined) setPromptTouched(true);
    setPreview(null);
    setErrors([]);
  }

  async function previewCreate() {
    const validation = validateJobCreateDraft(draft, existingJobs);
    if (validation.length > 0) {
      setErrors(validation);
      return;
    }
    setBusy("preview");
    setErrors([]);
    try {
      const payload = buildJobCreateRequest(bot, draft);
      const response = await apiFetch("/api/job/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = (await response.json().catch(() => null)) as
        | (JobPreviewResponse & { error?: string })
        | null;
      if (!response.ok || data === null) {
        throw new Error(data?.error ?? `Preview failed (${response.status})`);
      }
      setPreview(data);
      setStep("review");
    } catch (caught) {
      setErrors([caught instanceof Error ? caught.message : String(caught)]);
    } finally {
      setBusy(null);
    }
  }

  async function confirmCreate() {
    if (preview === null) {
      setErrors(["Preview the automation before creating it."]);
      setStep("edit");
      return;
    }
    setBusy("create");
    setErrors([]);
    try {
      const payload: JobCreatePayload = buildJobCreateRequest(bot, draft);
      const response = await apiFetch("/api/job/create", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirm: true, ...payload }),
      });
      const data = (await response.json().catch(() => null)) as
        | (JobCreateResponse & { error?: string })
        | null;
      if (!response.ok || data === null) {
        throw new Error(data?.error ?? `Create failed (${response.status})`);
      }
      await onCreated(data.job, data.backup ?? null);
    } catch (caught) {
      setErrors([caught instanceof Error ? caught.message : String(caught)]);
    } finally {
      setBusy(null);
    }
  }

  function backToEdit() {
    setStep("edit");
    setPreview(null);
    setErrors([]);
  }

  const after = (preview?.after ?? null) as
    | {
        job?: string;
        schedule?: string;
        prompt?: string;
        timezone?: string | null;
        agent?: string | null;
        model?: string | null;
        effort?: string | null;
        runsIn?: string;
        enabled?: boolean;
        precheck?: { command?: string; args?: string[]; timeoutSeconds?: number } | null;
      }
    | null;

  return (
    <div
      className="automation-overlay"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && busy === null) onClose();
      }}
    >
      <section
        className="automation-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-automation-title"
      >
        <div className="automation-modal-head">
          <div>
            <span className="eyebrow moss">New automation</span>
            <h2 id="new-automation-title">
              {bot} · {step === "review" ? "Review before create" : "Add automation"}
            </h2>
            <span className="muted small">
              {step === "review"
                ? "Confirm to write desired state; nothing has been written yet."
                : "Schedule a prompt for this bot with a stable job name."}
            </span>
          </div>
          <button
            className="icon-btn"
            type="button"
            aria-label="Close add automation"
            onClick={onClose}
            disabled={busy !== null}
          >
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <path
                d="M3.5 3.5l9 9m0-9l-9 9"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </div>
        <div className="editor-divider" />

        {step === "edit" ? (
          <form
            className="automation-form"
            onSubmit={(event) => {
              event.preventDefault();
              void previewCreate();
            }}
          >
            <div className="automation-grid">
              <label className="automation-field">
                <span className="field-label">Job name</span>
                <input
                  ref={firstFieldRef}
                  aria-label="Job name"
                  required
                  placeholder="daily-review"
                  value={draft.job}
                  onChange={(event) => updateDraft({ job: event.target.value })}
                />
              </label>
              <label className="automation-field">
                <span className="field-label">Schedule (5-field cron)</span>
                <input
                  aria-label="Schedule"
                  required
                  placeholder="0 9 * * *"
                  value={draft.schedule}
                  onChange={(event) => updateDraft({ schedule: event.target.value })}
                />
              </label>
            </div>
            <label className="automation-field">
              <span className="field-label">Prompt path</span>
              <input
                aria-label="Prompt path"
                required
                placeholder="prompts/daily-review.md"
                value={draft.prompt}
                onChange={(event) => updateDraft({ prompt: event.target.value }, true)}
              />
              <span className="muted small">
                Relative to the fold root; defaults from the job name until edited.
              </span>
            </label>
            <label className="automation-field">
              <span className="field-label">Prompt content</span>
              <textarea
                aria-label="Prompt content"
                rows={8}
                required
                placeholder="You are a helpful bot. Each run…"
                value={draft.promptContent}
                onChange={(event) => updateDraft({ promptContent: event.target.value })}
              />
            </label>

            <div className="automation-grid">
              <label className="automation-field">
                <span className="field-label">Timezone (optional)</span>
                <input
                  aria-label="Timezone"
                  placeholder="Etc/UTC"
                  value={draft.timezone}
                  onChange={(event) => updateDraft({ timezone: event.target.value })}
                />
              </label>
              <label className="automation-field">
                <span className="field-label">Agent (optional)</span>
                <input
                  aria-label="Agent"
                  placeholder="opencode"
                  value={draft.agent}
                  onChange={(event) => updateDraft({ agent: event.target.value })}
                />
              </label>
              <label className="automation-field">
                <span className="field-label">Model override (optional)</span>
                <input
                  aria-label="Model"
                  list="automation-model-options"
                  placeholder="provider/model"
                  value={draft.model}
                  onChange={(event) => updateDraft({ model: event.target.value })}
                />
                <datalist id="automation-model-options">
                  {modelIds.map((id) => (
                    <option key={id} value={id} />
                  ))}
                </datalist>
              </label>
              <label className="automation-field">
                <span className="field-label">Effort override (optional)</span>
                <input
                  aria-label="Effort"
                  list="automation-effort-options"
                  placeholder="high"
                  value={draft.effort}
                  onChange={(event) => updateDraft({ effort: event.target.value })}
                />
                <datalist id="automation-effort-options">
                  {effortIds.map((id) => (
                    <option key={id} value={id} />
                  ))}
                </datalist>
              </label>
              <label className="automation-field">
                <span className="field-label">Run mode</span>
                <select
                  aria-label="Run mode"
                  value={draft.runsIn}
                  onChange={(event) =>
                    updateDraft({ runsIn: event.target.value === "existing" ? "existing" : "new" })
                  }
                >
                  <option value="new">new session</option>
                  <option value="existing">existing session</option>
                </select>
              </label>
              <label className="automation-check">
                <input
                  type="checkbox"
                  checked={draft.enabled}
                  onChange={(event) => updateDraft({ enabled: event.target.checked })}
                />
                <span>Enabled on creation</span>
              </label>
            </div>

            <details className="automation-advanced">
              <summary>Precheck (optional)</summary>
              <div className="automation-grid">
                <label className="automation-field">
                  <span className="field-label">Command</span>
                  <input
                    aria-label="Precheck command"
                    placeholder="npx"
                    value={draft.precheckCommand}
                    onChange={(event) => updateDraft({ precheckCommand: event.target.value })}
                  />
                </label>
                <label className="automation-field">
                  <span className="field-label">Timeout seconds</span>
                  <input
                    aria-label="Precheck timeout seconds"
                    type="number"
                    min={1}
                    max={86400}
                    placeholder="300"
                    value={draft.precheckTimeoutSeconds}
                    onChange={(event) =>
                      updateDraft({ precheckTimeoutSeconds: event.target.value })
                    }
                  />
                </label>
              </div>
              <label className="automation-field">
                <span className="field-label">Arguments (one per line)</span>
                <textarea
                  aria-label="Precheck arguments"
                  rows={3}
                  placeholder="--version"
                  value={draft.precheckArgs}
                  onChange={(event) => updateDraft({ precheckArgs: event.target.value })}
                />
              </label>
              <span className="muted small">Shell-free command and argument list; never executed by the console.</span>
            </details>

            {errors.length > 0 && (
              <div className="alert error automation-errors" role="alert">
                {errors.map((message, index) => (
                  <p key={index}>{message}</p>
                ))}
              </div>
            )}

            <div className="automation-actions">
              <button
                className="btn ghost small"
                type="button"
                onClick={onClose}
                disabled={busy !== null}
              >
                Cancel
              </button>
              <button className="btn primary small" type="submit" disabled={busy !== null}>
                {busy === "preview" ? "Preparing preview…" : "Preview changes"}
              </button>
            </div>
          </form>
        ) : (
          <div className="automation-review">
            <div className="automation-summary">
              <div>
                <span className="field-label">Job</span>
                <strong>{after?.job ?? draft.job.trim()}</strong>
              </div>
              <div>
                <span className="field-label">Schedule</span>
                <strong>{after?.schedule ?? draft.schedule.trim()}</strong>
              </div>
              <div>
                <span className="field-label">Prompt</span>
                <strong>{after?.prompt ?? draft.prompt.trim()}</strong>
              </div>
              <div>
                <span className="field-label">Run</span>
                <strong>
                  {after?.enabled === false ? "disabled" : "enabled"} · {after?.runsIn ?? draft.runsIn}
                </strong>
              </div>
            </div>
            <p className="muted small">
              Writes the bot spec and the prompt file after backing up changed files; history stores
              hashes only.
            </p>
            <div className="automation-diff-block">
              <span className="field-label">Bot spec diff</span>
              <DiffView patch={preview?.patch ?? null} emptyMessage="No bot-spec diff." />
            </div>
            <div className="automation-diff-block">
              <span className="field-label">Prompt diff · {draft.prompt.trim()}</span>
              <DiffView patch={preview?.promptPatch ?? null} emptyMessage="No prompt diff." />
            </div>

            {errors.length > 0 && (
              <div className="alert error automation-errors" role="alert">
                {errors.map((message, index) => (
                  <p key={index}>{message}</p>
                ))}
              </div>
            )}

            <div className="automation-actions">
              <button
                className="btn ghost small"
                type="button"
                onClick={backToEdit}
                disabled={busy !== null}
              >
                Back to edit
              </button>
              <button
                className="btn ghost small"
                type="button"
                onClick={onClose}
                disabled={busy !== null}
              >
                Cancel
              </button>
              <button
                className="btn primary small"
                type="button"
                onClick={() => void confirmCreate()}
                disabled={busy !== null || preview === null}
              >
                {busy === "create" ? "Creating…" : "Confirm create"}
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
