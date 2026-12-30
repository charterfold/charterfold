import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { parseDocument, stringify as stringifyYaml } from "yaml";
import type { HistoryEntry } from "./adapter.ts";
import { PlanError, hashPrompt } from "./plan.ts";
import type { Finding } from "./types.ts";
import { compareText, isOutside } from "./util.ts";

export const SKILLS_FILENAME = "skills.yaml";
export const SKILLS_DIR = "skills";

export type SkillAccess = "read-only" | "read-write";

export interface SkillGrant {
  bot: string;
  access: SkillAccess;
}

export interface SkillDefinition {
  name: string;
  description?: string;
  path: string;
  grants: SkillGrant[];
  /** SKILL.md body. Write-only input when saving; loaded content when reading. */
  content?: string;
  /** Absolute resolved skill directory (set by loaders). */
  resolvedPath?: string;
}

export interface SkillsLibrary {
  skills: SkillDefinition[];
  findings: Finding[];
}

const SKILL_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;
const BOT_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveConfinedPath(rootInput: string, relative: string, label: string): string {
  if (relative.includes("\0")) throw new PlanError(`${label} contains a NUL byte`);
  if (path.isAbsolute(relative) || path.win32.isAbsolute(relative)) {
    throw new PlanError(`${label} must be relative to the fold root: ${relative}`);
  }
  const root = path.resolve(rootInput);
  const target = path.resolve(root, relative);
  if (isOutside(root, target)) {
    throw new PlanError(`${label} escapes the fold root: ${relative}`);
  }
  const rootReal = existsSync(root) ? realpathSync.native(root) : root;
  let ancestor = target;
  while (!existsSync(ancestor)) ancestor = path.dirname(ancestor);
  const ancestorReal = realpathSync.native(ancestor);
  if (isOutside(rootReal, ancestorReal)) {
    throw new PlanError(`${label} resolves through a symlink outside the fold root: ${relative}`);
  }
  if (existsSync(target)) {
    const realTarget = realpathSync.native(target);
    if (isOutside(rootReal, realTarget)) {
      throw new PlanError(`${label} resolves outside the fold root: ${relative}`);
    }
  }
  return target;
}

export function skillPathFor(name: string): string {
  return `${SKILLS_DIR}/${name}`;
}

