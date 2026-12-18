#!/usr/bin/env node
import { parseArgs } from "node:util";
import {
  agentConfigMetadataForBot,
  diffPrompts,
  dispatchAlerts,
  FoldInputError,
  loadFold,
  LocalAdapter,
  PlanError,
  resolveJobModelPolicies,
  resolveMcpConfig,
  resolveModelPolicies,
  runWatchChecks,
} from "@charterfold/core";
import type {
  AlertDispatchResult,
  Finding,
  Fold,
  HistoryEntry,
  ModelPolicy,
  PlanAction,
  PromptDiff,
  RestoreResult,
  WatchFinding,
} from "@charterfold/core";

const USAGE = `Usage: charterfold <command> [fold] [options]

Self-hosted control plane for always-on agent bots.

Commands:
  validate [fold]                Check bots/*.yaml specs and prompt references (default: .)
  list [fold]                    List bots with effective model policy and source
  plan [fold]                    Show what apply would change (read-only; default: .)
  apply [fold]                   Apply the plan to the selected runtime (explicit)
  prompt diff [fold]             Show desired vs live prompt diffs (read-only)
  prompt restore                 Restore a bot's state and prompts from a backup
  history                        Show the local change history
  status [fold]                  Summarize liveness, model/key, run, and drift checks
  watch [fold]                   Run watch checks and dispatch alerts (dry-run by default)
  secrets [fold]                 Show redacted per-bot/shared secret status and fingerprints

Options:
  --adapter <id>                 Runtime adapter (default: local)
  --state <dir>                  Local adapter state directory (or CHARTERFOLD_STATE_DIR)
  --secrets-dir <dir>            Source directory for local adapter secret files
  --bot <name>                   Bot name for prompt diff/restore
  --backup <path>                Backup path for prompt restore (default: latest)
  --now <iso>                    Check time for deterministic watch/status runs
  --send-alerts                  Actually send webhook alerts (default: dry-run)
  --json, -j                     Print machine-readable JSON
  --help, -h                     Show this help

Exit codes: 0 success, 1 validation or watch errors, 2 usage or input/adapter errors.`;

interface JsonBot {
  name: string;
  file: string;
  adapter: string;
  modelPolicy: ModelPolicy;
  charter: string;
  jobs: Array<{ name: string; schedule: string; prompt: string }>;
}

function toValidationJson(fold: Fold) {
  const bots: JsonBot[] = fold.bots.map((bot) => ({
    name: bot.name,
    file: bot.specRelativePath,
    adapter: bot.spec.runtime.adapter,
    modelPolicy: bot.spec.modelPolicy,
    charter: bot.prompts.charter.declared,
    jobs: bot.prompts.jobs.map((job) => ({
      name: job.name,
      schedule: job.schedule,
      prompt: job.prompt.declared,
    })),
  }));
  const errors = fold.findings.filter((finding) => finding.severity === "error").length;
  const warnings = fold.findings.length - errors;
  return {
    ok: fold.ok,
    fold: fold.root,
    bots,
    findings: fold.findings,
    summary: { bots: bots.length, errors, warnings },
  };
}

function formatFinding(finding: Finding): string {
  const label = finding.severity === "error" ? "ERROR" : "WARNING";
  return `${label} ${finding.bot ?? "fold"}:${finding.field ?? "-"} [${finding.code}] ${finding.message}`;
}

function formatValidationSummary(fold: Fold): string {
  const errors = fold.findings.filter((finding) => finding.severity === "error").length;
  const warnings = fold.findings.length - errors;
  const label = fold.ok ? "OK" : "INVALID";
  const errorWord = errors === 1 ? "error" : "errors";
  const warningWord = warnings === 1 ? "warning" : "warnings";
  const botWord = fold.bots.length === 1 ? "bot" : "bots";
  return `${label}: ${errors} ${errorWord}, ${warnings} ${warningWord}, ${fold.bots.length} ${botWord}`;
}

