import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { parseDocument, stringify as stringifyYaml } from "yaml";
import type { HistoryEntry } from "./adapter.ts";
import { PlanError, hashPrompt } from "./plan.ts";
import type { Finding } from "./types.ts";
import { compareText, isOutside } from "./util.ts";

export const CAPABILITIES_FILENAME = "capabilities.yaml";

export interface BuiltinCapability {
  name: string;
  description: string;
  builtin: true;
  versioned?: boolean;
  defaultVersion?: string;
}

export const BUILTIN_CAPABILITIES: BuiltinCapability[] = [
  { name: "github-cli", description: "Pinned GitHub CLI and secret-free gh wrapper", builtin: true },
  { name: "git", description: "Git version control CLI", builtin: true },
  {
    name: "node",
    description: "Node.js runtime with selectable version",
    builtin: true,
    versioned: true,
    defaultVersion: "26",
  },
  { name: "curl", description: "HTTP client CLI", builtin: true },
  { name: "playwright-cli", description: "Browser automation CLI with Chromium runtime", builtin: true },
  { name: "document-tools", description: "Document conversion tools (pandoc, poppler-utils)", builtin: true },
  { name: "python-tools", description: "Python 3 and pinned Python libraries in /opt/charterfold/venv", builtin: true },
  { name: "skills", description: "Read-only skills mountpoint", builtin: true },
];

export interface CapabilityInstall {
  apt?: string[];
  npm?: string[];
  pip?: string[];
}

export interface CustomCapability {
  name: string;
  description?: string;
  install?: CapabilityInstall;
  builtin?: false;
}

export interface CapabilityView {
  name: string;
  description: string;
  builtin: boolean;
  versioned?: boolean;
  defaultVersion?: string;
  install?: CapabilityInstall;
}

export interface CapabilityCatalog {
  custom: CustomCapability[];
  findings: Finding[];
}

const NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;
const PACKAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._@/+:~=-]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePackages(
  raw: unknown,
  field: string,
  findings: Finding[],
): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    findings.push({
      code: "capabilities.install",
      severity: "error",
      field,
      message: `${field} must be a list of package names`,
    });
    return undefined;
  }
  const packages: string[] = [];
  raw.forEach((entry, index) => {
    if (typeof entry !== "string" || entry.trim() === "" || !PACKAGE_RE.test(entry.trim())) {
      findings.push({
        code: "capabilities.install",
        severity: "error",
        field: `${field}[${index}]`,
        message: `${field} entries must be safe package specifiers without whitespace or shell characters`,
      });
    } else {
      packages.push(entry.trim());
    }
  });
  return packages;
}

