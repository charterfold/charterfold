import {
  formatRuntimeCheckedAt,
  runtimeCardTitle,
  runtimeRunningSummary,
  type OrcaRuntimeStatusView,
} from "./orcaRuntime.ts";

interface OrcaRuntimeCardProps {
  status: OrcaRuntimeStatusView | null;
  loading: boolean;
  error: string | null;
  onCheck: () => void;
  onReview: () => void;
}

export default function OrcaRuntimeCard({
  status,
  loading,
  error,
  onCheck,
  onReview,
}: OrcaRuntimeCardProps) {
  const bots = status?.bots ?? [];
  const supported = status?.supported === true;
  const target = status?.targetVersion ?? null;
  const running = runtimeRunningSummary(bots);
  const title = runtimeCardTitle(
    status ?? {
      ok: true,
      supported: false,
      warnings: [],
      latestVersion: null,
      targetVersion: null,
      targetSource: null,
      lastAppliedVersion: null,
      releaseError: null,
      updateAvailable: false,
      upToDate: false,
      checkedAt: new Date(0).toISOString(),
      base: null,
      bots: [],
    },
    loading,
    error,
  );
  const unavailable = !supported;
  const releaseFailed =
    supported && status?.releaseError !== null && status?.latestVersion === null && target === null;
  let subtitle = "";
  if (loading) {
    subtitle = "Reading running versions and checking the latest official release. Read-only — nothing is changed.";
  } else if (unavailable) {
    subtitle = status?.reason ?? error ?? "Orca runtime updates are not available for this instance.";
  } else if (releaseFailed) {
    subtitle = "Running versions still come from the containers when available; enter a target version or try again.";
  } else if (status !== null && status.upToDate) {
    subtitle = `Latest release${status.latestVersion ? ` v${status.latestVersion}` : ""} · every container reports the target version.`;
  } else if (status !== null) {
    const checked = formatRuntimeCheckedAt(status.checkedAt);
    const latest = status.latestVersion ?? status.lastAppliedVersion ?? "—";
    subtitle = `${bots.length} bot${bots.length === 1 ? "" : "s"} running ${running} · latest release v${latest} · ${checked}`;
  }

  return (
    <section
      className={`runtime-card${unavailable ? " runtime-card-unavailable" : ""}`}
      aria-label="Orca runtime updates"
      aria-busy={loading ? "true" : undefined}
    >
      <div className="runtime-card-main">
        <span className="runtime-card-icon" aria-hidden="true">↻</span>
        <div className="runtime-card-copy">
          <span className={`eyebrow runtime-card-kicker${unavailable ? " unavailable" : ""}`}>
            Orca runtime
          </span>
          <strong className="runtime-card-title">{title}</strong>
          <span className="runtime-card-sub">{subtitle}</span>
          {status !== null && status.warnings.length > 0 && !unavailable && !loading && (
            <span className="runtime-card-warning">
              {status.warnings.length} warning{status.warnings.length === 1 ? "" : "s"} · review before updating
            </span>
          )}
        </div>
      </div>
      <div className="runtime-card-side">
        {supported && bots.length > 0 && (
          <div className="runtime-card-pills" aria-label="Runtime versions">
            <span className="runtime-pill">running {running}</span>
            {target !== null && <span className="runtime-pill target">target {target}</span>}
          </div>
        )}
        <div className="runtime-card-actions">
          <button
            className="btn ghost small"
            type="button"
            onClick={onCheck}
            disabled={loading}
          >
            {loading ? "Checking…" : "Check again"}
          </button>
          {supported && (
            <button className="btn primary small" type="button" onClick={onReview} disabled={loading}>
              Review update
            </button>
          )}
        </div>
      </div>
    </section>
  );
}
