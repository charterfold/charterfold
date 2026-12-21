import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { createPatch } from "diff";
import { parseDocument, stringify } from "yaml";
import type { Adapter, HistoryEntry, RuntimeBot, RuntimeProvisioningSnapshot, RuntimeSnapshot } from "./adapter.ts";
import { hashPrompt, PlanError } from "./plan.ts";
import { EFFORT_RE, MODEL_POLICY_FILENAME, parseModelPolicy } from "./policy.ts";
import { parseBotSpec } from "./spec.ts";
import type { McpServerEntry, ModelPolicy, RuntimeSecretBinding } from "./types.ts";
import { compareText, isOutside } from "./util.ts";

export interface AdoptionFinding {
  code: string;
  severity: "error" | "warning";
  bot?: string;
  field?: string;
  path?: string;
  message: string;
}

export interface AdoptionConflict {
  code: string;
  severity: "error" | "warning";
  bot?: string;
  path?: string;
  message: string;
}

export interface AdoptionSecretReport {
  name: string;
  present: boolean;
  bindings: RuntimeSecretBinding[];
}

export interface AdoptionJobReport {
  name: string;
  schedule: string;
  prompt: string;
  automationId?: string;
  ownerOverride: boolean;
  effectiveFields: {
    timezone: string | null;
    agent: string | null;
    model: string | null;
    effort: string | null;
    runsIn: "new" | "existing";
    enabled: boolean;
    precheck: unknown;
  };
}

export interface AdoptionUnmappable {
  field: string;
  reason: string;
}

export interface AdoptionOwnerReport {
  botIdentity: "present" | "pending" | "unknown";
  avatar: "present" | "pending" | "unknown";
  homeChat: "present" | "pending" | "unknown";
}

export interface AdoptionBotReport {
  name: string;
  alias?: string;
  adapter: string;
  placement?: string;
  modelPolicy: ModelPolicy;
  secrets: AdoptionSecretReport[];
  jobs: AdoptionJobReport[];
  charter: { declared: string; sha256: string | null; contentAvailable: boolean };
  ownerArtifacts: AdoptionOwnerReport;
  automationIds: Record<string, string>;
  unmappable: AdoptionUnmappable[];
}

export interface AdoptionFileReport {
  path: string;
  kind: "bot" | "prompt" | "model-policy";
  mode: number;
  sha256: string;
  exists: boolean;
  changed: boolean;
  patch: string | null;
}

export interface AdoptionReport {
  ok: boolean;
  adapter: string;
  bots: AdoptionBotReport[];
  files: AdoptionFileReport[];
  conflicts: AdoptionConflict[];
  findings: AdoptionFinding[];
  unmappable: AdoptionUnmappable[];
  requiresOverride: boolean;
  summary: {
    bots: number;
    files: number;
    changedFiles: number;
    conflicts: number;
    errors: number;
    warnings: number;
  };
}

export interface AdoptionPreviewOptions {
  sharedModel?: string;
  sharedEffort?: string;
  promptContents?: Record<string, Record<string, string>>;
}

export interface AdoptionOptions extends AdoptionPreviewOptions {
  stateRoot: string;
  actor?: string;
  now?: Date;
  override?: boolean;
  confirm?: boolean;
}

export interface AdoptionResult extends AdoptionReport {
  backups: string[];
  written: string[];
  timestamp: string;
  actor: string;
}

interface ProposedFile {
  path: string;
  kind: "bot" | "prompt" | "model-policy";
  content: string;
  mode: number;
  bot?: string;
}

interface Proposal {
  report: AdoptionReport;
  files: ProposedFile[];
}

const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneProvisioning(value: RuntimeProvisioningSnapshot): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (isRecord(value)) {
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort(compareText)) {
      result[key] = canonical(value[key]);
    }
    return result;
  }
  return value;
}