export function parseCapabilityCatalog(raw: unknown): CapabilityCatalog {
  const findings: Finding[] = [];
  const error = (code: string, field: string, message: string): void => {
    findings.push({ code, severity: "error", field, message });
  };
  if (!isRecord(raw)) {
    error("capabilities.not-object", CAPABILITIES_FILENAME, "Capabilities catalog must be a YAML mapping");
    return { custom: [], findings };
  }
  for (const key of Object.keys(raw)) {
    if (!["apiVersion", "kind", "capabilities"].includes(key)) {
      error("capabilities.unknown-field", key, `Unknown field "${key}" in ${CAPABILITIES_FILENAME}`);
    }
  }
  if (raw.apiVersion !== "capabilities/v1alpha1") {
    error("capabilities.api-version", "apiVersion", 'apiVersion must be "capabilities/v1alpha1"');
  }
  if (raw.kind !== "CapabilityCatalog") {
    error("capabilities.kind", "kind", 'kind must be "CapabilityCatalog"');
  }
  const custom: CustomCapability[] = [];
  const builtinNames = new Set(BUILTIN_CAPABILITIES.map((entry) => entry.name));
  if (raw.capabilities !== undefined) {
    if (!Array.isArray(raw.capabilities)) {
      error("capabilities.list", "capabilities", "capabilities must be a list");
    } else {
      const seen = new Set<string>();
      raw.capabilities.forEach((entry, index) => {
        const field = `capabilities[${index}]`;
        if (!isRecord(entry)) {
          error("capabilities.entry", field, "Each capability must be a mapping");
          return;
        }
        const name = entry.name;
        if (typeof name !== "string" || !NAME_RE.test(name)) {
          error("capabilities.name", `${field}.name`, "Capability name must be a lowercase identifier");
          return;
        }
        if (builtinNames.has(name)) {
          error("capabilities.builtin-name", `${field}.name`, `Capability "${name}" is a built-in profile; choose a custom name`);
          return;
        }
        if (seen.has(name)) {
          error("capabilities.duplicate-name", `${field}.name`, `Duplicate capability name "${name}"`);
          return;
        }
        seen.add(name);
        const capability: CustomCapability = { name };
        if (entry.description !== undefined) {
          if (typeof entry.description !== "string") {
            error("capabilities.description", `${field}.description`, "description must be a string");
          } else {
            capability.description = entry.description.trim();
          }
        }
        if (entry.install !== undefined) {
          if (!isRecord(entry.install)) {
            error("capabilities.install", `${field}.install`, "install must be a mapping of apt/npm/pip package lists");
          } else {
            for (const key of Object.keys(entry.install)) {
              if (!["apt", "npm", "pip"].includes(key)) {
                error("capabilities.install", `${field}.install.${key}`, `Unknown install manager "${key}" (use apt, npm, pip)`);
              }
            }
            const install: CapabilityInstall = {};
            const apt = parsePackages(entry.install.apt, `${field}.install.apt`, findings);
            const npm = parsePackages(entry.install.npm, `${field}.install.npm`, findings);
            const pip = parsePackages(entry.install.pip, `${field}.install.pip`, findings);
            if (apt !== undefined) install.apt = apt;
            if (npm !== undefined) install.npm = npm;
            if (pip !== undefined) install.pip = pip;
            if (Object.keys(install).length > 0) capability.install = install;
          }
        }
        custom.push(capability);
      });
    }
  }
  return { custom, findings };
}

