import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { parseDocument } from "yaml";
import { compareFindings } from "./findings.ts";
import { parseBotSpec } from "./spec.ts";
import type { Finding, Fold, LoadedBot, ResolvedPrompt } from "./types.ts";

export class FoldInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FoldInputError";
  }
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isOutside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function resolvePrompt(
  root: string,
  rootReal: string,
  declared: string,
  bot: string,
  field: string,
  findings: Finding[],
): ResolvedPrompt {
  if (declared.includes("\0")) {
    findings.push({
      code: "prompt.invalid",
      severity: "error",
      bot,
      field,
      message: "Prompt path contains a NUL byte",
    });
    return { declared, path: null };
  }

  if (path.isAbsolute(declared) || path.win32.isAbsolute(declared)) {
    findings.push({
      code: "prompt.absolute",
      severity: "error",
      bot,
      field,
      message: `Absolute prompt path is not allowed: ${declared}`,
    });
    return { declared, path: null };
  }

  const candidate = path.resolve(root, declared);
  if (isOutside(root, candidate)) {
    findings.push({
      code: "prompt.outside-root",
      severity: "error",
      bot,
      field,
      message: `Prompt path escapes the fold root: ${declared}`,
    });
    return { declared, path: null };
  }

  let real: string;
  try {
    real = realpathSync.native(candidate);
  } catch (error) {
    if (isErrnoException(error) && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
      findings.push({
        code: "prompt.missing",
        severity: "error",
        bot,
        field,
        message: `Prompt file not found: ${declared}`,
      });
    } else {
      findings.push({
        code: "prompt.unreadable",
        severity: "error",
        bot,
        field,
        message: `Cannot access prompt file ${declared}: ${errorMessage(error)}`,
      });
    }
    return { declared, path: null };
  }

  if (isOutside(rootReal, real)) {
    findings.push({
      code: "prompt.outside-root",
      severity: "error",
      bot,
      field,
      message: `Prompt path resolves outside the fold root: ${declared}`,
    });
    return { declared, path: null };
  }

  let stats;
  try {
    stats = statSync(real);
  } catch {
    findings.push({
      code: "prompt.missing",
      severity: "error",
      bot,
      field,
      message: `Prompt file not found: ${declared}`,
    });
    return { declared, path: null };
  }

  if (!stats.isFile()) {
    findings.push({
      code: "prompt.not-file",
      severity: "error",
      bot,
      field,
      message: `Prompt path is not a regular file: ${declared}`,
    });
    return { declared, path: null };
  }

  return { declared, path: real };
}

export function loadFold(rootInput: string): Fold {
  const root = path.resolve(rootInput);

  let rootStats;
  try {
    rootStats = statSync(root);
  } catch (error) {
    throw new FoldInputError(`Cannot read fold root ${root}: ${errorMessage(error)}`);
  }
  if (!rootStats.isDirectory()) {
    throw new FoldInputError(`Fold root is not a directory: ${root}`);
  }

  let rootReal: string;
  try {
    rootReal = realpathSync.native(root);
  } catch (error) {
    throw new FoldInputError(`Cannot resolve fold root ${root}: ${errorMessage(error)}`);
  }

  const findings: Finding[] = [];
  const botsDir = path.join(root, "bots");
  let fileNames: string[] = [];
  let botsDirMissing = false;

  try {
    const entries = readdirSync(botsDir, { withFileTypes: true });
    fileNames = entries
      .filter(
        (entry) => (entry.isFile() || entry.isSymbolicLink()) && /\.ya?ml$/i.test(entry.name),
      )
      .map((entry) => entry.name)
      .sort(compareNames);
  } catch (error) {
    if (isErrnoException(error) && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
      botsDirMissing = true;
      findings.push({
        code: "fold.bots-missing",
        severity: "error",
        field: "bots",
        message: "No bots directory found at bots/",
      });
    } else {
      throw new FoldInputError(`Cannot read bots directory ${botsDir}: ${errorMessage(error)}`);
    }
  }

  if (!botsDirMissing && fileNames.length === 0) {
    findings.push({
      code: "fold.no-bots",
      severity: "warning",
      field: "bots",
      message: "No bot specs found under bots/*.yaml",
    });
  }

  const bots: LoadedBot[] = [];
  const seenNames = new Set<string>();

  for (const fileName of fileNames) {
    const stem = fileName.replace(/\.ya?ml$/i, "");
    const specRelativePath = `bots/${fileName}`;
    const specFile = path.join(botsDir, fileName);

    let source: string;
    try {
      source = readFileSync(specFile, "utf8");
    } catch (error) {
      findings.push({
        code: "spec.read-error",
        severity: "error",
        bot: stem,
        field: "file",
        message: `Cannot read ${specRelativePath}: ${errorMessage(error)}`,
      });
      continue;
    }

    let document;
    try {
      document = parseDocument(source, { strict: true });
    } catch (error) {
      findings.push({
        code: "spec.yaml-error",
        severity: "error",
        bot: stem,
        field: "file",
        message: `Invalid YAML in ${specRelativePath}: ${errorMessage(error)}`,
      });
      continue;
    }

    if (document.errors.length > 0) {
      for (const yamlError of document.errors) {
        findings.push({
          code: "spec.yaml-error",
          severity: "error",
          bot: stem,
          field: "file",
          message: `Invalid YAML in ${specRelativePath}: ${yamlError.message}`,
        });
      }
      continue;
    }

    let raw: unknown;
    try {
      raw = document.toJS();
    } catch (error) {
      findings.push({
        code: "spec.yaml-error",
        severity: "error",
        bot: stem,
        field: "file",
        message: `Invalid YAML in ${specRelativePath}: ${errorMessage(error)}`,
      });
      continue;
    }

    const parsed = parseBotSpec(raw, stem);
    findings.push(...parsed.findings);
    if (!parsed.spec) continue;

    const name = parsed.spec.metadata.name;
    if (seenNames.has(name)) {
      findings.push({
        code: "spec.metadata.duplicate-name",
        severity: "error",
        bot: stem,
        field: "metadata.name",
        message: `Duplicate bot name "${name}" in ${specRelativePath}`,
      });
      continue;
    }
    seenNames.add(name);

    const charter = resolvePrompt(
      root,
      rootReal,
      parsed.spec.prompts.charter,
      stem,
      "prompts.charter",
      findings,
    );
    const jobs = parsed.spec.prompts.jobs.map((job, index) => ({
      name: job.name,
      schedule: job.schedule,
      prompt: resolvePrompt(
        root,
        rootReal,
        job.prompt,
        stem,
        `prompts.jobs[${index}].prompt`,
        findings,
      ),
    }));

    bots.push({
      name,
      specFile,
      specRelativePath,
      spec: parsed.spec,
      prompts: { charter, jobs },
    });
  }

  findings.sort(compareFindings);

  return {
    root,
    botFiles: fileNames.map((name) => `bots/${name}`),
    bots,
    findings,
    ok: !findings.some((finding) => finding.severity === "error"),
  };
}