function safeRelativePath(relative: string): string | null {
  if (relative.length === 0 || relative.includes("\0")) return null;
  if (path.isAbsolute(relative) || path.win32.isAbsolute(relative)) return null;
  const segments = relative.split(/[\\/]+/);
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") return null;
  }
  if (segments[segments.length - 1].toLowerCase() === "memory.md") return null;
  return segments.join("/");
}

function resolveSafeTarget(foldRoot: string, relative: string): string {
  const root = path.resolve(foldRoot);
  const candidate = path.resolve(root, relative);
  if (isOutside(root, candidate)) {
    throw new PlanError(`Adoption path escapes the fold root: ${relative}`);
  }
  if (existsSync(candidate)) {
    const stats = lstatSync(candidate);
    if (stats.isSymbolicLink()) {
      throw new PlanError(`Refusing to adopt through symlink: ${relative}`);
    }
    if (!stats.isFile()) {
      throw new PlanError(`Adoption target is not a regular file: ${relative}`);
    }
    return candidate;
  }
  if (existsSync(root)) {
    const rootReal = realpathSync.native(root);
    let ancestor = path.dirname(candidate);
    while (!existsSync(ancestor) && ancestor !== path.dirname(ancestor)) {
      ancestor = path.dirname(ancestor);
    }
    const ancestorReal = realpathSync.native(ancestor);
    if (isOutside(rootReal, ancestorReal)) {
      throw new PlanError(`Adoption path resolves outside the fold root: ${relative}`);
    }
  }
  return candidate;
}

function atomicWrite(file: string, content: string, mode: number): void {
  const target = path.resolve(file);
  const dir = path.dirname(target);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, content, { mode });
  chmodSync(temp, mode);
  renameSync(temp, target);
}

function backupFile(
  stateRoot: string,
  relative: string,
  sourceFile: string,
  when: Date,
): string | undefined {
  if (!existsSync(sourceFile)) return undefined;
  const stateRootResolved = path.resolve(stateRoot);
  const stamp = when.toISOString().replace(/[:.]/g, "-");
  const rel = path.posix.join("fold-backups", stamp, relative);
  const target = path.resolve(stateRootResolved, rel);
  if (isOutside(stateRootResolved, target)) {
    throw new PlanError("Backup path escapes the state root");
  }
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  chmodSync(path.dirname(target), 0o700);
  writeFileSync(target, readFileSync(sourceFile), { mode: 0o600 });
  chmodSync(target, 0o600);
  return rel;
}

