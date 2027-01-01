import { useEffect } from "react";
import { fileKindLabel, shortSha } from "./removeBot.ts";

export interface RemoveBotFileEntryView {
  path: string;
  kind: "spec" | "charter" | "job-prompt" | "skills";
  action: "remove" | "update";
  job?: string;
  exists: boolean;
  backup: boolean;
  sha256: string | null;
  newSha256?: string;
}

export interface RemoveBotSecretSourceView {
  name: string;
  source: string;
  declared: boolean;
  exists: boolean;
}

export interface RemoveBotSecretsView {
  remove: boolean;
  configured: boolean;
  dir: string;
  files: RemoveBotSecretSourceView[];
  count: number;
  message?: string;
  deleted?: boolean;
  deletedFiles?: string[];
}

export interface RemoveBotRuntimeView {
  remove: boolean;
  adapter: string | null;
  exists: boolean;
  action: "remove" | "keep" | "none" | "blocked" | "unsupported";
  container?: string;
  running?: boolean;
  sharedWith?: string[];
  message?: string;
  removed?: boolean;
  backups?: string[];
}

export interface RemoveBotPreviewResponse {
  ok: true;
  preview: true;
  bot: string;
  changed: true;
  files: RemoveBotFileEntryView[];
  removed: string[];
  backupFiles: string[];
  skillGrants: Array<{ skill: string; access: string }>;
  promptDir: { path: string; exists: boolean; willPrune: boolean };
  secrets: RemoveBotSecretsView;
  runtime: RemoveBotRuntimeView;
  summary: {
    files: number;
    removed: number;
    backups: number;
    skillGrants: number;
    secretFiles: number;
    runtime: string;
  };
}

export interface RemoveBotResultResponse {
  ok: true;
  preview: false;
  bot: string;
  timestamp: string;
  files: RemoveBotFileEntryView[];
  removed: string[];
  backups: string[];
  skillGrants: Array<{ skill: string; access: string }>;
  promptDir: { path: string; exists: boolean; willPrune: boolean };
  secrets: RemoveBotSecretsView;
  runtime: RemoveBotRuntimeView;
  summary: {
    files: number;
    removed: number;
    backups: number;
    skillGrants: number;
    secretFiles: number;
    runtime: string;
  };
}

interface RemoveBotDialogProps {
  bot: string;
  preview: RemoveBotPreviewResponse | null;
  previewLoading: boolean;
  previewError: string | null;
  removeRuntime: boolean;
  removeSecrets: boolean;
  submitting: boolean;
  error: string | null;
  onToggleRuntime: (value: boolean) => void;
  onToggleSecrets: (value: boolean) => void;
  onRetryPreview: () => void;
  onRetryRemove: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}