export function parseSkillsLibrary(raw: unknown): SkillsLibrary {
  const findings: Finding[] = [];
  const error = (code: string, field: string, message: string): void => {
    findings.push({ code, severity: "error", field, message });
  };
  if (!isRecord(raw)) {
    error("skills.not-object", SKILLS_FILENAME, "Skills library must be a YAML mapping");
    return { skills: [], findings };
  }
  for (const key of Object.keys(raw)) {
    if (!["apiVersion", "kind", "skills"].includes(key)) {
      error("skills.unknown-field", key, `Unknown field "${key}" in ${SKILLS_FILENAME}`);
    }
  }
  if (raw.apiVersion !== "skills/v1alpha1") {
    error("skills.api-version", "apiVersion", 'apiVersion must be "skills/v1alpha1"');
  }
  if (raw.kind !== "SkillsLibrary") {
    error("skills.kind", "kind", 'kind must be "SkillsLibrary"');
  }
  const skills: SkillDefinition[] = [];
  if (raw.skills !== undefined) {
    if (!Array.isArray(raw.skills)) {
      error("skills.list", "skills", "skills must be a list");
    } else {
      const seenNames = new Set<string>();
      raw.skills.forEach((entry, index) => {
        const field = `skills[${index}]`;
        if (!isRecord(entry)) {
          error("skills.entry", field, "Each skill must be a mapping");
          return;
        }
        const name = entry.name;
        if (typeof name !== "string" || !SKILL_NAME_RE.test(name)) {
          error("skills.name", `${field}.name`, "Skill name must be a lowercase identifier ([a-z0-9][a-z0-9._-]*)");
          return;
        }
        if (seenNames.has(name)) {
          error("skills.duplicate-name", `${field}.name`, `Duplicate skill name "${name}"`);
          return;
        }
        seenNames.add(name);
        let description: string | undefined;
        if (entry.description !== undefined) {
          if (typeof entry.description !== "string") {
            error("skills.description", `${field}.description`, "description must be a string");
          } else {
            description = entry.description.trim();
          }
        }
        const skillPath =
          entry.path === undefined
            ? skillPathFor(name)
            : typeof entry.path === "string" && entry.path.trim() !== ""
              ? entry.path.trim()
              : null;
        if (skillPath === null) {
          error("skills.path", `${field}.path`, "path must be a non-empty relative path");
          return;
        }
        const grants: SkillGrant[] = [];
        if (entry.grants !== undefined) {
          if (!Array.isArray(entry.grants)) {
            error("skills.grants", `${field}.grants`, "grants must be a list");
          } else {
            const seenBots = new Set<string>();
            entry.grants.forEach((grant, grantIndex) => {
              const grantField = `${field}.grants[${grantIndex}]`;
              if (!isRecord(grant)) {
                error("skills.grants", grantField, "Each grant must be a mapping");
                return;
              }
              if (typeof grant.bot !== "string" || !BOT_NAME_RE.test(grant.bot)) {
                error("skills.grants.bot", `${grantField}.bot`, "Grant bot must be a lowercase bot name");
                return;
              }
              if (seenBots.has(grant.bot)) {
                error("skills.grants.duplicate-bot", `${grantField}.bot`, `Duplicate grant for bot "${grant.bot}"`);
                return;
              }
              seenBots.add(grant.bot);
              if (grant.access !== "read-only" && grant.access !== "read-write") {
                error("skills.grants.access", `${grantField}.access`, 'access must be "read-only" or "read-write"');
                return;
              }
              grants.push({ bot: grant.bot, access: grant.access });
            });
          }
        }
        const skill: SkillDefinition = { name, path: skillPath, grants };
        if (description !== undefined) skill.description = description;
        if (entry.content !== undefined) {
          if (typeof entry.content !== "string") {
            error("skills.content", `${field}.content`, "content must be a string");
          } else {
            skill.content = entry.content;
          }
        }
        skills.push(skill);
      });
    }
  }
  return { skills, findings };
}

