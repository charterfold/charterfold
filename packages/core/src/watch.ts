import type { DriftFinding, RuntimeSnapshot, WatchRun, WatchSignals } from "./adapter.ts";
import { resolveModelPolicies } from "./policy.ts";
import type { Fold } from "./types.ts";
import { compareText } from "./util.ts";

export interface WatchFinding {
  code: string;
  severity: "error" | "warning";
  bot: string;
  message: string;
}

export interface WatchCheckContext {
  fold: Fold;
  snapshot: RuntimeSnapshot;
  signals: WatchSignals;
  drift: DriftFinding[];
  now: Date;
}

export interface WatchCheck {
  id: string;
  run(context: WatchCheckContext): WatchFinding[];
}

function compareWatchFindings(a: WatchFinding, b: WatchFinding): number {
  if (a.severity !== b.severity) return a.severity === "error" ? -1 : 1;
  return compareText(a.bot, b.bot) || compareText(a.code, b.code) || compareText(a.message, b.message);
}

export const livenessCheck: WatchCheck = {
  id: "liveness",
  run({ fold, signals }) {
    const findings: WatchFinding[] = [];
    const byBot = new Map(signals.bots.map((signal) => [signal.name, signal]));
    for (const bot of fold.bots) {
      if (bot.spec.runtime.adapter !== signals.adapter) continue;
      const signal = byBot.get(bot.name);
      if (signal === undefined) {
        findings.push({
          code: "watch.liveness-unknown",
          severity: "warning",
          bot: bot.name,
          message: "No liveness signal for bot",
        });
      } else if (!signal.alive) {
        findings.push({
          code: "watch.unhealthy",
          severity: "error",
          bot: bot.name,
          message: "Bot runtime is not alive",
        });
      }
    }
    return findings;
  },
};

export const modelKeyCheck: WatchCheck = {
  id: "model-keys",
  run({ fold, snapshot, signals }) {
    const findings: WatchFinding[] = [];
    const policies = new Map(resolveModelPolicies(fold).map((policy) => [policy.bot, policy]));
    const liveBots = new Map(snapshot.bots.map((bot) => [bot.name, bot]));
    const signalsByBot = new Map(signals.bots.map((signal) => [signal.name, signal]));

    for (const bot of fold.bots) {
      if (bot.spec.runtime.adapter !== signals.adapter) continue;
      const policy = policies.get(bot.name);
      if (policy === undefined) continue;
      const signal = signalsByBot.get(bot.name);

      if (policy.model === null) {
        findings.push({
          code: "watch.policy-unresolved",
          severity: "error",
          bot: bot.name,
          message: "No effective model policy for bot",
        });
      } else if (signal !== undefined && signal.model !== policy.model) {
        findings.push({
          code: "watch.model-mismatch",
          severity: "error",
          bot: bot.name,
          message: `Runtime model "${signal.model ?? "none"}" does not match policy model "${policy.model}"`,
        });
      }

      const live = liveBots.get(bot.name);
      const desiredSecrets = bot.spec.runtime.secrets ?? [];
      const liveSecretNames = new Set(live?.secrets.map((secret) => secret.name) ?? []);
      for (const secret of desiredSecrets) {
        const snapshotMissing = live !== undefined && !liveSecretNames.has(secret);
        const signalMissing =
          signal?.keys !== undefined &&
          !signal.keys.some((key) => key.name === secret && key.present);
        if (snapshotMissing || signalMissing) {
          findings.push({
            code: "watch.key-missing",
            severity: "error",
            bot: bot.name,
            message: `Key "${secret}" is missing for bot`,
          });
        }
      }
    }
    return findings;
  },
};

function latestRun(runs: WatchRun[]): { run: WatchRun; timestamp: number } | null {
  let best: { run: WatchRun; timestamp: number } | null = null;
  for (const run of runs) {
    const stamp = run.finishedAt ?? run.startedAt;
    const parsed = Date.parse(stamp);
    if (Number.isNaN(parsed)) continue;
    if (best === null || parsed > best.timestamp) {
      best = { run, timestamp: parsed };
    }
  }
  return best;
}

export const runHistoryCheck: WatchCheck = {
  id: "run-history",
  run({ fold, signals, now }) {
    const findings: WatchFinding[] = [];
    const byBot = new Map(signals.bots.map((signal) => [signal.name, signal]));
    for (const bot of fold.bots) {
      if (bot.spec.runtime.adapter !== signals.adapter) continue;
      const staleRunMinutes = bot.spec.monitoring?.staleRunMinutes;
      if (staleRunMinutes === undefined) continue;
      const signal = byBot.get(bot.name);
      if (signal?.runs === undefined || signal.runs.length === 0) {
        findings.push({
          code: "watch.no-run-history",
          severity: "warning",
          bot: bot.name,
          message: "No run history available for bot",
        });
        continue;
      }
      const latest = latestRun(signal.runs);
      if (latest === null) {
        findings.push({
          code: "watch.invalid-run-history",
          severity: "warning",
          bot: bot.name,
          message: "Run history has no valid timestamps",
        });
        continue;
      }
      if (latest.run.status === "failed") {
        findings.push({
          code: "watch.last-run-failed",
          severity: "error",
          bot: bot.name,
          message: `Latest run${latest.run.job ? ` (${latest.run.job})` : ""} failed`,
        });
      }
      const ageMs = now.getTime() - latest.timestamp;
      if (ageMs > staleRunMinutes * 60_000) {
        const minutes = Math.floor(ageMs / 60_000);
        findings.push({
          code: "watch.stale-run",
          severity: "error",
          bot: bot.name,
          message: `Last run is ${minutes} minutes old (staleRunMinutes=${staleRunMinutes})`,
        });
      }
    }
    return findings;
  },
};