export default function RemoveBotDialog({
  bot,
  preview,
  previewLoading,
  previewError,
  removeRuntime,
  removeSecrets,
  submitting,
  error,
  onToggleRuntime,
  onToggleSecrets,
  onRetryPreview,
  onRetryRemove,
  onConfirm,
  onCancel,
}: RemoveBotDialogProps) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !submitting) onCancel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onCancel, submitting]);

  const runtime = preview?.runtime ?? null;
  const secrets = preview?.secrets ?? null;
  const existsSecrets = secrets?.files.filter((file) => file.exists) ?? [];
  const busy = submitting || previewLoading;
  const runtimeBlocked =
    removeRuntime &&
    runtime !== null &&
    (runtime.action === "blocked" || runtime.action === "unsupported");
  const confirmDisabled = busy || preview === null || runtimeBlocked;

  return (
    <div className="automation-overlay" role="presentation">
      <section
        className="automation-modal remove-bot-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="remove-bot-title"
      >
        <div className="automation-modal-head">
          <div>
            <span className="eyebrow remove-bot-kicker">Danger zone · remove bot</span>
            <h2 id="remove-bot-title">Remove {bot}?</h2>
            <span className="muted small">
              This removes {bot}&apos;s desired state from the fold (backed up under{" "}
              <code>fold-backups/</code> and recorded in history with hashes only), deletes its live
              container, and deletes its per-bot secret source files. Shared secrets and other bots
              are untouched.
            </span>
          </div>
          <button
            className="icon-btn"
            type="button"
            aria-label="Close remove bot dialog"
            onClick={onCancel}
            disabled={submitting}
          >
            ×
          </button>
        </div>

        {previewLoading && preview === null ? (
          <div className="remove-bot-loading" role="status">
            <span className="eyebrow">Previewing removal</span>
            <strong>Reviewing {bot}…</strong>
            <p className="muted small">
              Computing fold files, skill grants, live container and secret source paths without
              writing anything.
            </p>
            <div className="remove-bot-skeleton" aria-hidden="true">
              <span />
              <span />
              <span />
            </div>
            <div className="remove-bot-option disabled" aria-disabled="true">
              <span className="remove-bot-check-placeholder" aria-hidden="true" />
              <div>
                <strong>Live container</strong>
                <span className="muted small">Preview pending</span>
              </div>
            </div>
            <div className="remove-bot-option disabled" aria-disabled="true">
              <span className="remove-bot-check-placeholder" aria-hidden="true" />
              <div>
                <strong>Per-bot secret source files</strong>
                <span className="muted small">Preview pending</span>
              </div>
            </div>
            <p className="muted small">Options stay disabled until the preview returns.</p>
          </div>
        ) : previewError !== null && preview === null ? (
          <div className="remove-bot-error-state">
            <span className="eyebrow remove-bot-kicker">Preview failed</span>
            <strong>Could not preview removal</strong>
            <p className="muted small">
              The server&apos;s message is shown verbatim; nothing was changed.
            </p>
            <div className="alert error remove-bot-alert" role="alert">
              {previewError}
            </div>
            <p className="muted small">Fix the fold or bot name, then reopen the dialog.</p>
          </div>
        ) : preview !== null ? (
          <div className="remove-bot-body">
            {error !== null && (
              <div className="alert error remove-bot-alert" role="alert">
                <strong>Could not remove {bot}</strong>
                <span>{error}</span>
                <span className="muted small">
                  Backups and history only record completed removals — no partial state is left
                  behind.
                </span>
              </div>
            )}

            <div className="remove-bot-section">
              <span className="field-label">Files to remove &amp; back up</span>
              <div className="remove-bot-list">
                {preview.files.map((file, index) => (
                  <div className="remove-bot-row" key={file.path}>
                    <code>{file.path}</code>
                    <span className="muted small">
                      {fileKindLabel(file)} ·{" "}
                      {file.action === "update" ? "updated" : file.exists ? "file" : "missing"}
                      {file.exists && file.backup ? " · backup" : ""} · sha256 {shortSha(file.sha256)}
                    </span>
                    {index < preview.files.length - 1 && <span className="remove-bot-sep" aria-hidden="true" />}
                  </div>
                ))}
              </div>
            </div>

            <div className="remove-bot-columns">
              <div className="remove-bot-box">
                <span className="field-label">Skill grants to drop</span>
                {preview.skillGrants.length === 0 ? (
                  <p className="muted small">No skill grants to drop.</p>
                ) : (
                  <>
                    {preview.skillGrants.map((grant) => (
                      <strong key={grant.skill}>
                        {grant.skill} · {grant.access}
                      </strong>
                    ))}
                    <span className="muted small">
                      pruned from <code>skills.yaml</code> · other grants untouched
                    </span>
                  </>
                )}
              </div>
              <div className="remove-bot-box">
                <span className="field-label">Backups cover</span>
                <strong>
                  {preview.backupFiles.length} fold file{preview.backupFiles.length === 1 ? "" : "s"}
                  {runtime?.action === "remove" ? " + runtime state" : ""}
                </strong>
                <span className="muted small">
                  <code>fold-backups/</code>
                  {runtime?.action === "remove" ? " · state backups for runtime state" : ""} ·
                  secrets never backed up
                </span>
              </div>
            </div>

            <div className="remove-bot-section">
              <span className="field-label">Also remove · both on by default</span>
              <label className={`remove-bot-option${busy ? " disabled" : ""}`}>
                <input
                  type="checkbox"
                  checked={removeRuntime}
                  disabled={busy}
                  onChange={(event) => onToggleRuntime(event.target.checked)}
                />
                <div>
                  <strong>
                    {runtime?.container !== undefined ? "Live container" : "Live runtime"}
                    {runtime?.adapter !== null && runtime?.adapter !== undefined ? (
                      <span className="source"> {runtime.adapter}</span>
                    ) : null}
                  </strong>
                  {runtime !== null && runtime.exists ? (
                    <span className="muted small">
                      {runtime.container ?? "runtime state"}
                      {runtime.running === true ? " · running" : ""}
                      {runtime.action === "remove"
                        ? " · removed with the bot"
                        : runtime.action === "keep"
                          ? " · kept (unchecked)"
                          : ""}
                      {runtime.sharedWith !== undefined && runtime.sharedWith.length > 0
                        ? ` · shared with ${runtime.sharedWith.join(", ")}`
                        : ""}
                    </span>
                  ) : (
                    <span className="muted small">
                      {runtime?.message ?? "No live runtime found"}
                    </span>
                  )}
                </div>
                <span className="muted small remove-bot-default">default on</span>
              </label>
              <label className={`remove-bot-option${busy ? " disabled" : ""}`}>
                <input
                  type="checkbox"
                  checked={removeSecrets}
                  disabled={busy}
                  onChange={(event) => onToggleSecrets(event.target.checked)}
                />
                <div>
                  <strong>Per-bot secret source files</strong>
                  {secrets !== null && secrets.count > 0 ? (
                    <>
                      <span className="muted small">
                        {secrets.count} file{secrets.count === 1 ? "" : "s"} under{" "}
                        <code>{secrets.dir}/</code>
                        {secrets.remove
                          ? " — deleted irreversibly, never backed up:"
                          : " — kept in place:"}
                      </span>
                      <span className="muted small remove-bot-paths">
                        {existsSecrets.map((file) => file.name).join(" · ")}
                      </span>
                    </>
                  ) : (
                    <span className="muted small">
                      {secrets?.message ?? "No per-bot secret source files found"}
                    </span>
                  )}
                </div>
                <span className="muted small remove-bot-default">default on</span>
              </label>
            </div>

            {runtime?.action === "blocked" || runtime?.action === "unsupported" ? (
              runtimeBlocked ? (
                <div className="alert error remove-bot-alert" role="alert">
                  {runtime.message ?? `Cannot remove the live runtime for ${bot}`}
                </div>
              ) : null
            ) : null}

            <div className="remove-bot-warning">
              Unchecking either keeps it in place. The container is removed first; if it fails
              nothing else is touched. Shared secrets and other bots stay untouched.
            </div>
          </div>
        ) : null}

        <div className="remove-bot-footer">
          <span className="muted small">
            Recorded as <code>remove-bot</code> · hashes only · requires explicit confirm
          </span>
          <div className="automation-actions">
            {previewError !== null && preview === null ? (
              <>
                <button className="btn ghost small" type="button" onClick={onCancel}>
                  Close
                </button>
                <button className="btn ghost small" type="button" onClick={onRetryPreview}>
                  Retry
                </button>
              </>
            ) : error !== null && preview !== null ? (
              <>
                <button
                  className="btn ghost small"
                  type="button"
                  onClick={onCancel}
                  disabled={submitting}
                >
                  Cancel
                </button>
                <button
                  className="btn ghost small"
                  type="button"
                  onClick={onRetryRemove}
                  disabled={busy}
                >
                  Retry
                </button>
              </>
            ) : (
              <>
                <button
                  className="btn ghost small"
                  type="button"
                  onClick={onCancel}
                  disabled={submitting}
                >
                  Cancel
                </button>
                <button
                  className="btn primary small danger-btn"
                  type="button"
                  onClick={onConfirm}
                  disabled={confirmDisabled}
                  aria-busy={submitting ? "true" : undefined}
                >
                  {submitting ? "Removing…" : "Remove bot"}
                </button>
              </>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