export function loadSkillsLibrary(foldRoot: string): SkillsLibrary {
  const file = path.join(foldRoot, SKILLS_FILENAME);
  if (!existsSync(file)) return { skills: [], findings: [] };
  let raw: unknown;
  try {
    const doc = parseDocument(readFileSync(file, "utf8"), { strict: true });
    if (doc.errors.length > 0) {
      return {
        skills: [],
        findings: [
          {
            code: "skills.yaml-error",
            severity: "error",
            field: SKILLS_FILENAME,
            message: `Invalid YAML in ${SKILLS_FILENAME}: ${doc.errors[0].message}`,
          },
        ],
      };
    }
    raw = doc.toJS() as unknown;
  } catch (error) {
    return {
      skills: [],
      findings: [
        {
          code: "skills.read-error",
          severity: "error",
          field: SKILLS_FILENAME,
          message: `Cannot read ${SKILLS_FILENAME}: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
    };
  }
  const parsed = parseSkillsLibrary(raw);
  const findings = [...parsed.findings];
  const skills: SkillDefinition[] = [];
  for (const skill of parsed.skills) {
    try {
      const resolved = resolveConfinedPath(foldRoot, skill.path, `Skill "${skill.name}" path`);
      if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
        findings.push({
          code: "skills.missing-directory",
          severity: "error",
          field: `skills.${skill.name}.path`,
          message: `Skill directory not found: ${skill.path}`,
        });
        continue;
      }
      const skillFile = path.join(resolved, "SKILL.md");
      if (!existsSync(skillFile) || !statSync(skillFile).isFile()) {
        findings.push({
          code: "skills.missing-skill-md",
          severity: "error",
          field: `skills.${skill.name}.path`,
          message: `Skill directory must contain SKILL.md: ${skill.path}`,
        });
        continue;
      }
      skills.push({
        ...skill,
        resolvedPath: resolved,
        content: readFileSync(skillFile, "utf8"),
      });
    } catch (error) {
      findings.push({
        code: "skills.path",
        severity: "error",
        field: `skills.${skill.name}.path`,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { skills, findings };
}

export function validateSkillGrants(skills: SkillDefinition[], botNames: string[], findings: Finding[]): void {
  const known = new Set(botNames);
  for (const skill of skills) {
    for (const grant of skill.grants) {
      if (!known.has(grant.bot)) {
        findings.push({
          code: "skills.unknown-bot",
          severity: "error",
          field: `skills.${skill.name}.grants`,
          message: `Skill "${skill.name}" grants access to unknown bot "${grant.bot}"`,
        });
      }
    }
  }
}

export function resolveSkillsForBot(
  library: SkillsLibrary,
  botName: string,
): Array<{ name: string; path: string; access: SkillAccess }> {
  const result: Array<{ name: string; path: string; access: SkillAccess }> = [];
  for (const skill of [...library.skills].sort((a, b) => compareText(a.name, b.name))) {
    const grant = skill.grants.find((entry) => entry.bot === botName);
    if (grant !== undefined && skill.resolvedPath !== undefined) {
      result.push({ name: skill.name, path: skill.resolvedPath, access: grant.access });
    }
  }
  return result;
}

export function serializeSkillsLibrary(skills: SkillDefinition[]): string {
  const raw = {
    apiVersion: "skills/v1alpha1",
    kind: "SkillsLibrary",
    skills: skills.map((skill) => ({
      name: skill.name,
      ...(skill.description !== undefined && skill.description !== ""
        ? { description: skill.description }
        : {}),
      ...(skill.path !== `skills/${skill.name}` ? { path: skill.path } : {}),
      grants: skill.grants,
    })),
  };
  const yaml = stringifyYaml(raw, { lineWidth: 0 });
  return yaml.endsWith("\n") ? yaml : `${yaml}\n`;
}

export interface SaveSkillsOptions {
  stateRoot: string;
  actor?: string;
  now?: Date;
  /** Create missing skill directories with a starter SKILL.md. Default true. */
  scaffold?: boolean;
}

export interface SaveSkillsResult {
  ok: true;
  changed: boolean;
  path: string;
  skills: SkillDefinition[];
  oldSha256: string | null;
  newSha256: string;
  backup?: string;
  createdSkillFiles?: string[];
}

export function saveSkillsLibrary(
  foldRootInput: string,
  skillsInput: SkillDefinition[],
  options: SaveSkillsOptions,
): SaveSkillsResult {
  const foldRoot = path.resolve(foldRootInput);
  const parsed = parseSkillsLibrary({
    apiVersion: "skills/v1alpha1",
    kind: "SkillsLibrary",
    skills: skillsInput.map((skill) => ({
      name: skill.name,
      ...(skill.description !== undefined && skill.description !== ""
        ? { description: skill.description }
        : {}),
      ...(skill.path !== undefined && skill.path !== ""
        ? { path: skill.path }
        : {}),
      ...(skill.content !== undefined ? { content: skill.content } : {}),
      grants: (skill.grants ?? []).map((grant) => ({ bot: grant.bot, access: grant.access })),
    })),
  });
  const errors = parsed.findings.filter((finding) => finding.severity === "error");
  if (errors.length > 0) {
    throw new PlanError(errors.map((finding) => finding.message).join("; "));
  }
  const createdSkillFiles: string[] = [];
  const updatedSkillFiles: string[] = [];
  const skillBackups: Array<{ relative: string; content: string }> = [];
  const when = options.now ?? new Date();
  const stamp = when.toISOString().replace(/[:.]/g, "-");
  for (const skill of parsed.skills) {
    const dir = resolveConfinedPath(foldRoot, skill.path, `Skill "${skill.name}" path`);
    const skillFile = path.join(dir, "SKILL.md");
    const relativeSkillFile = path.relative(foldRoot, skillFile).split(path.sep).join("/");
    if (skill.content !== undefined) {
      const oldContent = existsSync(skillFile) ? readFileSync(skillFile, "utf8") : null;
      if (oldContent !== skill.content) {
        if (oldContent !== null) {
          skillBackups.push({ relative: relativeSkillFile, content: oldContent });
        }
        mkdirSync(dir, { recursive: true, mode: 0o755 });
        const temp = `${skillFile}.tmp-${process.pid}-${Date.now()}`;
        writeFileSync(temp, skill.content, { mode: 0o644 });
        chmodSync(temp, 0o644);
        renameSync(temp, skillFile);
        if (oldContent === null) createdSkillFiles.push(relativeSkillFile);
        else updatedSkillFiles.push(relativeSkillFile);
      }
      continue;
    }
    if (options.scaffold !== false && !existsSync(skillFile)) {
      mkdirSync(dir, { recursive: true, mode: 0o755 });
      writeFileSync(
        skillFile,
        `# ${skill.name}\n\n${skill.description ?? "Shared skill bundle."}\n`,
        { mode: 0o644 },
      );
      chmodSync(skillFile, 0o644);
      createdSkillFiles.push(relativeSkillFile);
    }
  }
  const raw = {
    apiVersion: "skills/v1alpha1",
    kind: "SkillsLibrary",
    skills: parsed.skills.map((skill) => ({
      name: skill.name,
      ...(skill.description !== undefined && skill.description !== ""
        ? { description: skill.description }
        : {}),
      ...(skill.path !== `skills/${skill.name}` ? { path: skill.path } : {}),
      grants: skill.grants,
    })),
  };
  const yaml = stringifyYaml(raw, { lineWidth: 0 });
  const content = yaml.endsWith("\n") ? yaml : `${yaml}\n`;
  const target = path.join(foldRoot, SKILLS_FILENAME);
  const oldContent = existsSync(target) ? readFileSync(target, "utf8") : null;
  const oldSha256 = oldContent !== null ? hashPrompt(oldContent) : null;
  const newSha256 = hashPrompt(content);
  const metadataChanged = oldContent !== content;
  const skillFilesChanged = [...createdSkillFiles, ...updatedSkillFiles];
  if (!metadataChanged && skillFilesChanged.length === 0) {
    return {
      ok: true,
      changed: false,
      path: SKILLS_FILENAME,
      skills: loadSkillsLibrary(foldRoot).skills,
      oldSha256,
      newSha256,
    };
  }
  const actor = options.actor ?? process.env.USER ?? "unknown";
  const backups: string[] = [];
  const backupText = (relative: string, text: string): void => {
    const rel = path.posix.join("fold-backups", stamp, relative);
    const backupPath = path.resolve(options.stateRoot, rel);
    if (isOutside(path.resolve(options.stateRoot), backupPath)) {
      throw new PlanError("Backup path escapes state root");
    }
    mkdirSync(path.dirname(backupPath), { recursive: true, mode: 0o700 });
    writeFileSync(backupPath, text, { mode: 0o600 });
    chmodSync(backupPath, 0o600);
    backups.push(rel);
  };
  for (const skillBackup of skillBackups) {
    backupText(skillBackup.relative, skillBackup.content);
  }
  if (metadataChanged) {
    if (oldContent !== null) backupText(SKILLS_FILENAME, oldContent);
    const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(temp, content, { mode: 0o644 });
    chmodSync(temp, 0o644);
    renameSync(temp, target);
  }
  mkdirSync(options.stateRoot, { recursive: true, mode: 0o700 });
  const historyFile = path.join(options.stateRoot, "history.jsonl");
  const entry: HistoryEntry = {
    timestamp: when.toISOString(),
    actor,
    action: "edit-skills",
    changedBots: [],
    actions: [],
    backups,
    files: [SKILLS_FILENAME, ...skillFilesChanged],
    oldSha256: oldSha256 ?? undefined,
    newSha256,
  };
  appendFileSync(historyFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  chmodSync(historyFile, 0o600);
  return {
    ok: true,
    changed: true,
    path: SKILLS_FILENAME,
    skills: loadSkillsLibrary(foldRoot).skills,
    oldSha256,
    newSha256,
    ...(backups[0] !== undefined ? { backup: backups[0] } : {}),
    ...(createdSkillFiles.length > 0 ? { createdSkillFiles } : {}),
  };
}