function printValidation(fold: Fold, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify(toValidationJson(fold), null, 2)}\n`);
    return;
  }
  const lines = [
    `Fold: ${fold.root} (${fold.bots.length} ${fold.bots.length === 1 ? "bot" : "bots"})`,
  ];
  for (const finding of fold.findings) lines.push(formatFinding(finding));
  lines.push(formatValidationSummary(fold));
  process.stdout.write(`${lines.join("\n")}\n`);
}

function describePolicy(policy: ModelPolicy): string {
  return typeof policy === "string" ? policy : `model=${policy.model}`;
}

function formatAction(action: PlanAction): string {
  switch (action.kind) {
    case "create-bot": {
      const details = [`adapter=${action.adapter}`, `modelPolicy=${describePolicy(action.modelPolicy)}`];
      if (action.placement !== undefined) details.push(`placement=${action.placement}`);
      return `create-bot ${action.bot} (${details.join(", ")})`;
    }
    case "update-bot":
      return `update-bot ${action.bot} (${action.changes.join(", ")})`;
    case "remove-bot":
      return `remove-bot ${action.bot}`;
    case "write-charter":
      return `write-charter ${action.bot} ${action.mode} sha256:${action.sha256.slice(0, 12)}`;
    case "write-job-prompt":
      return `write-job-prompt ${action.bot}/${action.job} ${action.mode} sha256:${action.sha256.slice(0, 12)}`;
    case "create-job":
      return `create-job ${action.bot}/${action.job} schedule=${JSON.stringify(action.schedule)}`;
    case "update-job":
      return `update-job ${action.bot}/${action.job} (${action.changes.join(", ")}) schedule=${JSON.stringify(action.schedule)}`;
    case "remove-job":
      return `remove-job ${action.bot}/${action.job}`;
    case "write-secret":
      return `write-secret ${action.bot}/${action.secret} ${action.mode}`;
    case "remove-secret":
      return `remove-secret ${action.bot}/${action.secret}`;
    case "update-mcp":
      return `update-mcp ${action.bot} (servers=${action.servers.join(",") || "none"}; disabled=${action.disabled.join(",") || "none"})`;
    case "update-agent-config":
      return `update-agent-config ${action.bot} ${action.mode} profile=${action.profile} model=${action.model} servers=${action.servers.join(",") || "none"} sha256:${action.sha256.slice(0, 12)}`;
    case "no-op":
      return `no-op ${action.bot}`;
  }
}

function printPlan(fold: Fold, adapterId: string, actions: PlanAction[], json: boolean): void {
  const changes = actions.filter((action) => action.kind !== "no-op").length;
  const noOps = actions.length - changes;
  if (json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          fold: fold.root,
          adapter: adapterId,
          actions,
          summary: { changes, noOps },
        },
        null,
        2,
      )}\n`,
    );
    return;
  }
  const lines = [
    `Fold: ${fold.root} (${fold.bots.length} ${fold.bots.length === 1 ? "bot" : "bots"})`,
  ];
  for (const action of actions) lines.push(`ACTION ${formatAction(action)}`);
  if (changes === 0) lines.push("No changes.");
  lines.push(`PLAN: ${changes} ${changes === 1 ? "change" : "changes"}, ${noOps} ${noOps === 1 ? "no-op" : "no-ops"}`);
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printApply(
  fold: Fold,
  adapterId: string,
  actions: PlanAction[],
  result: { applied: number; backups: string[]; changedBots: string[] },
  json: boolean,
): void {
  if (json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          fold: fold.root,
          adapter: adapterId,
          actions,
          applied: result.applied,
          changedBots: result.changedBots,
          backups: result.backups,
          summary: {
            applied: result.applied,
            changedBots: result.changedBots.length,
            backups: result.backups.length,
          },
        },
        null,
        2,
      )}\n`,
    );
    return;
  }
  const lines = [
    `Fold: ${fold.root} (${fold.bots.length} ${fold.bots.length === 1 ? "bot" : "bots"})`,
  ];
  for (const action of actions) lines.push(`ACTION ${formatAction(action)}`);
  if (result.applied === 0) {
    lines.push("APPLIED: no changes");
  } else {
    const botWord = result.changedBots.length === 1 ? "bot" : "bots";
    const actionWord = result.applied === 1 ? "action" : "actions";
    lines.push(
      `APPLIED: ${result.applied} ${actionWord}, ${result.changedBots.length} ${botWord}, ${result.backups.length} ${result.backups.length === 1 ? "backup" : "backups"}`,
    );
    for (const backup of result.backups) lines.push(`BACKUP ${backup}`);
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printList(fold: Fold, json: boolean, modelPolicies: ReturnType<typeof resolveModelPolicies>): number {
  const botsByName = new Map(fold.bots.map((bot) => [bot.name, bot]));
  const mcpConfigs = resolveMcpConfig(fold);
  const jobPolicies = new Map(
    resolveJobModelPolicies(fold).map((policy) => [`${policy.bot}\0${policy.job}`, policy]),
  );
  const rows = modelPolicies.map((policy) => {
    const bot = botsByName.get(policy.bot);
    const mcp = mcpConfigs.get(policy.bot) ?? { servers: [], disabled: [] };
    return {
      name: policy.bot,
      file: bot?.specRelativePath ?? "",
      adapter: bot?.spec.runtime.adapter ?? "",
      placement: bot?.spec.runtime.placement ?? null,
      declared: policy.declared,
      effectiveModel: policy.model,
      policySource: policy.source,
      jobs: (bot?.spec.prompts.jobs ?? []).map((job) => {
        const jobPolicy = jobPolicies.get(`${policy.bot}\0${job.name}`);
        return {
          name: job.name,
          schedule: job.schedule,
          prompt: job.prompt,
          timezone: job.timezone ?? null,
          agent: job.agent ?? null,
          enabled: job.enabled ?? true,
          runsIn: job.runsIn ?? "new",
          model: job.model ?? null,
          effort: job.effort ?? null,
          precheck: job.precheck ?? null,
          effectiveModel: jobPolicy?.model ?? null,
          modelSource: jobPolicy?.source ?? "unresolved",
          effectiveEffort: jobPolicy?.effort ?? null,
        };
      }),
      mcp,
      agentConfig: agentConfigMetadataForBot(fold, policy.bot),
      runtime: {
        image: bot?.spec.runtime.image,
        container: bot?.spec.runtime.container,
        ports: bot?.spec.runtime.ports,
        volumes: bot?.spec.runtime.volumes,
        env: bot?.spec.runtime.env,
        secretBindings: bot?.spec.runtime.secretBindings,
      },
    };
  });
  const unresolved = rows.filter((row) => row.policySource === "unresolved").length;
  if (json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          fold: fold.root,
          bots: rows,
          summary: { bots: rows.length, unresolved },
        },
        null,
        2,
      )}\n`,
    );
  } else {
    const lines = [
      `Fold: ${fold.root} (${fold.bots.length} ${fold.bots.length === 1 ? "bot" : "bots"})`,
    ];
    for (const row of rows) {
      const placement = row.placement ?? "-";
      const effective = row.effectiveModel ?? "UNRESOLVED";
      const agentConfig = row.agentConfig.sha256 !== null
        ? `${row.agentConfig.profile}:${row.agentConfig.sha256.slice(0, 12)}`
        : `${row.agentConfig.profile}:unresolved`;
      lines.push(
        `BOT ${row.name} adapter=${row.adapter} placement=${placement} declared=${describePolicy(row.declared)} effective=${effective} source=${row.policySource} mcp=${row.mcp.servers.map((server) => server.name).join(",") || "-"} disabled=${row.mcp.disabled.join(",") || "-"} agentConfig=${agentConfig} image=${row.runtime.image?.recipe ?? "-"}`,
      );
    }
    lines.push(
      `POLICY: ${rows.length - unresolved} resolved, ${unresolved} unresolved`,
    );
    process.stdout.write(`${lines.join("\n")}\n`);
  }
  return unresolved > 0 ? 1 : 0;
}

