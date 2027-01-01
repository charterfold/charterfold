#!/usr/bin/env node
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import {
  adoptFromAdapter,
  agentConfigMetadataForBot,
  applyRewriteProposals,
  createJob,
  createOpenRouterRewriteProvider,
  deleteJob,
  diffPrompts,
  dispatchAlerts,
  DockerAdapter,
  LocalCommandRunner,
  FoldInputError,
  getJob,
  getOrcaRuntimeStatus,
  listJobs,
  loadFold,
  LocalAdapter,
  OrcaAdapter,
  PlanError,
  defaultCharterTemplate,
  initFoldFromTemplate,
  previewAdoptionFromAdapter,
  previewJobMutation,
  previewOrcaRuntimeUpdate,
  previewProvision,
  previewRemoveBot,
  proposeRewrites,
  provisionBot,
  removeBot,
  OrcaRuntimeUpdateError,
  resolveJobModelPolicies,
  resolveMcpConfig,
  resolveModelPolicies,
  runWatchChecks,
  updateJob,
  updateOrcaRuntime,
  writeRewriteRunLog,
} from "@charterfold/core";
import type {
  Adapter,
  AdoptionReport,
  AdoptionResult,
  ProvisionBotInput,
  AlertDispatchResult,
  Finding,
  Fold,
  HistoryEntry,
  JobAutomation,
  JobMutationRequest,
  JobMutationResult,
  JobPatch,
  JobPreviewResult,
  ModelPolicy,
  OwnerAction,
  PlanAction,
  PromptDiff,
  OrcaRuntimeManagerOptions,
  RestartResult,
  RestoreResult,
  RewriteApplyProposal,
  RewriteApplyResult,
  RewriteProgressEvent,
  RewriteProvider,
  RewriteRequest,
  RewriteResult,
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
  prompt rewrite [fold]          Propose reviewable prompt rewrites; --confirm applies them
  prompt restore                 Restore a bot's state and prompts from a backup
  jobs list [fold]               List job automations (optional --bot filter)
  jobs get [fold]                Read one job automation by --bot and --job
  jobs create|update|delete [fold]
                                 Preview/confirm per-job desired-state CRUD
  adopt [fold]                   Preview/confirm adoption of a live runtime snapshot into a fold
  provision [fold]               Preview/confirm creating a new isolated bot, charter and keys
  remove [fold] --bot <name>     Preview/confirm removing a bot (fold, live runtime, secret files)
  restart [fold] --bot <name> --confirm
                                 Restart the bot's container in place (explicit)
  runtime status [fold]          Show Orca runtime version/build-context status
  runtime preview [fold]         Preview an Orca runtime update (read-only)
  runtime update [fold] --confirm
                                 Build/recreate Orca bot images for a target version
  init [fold] --template <name>  Scaffold a workload template into a fold without overwriting
  history                        Show the local change history
  status [fold]                  Summarize liveness, model/key, run, and drift checks
  watch [fold]                   Run watch checks and dispatch alerts (dry-run by default)
  secrets [fold]                 Show redacted per-bot/shared secret status and fingerprints

Options:
  --adapter <id>                 Runtime adapter (default: inferred; local, docker, ssh, orca)
  --state <dir>                  Local adapter state directory (or CHARTERFOLD_STATE_DIR)
  --secrets-dir <dir>            Source directory for adapter secret files (local, docker, ssh, orca)
  --runtime-root <dir>           Orca runtime manifest/build-context root (or CHARTERFOLD_RUNTIME_ROOT)
  --target-version <version>     Explicit Orca target version for runtime status/preview/update
  --bot <name>                   Bot name for prompt diff/restore, jobs, remove, and restart
  --job <name>                   Job name for jobs get/update/delete
  --schedule <cron>              Job cron schedule (create/update)
  --prompt <path>                Job prompt path (create/update)
  --timezone <iana>              Job timezone (update; --clear-timezone to clear)
  --agent <id>                   Job agent id (update; --clear-agent to clear)
  --model <provider/model>       Job model override (update; --clear-model to clear)
  --effort <id>                  Job effort (update; --clear-effort to clear)
  --runs-in <new|existing>       Job run mode
  --precheck-command <command>   Shell-free precheck command (with --precheck-arg)
  --precheck-arg <arg>           Precheck argument (repeatable)
  --precheck-timeout <seconds>   Precheck timeout in seconds
  --clear-precheck               Remove precheck from the job
  --enabled <true|false>         Enable or disable the job
  --content <text>               New job prompt content (or --content-file <path>)
  --content-file <path>          Read new job prompt content from a file
  --instruction <text>           Operator instruction for prompt rewrite
  --mode <inspect|rewrite>       Prompt agent mode (default: rewrite)
  --target <charter|job|both>    Rewrite target scope (default: both)
  --bots <a,b>                   Comma-separated bot names for prompt rewrite
  --jobs <a,b>                   Comma-separated job names for prompt rewrite
  --max-tokens <n>               Max output tokens for prompt rewrite (optional)
  --stream                       Stream rewrite progress to stderr
  --preview                      Print a read-only preview/diff (jobs, adopt, provision, remove)
  --confirm                      Explicitly confirm jobs create/update/delete, adopt, provision, remove, or restart
  --keep-runtime                 Keep the live container/state when removing a bot (default: remove)
  --keep-secrets                 Keep per-bot secret source files when removing a bot (default: delete)
  --override                     Allow adoption to overwrite differing fold files/owner resources
  --shared-model <model>         Shared model override for adoption when absent from snapshot
  --shared-effort <id>           Shared effort override for adoption (defaults to snapshot shared effort)
  --name <name>                  New bot name for provision
  --repo <owner/repo>            Repository for the new bot
  --github-identity <id>         Legacy GitHub identity for the new bot
  --identity <id>                Generic git/forge identity for the new bot
  --forge <kind>                 Forge kind for the new bot (e.g. github, forgejo)
  --git-host <host>              Git/forge host or URL for the new bot
  --purpose <text>               Purpose text seeded into the charter
  --charter-file <path>          Charter content file (default: generated template)
  --charter-path <path>          Charter prompt path (default: prompts/<bot>/SOUL.md)
  --placement <host:name>        Runtime placement for the new bot
  --container <name>             Dedicated container name (default: <bot>-orca)
  --image-recipe <name>          Runtime image recipe (default: example-runtime)
  --port <n>                     Published container port (host = container parity)
  --bind <address>               Bind address for the published port (e.g. 127.0.0.1)
  --data-dir <path>              Host path mounted at /home/node/.orca
  --secret <name>                Declare a per-bot secret (repeatable; value from secrets dir)
  --mcp-file <path>              JSON file with per-bot MCP servers [{ name, command, args, env, enabled }]
  --template <name>              Workload template for init (open-source-contributor, forgejo-contributor, daily-digest-emailer, generic-scheduled-bot)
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
    case "update-skills":
      return `update-skills ${action.bot} (${action.skills.map((skill) => `${skill.name}:${skill.access}`).join(", ") || "none"})`;
    case "update-agent-config":
      return `update-agent-config ${action.bot} ${action.mode} profile=${action.profile} model=${action.model} servers=${action.servers.join(",") || "none"} sha256:${action.sha256.slice(0, 12)}`;
    case "update-container":
      return `update-container ${action.bot} ${action.mode} (${action.changes.join(", ") || "compose"}) sha256:${action.composeSha256.slice(0, 12)}`;
    case "owner-action":
      return `owner-action ${action.bot} ${action.action} ${action.status}`;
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
  result: { applied: number; backups: string[]; changedBots: string[]; ownerActions?: OwnerAction[] },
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
          ...(result.ownerActions !== undefined && result.ownerActions.length > 0
            ? { ownerActions: result.ownerActions }
            : {}),
          summary: {
            applied: result.applied,
            changedBots: result.changedBots.length,
            backups: result.backups.length,
            ...(result.ownerActions !== undefined
              ? { ownerActions: result.ownerActions.length }
              : {}),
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
  for (const owner of result.ownerActions ?? []) {
    lines.push(`OWNER pending ${owner.bot} ${owner.action}: ${owner.message}`);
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
      effectiveEffort: policy.effort,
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
          effectiveEffortSource: jobPolicy?.effortSource ?? null,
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
          sharedModel: fold.sharedModelPolicy?.model ?? null,
          sharedEffort: fold.sharedModelPolicy?.effort ?? null,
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
        `BOT ${row.name} adapter=${row.adapter} placement=${placement} declared=${describePolicy(row.declared)} effective=${effective} source=${row.policySource} effort=${row.effectiveEffort ?? "-"} mcp=${row.mcp.servers.map((server) => server.name).join(",") || "-"} disabled=${row.mcp.disabled.join(",") || "-"} agentConfig=${agentConfig} image=${row.runtime.image?.recipe ?? "-"}`,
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

function printJobsList(fold: Fold, jobs: JobAutomation[], json: boolean): void {
  if (json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          fold: fold.root,
          jobs,
          summary: {
            total: jobs.length,
            bots: new Set(jobs.map((job) => job.bot)).size,
          },
        },
        null,
        2,
      )}\n`,
    );
    return;
  }
  const lines = [`Fold: ${fold.root}`];
  for (const job of jobs) {
    lines.push(
      `JOB ${job.bot}/${job.job} schedule=${JSON.stringify(job.schedule)} prompt=${job.prompt} enabled=${job.enabled} runsIn=${job.runsIn} effectiveModel=${job.effectiveModel ?? "UNRESOLVED"} source=${job.modelSource} effectiveEffort=${job.effectiveEffort ?? "-"} effortSource=${job.effortSource ?? "-"}`,
    );
  }
  if (jobs.length === 0) lines.push("No jobs declared.");
  lines.push(`JOBS: ${jobs.length} total`);
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printJob(job: JobAutomation, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify({ ok: true, job }, null, 2)}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify(job, null, 2)}\n`);
}

