import type {
  DriftFinding,
  RuntimeSnapshot,
  WatchMountStatus,
  WatchRun,
  WatchSignalError,
  WatchSignals,
} from "./adapter.ts";
import { resolveJobModelPolicies, resolveModelPolicies } from "./policy.ts";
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

function modeIsUnsafe(mode: string | undefined): boolean {
  return mode === undefined || mode === "unknown";
}

export const containerCheck: WatchCheck = {
  id: "container",
  run({ fold, signals }) {
    const findings: WatchFinding[] = [];
    const signalsByBot = new Map(signals.bots.map((signal) => [signal.name, signal]));
    for (const bot of fold.bots) {
      if (bot.spec.runtime.adapter !== signals.adapter) continue;
      const signal = signalsByBot.get(bot.name);
      if (signal === undefined) continue;
      const container = signal.container;
      if (container === undefined) {
        findings.push({
          code: "watch.container-signal-missing",
          severity: "warning",
          bot: bot.name,
          message: "No container signal for bot",
        });
        continue;
      }
      const containerName = container.name ?? bot.name;
      if (!container.running) {
        findings.push({
          code: "watch.container-not-running",
          severity: "error",
          bot: bot.name,
          message: `Container "${containerName}" is not running`,
        });
      }
      const bots = container.bots ?? [];
      if (container.isolation === "multi-bot" || bots.length > 1) {
        findings.push({
          code: "watch.multi-bot-container",
          severity: "error",
          bot: bot.name,
          message: `Container "${containerName}" hosts multiple bots: ${bots.length > 0 ? bots.join(", ") : "unknown"}`,
        });
      }

      const desiredPorts = [...(bot.spec.runtime.ports ?? [])].sort(
        (a, b) =>
          compareText(a.bind, b.bind) ||
          a.publish - b.publish ||
          a.target - b.target ||
          compareText(a.protocol, b.protocol),
      );
      if (desiredPorts.length > 0) {
        if (container.ports === undefined) {
          findings.push({
            code: "watch.port-signal-missing",
            severity: "warning",
            bot: bot.name,
            message: "No port binding signals for bot",
          });
        } else {
          for (const port of desiredPorts) {
            const protocol = port.protocol ?? "tcp";
            const label = `${port.bind ? `${port.bind}:` : ""}${port.publish}->${port.target}/${protocol}`;
            const actual = container.ports.find(
              (entry) =>
                entry.publish === port.publish &&
                entry.target === port.target &&
                (entry.protocol ?? "tcp") === protocol,
            );
            if (actual === undefined) {
              findings.push({
                code: "watch.port-mismatch",
                severity: "error",
                bot: bot.name,
                message: `Port ${label} is not configured in container "${containerName}"`,
              });
            } else if (port.bind !== undefined && actual.bind !== port.bind) {
              findings.push({
                code: "watch.port-mismatch",
                severity: "error",
                bot: bot.name,
                message: `Port ${label} bind mismatch (expected "${port.bind}", found "${actual.bind ?? "all"}")`,
              });
            } else if (!actual.listening) {
              findings.push({
                code: "watch.port-not-bound",
                severity: "error",
                bot: bot.name,
                message: `Port ${label} is not listening in container "${containerName}"`,
              });
            }
          }
        }
      }

      const desiredMounts: Array<WatchMountStatus & { kind: "volume" | "secret" }> = [];
      for (const volume of bot.spec.runtime.volumes ?? []) {
        desiredMounts.push({
          source: volume.source,
          target: volume.target,
          readOnly: volume.readOnly === true,
          kind: "volume",
        });
      }
      for (const binding of bot.spec.runtime.secretBindings ?? []) {
        desiredMounts.push({
          source: `secret:${binding.secret}`,
          target: `${binding.targetDir.replace(/\/$/, "")}/${binding.fileName}`,
          readOnly: true,
          kind: "secret",
        });
      }
      desiredMounts.sort((a, b) => compareText(a.target, b.target));
      if (desiredMounts.length > 0) {
        if (container.mounts === undefined) {
          findings.push({
            code: "watch.mount-signal-missing",
            severity: "warning",
            bot: bot.name,
            message: "No mount signals for bot",
          });
        } else {
          for (const desired of desiredMounts) {
            const actual = container.mounts.find((mount) => mount.target === desired.target);
            if (actual === undefined) {
              findings.push({
                code: "watch.mount-missing",
                severity: "error",
                bot: bot.name,
                message: `Mount "${desired.target}" is missing from container "${containerName}"`,
              });
              continue;
            }
            if (desired.kind === "volume" && actual.source !== desired.source) {
              findings.push({
                code: "watch.mount-mismatch",
                severity: "error",
                bot: bot.name,
                message: `Mount "${desired.target}" source mismatch (expected "${desired.source}", found "${actual.source}")`,
              });
            }
            if (desired.readOnly && !actual.readOnly) {
              findings.push({
                code: "watch.mount-unsafe",
                severity: "error",
                bot: bot.name,
                message: `Mount "${desired.target}" must be read-only`,
              });
            }
          }
        }
      }

      const secrets = bot.spec.runtime.secrets ?? [];
      const bindings = bot.spec.runtime.secretBindings ?? [];
      if (secrets.length > 0 || bindings.length > 0) {
        if (container.secretModes === undefined) {
          findings.push({
            code: "watch.secret-mode-signal-missing",
            severity: "warning",
            bot: bot.name,
            message: "No secret file mode signals for bot",
          });
        } else {
          for (const summary of [...container.secretModes].sort((a, b) => compareText(a.dir, b.dir))) {
            if (summary.dirMode !== undefined && summary.dirMode !== "700") {
              findings.push({
                code: "watch.secret-mode-unsafe",
                severity: "error",
                bot: bot.name,
                message: `Secret directory "${summary.dir}" mode ${summary.dirMode} is not 0700`,
              });
            } else if (modeIsUnsafe(summary.dirMode)) {
              findings.push({
                code: "watch.secret-mode-signal-missing",
                severity: "warning",
                bot: bot.name,
                message: `Secret directory "${summary.dir}" mode is unknown`,
              });
            }
            for (const file of [...summary.files].sort((a, b) => compareText(a.name, b.name))) {
              if (file.mode !== "600") {
                findings.push({
                  code: "watch.secret-mode-unsafe",
                  severity: "error",
                  bot: bot.name,
                  message: `Secret file "${file.name}" in "${summary.dir}" mode ${file.mode} is not 0600`,
                });
              }
            }
          }
          for (const binding of [...bindings].sort((a, b) => compareText(a.secret, b.secret))) {
            const found = container.secretModes.some(
              (summary) =>
                summary.dir === binding.targetDir.replace(/\/$/, "") ||
                summary.dir === binding.targetDir
                  ? summary.files.some((file) => file.name === binding.fileName)
                  : false,
            );
            if (!found) {
              findings.push({
                code: "watch.secret-file-missing",
                severity: "error",
                bot: bot.name,
                message: `Secret binding file "${binding.fileName}" is missing in "${binding.targetDir}"`,
              });
            }
          }
        }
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
    const jobPolicies = resolveJobModelPolicies(fold);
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
      } else if (signal !== undefined && signal.model !== undefined && signal.model !== policy.model) {
        findings.push({
          code: "watch.model-mismatch",
          severity: "error",
          bot: bot.name,
          message: `Runtime model "${signal.model ?? "none"}" does not match policy model "${policy.model}"`,
        });
      }

      if (signal !== undefined) {
        const catalog = signal.modelCatalog ?? snapshot.modelCatalog;
        if (catalog === undefined) {
          findings.push({
            code: "watch.model-catalog-signal-missing",
            severity: "warning",
            bot: bot.name,
            message: "No model catalog signal for bot",
          });
        } else if (policy.model !== null && !catalog.includes(policy.model)) {
          findings.push({
            code: "watch.model-not-in-catalog",
            severity: "error",
            bot: bot.name,
            message: `Policy model "${policy.model}" is not in the model catalog`,
          });
        }
        if (catalog !== undefined) {
          for (const jobPolicy of jobPolicies.filter((entry) => entry.bot === bot.name)) {
            if (jobPolicy.model !== null && !catalog.includes(jobPolicy.model)) {
              findings.push({
                code: "watch.model-not-in-catalog",
                severity: "error",
                bot: bot.name,
                message: `Job "${jobPolicy.job}" model "${jobPolicy.model}" is not in the model catalog`,
              });
            }
          }
        }
        if (signal.agentConfigModel === undefined) {
          findings.push({
            code: "watch.agent-config-signal-missing",
            severity: "warning",
            bot: bot.name,
            message: "No agent config model signal for bot",
          });
        } else if (policy.model !== null && signal.agentConfigModel !== policy.model) {
          findings.push({
            code: "watch.agent-config-model-mismatch",
            severity: "error",
            bot: bot.name,
            message: `Agent config model "${signal.agentConfigModel ?? "none"}" does not match policy model "${policy.model}"`,
          });
        }
      }

      const live = liveBots.get(bot.name);
      const desiredSecrets = bot.spec.runtime.secrets ?? [];
      const liveSecretNames = new Set(live?.secrets.map((secret) => secret.name) ?? []);
      if (desiredSecrets.length > 0 && signal !== undefined && signal.keys === undefined) {
        findings.push({
          code: "watch.key-signal-missing",
          severity: "warning",
          bot: bot.name,
          message: "No key presence signals for bot",
        });
      }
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

export const ownerCheck: WatchCheck = {
  id: "owner-artifacts",
  run({ fold, signals }) {
    const findings: WatchFinding[] = [];
    const signalsByBot = new Map(signals.bots.map((signal) => [signal.name, signal]));
    for (const bot of fold.bots) {
      if (bot.spec.runtime.adapter !== signals.adapter) continue;
      const signal = signalsByBot.get(bot.name);
      if (signal === undefined) continue;
      if (signal.owner === undefined) {
        findings.push({
          code: "watch.owner-signal-missing",
          severity: "warning",
          bot: bot.name,
          message: "No owner artifact signals for bot",
        });
        continue;
      }
      if (!signal.owner.homeChat) {
        findings.push({
          code: "watch.home-chat-missing",
          severity: "warning",
          bot: bot.name,
          message: "Home chat has not been initialized for bot",
        });
      }
      if (!signal.owner.avatar) {
        findings.push({
          code: "watch.avatar-missing",
          severity: "warning",
          bot: bot.name,
          message: "Bot avatar is missing",
        });
      }
    }
    return findings;
  },
};

export const automationCheck: WatchCheck = {
  id: "automations",
  run({ fold, signals }) {
    const findings: WatchFinding[] = [];
    const signalsByBot = new Map(signals.bots.map((signal) => [signal.name, signal]));
    for (const bot of fold.bots) {
      if (bot.spec.runtime.adapter !== signals.adapter) continue;
      const signal = signalsByBot.get(bot.name);
      if (signal === undefined) continue;
      const jobs = [...bot.spec.prompts.jobs].sort((a, b) => compareText(a.name, b.name));
      if (jobs.length === 0) continue;
      if (signal.automations === undefined) {
        findings.push({
          code: "watch.automation-signal-missing",
          severity: "warning",
          bot: bot.name,
          message: "No automation list signal for bot",
        });
        continue;
      }
      for (const job of jobs) {
        const automation = signal.automations.find((entry) => entry.name === job.name);
        if (automation === undefined) {
          findings.push({
            code: "watch.automation-missing",
            severity: "error",
            bot: bot.name,
            message: `Automation "${job.name}" is missing from runtime`,
          });
          continue;
        }
        if (job.enabled !== false && automation.enabled === false) {
          findings.push({
            code: "watch.automation-disabled",
            severity: "error",
            bot: bot.name,
            message: `Automation "${job.name}" is disabled in runtime`,
          });
        }
        if (automation.ownerOverride === true) {
          findings.push({
            code: "watch.automation-owner-overridden",
            severity: "warning",
            bot: bot.name,
            message: `Automation "${job.name}" is owner-overridden`,
          });
        }
      }
    }
    return findings;
  },
};

export const signalErrorCheck: WatchCheck = {
  id: "signal-errors",
  run({ signals }) {
    return (signals.errors ?? []).map((error: WatchSignalError) => ({
      code: "watch.signal-error",
      severity: "warning" as const,
      bot: error.bot ?? "unknown",
      message: `Signal provider error [${error.code}]: ${error.message}`,
    }));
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
  containerCheck,
  modelKeyCheck,
  ownerCheck,
  automationCheck,
  runHistoryCheck,
  signalErrorCheck,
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