function promptLabel(diff: PromptDiff): string {
  return diff.target === "charter" ? "charter" : `job/${diff.job ?? ""}`;
}

function printPromptDiffs(fold: Fold, adapterId: string, diffs: PromptDiff[], json: boolean): void {
  const summary = {
    total: diffs.length,
    same: diffs.filter((diff) => diff.status === "same").length,
    changed: diffs.filter((diff) => diff.status === "changed").length,
    missingLive: diffs.filter((diff) => diff.status === "missing-live").length,
    missingDesired: diffs.filter((diff) => diff.status === "missing-desired").length,
  };
  if (json) {
    process.stdout.write(
      `${JSON.stringify({ ok: true, fold: fold.root, adapter: adapterId, diffs, summary }, null, 2)}\n`,
    );
    return;
  }
  const lines = [
    `Fold: ${fold.root} (${fold.bots.length} ${fold.bots.length === 1 ? "bot" : "bots"})`,
  ];
  for (const diff of diffs) {
    lines.push(`PROMPT ${diff.bot} ${promptLabel(diff)} ${diff.declared} ${diff.status}`);
    if (diff.patch !== null) {
      for (const line of diff.patch.trimEnd().split("\n")) lines.push(`  ${line}`);
    }
  }
  if (summary.changed === 0 && summary.missingLive === 0 && summary.missingDesired === 0) {
    lines.push("No prompt drift.");
  }
  lines.push(
    `PROMPTS: ${summary.same} same, ${summary.changed} changed, ${summary.missingLive} missing-live`,
  );
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printRestore(result: RestoreResult, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
    return;
  }
  process.stdout.write(`RESTORED ${result.bot} from ${result.backup} by ${result.actor}\n`);
}

