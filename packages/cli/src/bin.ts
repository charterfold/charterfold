#!/usr/bin/env node
import { parseArgs } from "node:util";
import { FoldInputError, loadFold } from "@charterfold/core";
import type { Finding, Fold, ModelPolicy } from "@charterfold/core";

const USAGE = `Usage: charterfold validate [fold] [--json]

Validate a fold of bot specs.

Commands:
  validate [fold]   Load bots/*.yaml and check specs and prompt references (default: .)

Options:
  --json, -j        Print machine-readable JSON
  --help, -h        Show this help

Exit codes: 0 valid (warnings allowed), 1 validation errors, 2 usage or input errors.`;

interface JsonBot {
  name: string;
  file: string;
  adapter: string;
  modelPolicy: ModelPolicy;
  charter: string;
  jobs: Array<{ name: string; schedule: string; prompt: string }>;
}

function toJson(fold: Fold) {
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

function formatSummary(fold: Fold): string {
  const errors = fold.findings.filter((finding) => finding.severity === "error").length;
  const warnings = fold.findings.length - errors;
  const label = fold.ok ? "OK" : "INVALID";
  const errorWord = errors === 1 ? "error" : "errors";
  const warningWord = warnings === 1 ? "warning" : "warnings";
  const botWord = fold.bots.length === 1 ? "bot" : "bots";
  return `${label}: ${errors} ${errorWord}, ${warnings} ${warningWord}, ${fold.bots.length} ${botWord}`;
}

function run(argv: string[]): number {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        json: { type: "boolean", short: "j", default: false },
        help: { type: "boolean", short: "h", default: false },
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
  if (command !== "validate") {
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

  if (values.json) {
    process.stdout.write(`${JSON.stringify(toJson(fold), null, 2)}\n`);
  } else {
    const lines = [
      `Fold: ${fold.root} (${fold.bots.length} ${fold.bots.length === 1 ? "bot" : "bots"})`,
    ];
    for (const finding of fold.findings) lines.push(formatFinding(finding));
    lines.push(formatSummary(fold));
    process.stdout.write(`${lines.join("\n")}\n`);
  }

  return fold.ok ? 0 : 1;
}

process.exitCode = run(process.argv.slice(2));
