import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { parseDocument } from "yaml";
import { compareFindings } from "./findings.ts";
import { capabilityForToolRef, loadCapabilityCatalog } from "./capabilities.ts";
import {
  MCP_CONFIG_FILENAME,
  parseMcpFoldConfig,
  validateMcpSecrets,
} from "./mcp.ts";
import { MODEL_POLICY_FILENAME, parseModelPolicy } from "./policy.ts";
import {
  parseSecretsPolicy,
  SECRETS_POLICY_FILENAME,
  validateSecretsScopes,
} from "./secrets.ts";
import { parseBotSpec } from "./spec.ts";
import { loadSkillsLibrary, validateSkillGrants } from "./skills.ts";
import type {
  Finding,
  Fold,
  LoadedBot,
  McpServerEntry,
  ResolvedPrompt,
  SharedModelPolicy,
  SharedSecret,
} from "./types.ts";
import { compareText, isOutside } from "./util.ts";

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

export function resolvePrompt(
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
      .sort(compareText);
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

  let sharedModelPolicy: SharedModelPolicy | undefined;
  const policyFile = path.join(root, MODEL_POLICY_FILENAME);
  if (existsSync(policyFile)) {
    let source: string | undefined;
    try {
      source = readFileSync(policyFile, "utf8");
    } catch (error) {
      findings.push({
        code: "policy.read-error",
        severity: "error",
        field: MODEL_POLICY_FILENAME,
        message: `Cannot read ${MODEL_POLICY_FILENAME}: ${errorMessage(error)}`,
      });
    }
    if (source !== undefined) {
      let document: ReturnType<typeof parseDocument> | undefined;
      try {
        document = parseDocument(source, { strict: true });
      } catch (error) {
        findings.push({
          code: "policy.yaml-error",
          severity: "error",
          field: MODEL_POLICY_FILENAME,
          message: `Invalid YAML in ${MODEL_POLICY_FILENAME}: ${errorMessage(error)}`,
        });
      }
      if (document !== undefined) {
        if (document.errors.length > 0) {
          for (const yamlError of document.errors) {
            findings.push({
              code: "policy.yaml-error",
              severity: "error",
              field: MODEL_POLICY_FILENAME,
              message: `Invalid YAML in ${MODEL_POLICY_FILENAME}: ${yamlError.message}`,
            });
          }
        } else {
          let rawPolicy: unknown = undefined;
          try {
            rawPolicy = document.toJS();
          } catch (error) {
            findings.push({
              code: "policy.yaml-error",
              severity: "error",
              field: MODEL_POLICY_FILENAME,
              message: `Invalid YAML in ${MODEL_POLICY_FILENAME}: ${errorMessage(error)}`,
            });
          }
          if (rawPolicy !== undefined) {
            const parsedPolicy = parseModelPolicy(rawPolicy);
            findings.push(...parsedPolicy.findings);
            if (parsedPolicy.policy !== null) sharedModelPolicy = parsedPolicy.policy;
          }
        }
      }
    }
  } else if (bots.some((bot) => bot.spec.modelPolicy === "shared")) {
    findings.push({
      code: "fold.shared-model-missing",
      severity: "error",
      field: "sharedModelPolicy",
      message: `Bots use modelPolicy "shared" but ${MODEL_POLICY_FILENAME} is missing`,
    });
  }

  const capabilityCatalog = loadCapabilityCatalog(root);
  findings.push(...capabilityCatalog.findings);
  for (const bot of bots) {
    for (const [index, tool] of (bot.spec.runtime.image?.override?.tools ?? []).entries()) {
      const resolved = capabilityForToolRef(root, tool);
      const capability = resolved.capability;
      if (capability === undefined) {
        findings.push({
          code: "runtime.image.unknown-tool",
          severity: "error",
          bot: bot.name,
          field: `runtime.image.override.tools[${index}]`,
          message: `Unknown runtime capability "${tool}"; add it to capabilities.yaml or use a built-in profile`,
        });
      } else if (resolved.version !== undefined && capability.versioned !== true) {
        findings.push({
          code: "runtime.image.tool-version",
          severity: "error",
          bot: bot.name,
          field: `runtime.image.override.tools[${index}]`,
          message: `Runtime capability "${resolved.baseName}" does not accept a version`,
        });
      }
    }
  }

  let sharedSecrets: SharedSecret[] = [];
  const secretsPolicyFile = path.join(root, SECRETS_POLICY_FILENAME);
  if (existsSync(secretsPolicyFile)) {
    let source: string | undefined;
    try {
      source = readFileSync(secretsPolicyFile, "utf8");
    } catch (error) {
      findings.push({
        code: "secrets.read-error",
        severity: "error",
        field: SECRETS_POLICY_FILENAME,
        message: `Cannot read ${SECRETS_POLICY_FILENAME}: ${errorMessage(error)}`,
      });
    }
    if (source !== undefined) {
      let document: ReturnType<typeof parseDocument> | undefined;
      try {
        document = parseDocument(source, { strict: true });
      } catch (error) {
        findings.push({
          code: "secrets.yaml-error",
          severity: "error",
          field: SECRETS_POLICY_FILENAME,
          message: `Invalid YAML in ${SECRETS_POLICY_FILENAME}: ${errorMessage(error)}`,
        });
      }
      if (document !== undefined) {
        if (document.errors.length > 0) {
          for (const yamlError of document.errors) {
            findings.push({
              code: "secrets.yaml-error",
              severity: "error",
              field: SECRETS_POLICY_FILENAME,
              message: `Invalid YAML in ${SECRETS_POLICY_FILENAME}: ${yamlError.message}`,
            });
          }
        } else {
          let rawPolicy: unknown = undefined;
          try {
            rawPolicy = document.toJS();
          } catch (error) {
            findings.push({
              code: "secrets.yaml-error",
              severity: "error",
              field: SECRETS_POLICY_FILENAME,
              message: `Invalid YAML in ${SECRETS_POLICY_FILENAME}: ${errorMessage(error)}`,
            });
          }
          if (rawPolicy !== undefined) {
            const parsed = parseSecretsPolicy(rawPolicy);
            findings.push(...parsed.findings);
            sharedSecrets = parsed.sharedSecrets;
          }
        }
      }
    }
  }
  validateSecretsScopes(bots, sharedSecrets, findings);

  let mcpDefaults: McpServerEntry[] = [];
  const mcpConfigFile = path.join(root, MCP_CONFIG_FILENAME);
  if (existsSync(mcpConfigFile)) {
    let source: string | undefined;
    try {
      source = readFileSync(mcpConfigFile, "utf8");
    } catch (error) {
      findings.push({
        code: "mcp.read-error",
        severity: "error",
        field: MCP_CONFIG_FILENAME,
        message: `Cannot read ${MCP_CONFIG_FILENAME}: ${errorMessage(error)}`,
      });
    }
    if (source !== undefined) {
      let document: ReturnType<typeof parseDocument> | undefined;
      try {
        document = parseDocument(source, { strict: true });
      } catch (error) {
        findings.push({
          code: "mcp.yaml-error",
          severity: "error",
          field: MCP_CONFIG_FILENAME,
          message: `Invalid YAML in ${MCP_CONFIG_FILENAME}: ${errorMessage(error)}`,
        });
      }
      if (document !== undefined) {
        if (document.errors.length > 0) {
          for (const yamlError of document.errors) {
            findings.push({
              code: "mcp.yaml-error",
              severity: "error",
              field: MCP_CONFIG_FILENAME,
              message: `Invalid YAML in ${MCP_CONFIG_FILENAME}: ${yamlError.message}`,
            });
          }
        } else {
          let rawConfig: unknown = undefined;
          try {
            rawConfig = document.toJS();
          } catch (error) {
            findings.push({
              code: "mcp.yaml-error",
              severity: "error",
              field: MCP_CONFIG_FILENAME,
              message: `Invalid YAML in ${MCP_CONFIG_FILENAME}: ${errorMessage(error)}`,
            });
          }
          if (rawConfig !== undefined) {
            const parsedMcp = parseMcpFoldConfig(rawConfig);
            findings.push(...parsedMcp.findings);
            mcpDefaults = parsedMcp.servers;
          }
        }
      }
    }
  }
  validateMcpSecrets(bots, mcpDefaults, findings);

  const skillsLibrary = loadSkillsLibrary(root);
  findings.push(...skillsLibrary.findings);
  validateSkillGrants(
    skillsLibrary.skills,
    bots.map((bot) => bot.name),
    findings,
  );

  findings.sort(compareFindings);

  const fold: Fold = {
    root,
    botFiles: fileNames.map((name) => `bots/${name}`),
    bots,
    findings,
    ok: !findings.some((finding) => finding.severity === "error"),
  };
  if (sharedModelPolicy !== undefined) fold.sharedModelPolicy = sharedModelPolicy;
  if (sharedSecrets.length > 0) fold.sharedSecrets = sharedSecrets;
  if (mcpDefaults.length > 0) fold.mcpDefaults = mcpDefaults;
  if (skillsLibrary.skills.length > 0) fold.skills = skillsLibrary.skills;
  return fold;
}