export function loadCapabilityCatalog(foldRoot: string): CapabilityCatalog {
  const file = path.join(foldRoot, CAPABILITIES_FILENAME);
  if (!existsSync(file)) return { custom: [], findings: [] };
  try {
    const doc = parseDocument(readFileSync(file, "utf8"), { strict: true });
    if (doc.errors.length > 0) {
      return {
        custom: [],
        findings: [
          {
            code: "capabilities.yaml-error",
            severity: "error",
            field: CAPABILITIES_FILENAME,
            message: `Invalid YAML in ${CAPABILITIES_FILENAME}: ${doc.errors[0].message}`,
          },
        ],
      };
    }
    return parseCapabilityCatalog(doc.toJS() as unknown);
  } catch (error) {
    return {
      custom: [],
      findings: [
        {
          code: "capabilities.read-error",
          severity: "error",
          field: CAPABILITIES_FILENAME,
          message: `Cannot read ${CAPABILITIES_FILENAME}: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
    };
  }
}

export function listCapabilities(foldRoot: string): {
  capabilities: CapabilityView[];
  findings: Finding[];
} {
  const catalog = loadCapabilityCatalog(foldRoot);
  const custom: CapabilityView[] = catalog.custom.map((entry) => ({
    name: entry.name,
    description: entry.description ?? "",
    builtin: false,
    ...(entry.install !== undefined ? { install: entry.install } : {}),
  }));
  return {
    capabilities: [...BUILTIN_CAPABILITIES.map((entry) => ({ ...entry })), ...custom].sort((a, b) =>
      compareText(a.name, b.name),
    ),
    findings: catalog.findings,
  };
}

export function knownCapabilityNames(foldRoot: string): Set<string> {
  const names = new Set(BUILTIN_CAPABILITIES.map((entry) => entry.name));
  for (const entry of loadCapabilityCatalog(foldRoot).custom) names.add(entry.name);
  return names;
}

export function capabilityForToolRef(
  foldRoot: string,
  toolRef: string,
): { baseName: string; version?: string; capability?: CapabilityView } {
  const at = toolRef.indexOf("@");
  const baseName = at >= 0 ? toolRef.slice(0, at) : toolRef;
  const version = at >= 0 ? toolRef.slice(at + 1) : undefined;
  const all = listCapabilities(foldRoot).capabilities;
  return {
    baseName,
    ...(version !== undefined ? { version } : {}),
    capability: all.find((entry) => entry.name === baseName),
  };
}

export interface SaveCapabilitiesOptions {
  stateRoot: string;
  actor?: string;
  now?: Date;
}

export interface SaveCapabilitiesResult {
  ok: true;
  changed: boolean;
  path: string;
  capabilities: CapabilityView[];
  oldSha256: string | null;
  newSha256: string;
  backup?: string;
}

function backupStamp(when: Date): string {
  return when.toISOString().replace(/[:.]/g, "-");
}

function atomicWrite(file: string, content: string): void {
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, content, { mode: 0o644 });
  chmodSync(temp, 0o644);
  renameSync(temp, file);
}

function appendHistory(stateRoot: string, entry: HistoryEntry): void {
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  const file = path.join(stateRoot, "history.jsonl");
  appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

export function saveCapabilityCatalog(
  foldRootInput: string,
  customInput: CustomCapability[],
  options: SaveCapabilitiesOptions,
): SaveCapabilitiesResult {
  const foldRoot = path.resolve(foldRootInput);
  const raw = {
    apiVersion: "capabilities/v1alpha1",
    kind: "CapabilityCatalog",
    capabilities: customInput.map((entry) => ({
      name: entry.name,
      ...(entry.description !== undefined && entry.description !== ""
        ? { description: entry.description }
        : {}),
      ...(entry.install !== undefined ? { install: entry.install } : {}),
    })),
  };
  const parsed = parseCapabilityCatalog(raw);
  const errors = parsed.findings.filter((finding) => finding.severity === "error");
  if (errors.length > 0) {
    throw new PlanError(errors.map((finding) => finding.message).join("; "));
  }
  const yaml = stringifyYaml(raw, { lineWidth: 0 });
  const content = yaml.endsWith("\n") ? yaml : `${yaml}\n`;
  const target = path.join(foldRoot, CAPABILITIES_FILENAME);
  const oldContent = existsSync(target) ? readFileSync(target, "utf8") : null;
  const oldSha256 = oldContent !== null ? hashPrompt(oldContent) : null;
  const newSha256 = hashPrompt(content);
  if (oldContent === content) {
    return {
      ok: true,
      changed: false,
      path: CAPABILITIES_FILENAME,
      capabilities: listCapabilities(foldRoot).capabilities,
      oldSha256,
      newSha256,
    };
  }
  const when = options.now ?? new Date();
  const actor = options.actor ?? process.env.USER ?? "unknown";
  let backup: string | undefined;
  if (oldContent !== null) {
    const rel = path.posix.join("fold-backups", backupStamp(when), CAPABILITIES_FILENAME);
    const backupPath = path.resolve(options.stateRoot, rel);
    if (isOutside(path.resolve(options.stateRoot), backupPath)) {
      throw new PlanError("Backup path escapes state root");
    }
    mkdirSync(path.dirname(backupPath), { recursive: true, mode: 0o700 });
    writeFileSync(backupPath, oldContent, { mode: 0o600 });
    chmodSync(backupPath, 0o600);
    backup = rel;
  }
  atomicWrite(target, content);
  appendHistory(options.stateRoot, {
    timestamp: when.toISOString(),
    actor,
    action: "edit-capabilities",
    changedBots: [],
    actions: [],
    backups: backup !== undefined ? [backup] : [],
    files: [CAPABILITIES_FILENAME],
    oldSha256: oldSha256 ?? undefined,
    newSha256,
  });
  return {
    ok: true,
    changed: true,
    path: CAPABILITIES_FILENAME,
    capabilities: listCapabilities(foldRoot).capabilities,
    oldSha256,
    newSha256,
    ...(backup !== undefined ? { backup } : {}),
  };
}
