import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import type { McpServerEntry } from "./types.ts";
import { loadFold } from "./fold.ts";
import { PlanError } from "./plan.ts";
import { compareText, isOutside } from "./util.ts";

export const DEFAULT_TEMPLATES_DIR = path.resolve(
  fileURLToPath(new URL("../../../templates/workloads", import.meta.url)),
);

export interface WorkloadTemplateSecret {
  suffix: string;
  usage?: "env" | "wrapper" | "ssh" | "none";
  envName?: string;
  wrapperKind?: "gh" | "git" | "gh-git";
}

export interface WorkloadTemplate {
  name: string;
  description: string;
  botName: string;
  repo?: string;
  forge?: string;
  gitHost?: string;
  identity?: string;
  capabilities: string[];
  mcpServers: McpServerEntry[];
  secrets: WorkloadTemplateSecret[];
  charter: string;
  charterPath: string;
  dir: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readTemplate(templateDir: string): WorkloadTemplate {
  const manifestPath = path.join(templateDir, "template.yaml");
  if (!existsSync(manifestPath)) {
    throw new PlanError(`Template is missing template.yaml: ${path.basename(templateDir)}`);
  }
  const doc = parseDocument(readFileSync(manifestPath, "utf8"), { strict: true });
  if (doc.errors.length > 0) {
    throw new PlanError(`Invalid template.yaml in ${path.basename(templateDir)}: ${doc.errors[0].message}`);
  }
  const raw = doc.toJS() as unknown;
  if (!isRecord(raw)) throw new PlanError("template.yaml must be a mapping");
  if (raw.apiVersion !== "workload/v1alpha1" || raw.kind !== "WorkloadTemplate") {
    throw new PlanError("template.yaml must be workload/v1alpha1 WorkloadTemplate");
  }
  const name = typeof raw.name === "string" && raw.name.trim() !== "" ? raw.name.trim() : path.basename(templateDir);
  const description = typeof raw.description === "string" ? raw.description.trim() : "";
  const botName = typeof raw.botName === "string" && raw.botName.trim() !== "" ? raw.botName.trim() : "examplebot";
  const charterPath =
    typeof raw.charter === "string" && raw.charter.trim() !== ""
      ? raw.charter.trim()
      : `prompts/${botName}/SOUL.md`;
  const charterFile = path.resolve(templateDir, charterPath);
  if (isOutside(templateDir, charterFile)) {
    throw new PlanError(`Template charter path escapes template directory: ${charterPath}`);
  }
  if (!existsSync(charterFile)) {
    throw new PlanError(`Template charter prompt missing: ${charterPath}`);
  }
  const capabilities = Array.isArray(raw.capabilities)
    ? raw.capabilities.filter((entry): entry is string => typeof entry === "string")
    : [];
  const secrets: WorkloadTemplateSecret[] = [];
  if (Array.isArray(raw.secrets)) {
    for (const entry of raw.secrets) {
      if (!isRecord(entry) || typeof entry.suffix !== "string" || entry.suffix.trim() === "") {
        throw new PlanError(`Template ${name} has an invalid secret entry`);
      }
      const usage = entry.usage;
      if (
        usage !== undefined &&
        usage !== "env" &&
        usage !== "wrapper" &&
        usage !== "ssh" &&
        usage !== "none"
      ) {
        throw new PlanError(`Template ${name} has an invalid secret usage`);
      }
      secrets.push({
        suffix: entry.suffix.trim(),
        ...(usage !== undefined ? { usage } : {}),
        ...(typeof entry.envName === "string" ? { envName: entry.envName } : {}),
        ...(entry.wrapperKind === "gh" ||
        entry.wrapperKind === "git" ||
        entry.wrapperKind === "gh-git"
          ? { wrapperKind: entry.wrapperKind }
          : {}),
      });
    }
  }
  const mcpServers: McpServerEntry[] = [];
  if (Array.isArray(raw.mcpServers)) {
    for (const entry of raw.mcpServers) {
      if (!isRecord(entry) || typeof entry.name !== "string") {
        throw new PlanError(`Template ${name} has an invalid mcpServers entry`);
      }
      const env: McpServerEntry["env"] = [];
      if (Array.isArray(entry.env)) {
        for (const envEntry of entry.env) {
          if (!isRecord(envEntry) || typeof envEntry.key !== "string") continue;
          if (typeof envEntry.secret === "string") {
            env.push({ key: envEntry.key, secret: envEntry.secret });
          } else if (typeof envEntry.value === "string") {
            env.push({ key: envEntry.key, value: envEntry.value });
          }
        }
      }
      const server: McpServerEntry = {
        name: entry.name,
        enabled: entry.enabled !== false,
        args: Array.isArray(entry.args)
          ? entry.args.filter((arg): arg is string => typeof arg === "string")
          : [],
        env,
      };
      if (typeof entry.command === "string") server.command = entry.command;
      mcpServers.push(server);
    }
  }
  return {
    name,
    description,
    botName,
    ...(typeof raw.repo === "string" && raw.repo.trim() !== "" ? { repo: raw.repo.trim() } : {}),
    ...(typeof raw.forge === "string" && raw.forge.trim() !== "" ? { forge: raw.forge.trim() } : {}),
    ...(typeof raw.gitHost === "string" && raw.gitHost.trim() !== ""
      ? { gitHost: raw.gitHost.trim() }
      : {}),
    ...(typeof raw.identity === "string" && raw.identity.trim() !== ""
      ? { identity: raw.identity.trim() }
      : {}),
    capabilities,
    mcpServers,
    secrets,
    charter: readFileSync(charterFile, "utf8"),
    charterPath,
    dir: templateDir,
  };
}

export function listWorkloadTemplates(templatesDir = DEFAULT_TEMPLATES_DIR): WorkloadTemplate[] {
  if (!existsSync(templatesDir) || !statSync(templatesDir).isDirectory()) return [];
  return readdirSync(templatesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => readTemplate(path.join(templatesDir, entry.name)))
    .sort((a, b) => compareText(a.name, b.name));
}

export function getWorkloadTemplate(
  name: string,
  templatesDir = DEFAULT_TEMPLATES_DIR,
): WorkloadTemplate {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
    throw new PlanError(`Invalid template name: ${name}`);
  }
  const templates = listWorkloadTemplates(templatesDir);
  const found = templates.find((template) => template.name === name);
  if (found === undefined) {
    throw new PlanError(
      `Unknown template "${name}"; available: ${templates.map((template) => template.name).join(", ") || "none"}`,
    );
  }
  return found;
}

