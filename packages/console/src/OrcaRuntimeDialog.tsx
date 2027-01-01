import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "./api.ts";
import {
  runtimeErrorText,
  type OrcaRuntimePreviewView,
  type OrcaRuntimeStatusView,
  type OrcaRuntimeUpdateResultView,
} from "./orcaRuntime.ts";

interface OrcaRuntimeDialogProps {
  status: OrcaRuntimeStatusView;
  onClose: () => void;
  onUpdated: () => void;
}

type DialogPhase = "preview" | "updating" | "success" | "error";

const DEFAULT_ROLLBACK_NOTE =
  "If a build or container fails, bots already recreated roll back to their previous image and the previous server tarball is restored. Other console actions stay untouched.";

function basename(filePath: string): string {
  const parts = filePath.split("/");
  return parts[parts.length - 1] || filePath;
}

async function responseJson<T>(response: Response): Promise<T | null> {
  return (await response.json().catch(() => null)) as T | null;
}

export default function OrcaRuntimeDialog({
  status,
  onClose,
  onUpdated,
}: OrcaRuntimeDialogProps) {
  const initialTarget = status.targetVersion ?? status.latestVersion ?? "";
  const [targetVersion, setTargetVersion] = useState(initialTarget);
  const [phase, setPhase] = useState<DialogPhase>("preview");
  const [preview, setPreview] = useState<OrcaRuntimePreviewView | null>(null);
  const [previewLoading, setPreviewLoading] = useState(true);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [result, setResult] = useState<OrcaRuntimeUpdateResultView | null>(null);
  const [failure, setFailure] = useState<OrcaRuntimeUpdateResultView | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);

  const loadPreview = useCallback(async (version: string) => {
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const trimmed = version.trim();
      const response = await apiFetch("/api/orca-runtime/preview", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(trimmed.length > 0 ? { targetVersion: trimmed } : {}),
      });
      const data = await responseJson<OrcaRuntimePreviewView & { error?: string }>(response);
      if (!response.ok || data === null) {
        throw new Error(data?.error ?? `Preview failed (${response.status})`);
      }
      setPreview(data);
      if (trimmed.length === 0 && data.targetVersion !== null && data.targetVersion.trim().length > 0) {
        setTargetVersion(data.targetVersion);
      }
    } catch (caught) {
      setPreview(null);
      setPreviewError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setPreviewLoading(false);
    }
  }, []);

  useEffect(() => {
    if (phase !== "preview") return;
    const timer = window.setTimeout(() => {
      void loadPreview(targetVersion);
    }, 180);
    return () => window.clearTimeout(timer);
  }, [phase, targetVersion, loadPreview]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && phase !== "updating") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, phase]);

  const previewBots = preview?.bots ?? status.bots;
  const previewBase = preview?.base ?? status.base;
  const displayTarget =
    preview?.targetVersion ??
    result?.targetVersion ??
    (targetVersion.trim() !== ""
      ? targetVersion.trim()
      : status.targetVersion ?? status.latestVersion ?? "—");
  const latestVersion = preview?.latestVersion ?? status.latestVersion;
  const botCount = previewBots.length || result?.bots.length || status.bots.length;
  const baseImage = previewBase?.tag ?? preview?.base?.tag ?? null;
  const sourceName = basename(previewBase?.tarball ?? "orca-server-linux-x64.tar.gz");
  const rollbackNote = preview?.rollbackNote ?? DEFAULT_ROLLBACK_NOTE;
  const previewWarnings = preview?.warnings ?? status.warnings;
  const canConfirm =
    phase === "preview" &&
    !previewLoading &&
    previewError === null &&
    preview !== null &&
    preview.supported &&
    preview.ready &&
    targetVersion.trim().length > 0;
  const previewBlocked =
    preview !== null &&
    (!preview.supported || !preview.ready) &&
    previewError === null &&
    !previewLoading;

  async function confirmUpdate() {
    if (phase === "updating" || targetVersion.trim().length === 0) return;
    setPhase("updating");
    setResult(null);
    setFailure(null);
    setUpdateError(null);
    try {
      const response = await apiFetch("/api/orca-runtime/update", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          confirm: true,
          ...(targetVersion.trim().length > 0 ? { targetVersion: targetVersion.trim() } : {}),
        }),
      });
      const data = await responseJson<
        OrcaRuntimeUpdateResultView & { error?: string; failure?: unknown }
      >(response);
      if (!response.ok || data === null) {
        if (data !== null && typeof data === "object" && "rollback" in data) {
          setFailure(data as OrcaRuntimeUpdateResultView);
          const errorText =
            typeof data.error === "string" ? data.error : runtimeErrorText(data as OrcaRuntimeUpdateResultView);
          setUpdateError(errorText);
        } else {
          setUpdateError(data?.error ?? `Update failed (${response.status})`);
        }
        setPhase("error");
        return;
      }
      if (data.ok) {
        setResult(data);
        setPhase("success");
        onUpdated();
        return;
      }
      setFailure(data);
      setUpdateError(
        typeof data.error === "string" ? data.error : runtimeErrorText(data),
      );
      setPhase("error");
    } catch (caught) {
      setUpdateError(caught instanceof Error ? caught.message : String(caught));
      setPhase("error");
    }
  }

  const kicker =
    phase === "success"
      ? "Runtime updated"
      : phase === "error"
        ? failure?.rollback?.attempted && failure.rollback.succeeded
          ? "Update failed · rolled back"
          : "Update failed"
        : phase === "updating"
          ? "Orca runtime · updating"
          : "Orca runtime · confirm update";
  const title =
    phase === "success"
      ? `All ${botCount} bot${botCount === 1 ? "" : "s"} now on Orca ${displayTarget}`
      : phase === "error"
        ? "Could not finish Orca runtime update"
        : phase === "updating"
          ? `Updating ${botCount} bot${botCount === 1 ? "" : "s"} to Orca ${displayTarget}`
          : `Update ${botCount} bot${botCount === 1 ? "" : "s"} to Orca ${displayTarget}?`;

  const failureDetails = failure !== null ? failure : null;
  const rollback = failureDetails?.rollback ?? null;

  return (
    <div className="automation-overlay" role="presentation">
      <section
        className="automation-modal runtime-update-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="runtime-update-title"
      >
        <div className="automation-modal-head">
          <div>
            <span className="eyebrow runtime-update-kicker">{kicker}</span>
            <h2 id="runtime-update-title">{title}</h2>
          </div>
          <button
            className="icon-btn"
            type="button"
            aria-label="Close runtime update dialog"
            onClick={onClose}
            disabled={phase === "updating"}
          >
            ×
          </button>
        </div>

        {phase === "preview" && (
          <div className="runtime-update-body">
            <p className="muted small runtime-update-intro">
              This downloads the official Orca server tarball, verifies its SHA-256, rebuilds the
              base image and each bot image, then recreates the bot containers one at a time.
              Recreated bots briefly restart, so running jobs may be interrupted. Previous images
              stay available for rollback.
            </p>

            <div className="runtime-update-target-row">
              <label className="automation-field runtime-update-target-field">
                <span className="field-label">Target version</span>
                <input
                  aria-label="Target version"
                  value={targetVersion}
                  onChange={(event) => setTargetVersion(event.target.value)}
                  disabled={previewLoading || phase !== "preview"}
                  placeholder="1.4.329"
                />
              </label>
              <span className="muted small runtime-update-latest">
                {latestVersion !== null
                  ? `latest GitHub release · v${latestVersion}`
                  : previewLoading
                    ? "checking latest release…"
                    : "manual target version"}
              </span>
            </div>

            {previewError !== null && (
              <div className="alert error runtime-update-alert" role="alert">
                {previewError}
              </div>
            )}
            {previewBlocked && (
              <div className="alert error runtime-update-alert" role="alert">
                {preview.reason ??
                  preview.warnings.join("; ") ??
                  "The preview is not ready; review the warnings and try again."}
              </div>
            )}

            <div className="runtime-update-columns">
              <div className="runtime-update-box">
                <span className="field-label">Base image</span>
                <strong>
                  {previewLoading && previewBase === null
                    ? "…"
                    : baseImage ?? `${previewBase?.image ?? "orca-server"}:${displayTarget}`}
                </strong>
                <span className="muted small">
                  {previewBase !== null && previewBase !== undefined
                    ? `rebuilt first · ${previewBase.context}/${previewBase.dockerfile}`
                    : "rebuilt first, then used by every bot image"}
                </span>
              </div>
              <div className="runtime-update-box">
                <span className="field-label">Source</span>
                <strong>official {sourceName}</strong>
                <span className="muted small">
                  SHA-256 verified before the previous tarball is replaced
                </span>
              </div>
            </div>

            <div className="runtime-update-section">
              <span className="field-label">
                Bots to rebuild &amp; recreate
              </span>
              <div className="runtime-update-bots">
                {previewLoading && preview === null ? (
                  <div className="runtime-update-bot-row muted small">
                    <span>Preparing preview…</span>
                  </div>
                ) : previewBots.length === 0 ? (
                  <div className="runtime-update-bot-row muted small">
                    <span>No bots are listed in the runtime manifest.</span>
                  </div>
                ) : (
                  previewBots.map((bot, index) => (
                    <div className="runtime-update-bot-row" key={bot.name}>
                      <span className="runtime-update-bot-name">{bot.container}</span>
                      <span className="muted small runtime-update-bot-meta">
                        build image + recreate
                        {index < previewBots.length - 1 ? <span className="runtime-update-bot-sep" aria-hidden="true" /> : null}
                      </span>
                      <span className="muted small runtime-update-bot-version">
                        {bot.runningVersion ?? "—"} → {bot.targetVersion ?? displayTarget}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>

            {!previewLoading && previewWarnings.length > 0 && preview?.ready === true && (
              <p className="muted small runtime-update-warning-line">
                Warnings: {previewWarnings.join(" · ")}
              </p>
            )}

            <div className="runtime-update-rollback">
              <span className="field-label">Rollback on failure</span>
              <p>{rollbackNote}</p>
            </div>

            <p className="muted small runtime-update-hint">
              Recorded as update-orca-runtime · versions and image names only · requires explicit
              confirm
            </p>

            <div className="runtime-update-footer">
              <div className="automation-actions">
                <button
                  className="btn ghost small"
                  type="button"
                  onClick={onClose}
                >
                  Cancel
                </button>
                {previewError !== null || previewBlocked ? (
                  <button
                    className="btn ghost small"
                    type="button"
                    onClick={() => void loadPreview(targetVersion)}
                    disabled={previewLoading}
                  >
                    {previewLoading ? "Checking…" : "Retry preview"}
                  </button>
                ) : null}
                <button
                  className="btn primary small"
                  type="button"
                  onClick={() => void confirmUpdate()}
                  disabled={!canConfirm}
                >
                  {previewLoading ? "Checking preview…" : "Rebuild & update"}
                </button>
              </div>
            </div>
          </div>
        )}

        {phase === "updating" && (
          <div className="runtime-update-body">
            <div className="runtime-update-steps" role="status" aria-live="polite">
              <div className="runtime-update-step active">
                <span>◌</span>
                <span>Downloading official tarball · SHA-256 verify</span>
              </div>
              <div className="runtime-update-step">
                <span>○</span>
                <span>Building base image {baseImage ?? `orca-server:${displayTarget}`}</span>
              </div>
              <div className="runtime-update-step">
                <span>○</span>
                <span>
                  Building {botCount} bot image{botCount === 1 ? "" : "s"} · recreating containers
                </span>
              </div>
              <div className="runtime-update-step">
                <span>○</span>
                <span>Verifying versions and configured model catalogs</span>
              </div>
            </div>
            <div className="runtime-update-progress" aria-hidden="true">
              <span />
            </div>
            <p className="muted small">
              Controls stay disabled until every bot reports the target version and its configured
              models resolve in the live catalog.
            </p>
          </div>
        )}

        {phase === "success" && result !== null && (
          <div className="runtime-update-body">
            <div className="runtime-update-banner" role="status">
              <strong>
                ✓ Runtime updated · 1 base image + {result.bots.length} bot image
                {result.bots.length === 1 ? "" : "s"} rebuilt
              </strong>
              <span className="muted small">
                {result.bots.length} container{result.bots.length === 1 ? "" : "s"} recreated and
                verified · history: update-orca-runtime
              </span>
            </div>
            <p className="muted small runtime-update-hint">
              Previous image tags stay available for rollback.
            </p>
            <div className="runtime-update-footer">
              <div className="automation-actions">
                <button className="btn ghost small" type="button" onClick={onClose}>
                  Close
                </button>
              </div>
            </div>
          </div>
        )}

        {phase === "error" && (
          <div className="runtime-update-body">
            {updateError !== null && (
              <div className="alert error runtime-update-alert" role="alert">
                <strong>Orca runtime update failed</strong>
                <span>{updateError}</span>
              </div>
            )}
            {rollback !== null && rollback.attempted ? (
              rollback.succeeded ? (
                <div className="runtime-update-rollback-ok" role="status">
                  ✓ Rolled back {rollback.restoredBots.length} recreated bot
                  {rollback.restoredBots.length === 1 ? "" : "s"} to previous version
                  {rollback.tarballRestored ? " · previous server tarball restored" : ""}
                </div>
              ) : (
                <div className="runtime-update-rollback-bad" role="alert">
                  Rollback incomplete
                  {rollback.errors.length > 0 ? `: ${rollback.errors.join("; ")}` : ""}
                </div>
              )
            ) : (
              <p className="muted small">No changes were made on the host.</p>
            )}
            <div className="runtime-update-footer">
              <div className="automation-actions">
                <button className="btn ghost small" type="button" onClick={onClose}>
                  Cancel
                </button>
                <button
                  className="btn primary small"
                  type="button"
                  onClick={() => void confirmUpdate()}
                  disabled={targetVersion.trim().length === 0}
                >
                  Retry
                </button>
              </div>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