function formatWatchFinding(finding: WatchFinding): string {
  const label = finding.severity === "error" ? "ERROR" : "WARNING";
  return `${label} ${finding.bot} [${finding.code}] ${finding.message}`;
}

function watchCounts(findings: WatchFinding[]) {
  const errors = findings.filter((finding) => finding.severity === "error").length;
  return { errors, warnings: findings.length - errors };
}

function printStatus(fold: Fold, adapterId: string, findings: WatchFinding[], json: boolean): number {
  const { errors, warnings } = watchCounts(findings);
  const ok = errors === 0;
  if (json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok,
          fold: fold.root,
          adapter: adapterId,
          findings,
          summary: { bots: fold.bots.length, errors, warnings },
        },
        null,
        2,
      )}\n`,
    );
    return ok ? 0 : 1;
  }
  const lines = [
    `Fold: ${fold.root} (${fold.bots.length} ${fold.bots.length === 1 ? "bot" : "bots"})`,
  ];
  for (const finding of findings) lines.push(formatWatchFinding(finding));
  const errorWord = errors === 1 ? "error" : "errors";
  const warningWord = warnings === 1 ? "warning" : "warnings";
  const botWord = fold.bots.length === 1 ? "bot" : "bots";
  lines.push(`WATCH: ${errors} ${errorWord}, ${warnings} ${warningWord}, ${fold.bots.length} ${botWord}`);
  process.stdout.write(`${lines.join("\n")}\n`);
  return ok ? 0 : 1;
}

function printWatch(
  fold: Fold,
  adapterId: string,
  findings: WatchFinding[],
  alerts: AlertDispatchResult[],
  alertLines: string[],
  json: boolean,
): number {
  const { errors, warnings } = watchCounts(findings);
  const ok = errors === 0;
  if (json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok,
          fold: fold.root,
          adapter: adapterId,
          findings,
          alerts,
          summary: {
            bots: fold.bots.length,
            errors,
            warnings,
            alerts: alerts.length,
          },
        },
        null,
        2,
      )}\n`,
    );
    return ok ? 0 : 1;
  }
  const lines = [
    `Fold: ${fold.root} (${fold.bots.length} ${fold.bots.length === 1 ? "bot" : "bots"})`,
  ];
  for (const finding of findings) lines.push(formatWatchFinding(finding));
  for (const line of alertLines) lines.push(line);
  const errorWord = errors === 1 ? "error" : "errors";
  const warningWord = warnings === 1 ? "warning" : "warnings";
  const botWord = fold.bots.length === 1 ? "bot" : "bots";
  lines.push(`WATCH: ${errors} ${errorWord}, ${warnings} ${warningWord}, ${fold.bots.length} ${botWord}`);
  lines.push(`ALERTS: ${alerts.length}`);
  process.stdout.write(`${lines.join("\n")}\n`);
  return ok ? 0 : 1;
}