function appendHistory(stateRoot: string, entry: HistoryEntry): void {
  mkdirSync(stateRoot, { recursive: true, mode: 0o700 });
  const file = path.join(stateRoot, "history.jsonl");
  appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

function existingSharedModel(foldRoot: string): string | undefined {
  const file = path.join(path.resolve(foldRoot), MODEL_POLICY_FILENAME);
  if (!existsSync(file)) return undefined;
  try {
    const doc = parseDocument(readFileSync(file, "utf8"), { strict: true });
    if (doc.errors.length > 0) return undefined;
    return parseModelPolicy(doc.toJS()).policy?.model;
  } catch {
    return undefined;
  }
}

function promptDeclared(
  explicit: string | undefined,
  fallback: string,
  findings: AdoptionFinding[],
  bot: string,
  field: string,
): string {
  if (explicit === undefined) {
    findings.push({
      code: "adopt.prompt-path-inferred",
      severity: "warning",
      bot,
      field,
      path: fallback,
      message: `Prompt path was not present in the snapshot; inferred ${fallback}`,
    });
    return fallback;
  }
  return explicit;
}

function addProposedFile(
  files: Map<string, ProposedFile>,
  conflicts: AdoptionConflict[],
  findings: AdoptionFinding[],
  proposed: ProposedFile,
): void {
  const safe = safeRelativePath(proposed.path);
  if (safe === null) {
    const message = proposed.path.toLowerCase().endsWith("memory.md")
      ? `Refusing to adopt bot-owned memory file ${proposed.path}`
      : `Prompt path is not a confined relative fold path: ${proposed.path}`;
    const code = proposed.path.toLowerCase().endsWith("memory.md")
      ? "adopt.bot-owned-memory"
      : "adopt.prompt-path-invalid";
    findings.push({ code, severity: "error", bot: proposed.bot, path: proposed.path, message });
    conflicts.push({ code, severity: "error", bot: proposed.bot, path: proposed.path, message });
    return;
  }
  const normalized = { ...proposed, path: safe };
  const existing = files.get(safe);
  if (existing !== undefined) {
    if (existing.content !== normalized.content) {
      const message = `Multiple snapshot entries map to ${safe} with different content`;
      findings.push({ code: "adopt.prompt-path-conflict", severity: "error", bot: proposed.bot, path: safe, message });
      conflicts.push({ code: "adopt.prompt-path-conflict", severity: "error", bot: proposed.bot, path: safe, message });
    }
    return;
  }
  files.set(safe, normalized);
}

function buildMcpSpec(bot: RuntimeBot, secrets: Set<string>, findings: AdoptionFinding[]): {
  servers: McpServerEntry[] | undefined;
} {
  if (bot.mcp === undefined || bot.mcp.servers.length === 0) return { servers: undefined };
  const servers: McpServerEntry[] = [];
  for (const server of [...bot.mcp.servers].sort((a, b) => compareText(a.name, b.name))) {
    const env = [...server.env]
      .sort((a, b) => compareText(a.key, b.key))
      .map((entry) => {
        if (entry.secret !== undefined) {
          if (!secrets.has(entry.secret)) {
            findings.push({
              code: "adopt.mcp-unknown-secret",
              severity: "error",
              bot: bot.name,
              field: `mcp.servers.${server.name}.env.${entry.key}`,
              message: `MCP server "${server.name}" references undeclared secret "${entry.secret}"`,
            });
          }
          return { key: entry.key, secret: entry.secret };
        }
        return { key: entry.key, value: entry.value ?? "" };
      });
    servers.push({
      name: server.name,
      enabled: true,
      command: server.command,
      args: [...server.args],
      env,
    });
  }
  return { servers };
}

function buildProposal(
  foldRootInput: string,
  snapshot: RuntimeSnapshot,
  options: AdoptionPreviewOptions,
): Proposal {
  const foldRoot = path.resolve(foldRootInput);
  const findings: AdoptionFinding[] = [];
  const conflicts: AdoptionConflict[] = [];
  const files = new Map<string, ProposedFile>();
  const botsReport: AdoptionBotReport[] = [];
  let requiresOverride = false;

  const sharedModel = options.sharedModel ?? snapshot.sharedModel ?? existingSharedModel(foldRoot);
  const sharedEffort = options.sharedEffort ?? snapshot.sharedEffort;
  const sharedBots = snapshot.bots.some((bot) => bot.modelPolicy === "shared");
  if (sharedBots) {
    if (sharedModel === undefined) {
      const message = "Bots use shared model policy but no shared model was present in the snapshot or fold";
      findings.push({ code: "adopt.shared-model-unknown", severity: "error", field: "model-policy.yaml", message });
      conflicts.push({ code: "adopt.shared-model-unknown", severity: "error", path: MODEL_POLICY_FILENAME, message });
    } else if (!MODEL_RE.test(sharedModel)) {
      const message = `Shared model must be a safe provider/model identifier: ${sharedModel}`;
      findings.push({ code: "adopt.shared-model-invalid", severity: "error", field: "model-policy.yaml", message });
      conflicts.push({ code: "adopt.shared-model-invalid", severity: "error", path: MODEL_POLICY_FILENAME, message });
    } else if (sharedEffort !== undefined && !EFFORT_RE.test(sharedEffort)) {
      const message = `Shared effort must be a lowercase identifier: ${sharedEffort}`;
      findings.push({ code: "adopt.shared-effort-invalid", severity: "error", field: "model-policy.yaml", message });
      conflicts.push({ code: "adopt.shared-effort-invalid", severity: "error", path: MODEL_POLICY_FILENAME, message });
    } else {
      addProposedFile(files, conflicts, findings, {
        path: MODEL_POLICY_FILENAME,
        kind: "model-policy",
        mode: 0o644,
        content: `apiVersion: policy/v1alpha1\nkind: ModelPolicy\nshared:\n  model: ${sharedModel}\n${sharedEffort !== undefined ? `  effort: ${sharedEffort}\n` : ""}`,
      });
    }
  }

  const seenBots = new Set<string>();
  const sortedBots = [...snapshot.bots].sort((a, b) => compareText(a.name, b.name));
  for (const bot of sortedBots) {
    const botFindings: AdoptionFinding[] = [];
    const botUnmappable: AdoptionUnmappable[] = [];
    if (seenBots.has(bot.name)) {
      const message = `Duplicate bot "${bot.name}" in snapshot`;
      botFindings.push({ code: "adopt.duplicate-bot", severity: "error", bot: bot.name, message });
      conflicts.push({ code: "adopt.duplicate-bot", severity: "error", bot: bot.name, message });
      continue;
    }
    seenBots.add(bot.name);

    const secretsList = [...new Set(bot.secrets.map((secret) => secret.name))].sort(compareText);
    const secretsSet = new Set(secretsList);
    const bindings = bot.provisioning?.secretBindings ?? [];
    const secretsReport: AdoptionSecretReport[] = secretsList.map((name) => ({
      name,
      present: bot.secrets.some((secret) => secret.name === name),
      bindings: bindings.filter((binding) => binding.secret === name).map((binding) => ({ ...binding })),
    }));

    const promptContents = options.promptContents?.[bot.name] ?? {};
    const promptContentFor = (
      declared: string,
      sha256: string | null,
      field: string,
    ): { available: boolean; content?: string } => {
      const content = promptContents[declared];
      if (content === undefined) {
        const message =
          sha256 === null
            ? `Live prompt "${declared}" is missing from the runtime snapshot`
            : `Prompt content for "${declared}" is not available in the snapshot`;
        const code = sha256 === null ? "adopt.prompt-missing" : "adopt.prompt-content-unavailable";
        botFindings.push({
          code,
          severity: "error",
          bot: bot.name,
          field,
          path: declared,
          message,
        });
        conflicts.push({ code, severity: "error", bot: bot.name, path: declared, message });
        return { available: false };
      }
      if (sha256 !== null && hashPrompt(content) !== sha256) {
        const message = `Prompt content for "${declared}" does not match the live snapshot hash`;
        botFindings.push({
          code: "adopt.prompt-hash-mismatch",
          severity: "warning",
          bot: bot.name,
          field,
          path: declared,
          message,
        });
      }
      addProposedFile(files, conflicts, botFindings, {
        path: declared,
        kind: "prompt",
        mode: 0o644,
        content,
        bot: bot.name,
      });
      return { available: true, content };
    };

    const charterDeclared = promptDeclared(
      bot.prompts.charter.declared,
      `prompts/${bot.name}/SOUL.md`,
      botFindings,
      bot.name,
      "prompts.charter",
    );
    const charterContent = promptContentFor(
      charterDeclared,
      bot.prompts.charter.sha256,
      "prompts.charter",
    );

    const jobsSpec: Record<string, unknown>[] = [];
    const jobsReport: AdoptionJobReport[] = [];
    const automationIds: Record<string, string> = {};
    const seenJobs = new Set<string>();
    for (const job of [...bot.prompts.jobs].sort((a, b) => compareText(a.name, b.name))) {
      if (seenJobs.has(job.name)) {
        const message = `Duplicate job "${job.name}" on bot "${bot.name}"`;
        botFindings.push({ code: "adopt.duplicate-job", severity: "error", bot: bot.name, field: `prompts.jobs.${job.name}`, message });
        conflicts.push({ code: "adopt.duplicate-job", severity: "error", bot: bot.name, message });
        continue;
      }
      seenJobs.add(job.name);
      const declared = promptDeclared(
        job.prompt.declared,
        `prompts/${bot.name}/${job.name}.md`,
        botFindings,
        bot.name,
        `prompts.jobs.${job.name}.prompt`,
      );
      promptContentFor(declared, job.prompt.sha256, `prompts.jobs.${job.name}.prompt`);
      const specJob: Record<string, unknown> = {
        name: job.name,
        schedule: job.schedule,
        prompt: declared,
      };
      if (job.timezone !== undefined) specJob.timezone = job.timezone;
      if (job.agent !== undefined) specJob.agent = job.agent;
      const inheritsSharedModel =
        bot.modelPolicy === "shared" &&
        sharedModel !== undefined &&
        job.model !== undefined &&
        job.model === sharedModel;
      const inheritsSharedEffort =
        sharedEffort !== undefined && job.effort !== undefined && job.effort === sharedEffort;
      if (job.model !== undefined && !inheritsSharedModel) specJob.model = job.model;
      if (job.effort !== undefined && !inheritsSharedEffort) specJob.effort = job.effort;
      if (job.runsIn !== undefined) specJob.runsIn = job.runsIn;
      if (job.precheck !== undefined) specJob.precheck = canonical(job.precheck);
      if (job.enabled !== undefined) specJob.enabled = job.enabled;
      jobsSpec.push(specJob);
      if (job.automationId !== undefined) {
        automationIds[job.name] = job.automationId;
        botFindings.push({
          code: "adopt.automation-id",
          severity: "warning",
          bot: bot.name,
          field: `prompts.jobs.${job.name}`,
          message: `Automation "${job.name}" has runtime ID "${job.automationId}"; IDs are not stored in the fold and are matched by job name on apply`,
        });
      }
      if (job.ownerOverride === true) {
        const message = `Automation "${job.name}" is owner-overridden in the runtime; adopting claims management of it`;
        botFindings.push({ code: "adopt.owner-overridden", severity: "warning", bot: bot.name, field: `prompts.jobs.${job.name}`, message });
        conflicts.push({ code: "adopt.owner-overridden", severity: "warning", bot: bot.name, message });
        requiresOverride = true;
      }
      jobsReport.push({
        name: job.name,
        schedule: job.schedule,
        prompt: declared,
        ...(job.automationId !== undefined ? { automationId: job.automationId } : {}),
        ownerOverride: job.ownerOverride === true,
        effectiveFields: {
          timezone: job.timezone ?? null,
          agent: job.agent ?? null,
          model: job.model ?? null,
          effort: job.effort ?? null,
          runsIn: job.runsIn ?? "new",
          enabled: job.enabled ?? true,
          precheck: job.precheck ?? null,
        },
      });
    }

    const runtime: Record<string, unknown> = { adapter: bot.adapter };
    if (bot.placement !== undefined) runtime.placement = bot.placement;
    if (bot.alias !== undefined && bot.alias !== bot.name) runtime.botName = bot.alias;
    if (secretsList.length > 0) runtime.secrets = secretsList;
    if (bot.provisioning !== undefined) {
      const provisioning = cloneProvisioning(bot.provisioning);
      for (const key of ["image", "container", "ports", "volumes", "env", "secretBindings"] as const) {
        if (provisioning[key] !== undefined) runtime[key] = canonical(provisioning[key]);
      }
    } else {
      const field = "runtime.provisioning";
      botUnmappable.push({
        field,
        reason: "Adapter snapshot did not expose image/container/ports/volumes/env/secretBindings",
      });
      botFindings.push({
        code: "adopt.unmappable.runtime",
        severity: "warning",
        bot: bot.name,
        field,
        message: "Runtime provisioning fields were not present in the snapshot; only runtime adapter/placement/secrets were mapped",
      });
    }
    botUnmappable.push({
      field: "metadata.repo",
      reason: "Repository and GitHub identity are not present in a runtime snapshot; set manually",
    });
    botFindings.push({
      code: "adopt.unmappable.metadata",
      severity: "warning",
      bot: bot.name,
      field: "metadata",
      message: "metadata.repo and metadata.githubIdentity are not present in the runtime snapshot; set them manually",
    });

    const mcp = buildMcpSpec(bot, secretsSet, botFindings);
    const raw: Record<string, unknown> = {
      apiVersion: "bots/v1alpha1",
      kind: "Bot",
      metadata: { name: bot.name },
      runtime,
      modelPolicy: canonical(bot.modelPolicy),
      prompts: { charter: charterDeclared, jobs: jobsSpec },
    };
    if (mcp.servers !== undefined && mcp.servers.length > 0) {
      const serversMap: Record<string, unknown> = {};
      for (const server of mcp.servers) {
        const entry: Record<string, unknown> = {
          command: server.command,
          args: server.args,
        };
        if (server.env.length > 0) {
          const envMap: Record<string, unknown> = {};
          for (const env of server.env) {
            envMap[env.key] = env.secret !== undefined ? { secret: env.secret } : { value: env.value ?? "" };
          }
          entry.env = envMap;
        }
        serversMap[server.name] = entry;
      }
      raw.mcp = { servers: serversMap };
    }
    const parsed = parseBotSpec(raw, bot.name);
    const specErrors = parsed.findings.filter((finding) => finding.severity === "error");
    if (specErrors.length > 0 || parsed.spec === null) {
      const message = specErrors.map((finding) => `${finding.field ?? "bot"}: ${finding.message}`).join("; ");
      botFindings.push({ code: "adopt.invalid-bot", severity: "error", bot: bot.name, message });
      conflicts.push({ code: "adopt.invalid-bot", severity: "error", bot: bot.name, message });
    }
    addProposedFile(files, conflicts, botFindings, {
      path: `bots/${bot.name}.yaml`,
      kind: "bot",
      mode: 0o644,
      content: stringify(raw),
      bot: bot.name,
    });

    const owner: AdoptionOwnerReport =
      bot.owner === undefined
        ? { botIdentity: "present", avatar: "unknown", homeChat: "unknown" }
        : {
            botIdentity: "present",
            avatar: bot.owner.avatar ? "present" : "pending",
            homeChat: bot.owner.homeChat ? "present" : "pending",
          };
    if (owner.avatar !== "present" || owner.homeChat !== "present") {
      botFindings.push({
        code: "adopt.owner-action",
        severity: "warning",
        bot: bot.name,
        field: "owner",
        message: `Owner-created artifacts for "${bot.name}" (avatar: ${owner.avatar}, homeChat: ${owner.homeChat}) are external to the fold`,
      });
    }

    findings.push(...botFindings);
    botsReport.push({
      name: bot.name,
      ...(bot.alias !== undefined ? { alias: bot.alias } : {}),
      adapter: bot.adapter,
      ...(bot.placement !== undefined ? { placement: bot.placement } : {}),
      modelPolicy: canonical(bot.modelPolicy) as ModelPolicy,
      secrets: secretsReport,
      jobs: jobsReport,
      charter: {
        declared: charterDeclared,
        sha256: bot.prompts.charter.sha256,
        contentAvailable: charterContent.available,
      },
      ownerArtifacts: owner,
      automationIds,
      unmappable: botUnmappable,
    });
  }

  // Existing fold bots not present in the snapshot are preserved, never deleted.
  const existingBotsDir = path.join(foldRoot, "bots");
  if (existsSync(existingBotsDir)) {
    const existingNames = readdirSync(existingBotsDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.ya?ml$/i.test(entry.name))
      .map((entry) => entry.name.replace(/\.ya?ml$/i, ""))
      .sort(compareText);
    for (const name of existingNames) {
      if (seenBots.has(name)) continue;
      findings.push({
        code: "adopt.preserved-existing-bot",
        severity: "warning",
        bot: name,
        path: `bots/${name}.yaml`,
        message: `Existing fold bot "${name}" is not in the runtime snapshot and is preserved unchanged`,
      });
      conflicts.push({
        code: "adopt.preserved-existing-bot",
        severity: "warning",
        bot: name,
        path: `bots/${name}.yaml`,
        message: `Existing fold bot "${name}" is not in the runtime snapshot and is preserved`,
      });
    }
  }

  const filesReport: AdoptionFileReport[] = [];
  for (const [relative, proposed] of [...files.entries()].sort(([a], [b]) => compareText(a, b))) {
    let target: string;
    try {
      target = resolveSafeTarget(foldRoot, relative);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      findings.push({ code: "adopt.path-escape", severity: "error", bot: proposed.bot, path: relative, message });
      conflicts.push({ code: "adopt.path-escape", severity: "error", bot: proposed.bot, path: relative, message });
      continue;
    }
    const exists = existsSync(target) && statSync(target).isFile();
    const oldContent = exists ? readFileSync(target, "utf8") : "";
    const changed = !exists || oldContent !== proposed.content;
    if (exists && changed) {
      const message = `Existing fold file ${relative} differs and would be replaced`;
      findings.push({ code: "adopt.existing-file-differs", severity: "warning", bot: proposed.bot, path: relative, message });
      conflicts.push({ code: "adopt.existing-file-differs", severity: "warning", bot: proposed.bot, path: relative, message });
      requiresOverride = true;
    }
    const patch = changed ? createPatch(relative, oldContent, proposed.content, "", "") : null;
    filesReport.push({
      path: relative,
      kind: proposed.kind,
      mode: proposed.mode,
      sha256: hashPrompt(proposed.content),
      exists,
      changed,
      patch,
    });
  }

  findings.sort(
    (a, b) =>
      (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1) ||
      compareText(a.bot, b.bot) ||
      compareText(a.code, b.code) ||
      compareText(a.path, b.path) ||
      compareText(a.message, b.message),
  );
  conflicts.sort(
    (a, b) =>
      (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1) ||
      compareText(a.code, b.code) ||
      compareText(a.bot, b.bot) ||
      compareText(a.path, b.path) ||
      compareText(a.message, b.message),
  );
  const errors = findings.filter((finding) => finding.severity === "error").length;
  const warnings = findings.length - errors;
  const report: AdoptionReport = {
    ok: errors === 0,
    adapter: snapshot.adapter,
    bots: botsReport,
    files: filesReport,
    conflicts,
    findings,
    unmappable: botsReport.flatMap((bot) => bot.unmappable.map((entry) => ({ ...entry }))),
    requiresOverride,
    summary: {
      bots: botsReport.length,
      files: filesReport.length,
      changedFiles: filesReport.filter((file) => file.changed).length,
      conflicts: conflicts.length,
      errors,
      warnings,
    },
  };
  return { report, files: [...files.values()] };
}

export function previewAdoption(
  foldRootInput: string,
  snapshot: RuntimeSnapshot,
  options: AdoptionPreviewOptions = {},
): AdoptionReport {
  return buildProposal(path.resolve(foldRootInput), snapshot, options).report;
}

export function adoptSnapshot(
  foldRootInput: string,
  snapshot: RuntimeSnapshot,
  options: AdoptionOptions,
): AdoptionResult {
  if (options.confirm !== true) {
    throw new PlanError(
      'Writing adopted state requires explicit confirmation: pass confirm: true (or preview first)',
    );
  }
  const foldRoot = path.resolve(foldRootInput);
  const proposal = buildProposal(foldRoot, snapshot, options);
  const errors = proposal.report.findings.filter((finding) => finding.severity === "error");
  if (errors.length > 0) {
    throw new PlanError(
      `Cannot adopt deployment: ${errors
        .slice(0, 5)
        .map((finding) => finding.message)
        .join("; ")}`,
    );
  }
  if (proposal.report.requiresOverride && options.override !== true) {
    throw new PlanError(
      "Adoption would overwrite existing fold files or claim owner-managed resources; pass override: true to proceed",
    );
  }
  const when = options.now ?? new Date();
  const actor = options.actor ?? process.env.USER ?? "unknown";
  const timestamp = when.toISOString();
  mkdirSync(foldRoot, { recursive: true });
  const backups: string[] = [];
  const written: string[] = [];
  for (const file of [...proposal.files].sort((a, b) => compareText(a.path, b.path))) {
    const target = resolveSafeTarget(foldRoot, file.path);
    const exists = existsSync(target) && statSync(target).isFile();
    const oldContent = exists ? readFileSync(target, "utf8") : "";
    if (exists && oldContent === file.content) continue;
    if (exists) {
      const backup = backupFile(options.stateRoot, file.path, target, when);
      if (backup !== undefined) backups.push(backup);
    }
    const mode = exists ? statSync(target).mode & 0o777 : file.mode;
    atomicWrite(target, file.content, mode === 0 ? 0o644 : mode);
    written.push(file.path);
  }
  if (written.length > 0) {
    const entry: HistoryEntry = {
      timestamp,
      actor,
      action: "adopt",
      changedBots: proposal.report.bots.map((bot) => bot.name).sort(compareText),
      actions: [],
      backups,
      files: written,
    };
    appendHistory(options.stateRoot, entry);
  }
  return {
    ...proposal.report,
    backups,
    written,
    timestamp,
    actor,
  };
}

async function collectPromptContents(
  snapshot: RuntimeSnapshot,
  adapter: Adapter,
  initial?: Record<string, Record<string, string>>,
): Promise<Record<string, Record<string, string>>> {
  const result: Record<string, Record<string, string>> = {};
  for (const bot of snapshot.bots) {
    const contents: Record<string, string> = { ...(initial?.[bot.name] ?? {}) };
    const lookups: Array<{ declared: string; lookup: { target: "charter" } | { target: "job"; job: string } }> = [];
    const charter = bot.prompts.charter.declared ?? `prompts/${bot.name}/SOUL.md`;
    lookups.push({ declared: charter, lookup: { target: "charter" } });
    for (const job of bot.prompts.jobs) {
      lookups.push({
        declared: job.prompt.declared ?? `prompts/${bot.name}/${job.name}.md`,
        lookup: { target: "job", job: job.name },
      });
    }
    for (const { declared, lookup } of lookups) {
      if (contents[declared] !== undefined) continue;
      let content: string | null = null;
      try {
        content = await adapter.readPrompt(bot.name, declared, lookup);
      } catch {
        content = null;
      }
      if (content !== null) contents[declared] = content;
    }
    result[bot.name] = contents;
  }
  return result;
}

export async function previewAdoptionFromAdapter(
  foldRootInput: string,
  adapter: Adapter,
  options: AdoptionPreviewOptions = {},
): Promise<AdoptionReport> {
  const snapshot = await adapter.inspect();
  const promptContents = await collectPromptContents(snapshot, adapter, options.promptContents);
  return previewAdoption(foldRootInput, snapshot, { ...options, promptContents });
}

export async function adoptFromAdapter(
  foldRootInput: string,
  adapter: Adapter,
  options: AdoptionOptions,
): Promise<AdoptionResult> {
  if (options.confirm !== true) {
    throw new PlanError(
      "Writing adopted state requires explicit confirmation: pass confirm: true (or preview first)",
    );
  }
  const snapshot = await adapter.inspect();
  const promptContents = await collectPromptContents(snapshot, adapter, options.promptContents);
  return adoptSnapshot(foldRootInput, snapshot, { ...options, promptContents });
}
