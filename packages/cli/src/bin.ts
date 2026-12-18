#!/usr/bin/env node
import { parseArgs } from "node:util";
import { FoldInputError, loadFold, LocalAdapter, PlanError } from "@charterfold/core";
import type { Finding, Fold, ModelPolicy, PlanAction } from "@charterfold/core";

const USAGE = `Usage: charterfold <command> [fold] [options]

Self-hosted control plane for always-on agent bots.

Commands:
  validate [fold]                Check bots/*.yaml specs and prompt references (default: .)
  plan [fold]                    Show what apply would change (read-only; default: .)
  apply [fold]                   Apply the plan to the selected runtime (explicit)

Options:
  --adapter <id>                 Runtime adapter for plan/apply (default: local)
  --state <dir>                  Local adapter state directory (or CHARTERFOLD_STATE_DIR)
  --secrets-dir <dir>            Source directory for local adapter secret files
  --json, -j                     Print machine-readable JSON
  --help, -h                     Show this help

Exit codes: 0 success, 1 validation errors, 2 usage or input/adapter errors.`;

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

  const [command, foldArg, ...rest] = positionals;
  if (command === undefined) {
    process.stderr.write(`charterfold: missing command\n\n${USAGE}\n`);
    return 2;
  }
  if (command !== "validate" && command !== "plan" && command !== "apply") {
    process.stderr.write(`charterfold: unknown command "${command}"\n\n${USAGE}\n`);
    return 2;
  }
  if (foldArg !== undefined && rest.length > 0) {
    process.stderr.write(`charterfold: too many arguments\n\n${USAGE}\n`);
    return 2;
  }

  let fold: Fold;
  try {
    fold = loadFold(foldArg ?? ".");
  } catch (error) {
    if (error instanceof FoldInputError) {
      process.stderr.write(`charterfold: ${error.message}\n`);
      return 2;
    }
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`charterfold: ${message}\n`);
    return 2;
  }

  if (command === "validate") {
    printValidation(fold, values.json);
    return fold.ok ? 0 : 1;
  }

  if (!fold.ok) {
    printValidation(fold, values.json);
    return 1;
  }

  const adapter = createLocalAdapter(values);
  if (typeof adapter === "string") {
    process.stderr.write(`charterfold: ${adapter}\n`);
    return 2;
  }

  const unsupported = [...new Set(fold.bots.map((bot) => bot.spec.runtime.adapter))].filter(
    (adapterId) => adapterId !== adapter.id,
  );
  if (unsupported.length > 0) {
    process.stderr.write(
      `charterfold: unsupported adapter(s) for ${fold.bots.length === 1 ? "bot" : "bots"}: ${unsupported.sort().join(", ")}; available adapters: ${adapter.id}\n`,
    );
    return 2;
  }

  try {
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
    if (error instanceof PlanError) {
      process.stderr.write(`charterfold: ${error.message}\n`);
      return 2;
    }
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`charterfold: ${message}\n`);
    return 2;
  }
}

process.exitCode = await run(process.argv.slice(2));