export const driftCheck: WatchCheck = {
  id: "drift",
  run({ drift }) {
    return drift.map((finding) => ({
      code: finding.code,
      severity: "error" as const,
      bot: finding.bot,
      message: finding.message,
    }));
  },
};

export const DEFAULT_WATCH_CHECKS: WatchCheck[] = [
  livenessCheck,
  modelKeyCheck,
  runHistoryCheck,
  driftCheck,
];

export function runWatchChecks(
  context: WatchCheckContext,
  checks: WatchCheck[] = DEFAULT_WATCH_CHECKS,
): WatchFinding[] {
  const findings = checks.flatMap((check) => check.run(context));
  findings.sort(compareWatchFindings);
  return findings;
}

export interface AlertOptions {
  dryRun?: boolean;
  webhooks?: Record<string, string>;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
  log?: (line: string) => void;
  now?: Date;
}

export interface AlertDispatchResult {
  alert: string;
  bot: string;
  code: string;
  status: "dry-run" | "sent" | "failed" | "skipped";
  detail?: string;
}

type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number }>;

function fetchWithTimeout(
  fetchImpl: FetchLike,
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
  timeoutMs: number,
): Promise<{ ok: boolean; status: number }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error("timeout"));
      }
    }, timeoutMs);
    Promise.resolve()
      .then(() => fetchImpl(url, init))
      .then(
        (response) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(response);
          }
        },
        (error) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(error);
          }
        },
      );
  });
}

export async function dispatchAlerts(
  findings: WatchFinding[],
  fold: Fold,
  options: AlertOptions = {},
): Promise<AlertDispatchResult[]> {
  const dryRun = options.dryRun ?? true;
  const timeoutMs = options.timeoutMs ?? 2000;
  const log = options.log ?? (() => {});
  const fetchImpl: FetchLike =
    options.fetchImpl ?? ((url, init) => fetch(url, init));
  const bots = new Map(fold.bots.map((bot) => [bot.name, bot]));
  const results: AlertDispatchResult[] = [];

  for (const finding of findings) {
    if (finding.severity !== "error") continue;
    const bot = bots.get(finding.bot);
    const alerts = bot?.spec.monitoring?.alerts ?? [];
    for (const alert of alerts) {
      if (!alert.startsWith("webhook:")) {
        results.push({
          alert,
          bot: finding.bot,
          code: finding.code,
          status: "skipped",
          detail: "unsupported alert sink",
        });
        log(`ALERT skipped ${alert} bot=${finding.bot} code=${finding.code} detail=unsupported_sink`);
        continue;
      }
      const name = alert.slice("webhook:".length);
      if (name.length === 0) {
        results.push({
          alert,
          bot: finding.bot,
          code: finding.code,
          status: "failed",
          detail: "missing webhook name",
        });
        log(`ALERT failed ${alert} bot=${finding.bot} code=${finding.code} detail=missing_webhook_name`);
        continue;
      }
      if (dryRun) {
        results.push({ alert, bot: finding.bot, code: finding.code, status: "dry-run" });
        log(`ALERT dry-run ${alert} bot=${finding.bot} code=${finding.code} message=${finding.message}`);
        continue;
      }
      const envName = `CHARTERFOLD_WEBHOOK_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
      const url = options.webhooks?.[name] ?? process.env[envName];
      if (url === undefined || url.trim() === "") {
        results.push({
          alert,
          bot: finding.bot,
          code: finding.code,
          status: "failed",
          detail: "webhook not configured",
        });
        log(`ALERT failed ${alert} bot=${finding.bot} code=${finding.code} detail=webhook_not_configured`);
        continue;
      }
      const payload = {
        event: "charterfold.watch",
        bot: finding.bot,
        code: finding.code,
        severity: finding.severity,
        message: finding.message,
        sentAt: (options.now ?? new Date()).toISOString(),
      };
      try {
        const response = await fetchWithTimeout(
          fetchImpl,
          url,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(timeoutMs),
          },
          timeoutMs,
        );
        if (!response.ok) {
          results.push({
            alert,
            bot: finding.bot,
            code: finding.code,
            status: "failed",
            detail: `HTTP ${response.status}`,
          });
          log(`ALERT failed ${alert} bot=${finding.bot} code=${finding.code} detail=HTTP_${response.status}`);
        } else {
          results.push({ alert, bot: finding.bot, code: finding.code, status: "sent" });
          log(`ALERT sent ${alert} bot=${finding.bot} code=${finding.code}`);
        }
      } catch (error) {
        const detail =
          error instanceof Error && error.message === "timeout" ? "timeout" : "request failed";
        results.push({ alert, bot: finding.bot, code: finding.code, status: "failed", detail });
        log(`ALERT failed ${alert} bot=${finding.bot} code=${finding.code} detail=${detail.replace(/ /g, "_")}`);
      }
    }
  }
  return results;
}