export function listTemplateFiles(templateDir: string): string[] {
  const files: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      compareText(a.name, b.name),
    )) {
      const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (relative === "template.yaml" || relative === "README.md") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, relative);
      else if (entry.isFile()) files.push(relative);
    }
  };
  walk(templateDir, "");
  return files;
}

export interface TemplateInitOptions {
  templatesDir?: string;
  /** When true, replace existing files; default false refuses any collision. */
  override?: boolean;
}

export interface TemplateInitResult {
  ok: true;
  template: string;
  fold: string;
  files: string[];
  botName: string;
}

export function initFoldFromTemplate(
  foldRootInput: string,
  templateName: string,
  options: TemplateInitOptions = {},
): TemplateInitResult {
  const template = getWorkloadTemplate(templateName, options.templatesDir);
  const templateFold = loadFold(template.dir);
  if (!templateFold.ok) {
    const first = templateFold.findings.find((finding) => finding.severity === "error");
    throw new PlanError(
      `Template "${template.name}" is invalid${first !== undefined ? `: ${first.message}` : ""}`,
    );
  }
  const foldRoot = path.resolve(foldRootInput);
  const files = listTemplateFiles(template.dir);
  for (const relative of files) {
    const target = path.resolve(foldRoot, relative);
    if (isOutside(foldRoot, target)) {
      throw new PlanError(`Template file escapes fold root: ${relative}`);
    }
    if (existsSync(target) && options.override !== true) {
      throw new PlanError(`Refusing to overwrite existing file: ${relative}`);
    }
  }
  for (const relative of files) {
    const source = path.resolve(template.dir, relative);
    const target = path.resolve(foldRoot, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(source, target);
  }
  return {
    ok: true,
    template: template.name,
    fold: foldRoot,
    files,
    botName: template.botName,
  };
}