function printHistory(entries: HistoryEntry[], json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify({ ok: true, entries }, null, 2)}\n`);
    return;
  }
  if (entries.length === 0) {
    process.stdout.write("No history.\n");
    return;
  }
  for (const entry of entries) {
    let what: string;
    if (entry.action === "restore") {
      what = `restore bot=${entry.bot ?? "-"} backup=${entry.backup ?? "-"}`;
    } else if (entry.action === "edit-model") {
      what = `edit-model model=${entry.model ?? "-"} backups=${entry.backups.length}`;
    } else if (entry.action === "edit-prompt") {
      what = `edit-prompt bot=${entry.bot ?? "-"} target=${entry.target ?? "-"}${entry.job ? `/${entry.job}` : ""} file=${entry.declared ?? "-"}`;
    } else {
      const kinds = entry.actions.map((action) => action.kind).join(",");
      what = `apply bots=${entry.changedBots.join(",")} actions=${kinds} backups=${entry.backups.length}`;
    }
    process.stdout.write(`${entry.timestamp} ${entry.actor} ${what}\n`);
  }
}

function loadFoldOrExit(foldArg: string | undefined): Fold | number {
  try {
    return loadFold(foldArg ?? ".");
  } catch (error) {
    if (error instanceof FoldInputError) {
      process.stderr.write(`charterfold: ${error.message}\n`);
      return 2;
    }
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`charterfold: ${message}\n`);
    return 2;
  }
}

function createLocalAdapter(values: {
  adapter?: string;
  state?: string;
  "secrets-dir"?: string;
}): LocalAdapter | string {
  const adapterId = values.adapter ?? "local";
  if (adapterId !== "local") {
    return `adapter "${adapterId}" is not implemented; available adapters: local`;
  }
  const state = values.state ?? process.env.CHARTERFOLD_STATE_DIR;
  if (state === undefined || state.trim() === "") {
    return "local adapter requires --state <dir> (or CHARTERFOLD_STATE_DIR)";
  }
  return new LocalAdapter({ root: state, secretsDir: values["secrets-dir"] });
}

function unsupportedAdapterError(fold: Fold, adapter: LocalAdapter): string | null {
  const unsupported = [...new Set(fold.bots.map((bot) => bot.spec.runtime.adapter))].filter(
    (adapterId) => adapterId !== adapter.id,
  );
  if (unsupported.length === 0) return null;
  return `unsupported adapter(s) for ${fold.bots.length === 1 ? "bot" : "bots"}: ${unsupported.sort().join(", ")}; available adapters: ${adapter.id}`;
}

async function run(argv: string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        json: { type: "boolean", short: "j", default: false },
        help: { type: "boolean", short: "h", default: false },
        adapter: { type: "string" },
        state: { type: "string" },
        "secrets-dir": { type: "string" },
        bot: { type: "string" },
        backup: { type: "string" },
        now: { type: "string" },
        "send-alerts": { type: "boolean", default: false },
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`charterfold: ${message}\n\n${USAGE}\n`);
    return 2;
  }

  const { values, positionals } = parsed;
  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  const [command, ...args] = positionals;
  if (command === undefined) {
    process.stderr.write(`charterfold: missing command\n\n${USAGE}\n`);
    return 2;
  }

  if (
    command === "validate" ||
    command === "list" ||
    command === "plan" ||
    command === "apply" ||
    command === "status" ||
    command === "watch" ||
    command === "secrets"
  ) {
    if (args.length > 1) {
      process.stderr.write(`charterfold: too many arguments\n\n${USAGE}\n`);
      return 2;
    }
    const fold = loadFoldOrExit(args[0]);
    if (typeof fold === "number") return fold;

    if (command === "validate") {
      printValidation(fold, values.json);
      return fold.ok ? 0 : 1;
    }
    if (!fold.ok) {
      printValidation(fold, values.json);
      return 1;
    }
    if (command === "list") {
      return printList(fold, values.json, resolveModelPolicies(fold));
    }

    const adapter = createLocalAdapter(values);
    if (typeof adapter === "string") {
      process.stderr.write(`charterfold: ${adapter}\n`);
      return 2;
    }
    const adapterError = unsupportedAdapterError(fold, adapter);
    if (adapterError !== null) {
      process.stderr.write(`charterfold: ${adapterError}\n`);
      return 2;
    }

    try {
      if (command === "secrets") {
        const rows = await adapter.secretStatus(fold);
        const summary = {
          total: rows.length,
          inSync: rows.filter((row) => row.status === "in-sync").length,
          rotate: rows.filter((row) => row.status === "rotate").length,
          missingSource: rows.filter((row) => row.status === "missing-source").length,
          missingRuntime: rows.filter((row) => row.status === "missing-runtime").length,
          unconfigured: rows.filter((row) => row.status === "unconfigured").length,
          orphan: rows.filter((row) => row.status === "orphan").length,
        };
        if (values.json) {
          process.stdout.write(
            `${JSON.stringify(
              { ok: true, fold: fold.root, adapter: adapter.id, secrets: rows, summary },
              null,
              2,
            )}\n`,
          );
        } else {
          const lines = [
            `Fold: ${fold.root} (${fold.bots.length} ${fold.bots.length === 1 ? "bot" : "bots"})`,
          ];
          for (const row of rows) {
            const fingerprint = row.sourceSha256 ?? row.runtimeSha256 ?? "-";
            const bindingText =
              row.binding !== undefined
                ? ` binding=${row.binding.targetDir}/${row.binding.fileName}:${row.binding.consumer}`
                : "";
            lines.push(
              `SECRET ${row.bot}/${row.name} scope=${row.scope} source=${row.sourceStatus} runtime=${row.runtimeStatus} status=${row.status} fp=${fingerprint.slice(0, 12)}${bindingText}`,
            );
          }
          if (rows.length === 0) lines.push("No secrets declared.");
          lines.push(
            `SECRETS: ${summary.inSync} in-sync, ${summary.rotate} rotate, ${summary.missingSource} missing-source, ${summary.missingRuntime} missing-runtime, ${summary.unconfigured} unconfigured, ${summary.orphan} orphan`,
          );
          process.stdout.write(`${lines.join("\n")}\n`);
        }
        return 0;
      }
      if (command === "status" || command === "watch") {
        let now = new Date();
        if (values.now !== undefined) {
          now = new Date(values.now);
          if (Number.isNaN(now.getTime())) {
            process.stderr.write(`charterfold: invalid --now timestamp: ${values.now}\n`);
            return 2;
          }
        }
        const snapshot = await adapter.inspect();
        const signals = await adapter.signals();
        const drift = await adapter.verify(fold);
        const findings = runWatchChecks({ fold, snapshot, signals, drift, now });
        if (command === "status") {
          return printStatus(fold, adapter.id, findings, values.json);
        }
        const alertLines: string[] = [];
        const alerts = await dispatchAlerts(findings, fold, {
          dryRun: !values["send-alerts"],
          log: (line) => alertLines.push(line),
          now,
        });
        return printWatch(fold, adapter.id, findings, alerts, alertLines, values.json);
      }
      const snapshot = await adapter.inspect();
      const actions = adapter.plan(fold, snapshot);
      if (command === "plan") {
        printPlan(fold, adapter.id, actions, values.json);
        return 0;
      }
      const result = await adapter.apply(fold, actions);
      printApply(fold, adapter.id, actions, result, values.json);
      return 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`charterfold: ${message}\n`);
      return 2;
    }
  }

  if (command === "prompt") {
    const [subcommand, ...promptArgs] = args;
    if (subcommand === undefined) {
      process.stderr.write(`charterfold: missing prompt subcommand\n\n${USAGE}\n`);
      return 2;
    }
    if (subcommand === "diff") {
      if (promptArgs.length > 1) {
        process.stderr.write(`charterfold: too many arguments\n\n${USAGE}\n`);
        return 2;
      }
      const fold = loadFoldOrExit(promptArgs[0]);
      if (typeof fold === "number") return fold;
      if (!fold.ok) {
        printValidation(fold, values.json);
        return 1;
      }
      const adapter = createLocalAdapter(values);
      if (typeof adapter === "string") {
        process.stderr.write(`charterfold: ${adapter}\n`);
        return 2;
      }
      const adapterError = unsupportedAdapterError(fold, adapter);
      if (adapterError !== null) {
        process.stderr.write(`charterfold: ${adapterError}\n`);
        return 2;
      }
      try {
        const diffs = await diffPrompts(fold, adapter, { bot: values.bot });
        printPromptDiffs(fold, adapter.id, diffs, values.json);
        return 0;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`charterfold: ${message}\n`);
        return 2;
      }
    }
    if (subcommand === "restore") {
      if (promptArgs.length > 0) {
        process.stderr.write(`charterfold: too many arguments\n\n${USAGE}\n`);
        return 2;
      }
      if (values.bot === undefined) {
        process.stderr.write("charterfold: prompt restore requires --bot <name>\n");
        return 2;
      }
      const adapter = createLocalAdapter(values);
      if (typeof adapter === "string") {
        process.stderr.write(`charterfold: ${adapter}\n`);
        return 2;
      }
      try {
        const result = await adapter.restoreBackup(values.bot, values.backup);
        printRestore(result, values.json);
        return 0;
      } catch (error) {
        if (error instanceof PlanError) {
          process.stderr.write(`charterfold: ${error.message}\n`);
          return 2;
        }
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`charterfold: ${message}\n`);
        return 2;
      }
    }
    process.stderr.write(`charterfold: unknown prompt subcommand "${subcommand}"\n\n${USAGE}\n`);
    return 2;
  }

  if (command === "history") {
    if (args.length > 0) {
      process.stderr.write(`charterfold: too many arguments\n\n${USAGE}\n`);
      return 2;
    }
    const adapter = createLocalAdapter(values);
    if (typeof adapter === "string") {
      process.stderr.write(`charterfold: ${adapter}\n`);
      return 2;
    }
    try {
      printHistory(adapter.listHistory(), values.json);
      return 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`charterfold: ${message}\n`);
      return 2;
    }
  }

  process.stderr.write(`charterfold: unknown command "${command}"\n\n${USAGE}\n`);
  return 2;
}

process.exitCode = await run(process.argv.slice(2));
