export interface OrcaRuntimeBaseView {
  image: string;
  tag: string | null;
  context: string;
  dockerfile: string;
  tarball: string;
  tarballPresent: boolean;
  sourceUrl: string | null;
  checksumsUrl: string | null;
}

export interface OrcaRuntimeBotView {
  name: string;
  container: string;
  image: string;
  tag: string | null;
  context: string;
  dockerfile: string;
  composeFile: string;
  composeService: string;
  running: boolean;
  runningVersion: string | null;
  runningImage: string | null;
  targetVersion: string | null;
  updateNeeded: boolean;
  models: string[];
  warnings: string[];
}

export interface OrcaRuntimeStatusView {
  ok: boolean;
  supported: boolean;
  reason?: string;
  warnings: string[];
  latestVersion: string | null;
  targetVersion: string | null;
  targetSource: "explicit" | "latest" | null;
  lastAppliedVersion: string | null;
  releaseError: string | null;
  updateAvailable: boolean;
  upToDate: boolean;
  checkedAt: string;
  base: OrcaRuntimeBaseView | null;
  bots: OrcaRuntimeBotView[];
}

export interface OrcaRuntimePreviewView extends OrcaRuntimeStatusView {
  preview: true;
  ready: boolean;
  rollbackNote: string;
}

export interface OrcaRuntimeStepView {
  step: string;
  status: "done" | "failed" | "skipped";
  bot?: string;
  message?: string;
}

export interface OrcaRuntimeRollbackView {
  attempted: boolean;
  succeeded: boolean;
  restoredBots: string[];
  failedBots: string[];
  tarballRestored: boolean;
  manifestRestored: boolean;
  errors: string[];
}

export interface OrcaRuntimeUpdateBotView {
  name: string;
  container: string;
  image: string;
  from: string | null;
  to: string;
  built: boolean;
  recreated: boolean;
  verified: boolean;
  rolledBack: boolean;
}

export interface OrcaRuntimeUpdateResultView {
  ok: boolean;
  preview: false;
  supported: boolean;
  targetVersion: string;
  fromVersion: string | null;
  base: {
    image: string;
    tag: string;
    built: boolean;
    backupPath: string | null;
  };
  bots: OrcaRuntimeUpdateBotView[];
  steps: OrcaRuntimeStepView[];
  error?: string | { step: string; bot?: string; models?: string[]; message: string };
  failure?: { step: string; bot?: string; models?: string[]; message: string };
  rollback?: OrcaRuntimeRollbackView;
  historyRecorded?: boolean;
  manifestUpdated?: boolean;
  timestamp?: string;
}

export function formatRuntimeCheckedAt(iso: string, nowMs: number = Date.now()): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "checked recently";
  const seconds = Math.max(0, Math.round((nowMs - then) / 1000));
  if (seconds < 10) return "checked just now";
  if (seconds < 60) return `checked ${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `checked ${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `checked ${hours}h ago`;
  return `checked ${new Date(then).toLocaleDateString()}`;
}

export function runtimeRunningSummary(bots: OrcaRuntimeBotView[]): string {
  const versions = [...new Set(bots.map((bot) => bot.runningVersion ?? "unknown"))].sort();
  if (versions.length === 1) return versions[0];
  if (versions.length === 0) return "no containers";
  return `mixed (${versions.join(", ")})`;
}

export function runtimeCardTitle(
  status: OrcaRuntimeStatusView,
  loading: boolean,
  error: string | null,
): string {
  if (loading && !status.supported) return "Checking Orca runtime updates…";
  if (error !== null && !status.supported) return "Could not check the Orca runtime";
  if (!status.supported) return "Runtime updates unavailable";
  if (status.releaseError !== null && status.latestVersion === null && status.targetVersion === null) {
    return "Could not check the latest release";
  }
  if (status.upToDate && status.targetVersion !== null) {
    return `All ${status.bots.length} bot${status.bots.length === 1 ? "" : "s"} on Orca ${status.targetVersion}`;
  }
  if (status.updateAvailable && status.targetVersion !== null) {
    return `Update available · Orca ${status.targetVersion}`;
  }
  return status.latestVersion !== null
    ? `Orca ${status.latestVersion}`
    : "Orca runtime";
}

export function runtimeStepFailure(result: OrcaRuntimeUpdateResultView): {
  step: string;
  bot?: string;
  models?: string[];
  message: string;
} | null {
  if (result.failure !== undefined) return result.failure;
  if (typeof result.error === "object" && result.error !== null) return result.error;
  const failed = result.steps.find((step) => step.status === "failed");
  const message =
    typeof result.error === "string"
      ? result.error
      : failed?.message ?? "Orca runtime update failed";
  return failed !== undefined
    ? {
        step: failed.step,
        ...(failed.bot !== undefined ? { bot: failed.bot } : {}),
        message,
      }
    : { step: "update", message };
}

export function runtimeErrorText(result: OrcaRuntimeUpdateResultView): string {
  const failure = runtimeStepFailure(result);
  return failure?.message ?? "Orca runtime update failed";
}