function printJobPreview(preview: JobPreviewResult, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify({ ok: true, preview }, null, 2)}\n`);
    return;
  }
  const lines = [
    `JOB ${preview.action} ${preview.bot}/${preview.job} changed=${preview.changed}`,
  ];
  if (preview.patch !== null) lines.push(preview.patch.trimEnd());
  if (preview.promptPatch !== null) lines.push(preview.promptPatch.trimEnd());
  if (!preview.changed) lines.push("No job changes.");
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printJobMutation(result: JobMutationResult, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
    return;
  }
  const lines = [
    `JOB ${result.action} ${result.bot}/${result.job} changed=${result.changed} backups=${result.backups.length}`,
  ];
  for (const backup of result.backups) lines.push(`BACKUP ${backup}`);
  if (result.changes.length > 0) lines.push(`CHANGES ${result.changes.join(",")}`);
  process.stdout.write(`${lines.join("\n")}\n`);
}

function parseBooleanFlag(value: string, name: string): boolean | string {
  if (value === "true") return true;
  if (value === "false") return false;
  return `${name} must be "true" or "false"`;
}

interface JobsValues {
  bot?: string;
  job?: string;
  schedule?: string;
  prompt?: string;
  timezone?: string;
  agent?: string;
  model?: string;
  effort?: string;
  "runs-in"?: string;
  "precheck-command"?: string;
  "precheck-arg"?: string[];
  "precheck-timeout"?: string;
  "clear-precheck"?: boolean;
  "clear-timezone"?: boolean;
  "clear-agent"?: boolean;
  "clear-model"?: boolean;
  "clear-effort"?: boolean;
  enabled?: string;
  content?: string;
  "content-file"?: string;
  preview: boolean;
  confirm: boolean;
  json: boolean;
  state?: string;
  override?: boolean;
  "shared-model"?: string;
}

function buildJobFields(values: JobsValues, forCreate: boolean): JobPatch | string {
  const patch: JobPatch = {};
  if (values.schedule !== undefined) patch.schedule = values.schedule;
  if (values.prompt !== undefined) patch.prompt = values.prompt;
  if (values.timezone !== undefined) patch.timezone = values.timezone;
  if (values["clear-timezone"]) patch.timezone = null;
  if (values.agent !== undefined) patch.agent = values.agent;
  if (values["clear-agent"]) patch.agent = null;
  if (values.model !== undefined) patch.model = values.model;
  if (values["clear-model"]) patch.model = null;
  if (values.effort !== undefined) patch.effort = values.effort;
  if (values["clear-effort"]) patch.effort = null;
  if (values["runs-in"] !== undefined) {
    if (values["runs-in"] !== "new" && values["runs-in"] !== "existing") {
      return '--runs-in must be "new" or "existing"';
    }
    patch.runsIn = values["runs-in"];
  }
  if (values.enabled !== undefined) {
    const parsed = parseBooleanFlag(values.enabled, "--enabled");
    if (typeof parsed === "string") return parsed;
    patch.enabled = parsed;
  }
  if (values["clear-precheck"]) {
    patch.precheck = null;
  } else if (
    values["precheck-command"] !== undefined ||
    values["precheck-arg"] !== undefined ||
    values["precheck-timeout"] !== undefined
  ) {
    if (values["precheck-command"] === undefined) {
      return "--precheck-command is required with precheck arguments or timeout";
    }
    const precheck: NonNullable<JobPatch["precheck"]> = {
      command: values["precheck-command"],
    };
    if (values["precheck-arg"] !== undefined && values["precheck-arg"].length > 0) {
      precheck.args = [...values["precheck-arg"]];
    }
    if (values["precheck-timeout"] !== undefined) {
      const timeout = Number(values["precheck-timeout"]);
      if (!Number.isInteger(timeout) || timeout <= 0 || timeout > 86400) {
        return "--precheck-timeout must be an integer 1-86400";
      }
      precheck.timeoutSeconds = timeout;
    }
    patch.precheck = precheck;
  }
  if (values.content !== undefined && values["content-file"] !== undefined) {
    return "--content and --content-file cannot be combined";
  }
  if (values.content !== undefined) patch.promptContent = values.content;
  if (values["content-file"] !== undefined) {
    try {
      patch.promptContent = readFileSync(values["content-file"], "utf8");
    } catch (error) {
      return `cannot read --content-file: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  if (forCreate && values["clear-precheck"]) {
    // Clearing optional fields on create is a harmless no-op.
    delete patch.precheck;
  }
  return patch;
}

function jobRequestFromValues(
  subcommand: string,
  values: JobsValues,
): JobMutationRequest | string {
  if (values.bot === undefined || values.bot === "") return "--bot <name> is required";
  if (values.job === undefined || values.job === "") return "--job <name> is required";
  if (subcommand === "delete") {
    if (
      values.schedule !== undefined ||
      values.prompt !== undefined ||
      values.timezone !== undefined ||
      values.agent !== undefined ||
      values.model !== undefined ||
      values.effort !== undefined ||
      values["runs-in"] !== undefined ||
      values["precheck-command"] !== undefined ||
      values["precheck-arg"] !== undefined ||
      values["precheck-timeout"] !== undefined ||
      values.enabled !== undefined ||
      values.content !== undefined ||
      values["content-file"] !== undefined
    ) {
      return "jobs delete does not accept job fields or content";
    }
    return { action: "delete", bot: values.bot, job: values.job };
  }
  const patch = buildJobFields(values, subcommand === "create");
  if (typeof patch === "string") return patch;
  if (subcommand === "create") {
    if (patch.schedule === undefined || patch.prompt === undefined) {
      return "jobs create requires --schedule and --prompt";
    }
    return {
      action: "create",
      bot: values.bot,
      job: values.job,
      ...patch,
      schedule: patch.schedule,
      prompt: patch.prompt,
    };
  }
  if (Object.keys(patch).length === 0) {
    return "jobs update requires at least one field or --content/--content-file";
  }
  return { action: "update", bot: values.bot, job: values.job, ...patch };
}

function runJobsCommand(
  args: string[],
  values: JobsValues,
  options: Parameters<typeof createLocalAdapter>[0] & { now?: string },
): number {
  const [subcommand, ...jobArgs] = args;
  if (subcommand === undefined) {
    process.stderr.write(`charterfold: missing jobs subcommand\n\n${USAGE}\n`);
    return 2;
  }
  if (subcommand === "list") {
    if (jobArgs.length > 1) {
      process.stderr.write(`charterfold: too many arguments\n\n${USAGE}\n`);
      return 2;
    }
    const fold = loadFoldOrExit(jobArgs[0]);
    if (typeof fold === "number") return fold;
    if (!fold.ok) {
      printValidation(fold, values.json);
      return 1;
    }
    try {
      const jobs = listJobs(fold.root, values.bot !== undefined ? { bot: values.bot } : {});
      printJobsList(fold, jobs, values.json);
      return 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`charterfold: ${message}\n`);
      return 2;
    }
  }
  if (subcommand === "get") {
    if (jobArgs.length > 1) {
      process.stderr.write(`charterfold: too many arguments\n\n${USAGE}\n`);
      return 2;
    }
    if (values.bot === undefined || values.job === undefined) {
      process.stderr.write("charterfold: jobs get requires --bot <name> and --job <name>\n");
      return 2;
    }
    const fold = loadFoldOrExit(jobArgs[0]);
    if (typeof fold === "number") return fold;
    if (!fold.ok) {
      printValidation(fold, values.json);
      return 1;
    }
    try {
      printJob(getJob(fold.root, values.bot, values.job), values.json);
      return 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`charterfold: ${message}\n`);
      return 2;
    }
  }
  if (subcommand === "create" || subcommand === "update" || subcommand === "delete") {
    if (jobArgs.length > 1) {
      process.stderr.write(`charterfold: too many arguments\n\n${USAGE}\n`);
      return 2;
    }
    const fold = loadFoldOrExit(jobArgs[0]);
    if (typeof fold === "number") return fold;
    if (!fold.ok) {
      printValidation(fold, values.json);
      return 1;
    }
    if (values.preview && values.confirm) {
      process.stderr.write("charterfold: use either --preview or --confirm, not both\n");
      return 2;
    }
    const request = jobRequestFromValues(subcommand, values);
    if (typeof request === "string") {
      process.stderr.write(`charterfold: ${request}\n`);
      return 2;
    }
    try {
      if (values.preview || !values.confirm) {
        const preview = previewJobMutation(fold.root, request);
        printJobPreview(preview, values.json);
        if (!values.confirm && !values.preview) {
          process.stderr.write(
            `charterfold: jobs ${subcommand} requires --confirm to write (or --preview for read-only)\n`,
          );
          return 2;
        }
        return 0;
      }
      if (values.state === undefined || values.state.trim() === "") {
        process.stderr.write(
          "charterfold: jobs create/update/delete requires --state <dir> (or CHARTERFOLD_STATE_DIR) for backups/history\n",
        );
        return 2;
      }
      const optionsRoot = { stateRoot: options.state as string };
      const result =
        request.action === "create"
          ? createJob(fold.root, {
              bot: request.bot,
              job: request.job,
              schedule: request.schedule,
              prompt: request.prompt,
              ...(request.timezone !== undefined ? { timezone: request.timezone } : {}),
              ...(request.agent !== undefined ? { agent: request.agent } : {}),
              ...(request.model !== undefined ? { model: request.model } : {}),
              ...(request.effort !== undefined ? { effort: request.effort } : {}),
              ...(request.runsIn !== undefined ? { runsIn: request.runsIn } : {}),
              ...(request.precheck !== undefined ? { precheck: request.precheck } : {}),
              ...(request.enabled !== undefined ? { enabled: request.enabled } : {}),
              ...(request.promptContent !== undefined
                ? { promptContent: request.promptContent }
                : {}),
            }, optionsRoot)
          : request.action === "update"
            ? updateJob(fold.root, request.bot, request.job, request, optionsRoot)
            : deleteJob(fold.root, request.bot, request.job, optionsRoot);
      printJobMutation(result, values.json);
      return 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`charterfold: ${message}\n`);
      return error instanceof PlanError ? 2 : 2;
    }
  }
  process.stderr.write(`charterfold: unknown jobs subcommand "${subcommand}"\n\n${USAGE}\n`);
  return 2;
}

function printAdoptionReport(report: AdoptionReport, preview: boolean, json: boolean): void {
  if (json) {
    process.stdout.write(
      `${JSON.stringify(
        { ok: preview ? report.ok : true, preview, report },
        null,
        2,
      )}\n`,
    );
    return;
  }
  const lines = [
    `ADOPT ${report.adapter} bots=${report.summary.bots} files=${report.summary.files} changed=${report.summary.changedFiles} conflicts=${report.summary.conflicts} requiresOverride=${report.requiresOverride}`,
  ];
  for (const finding of report.findings) {
    lines.push(`ADOPT-${finding.severity.toUpperCase()} ${finding.bot ?? "fold"} ${finding.path ?? finding.field ?? "-"} [${finding.code}] ${finding.message}`);
  }
  for (const file of report.files) {
    lines.push(
      `ADOPT-FILE ${file.path} kind=${file.kind} changed=${file.changed} exists=${file.exists} sha256:${file.sha256.slice(0, 12)}`,
    );
    if (file.patch !== null) {
      for (const line of file.patch.trimEnd().split("\n")) lines.push(`  ${line}`);
    }
  }
  if (report.files.length === 0) lines.push("No fold files proposed.");
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printAdoptionResult(result: AdoptionResult, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify({ ...result, ok: true, preview: false, report: result }, null, 2)}\n`);
    return;
  }
  process.stdout.write(
    `ADOPTED files=${result.written.length} backups=${result.backups.length}\n`,
  );
  for (const file of result.written) process.stdout.write(`WRITE ${file}\n`);
  for (const backup of result.backups) process.stdout.write(`BACKUP ${backup}\n`);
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
      what = `edit-model model=${entry.model ?? "-"} effort=${entry.effort ?? "-"} backups=${entry.backups.length}`;
    } else if (entry.action === "edit-prompt") {
      what = `edit-prompt bot=${entry.bot ?? "-"} target=${entry.target ?? "-"}${entry.job ? `/${entry.job}` : ""} file=${entry.declared ?? "-"}`;
    } else if (entry.action === "edit-job") {
      what = `edit-job bot=${entry.bot ?? "-"} job=${entry.job ?? "-"} action=${entry.jobAction ?? "-"} changes=${(entry.changes ?? []).join(",") || "-"} file=${entry.declared ?? "-"} backups=${entry.backups.length}`;
    } else if (entry.action === "adopt") {
      what = `adopt bots=${entry.changedBots.join(",")} files=${(entry.files ?? []).join(",") || "-"} backups=${entry.backups.length}`;
    } else if (entry.action === "update-orca-runtime") {
      const update = entry.runtimeUpdate;
      const bots = (update?.bots ?? [])
        .map((bot) => `${bot.name}:${bot.from ?? "-"}->${bot.to}`)
        .join(",");
      what = `update-orca-runtime from=${update?.fromVersion ?? "-"} to=${update?.toVersion ?? "-"} base=${update?.baseImage ?? "-"} bots=${bots || "-"}`;
    } else {
      const kinds = entry.actions.map((action) => action.kind).join(",");
      what = `apply bots=${entry.changedBots.join(",")} actions=${kinds} backups=${entry.backups.length}`;
    }
    process.stdout.write(`${entry.timestamp} ${entry.actor} ${what}\n`);
  }
}

function splitCsv(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function createCliRewriteProvider(): RewriteProvider | string {
  const keyFile = process.env.CHARTERFOLD_OPENROUTER_KEY_FILE;
  let apiKey: string | undefined;
  if (keyFile !== undefined && keyFile.trim() !== "") {
    try {
      apiKey = readFileSync(keyFile, "utf8").trim();
    } catch {
      return "OpenRouter key file is not readable";
    }
    if (apiKey.length === 0) return "OpenRouter key file is empty";
  } else {
    apiKey = process.env.CHARTERFOLD_OPENROUTER_API_KEY ?? process.env.OPENROUTER_API_KEY;
  }
  if (apiKey === undefined || apiKey.trim() === "") {
    return "prompt rewrite requires CHARTERFOLD_OPENROUTER_KEY_FILE, CHARTERFOLD_OPENROUTER_API_KEY, or OPENROUTER_API_KEY for the OpenRouter provider";
  }
  const endpoint = process.env.CHARTERFOLD_OPENROUTER_ENDPOINT;
  return createOpenRouterRewriteProvider({
    apiKey,
    ...(endpoint !== undefined && endpoint.trim() !== "" ? { endpoint } : {}),
  });
}

function printRewriteProgress(event: RewriteProgressEvent): void {
  if (event.type === "start") {
    process.stderr.write(
      `REWRITE start mode=${event.mode} bots=${event.totalBots} prompts=${event.totalTargets} model=${event.modelPolicy.model} effort=${event.modelPolicy.effort ?? "-"} source=${event.modelPolicy.source}${event.maxTokens !== null ? ` maxTokens=${event.maxTokens}` : ""}\n`,
    );
  } else if (event.type === "bot-start") {
    process.stderr.write(
      `REWRITE bot ${event.index}/${event.totalBots} ${event.bot} targets=${event.targets.map((target) => target.job ?? "charter").join(",")}\n`,
    );
  } else if (event.type === "delta") {
    process.stderr.write(event.delta);
  } else if (event.type === "bot-complete") {
    process.stderr.write(
      `\nREWRITE done ${event.result.bot} ok=${event.result.ok} targets=${event.result.items.length}\n`,
    );
  }
}

function printRewriteResult(result: RewriteResult, json: boolean): void {
  if (json) {
    process.stdout.write(`${JSON.stringify({ ok: true, preview: true, ...result }, null, 2)}\n`);
    return;
  }
  const lines = [
    `REWRITE mode=${result.mode} model=${result.modelPolicy.model} effort=${result.modelPolicy.effort ?? "-"} source=${result.modelPolicy.source} bots=${result.summary.totalBots} prompts=${result.summary.totalTargets} ok=${result.summary.ok} failed=${result.summary.failed} changed=${result.summary.changed} unchanged=${result.summary.unchanged}`,
  ];
  for (const bot of result.bots) {
    lines.push(`BOT ${bot.bot} ok=${bot.ok}${bot.error ? ` error=${bot.error}` : ""}${bot.summary ? ` summary=${bot.summary}` : ""}`);
    for (const item of bot.items) {
      const label = `${item.bot}/${item.job ?? "charter"}`;
      lines.push(
        `PROMPT ${label} ${item.declared} ok=${item.ok} changed=${item.changed} unchanged=${item.unchanged}${item.error ? ` error=${item.error}` : ""}`,
      );
      if (item.summary) lines.push(`  summary: ${item.summary}`);
      for (const issue of item.issues) lines.push(`  issue: ${issue}`);
      for (const suggestion of item.suggestions) lines.push(`  suggestion: ${suggestion}`);
      for (const change of item.changes) lines.push(`  change: ${change}`);
      if (item.patch !== null) {
        for (const line of item.patch.trimEnd().split("\n")) lines.push(`  ${line}`);
      }
    }
  }
  if (result.mode === "rewrite" && result.summary.changed === 0) {
    lines.push("No prompt changes proposed.");
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printRewriteApply(result: RewriteResult, applied: RewriteApplyResult, json: boolean): void {
  if (json) {
    process.stdout.write(
      `${JSON.stringify({ ok: true, preview: false, ...result, applied }, null, 2)}\n`,
    );
    return;
  }
  const lines = [
    `REWRITTEN changed=${applied.summary.changed} bots=${applied.changedBots.join(",") || "-"} backups=${applied.results.filter((entry) => entry.backup !== undefined).length}`,
  ];
  for (const entry of applied.results) {
    lines.push(
      `WRITE ${entry.bot}/${entry.job ?? "charter"} ${entry.declared} changed=${entry.changed}${entry.backup ? ` backup=${entry.backup}` : ""}`,
    );
  }
  process.stdout.write(`${lines.join("\n")}\n`);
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
    return `adapter "${adapterId}" is not implemented; available adapters: local, docker, ssh`;
  }
  const state = values.state ?? process.env.CHARTERFOLD_STATE_DIR;
  if (state === undefined || state.trim() === "") {
    return "local adapter requires --state <dir> (or CHARTERFOLD_STATE_DIR)";
  }
  return new LocalAdapter({ root: state, secretsDir: values["secrets-dir"] });
}

function createAdoptionAdapter(values: {
  adapter?: string;
  state?: string;
  "secrets-dir"?: string;
}): LocalAdapter | DockerAdapter | OrcaAdapter | string {
  const state = values.state ?? process.env.CHARTERFOLD_STATE_DIR;
  if (state === undefined || state.trim() === "") {
    return `${values.adapter ?? "local"} adapter requires --state <dir> (or CHARTERFOLD_STATE_DIR)`;
  }
  const adapterId = values.adapter ?? "local";
  if (adapterId === "local") {
    return new LocalAdapter({ root: state, secretsDir: values["secrets-dir"] });
  }
  if (adapterId === "docker" || adapterId === "ssh") {
    return new DockerAdapter({
      id: adapterId,
      root: state,
      secretsDir: values["secrets-dir"],
      runner: new LocalCommandRunner(),
      ...(process.env.CHARTERFOLD_REMOTE_RUNTIME_ROOT !== undefined
        ? { remoteRoot: process.env.CHARTERFOLD_REMOTE_RUNTIME_ROOT }
        : {}),
    });
  }
  if (adapterId === "orca") {
    return new OrcaAdapter({
      root: state,
      ...(values["secrets-dir"] !== undefined ? { secretsDir: values["secrets-dir"] } : {}),
      runner: new LocalCommandRunner(),
    });
  }
  return `adapter "${adapterId}" is not implemented; available adapters: local, docker, ssh, orca`;
}

function createAdapter(
  values: {
    adapter?: string;
    state?: string;
    "secrets-dir"?: string;
  },
  fold: Fold,
): LocalAdapter | DockerAdapter | OrcaAdapter | string {
  const state = values.state ?? process.env.CHARTERFOLD_STATE_DIR;
  if (state === undefined || state.trim() === "") {
    return `${values.adapter ?? "local"} adapter requires --state <dir> (or CHARTERFOLD_STATE_DIR)`;
  }
  let adapterId = values.adapter;
  if (adapterId === undefined) {
    const specAdapters = new Set(fold.bots.map((bot) => bot.spec.runtime.adapter));
    if (
      specAdapters.size === 1 &&
      (specAdapters.has("docker") || specAdapters.has("ssh") || specAdapters.has("orca"))
    ) {
      adapterId = [...specAdapters][0];
    } else {
      adapterId = "local";
    }
  }
  if (adapterId === "local") {
    return new LocalAdapter({ root: state, secretsDir: values["secrets-dir"] });
  }
  if (adapterId === "docker" || adapterId === "ssh") {
    return new DockerAdapter({
      id: adapterId,
      root: state,
      secretsDir: values["secrets-dir"],
      runner: new LocalCommandRunner(),
      ...(process.env.CHARTERFOLD_REMOTE_RUNTIME_ROOT !== undefined
        ? { remoteRoot: process.env.CHARTERFOLD_REMOTE_RUNTIME_ROOT }
        : {}),
    });
  }
  if (adapterId === "orca") {
    return new OrcaAdapter({
      root: state,
      ...(values["secrets-dir"] !== undefined ? { secretsDir: values["secrets-dir"] } : {}),
      runner: new LocalCommandRunner(),
    });
  }
  return `adapter "${adapterId}" is not implemented; available adapters: local, docker, ssh, orca`;
}

function unsupportedAdapterError(fold: Fold, adapter: { id: string }): string | null {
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
        "runtime-root": { type: "string" },
        "target-version": { type: "string" },
        "secrets-dir": { type: "string" },
        bot: { type: "string" },
        backup: { type: "string" },
        now: { type: "string" },
        "send-alerts": { type: "boolean", default: false },
        confirm: { type: "boolean", default: false },
        preview: { type: "boolean", default: false },
        "keep-runtime": { type: "boolean", default: false },
        "keep-secrets": { type: "boolean", default: false },
        override: { type: "boolean", default: false },
        "shared-model": { type: "string" },
        "shared-effort": { type: "string" },
        job: { type: "string" },
        schedule: { type: "string" },
        prompt: { type: "string" },
        timezone: { type: "string" },
        agent: { type: "string" },
        model: { type: "string" },
        effort: { type: "string" },
        "runs-in": { type: "string" },
        "precheck-command": { type: "string" },
        "precheck-arg": { type: "string", multiple: true },
        "precheck-timeout": { type: "string" },
        "clear-precheck": { type: "boolean", default: false },
        "clear-timezone": { type: "boolean", default: false },
        "clear-agent": { type: "boolean", default: false },
        "clear-model": { type: "boolean", default: false },
        "clear-effort": { type: "boolean", default: false },
        enabled: { type: "string" },
        content: { type: "string" },
        "content-file": { type: "string" },
        instruction: { type: "string" },
        mode: { type: "string" },
        target: { type: "string" },
        bots: { type: "string" },
        jobs: { type: "string" },
        "max-tokens": { type: "string" },
        stream: { type: "boolean", default: false },
        name: { type: "string" },
        repo: { type: "string" },
        "github-identity": { type: "string" },
        identity: { type: "string" },
        forge: { type: "string" },
        "git-host": { type: "string" },
        purpose: { type: "string" },
        "charter-file": { type: "string" },
        "charter-path": { type: "string" },
        placement: { type: "string" },
        container: { type: "string" },
        "image-recipe": { type: "string" },
        port: { type: "string" },
        bind: { type: "string" },
        "data-dir": { type: "string" },
        secret: { type: "string", multiple: true },
        "mcp-file": { type: "string" },
        template: { type: "string" },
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

  if (command === "jobs") {
    return runJobsCommand(args, values as JobsValues, values);
  }

  if (command === "init") {
    if (args.length > 1) {
      process.stderr.write(`charterfold: too many arguments\n\n${USAGE}\n`);
      return 2;
    }
    if (values.template === undefined || values.template.trim() === "") {
      process.stderr.write(
        "charterfold: init requires --template <name> (open-source-contributor, forgejo-contributor, daily-digest-emailer, generic-scheduled-bot)\n",
      );
      return 2;
    }
    try {
      const result = initFoldFromTemplate(path.resolve(args[0] ?? "."), values.template, {
        override: values.override === true,
      });
      if (values.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        for (const file of result.files) process.stdout.write(`FILE ${file}\n`);
        process.stdout.write(
          `INIT ${result.template} bot=${result.botName} files=${result.files.length}\n`,
        );
      }
      return 0;
    } catch (error) {
      process.stderr.write(
        `charterfold: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      return 2;
    }
  }

  if (command === "provision") {
    if (args.length > 1) {
      process.stderr.write(`charterfold: too many arguments\n\n${USAGE}\n`);
      return 2;
    }
    if (values.preview && values.confirm) {
      process.stderr.write("charterfold: use either --preview or --confirm, not both\n");
      return 2;
    }
    if (!values.confirm && !values.preview) {
      process.stderr.write(
        "charterfold: provision requires --confirm to write (or --preview for read-only)\n",
      );
      return 2;
    }
    if (values.name === undefined || values.name.trim() === "") {
      process.stderr.write("charterfold: provision requires --name <bot>\n");
      return 2;
    }
    const foldRoot = path.resolve(args[0] ?? ".");
    const purpose = values.purpose;
    let charterContent: string;
    if (values["charter-file"] !== undefined) {
      try {
        charterContent = readFileSync(values["charter-file"], "utf8");
      } catch (error) {
        process.stderr.write(
          `charterfold: cannot read --charter-file: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        return 2;
      }
    } else {
      charterContent = defaultCharterTemplate({
        name: values.name.trim(),
        ...(purpose !== undefined ? { purpose } : {}),
        ...(values.repo !== undefined ? { repo: values.repo } : {}),
        ...(values["github-identity"] !== undefined
          ? { githubIdentity: values["github-identity"] }
          : {}),
        ...(values.identity !== undefined ? { identity: values.identity } : {}),
        ...(values.forge !== undefined ? { forge: values.forge } : {}),
        ...(values["git-host"] !== undefined ? { gitHost: values["git-host"] } : {}),
        ...(values.container !== undefined
          ? { container: values.container }
          : { container: `${values.name.trim()}-orca` }),
      });
    }
    const existingFold = loadFold(foldRoot);
    const adapter =
      values.adapter ??
      (existingFold.bots.length > 0 ? existingFold.bots[0].spec.runtime.adapter : "docker");
    const containerName = values.container ?? `${values.name.trim()}-orca`;
    const runtime: ProvisionBotInput["runtime"] = {
      adapter,
      container: {
        name: containerName,
        hostname: containerName,
        instanceId: containerName,
        user: "node",
        restart: "unless-stopped",
        shmSize: "1gb",
      },
    };
    if (values.placement !== undefined) runtime.placement = values.placement;
    if (values["image-recipe"] !== undefined) runtime.image = { recipe: values["image-recipe"] };
    if (values.port !== undefined) {
      const port = Number(values.port);
      runtime.ports = [
        {
          ...(values.bind !== undefined ? { bind: values.bind } : {}),
          publish: port,
          target: port,
          protocol: "tcp",
        },
      ];
    }
    if (values["data-dir"] !== undefined) {
      runtime.volumes = [
        { type: "bind", source: values["data-dir"], target: "/home/node/.orca" },
      ];
    }
    const input: ProvisionBotInput = {
      name: values.name.trim(),
      ...(values.repo !== undefined ? { repo: values.repo } : {}),
      ...(values["github-identity"] !== undefined
        ? { githubIdentity: values["github-identity"] }
        : {}),
      ...(values.identity !== undefined ? { identity: values.identity } : {}),
      ...(values.forge !== undefined ? { forge: values.forge } : {}),
      ...(values["git-host"] !== undefined ? { gitHost: values["git-host"] } : {}),
      modelPolicy:
        values.model !== undefined
          ? {
              model: values.model,
              ...(values.effort !== undefined ? { effort: values.effort } : {}),
            }
          : "shared",
      charter: {
        content: charterContent,
        ...(values["charter-path"] !== undefined ? { path: values["charter-path"] } : {}),
      },
      runtime,
      ...(values.secret !== undefined && values.secret.length > 0
        ? { secrets: values.secret.map((secretName) => ({ name: secretName })) }
        : {}),
    };
    if (values["mcp-file"] !== undefined) {
      try {
        const parsedMcp = JSON.parse(readFileSync(values["mcp-file"], "utf8")) as unknown;
        const servers = Array.isArray(parsedMcp)
          ? parsedMcp
          : typeof parsedMcp === "object" &&
              parsedMcp !== null &&
              Array.isArray((parsedMcp as { servers?: unknown }).servers)
            ? (parsedMcp as { servers: unknown[] }).servers
            : null;
        if (servers === null) throw new Error("expected a list or { servers: [...] }");
        input.mcp = { servers: servers as NonNullable<ProvisionBotInput["mcp"]>["servers"] };
      } catch (error) {
        process.stderr.write(
          `charterfold: cannot read --mcp-file: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        return 2;
      }
    }
    const provisionOptions = {
      stateRoot: values.state ?? path.resolve(foldRoot, ".charterfold/state"),
      ...(values["secrets-dir"] !== undefined ? { secretsDir: values["secrets-dir"] } : {}),
    };
    try {
      if (values.preview) {
        const preview = previewProvision(foldRoot, input, provisionOptions);
        if (values.json) {
          process.stdout.write(`${JSON.stringify(preview, null, 2)}\n`);
        } else {
          for (const file of preview.files) {
            process.stdout.write(`FILE ${file.path} sha256:${file.sha256.slice(0, 12)}\n`);
          }
          for (const secret of preview.secrets) {
            process.stdout.write(
              `SECRET ${secret.name} source=${secret.source} write=${secret.willWrite}\n`,
            );
          }
          process.stdout.write(
            `PROVISION preview ${preview.bot} files=${preview.summary.files} secrets=${preview.summary.secretsToWrite} warnings=${preview.summary.warnings}\n`,
          );
        }
        return 0;
      }
      if (values.state === undefined) {
        process.stderr.write("charterfold: provision --confirm requires --state <dir>\n");
        return 2;
      }
      const result = provisionBot(foldRoot, input, {
        stateRoot: values.state,
        ...(values["secrets-dir"] !== undefined ? { secretsDir: values["secrets-dir"] } : {}),
      });
      if (values.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        process.stdout.write(
          `PROVISION ${result.bot} files=${result.files.join(",")} secretsWritten=${result.summary.secretsWritten}\n`,
        );
      }
      return 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`charterfold: ${message}\n`);
      return 2;
    }
  }

  if (command === "remove") {
    if (args.length > 1) {
      process.stderr.write(`charterfold: too many arguments\n\n${USAGE}\n`);
      return 2;
    }
    if (values.preview && values.confirm) {
      process.stderr.write("charterfold: use either --preview or --confirm, not both\n");
      return 2;
    }
    if (!values.confirm && !values.preview) {
      process.stderr.write(
        "charterfold: remove requires --confirm to write (or --preview for read-only)\n",
      );
      return 2;
    }
    if (values.bot === undefined || values.bot.trim() === "") {
      process.stderr.write("charterfold: remove requires --bot <name>\n");
      return 2;
    }
    const foldRoot = path.resolve(args[0] ?? ".");
    const botName = values.bot.trim();
    const removeRuntime = values["keep-runtime"] !== true;
    const removeSecrets = values["keep-secrets"] !== true;
    const state = values.state ?? process.env.CHARTERFOLD_STATE_DIR;
    let removeAdapter: Adapter | undefined;
    let adapterIssue: string | null = null;
    try {
      if (state === undefined || state.trim() === "") {
        adapterIssue = "Pass --state <dir> (or CHARTERFOLD_STATE_DIR) to inspect the live runtime";
      } else {
        const removeFold = loadFold(foldRoot);
        const created = createAdapter(values, removeFold);
        if (typeof created === "string") adapterIssue = created;
        else removeAdapter = created;
      }
    } catch (error) {
      adapterIssue = error instanceof Error ? error.message : String(error);
    }
    const removeOptions = {
      ...(values["secrets-dir"] !== undefined ? { secretsDir: values["secrets-dir"] } : {}),
      ...(removeAdapter !== undefined ? { adapter: removeAdapter } : {}),
      removeRuntime,
      removeSecrets,
    };
    try {
      if (values.preview) {
        const preview = await previewRemoveBot(foldRoot, botName, removeOptions);
        if (removeAdapter === undefined && adapterIssue !== null && removeRuntime) {
          preview.runtime = { ...preview.runtime, action: "unsupported", message: adapterIssue };
          preview.summary = { ...preview.summary, runtime: "unsupported" };
        }
        if (values.json) {
          process.stdout.write(`${JSON.stringify(preview, null, 2)}\n`);
        } else {
          for (const file of preview.files) {
            process.stdout.write(
              `FILE ${file.path} ${file.action} kind=${file.kind} exists=${file.exists} backup=${file.backup} sha256:${file.sha256 !== null ? file.sha256.slice(0, 12) : "-"}\n`,
            );
          }
          for (const grant of preview.skillGrants) {
            process.stdout.write(`GRANT ${grant.skill} ${grant.access}\n`);
          }
          process.stdout.write(
            `PROMPT-DIR ${preview.promptDir.path} exists=${preview.promptDir.exists} prune=${preview.promptDir.willPrune}\n`,
          );
          process.stdout.write(
            `RUNTIME ${preview.runtime.action} exists=${preview.runtime.exists}${preview.runtime.container ? ` container=${preview.runtime.container}` : ""}${preview.runtime.message ? ` (${preview.runtime.message})` : ""}\n`,
          );
          for (const source of preview.secrets.files) {
            process.stdout.write(
              `SECRET-SOURCE ${source.source} declared=${source.declared} exists=${source.exists} ${preview.secrets.remove ? "delete" : "keep"}\n`,
            );
          }
          process.stdout.write(
            `REMOVE preview ${preview.bot} files=${preview.summary.files} removed=${preview.summary.removed} backups=${preview.summary.backups} grants=${preview.summary.skillGrants} secretFiles=${preview.summary.secretFiles} runtime=${preview.summary.runtime}\n`,
          );
        }
        return 0;
      }
      if (state === undefined || state.trim() === "") {
        process.stderr.write("charterfold: remove --confirm requires --state <dir>\n");
        return 2;
      }
      if (removeRuntime && removeAdapter === undefined) {
        process.stderr.write(`charterfold: ${adapterIssue ?? "cannot inspect the live runtime"}\n`);
        return 2;
      }
      const result = await removeBot(foldRoot, botName, { stateRoot: state, ...removeOptions });
      if (values.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        process.stdout.write(
          `REMOVED ${result.bot} files=${result.removed.join(",") || "none"} backups=${result.backups.length} grants=${result.skillGrants.length} secrets=${result.secrets.deletedFiles.length} runtime=${result.runtime.removed ? "removed" : "unchanged"}\n`,
        );
      }
      return 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`charterfold: ${message}\n`);
      return 2;
    }
  }

  if (command === "restart") {
    if (args.length > 1) {
      process.stderr.write(`charterfold: too many arguments\n\n${USAGE}\n`);
      return 2;
    }
    if (values.bot === undefined || values.bot.trim() === "") {
      process.stderr.write("charterfold: restart requires --bot <name>\n");
      return 2;
    }
    if (!values.confirm) {
      process.stderr.write("charterfold: restart requires --confirm to restart a container\n");
      return 2;
    }
    const fold = loadFoldOrExit(args[0]);
    if (typeof fold === "number") return fold;
    if (!fold.ok) {
      printValidation(fold, values.json);
      return 1;
    }
    const botName = values.bot.trim();
    const foldBot = fold.bots.find((entry) => entry.name === botName);
    if (foldBot === undefined) {
      process.stderr.write(`charterfold: bot "${botName}" not found in fold\n`);
      return 2;
    }
    const adapter = createAdapter(values, fold);
    if (typeof adapter === "string") {
      process.stderr.write(`charterfold: ${adapter}\n`);
      return 2;
    }
    const adapterError = unsupportedAdapterError(fold, adapter);
    if (adapterError !== null) {
      process.stderr.write(`charterfold: ${adapterError}\n`);
      return 2;
    }
    if (foldBot.spec.runtime.adapter !== adapter.id) {
      process.stderr.write(
        `charterfold: bot "${botName}" uses adapter "${foldBot.spec.runtime.adapter}", not "${adapter.id}"\n`,
      );
      return 2;
    }
    const candidate = adapter as typeof adapter & {
      restartBot?: (name: string) => Promise<RestartResult>;
    };
    if (typeof candidate.restartBot !== "function") {
      process.stderr.write(
        `charterfold: restart is not supported by the ${adapter.id} adapter (no container)\n`,
      );
      return 2;
    }
    try {
      const result = await candidate.restartBot(botName);
      if (values.json) {
        process.stdout.write(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
      } else {
        process.stdout.write(
          `RESTARTED ${result.bot} container=${result.container} at=${result.restartedAt}\n`,
        );
      }
      return 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`charterfold: ${message}\n`);
      return 2;
    }
  }

  if (command === "runtime") {
    const [subcommand, ...runtimeArgs] = args;
    if (subcommand !== "status" && subcommand !== "preview" && subcommand !== "update") {
      process.stderr.write(
        "charterfold: runtime requires a subcommand: status, preview, or update\n",
      );
      return 2;
    }
    if (runtimeArgs.length > 1) {
      process.stderr.write(`charterfold: too many arguments\n\n${USAGE}\n`);
      return 2;
    }
    if (subcommand === "update" && !values.confirm) {
      process.stderr.write("charterfold: runtime update requires --confirm to apply changes\n");
      return 2;
    }
    const fold = loadFoldOrExit(runtimeArgs[0]);
    if (typeof fold === "number") return fold;
    if (!fold.ok) {
      printValidation(fold, values.json);
      return 1;
    }
    const runtimeRoot = values["runtime-root"] ?? process.env.CHARTERFOLD_RUNTIME_ROOT;
    const state = values.state ?? process.env.CHARTERFOLD_STATE_DIR;
    const managerOptions: OrcaRuntimeManagerOptions = {
      fold,
      runner: new LocalCommandRunner(),
      ...(runtimeRoot !== undefined && runtimeRoot.trim() !== ""
        ? { runtimeRoot: runtimeRoot.trim() }
        : {}),
      ...(state !== undefined && state.trim() !== "" ? { stateRoot: state } : {}),
      ...(values["target-version"] !== undefined
        ? { targetVersion: values["target-version"] }
        : {}),
    };
    try {
      if (subcommand === "status") {
        const status = await getOrcaRuntimeStatus(managerOptions);
        if (values.json) {
          process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
        } else {
          process.stdout.write(
            `RUNTIME supported=${status.supported} target=${status.targetVersion ?? "-"} latest=${status.latestVersion ?? "-"} updateAvailable=${status.updateAvailable} upToDate=${status.upToDate}\n`,
          );
          if (status.reason !== undefined) process.stdout.write(`REASON ${status.reason}\n`);
          if (status.base !== null) {
            process.stdout.write(
              `BASE image=${status.base.image} tag=${status.base.tag ?? "-"} context=${status.base.context}\n`,
            );
          }
          for (const bot of status.bots) {
            process.stdout.write(
              `BOT ${bot.name} container=${bot.container} running=${bot.running} version=${bot.runningVersion ?? "-"} target=${bot.targetVersion ?? "-"} updateNeeded=${bot.updateNeeded}\n`,
            );
          }
          for (const warning of status.warnings) process.stdout.write(`WARNING ${warning}\n`);
        }
        return 0;
      }
      if (subcommand === "preview") {
        const preview = await previewOrcaRuntimeUpdate(managerOptions);
        if (values.json) {
          process.stdout.write(`${JSON.stringify(preview, null, 2)}\n`);
        } else {
          process.stdout.write(
            `RUNTIME preview supported=${preview.supported} ready=${preview.ready} target=${preview.targetVersion ?? "-"} base=${preview.base?.tag ?? "-"} bots=${preview.bots.length}\n`,
          );
          if (preview.reason !== undefined) process.stdout.write(`REASON ${preview.reason}\n`);
          for (const bot of preview.bots) {
            process.stdout.write(
              `BOT ${bot.name} ${bot.runningVersion ?? "-"} -> ${bot.targetVersion ?? "-"} image=${bot.tag ?? "-"}\n`,
            );
          }
          for (const warning of preview.warnings) process.stdout.write(`WARNING ${warning}\n`);
        }
        return 0;
      }
      const result = await updateOrcaRuntime(managerOptions);
      if (values.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      } else {
        process.stdout.write(
          `RUNTIME updated ${result.fromVersion ?? "-"} -> ${result.targetVersion} base=${result.base.tag} bots=${result.bots.length} history=${result.historyRecorded}\n`,
        );
        for (const bot of result.bots) {
          process.stdout.write(
            `BOT ${bot.name} ${bot.from ?? "-"} -> ${bot.to} built=${bot.built} recreated=${bot.recreated} verified=${bot.verified}\n`,
          );
        }
      }
      return 0;
    } catch (error) {
      if (error instanceof OrcaRuntimeUpdateError) {
        if (values.json) {
          process.stdout.write(
            `${JSON.stringify({ ...error.result, ok: false, error: error.message }, null, 2)}\n`,
          );
        } else {
          process.stderr.write(`charterfold: ${error.message}\n`);
          for (const step of error.result.steps) {
            if (step.status === "failed") {
              process.stderr.write(
                `FAILED step=${step.step}${step.bot !== undefined ? ` bot=${step.bot}` : ""}${step.message !== undefined ? `: ${step.message}` : ""}\n`,
              );
            }
          }
          process.stderr.write(
            `ROLLBACK attempted=${error.result.rollback.attempted} succeeded=${error.result.rollback.succeeded} restored=${error.result.rollback.restoredBots.join(",") || "none"} tarballRestored=${error.result.rollback.tarballRestored}\n`,
          );
        }
        return 1;
      }
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`charterfold: ${message}\n`);
      return 2;
    }
  }

  if (command === "adopt") {
    if (args.length > 1) {
      process.stderr.write(`charterfold: too many arguments\n\n${USAGE}\n`);
      return 2;
    }
    if (values.preview && values.confirm) {
      process.stderr.write("charterfold: use either --preview or --confirm, not both\n");
      return 2;
    }
    if (!values.confirm && !values.preview) {
      process.stderr.write(
        "charterfold: adopt requires --confirm to write (or --preview for read-only)\n",
      );
      return 2;
    }
    const foldRoot = path.resolve(args[0] ?? ".");
    const adapter = createAdoptionAdapter(values);
    if (typeof adapter === "string") {
      process.stderr.write(`charterfold: ${adapter}\n`);
      return 2;
    }
    const sharedOptions = {
      ...(values["shared-model"] !== undefined ? { sharedModel: values["shared-model"] } : {}),
      ...(values["shared-effort"] !== undefined ? { sharedEffort: values["shared-effort"] } : {}),
    };
    try {
      if (values.preview) {
        const report = await previewAdoptionFromAdapter(foldRoot, adapter, sharedOptions);
        printAdoptionReport(report, true, values.json);
        return report.ok ? 0 : 1;
      }
      const result = await adoptFromAdapter(foldRoot, adapter, {
        stateRoot: values.state as string,
        confirm: true,
        override: values.override === true,
        ...sharedOptions,
      });
      printAdoptionResult(result, values.json);
      return 0;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`charterfold: ${message}\n`);
      return 2;
    }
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

    const adapter = createAdapter(values, fold);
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
        if (!(adapter instanceof LocalAdapter) && !(adapter instanceof DockerAdapter)) {
          process.stderr.write(
            "charterfold: secrets command is not supported by the orca adapter (secret bindings stay deployment-managed)\n",
          );
          return 2;
        }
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
        let signals;
        try {
          signals = await adapter.signals();
        } catch (error) {
          const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
          signals = {
            adapter: adapter.id,
            bots: [],
            errors: [{ code: "signal-provider-failed", message }],
          };
        }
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
    if (subcommand === "rewrite") {
      if (promptArgs.length > 1) {
        process.stderr.write(`charterfold: too many arguments\n\n${USAGE}\n`);
        return 2;
      }
      if (values.preview && values.confirm) {
        process.stderr.write("charterfold: use either --preview or --confirm, not both\n");
        return 2;
      }
      if (values.instruction === undefined || values.instruction.trim() === "") {
        process.stderr.write("charterfold: prompt rewrite requires --instruction <text>\n");
        return 2;
      }
      const target = values.target ?? "both";
      if (target !== "charter" && target !== "job" && target !== "both") {
        process.stderr.write(`charterfold: --target must be "charter", "job", or "both"\n`);
        return 2;
      }
      const mode = values.mode ?? "rewrite";
      if (mode !== "inspect" && mode !== "rewrite") {
        process.stderr.write(`charterfold: --mode must be "inspect" or "rewrite"\n`);
        return 2;
      }
      let maxTokens: number | undefined;
      if (values["max-tokens"] !== undefined) {
        const parsed = Number(values["max-tokens"]);
        if (!Number.isInteger(parsed)) {
          process.stderr.write(`charterfold: --max-tokens must be an integer\n`);
          return 2;
        }
        maxTokens = parsed;
      }
      if (values.confirm && mode === "inspect") {
        process.stderr.write("charterfold: --confirm is only valid in rewrite mode\n");
        return 2;
      }
      const fold = loadFoldOrExit(promptArgs[0]);
      if (typeof fold === "number") return fold;
      if (!fold.ok) {
        printValidation(fold, values.json);
        return 1;
      }
      const bots = splitCsv(values.bots) ?? (values.bot !== undefined ? [values.bot] : undefined);
      const jobs = splitCsv(values.jobs);
      const request: RewriteRequest = {
        instruction: values.instruction,
        mode,
        target,
        ...(bots !== undefined ? { bots } : {}),
        ...(jobs !== undefined ? { jobs } : {}),
        ...(values.model !== undefined ? { model: values.model } : {}),
        ...(values.effort !== undefined ? { effort: values.effort } : {}),
        ...(maxTokens !== undefined ? { maxTokens } : {}),
      };
      const provider = createCliRewriteProvider();
      if (typeof provider === "string") {
        process.stderr.write(`charterfold: ${provider}\n`);
        return 2;
      }
      try {
        const started = Date.now();
        const result = await proposeRewrites(fold.root, request, provider, {
          ...(values.stream ? { onProgress: printRewriteProgress } : {}),
        });
        if (values.state !== undefined && values.state.trim() !== "") {
          try {
            writeRewriteRunLog(values.state, result, Date.now() - started);
          } catch {
            // Best-effort run log; never fail the operator's rewrite on log I/O.
          }
        }
        if (!values.confirm) {
          printRewriteResult(result, values.json);
          return 0;
        }
        if (values.state === undefined || values.state.trim() === "") {
          process.stderr.write(
            "charterfold: prompt rewrite --confirm requires --state <dir> (or CHARTERFOLD_STATE_DIR) for backups/history\n",
          );
          return 2;
        }
        const selected: RewriteApplyProposal[] = result.bots
          .flatMap((bot) => bot.items)
          .filter((item) => item.changed && item.proposedContent !== null)
          .map((item) => ({
            bot: item.bot,
            target: item.target,
            ...(item.job !== undefined ? { job: item.job } : {}),
            proposedContent: item.proposedContent as string,
            oldSha256: item.oldSha256,
          }));
        const applied =
          selected.length === 0
            ? { results: [], changedBots: [], summary: { total: 0, changed: 0, unchanged: 0 } }
            : applyRewriteProposals(fold.root, selected, {
                stateRoot: values.state,
                actor: process.env.USER ?? "unknown",
              });
        printRewriteApply(result, applied, values.json);
        return 0;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(`charterfold: ${message}\n`);
        return 2;
      }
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
      const adapter = createAdapter(values, fold);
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
