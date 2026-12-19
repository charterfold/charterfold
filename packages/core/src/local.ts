import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type {
  Adapter,
  ApplyResult,
  DriftFinding,
  HistoryEntry,
  PlanAction,
  RestoreResult,
  RuntimeBot,
  RuntimeJob,
  RuntimeSnapshot,
  WatchBotSignals,
  WatchKeyStatus,
  WatchRun,
  WatchSignals,
} from "./adapter.ts";
import { resolveAgentConfigForBot } from "./agent-config.ts";
import { writeFileInPlace } from "./inplace.ts";
import { mcpRuntimeConfigForBot } from "./mcp.ts";
import { driftFindings, hashPrompt, hashSecret, PlanError, planFold } from "./plan.ts";
import { secretScopeFor } from "./secrets.ts";
import type {
  BotJobSpec,
  Fold,
  JobPrecheckSpec,
  McpRuntimeConfig,
  ModelPolicy,
  RuntimeAgentConfig,
  RuntimeSecretBinding,
} from "./types.ts";
import { compareText, isOutside } from "./util.ts";

interface LocalJobState {
  name: string;
  schedule: string;
  prompt: string;
  timezone?: string;
  agent?: string;
  model?: string;
  effort?: string;
  runsIn?: "new" | "existing";
  precheck?: JobPrecheckSpec;
  enabled?: boolean;
}

function jobStateFromSpec(job: BotJobSpec, promptDeclared: string): LocalJobState {
  const state: LocalJobState = {
    name: job.name,
    schedule: job.schedule,
    prompt: promptDeclared,
    runsIn: job.runsIn ?? "new",
    enabled: job.enabled ?? true,
  };
  if (job.timezone !== undefined) state.timezone = job.timezone;
  if (job.agent !== undefined) state.agent = job.agent;
  if (job.model !== undefined) state.model = job.model;
  if (job.effort !== undefined) state.effort = job.effort;
  if (job.precheck !== undefined) {
    const precheck: JobPrecheckSpec = { command: job.precheck.command };
    if (job.precheck.args !== undefined) precheck.args = [...job.precheck.args];
    if (job.precheck.timeoutSeconds !== undefined) {
      precheck.timeoutSeconds = job.precheck.timeoutSeconds;
    }
    state.precheck = precheck;
  }
  return state;
}

interface LocalBotState {
  version: 1;
  name: string;
  adapter: string;
  placement?: string;
  modelPolicy: ModelPolicy;
  charter: string;
  jobs: LocalJobState[];
  mcp?: McpRuntimeConfig;
  agentConfig?: RuntimeAgentConfig;
  sharedModel?: string;
}

const AGENT_CONFIG_FILENAME = "agent-config.json";

export interface LocalAdapterOptions {
  root: string;
  secretsDir?: string;
  clock?: () => Date;
  actor?: string;
}

export interface SecretStatusRow {
  bot: string;
  name: string;
  scope: "bot" | "shared" | "orphan";
  sourceStatus: "present" | "missing" | "unconfigured" | "undeclared";
  sourceSha256: string | null;
  runtimeStatus: "present" | "missing";
  runtimeSha256: string | null;
  status: "in-sync" | "rotate" | "missing-source" | "missing-runtime" | "unconfigured" | "orphan";
  binding?: RuntimeSecretBinding;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function storedFile(botDir: string, declared: string): string {
  const filesRoot = path.join(botDir, "files");
  const target = path.resolve(filesRoot, declared);
  if (isOutside(filesRoot, target)) {
    throw new Error(`Stored prompt path escapes bot files: ${declared}`);
  }
  return target;
}

function storedPromptSha(botDir: string, declared: string): string | null {
  const target = storedFile(botDir, declared);
  if (!existsSync(target) || !statSync(target).isFile()) return null;
  return hashPrompt(readFileSync(target, "utf8"));
}

function secretFile(botDir: string, secret: string): string {
  const secretsRoot = path.join(botDir, "secrets");
  const target = path.resolve(secretsRoot, secret);
  if (isOutside(secretsRoot, target)) {
    throw new Error(`Secret path escapes bot secrets directory: ${secret}`);
  }
  return target;
}

function readState(botDir: string, expectedName: string): LocalBotState {
  const stateFile = path.join(botDir, "state.json");
  if (!existsSync(stateFile)) {
    throw new Error(`Invalid local runtime state for bot "${expectedName}": missing state.json`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(stateFile, "utf8"));
  } catch (error) {
    throw new Error(`Invalid local runtime state for bot "${expectedName}": ${errorMessage(error)}`);
  }
  if (
    typeof raw !== "object" ||
    raw === null ||
    Array.isArray(raw) ||
    (raw as LocalBotState).version !== 1 ||
    (raw as LocalBotState).name !== expectedName ||
    typeof (raw as LocalBotState).adapter !== "string" ||
    typeof (raw as LocalBotState).charter !== "string" ||
    !Array.isArray((raw as LocalBotState).jobs)
  ) {
    throw new Error(`Invalid local runtime state for bot "${expectedName}"`);
  }
  return raw as LocalBotState;
}

function atomicWrite(file: string, data: string | Buffer, mode: number): void {
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, data, { mode });
  chmodSync(temp, mode);
  renameSync(temp, file);
}

function writeStoredPrompt(botDir: string, declared: string, content: string): void {
  const target = storedFile(botDir, declared);
  const directory = path.dirname(target);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  atomicWrite(target, content, 0o600);
}

export class LocalAdapter implements Adapter {
  readonly id = "local";
  private readonly root: string;
  private readonly secretsDir: string | undefined;
  private readonly clock: () => Date;
  private readonly actor: string;

  constructor(options: LocalAdapterOptions) {
    this.root = path.resolve(options.root);
    this.secretsDir = options.secretsDir ? path.resolve(options.secretsDir) : undefined;
    this.clock = options.clock ?? (() => new Date());
    this.actor = options.actor ?? process.env.USER ?? "unknown";
  }

  async inspect(): Promise<RuntimeSnapshot> {
    const botsDir = path.join(this.root, "bots");
    if (!existsSync(botsDir)) {
      return { adapter: this.id, bots: [] };
    }

    const names = readdirSync(botsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort(compareText);

    const bots: RuntimeBot[] = [];
    let sharedModel: string | undefined;
    let sharedModelConflict = false;
    for (const name of names) {
      const botDir = path.join(botsDir, name);
      const state = readState(botDir, name);
      const jobs: RuntimeJob[] = [...state.jobs]
        .sort((a, b) => compareText(a.name, b.name))
        .map((job) => {
          const runtimeJob: RuntimeJob = {
            name: job.name,
            schedule: job.schedule,
            prompt: { declared: job.prompt, sha256: storedPromptSha(botDir, job.prompt) },
          };
          if (job.timezone !== undefined) runtimeJob.timezone = job.timezone;
          if (job.agent !== undefined) runtimeJob.agent = job.agent;
          if (job.model !== undefined) runtimeJob.model = job.model;
          if (job.effort !== undefined) runtimeJob.effort = job.effort;
          if (job.runsIn !== undefined) runtimeJob.runsIn = job.runsIn;
          if (job.precheck !== undefined) runtimeJob.precheck = job.precheck;
          if (job.enabled !== undefined) runtimeJob.enabled = job.enabled;
          return runtimeJob;
        });
      const secretsDirectory = path.join(botDir, "secrets");
      const secrets = existsSync(secretsDirectory)
        ? readdirSync(secretsDirectory, { withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => ({
              name: entry.name,
              sha256: hashSecret(readFileSync(path.join(secretsDirectory, entry.name))),
            }))
            .sort((a, b) => compareText(a.name, b.name))
        : [];
      const bot: RuntimeBot = {
        name,
        adapter: state.adapter,
        modelPolicy: state.modelPolicy,
        secrets,
        prompts: {
          charter: { declared: state.charter, sha256: storedPromptSha(botDir, state.charter) },
          jobs,
        },
      };
      if (state.sharedModel !== undefined) {
        if (sharedModel === undefined) sharedModel = state.sharedModel;
        else if (sharedModel !== state.sharedModel) sharedModelConflict = true;
      }
      if (state.placement !== undefined) bot.placement = state.placement;
      if (state.mcp !== undefined) bot.mcp = state.mcp;
      if (state.agentConfig !== undefined) {
        const configFile = path.join(botDir, AGENT_CONFIG_FILENAME);
        const sha256 =
          existsSync(configFile) && statSync(configFile).isFile()
            ? hashPrompt(readFileSync(configFile, "utf8"))
            : null;
        bot.agentConfig = { profile: state.agentConfig.profile, sha256 };
      }
      bots.push(bot);
    }

    const snapshot: RuntimeSnapshot = { adapter: this.id, bots };
    if (sharedModel !== undefined && !sharedModelConflict) snapshot.sharedModel = sharedModel;
    return snapshot;
  }

  plan(desired: Fold, snapshot: RuntimeSnapshot): PlanAction[] {
    return planFold(desired, snapshot, { secretFingerprints: this.secretFingerprints(desired) });
  }

  async apply(desired: Fold, actions: PlanAction[]): Promise<ApplyResult> {
    if (!desired.ok) {
      throw new PlanError("Cannot apply an invalid fold; run 'charterfold validate' first");
    }

    const actionable = actions.filter((action) => action.kind !== "no-op");
    if (actionable.length === 0) {
      return { applied: 0, backups: [], changedBots: [] };
    }

    const desiredBots = new Map(desired.bots.map((bot) => [bot.name, bot]));
    const byBot = new Map<string, PlanAction[]>();
    for (const action of actionable) {
      const list = byBot.get(action.bot) ?? [];
      list.push(action);
      byBot.set(action.bot, list);
    }

    const timestamp = this.clock().toISOString();
    const stamp = timestamp.replace(/[:.]/g, "-");
    const backups: string[] = [];
    const changedBots = new Set<string>();
    let applied = 0;

    for (const botName of [...byBot.keys()].sort(compareText)) {
      const botActions = byBot.get(botName) as PlanAction[];
      const botDir = path.join(this.root, "bots", botName);
      const existed = existsSync(botDir);
      let backupDirAbs: string | undefined;

      if (existed) {
        const backup = this.backupBot(botName, stamp);
        if (backup !== null) {
          backups.push(backup);
          backupDirAbs = path.join(this.root, backup);
        }
      }

      if (botActions.some((action) => action.kind === "remove-bot")) {
        if (existsSync(botDir)) {
          rmSync(botDir, { recursive: true, force: true });
        }
        applied += botActions.length;
        changedBots.add(botName);
        continue;
      }

      const desiredBot = desiredBots.get(botName);
      if (desiredBot === undefined) {
        throw new PlanError(`Bot "${botName}" is not declared in the fold`);
      }

      mkdirSync(botDir, { recursive: true, mode: 0o700 });
      chmodSync(botDir, 0o700);

      let state: LocalBotState;
      if (existed) {
        state = readState(botDir, botName);
      } else {
        state = {
          version: 1,
          name: botName,
          adapter: desiredBot.spec.runtime.adapter,
          modelPolicy: desiredBot.spec.modelPolicy,
          charter: desiredBot.prompts.charter.declared,
          jobs: [],
        };
        if (desiredBot.spec.runtime.placement !== undefined) {
          state.placement = desiredBot.spec.runtime.placement;
        }
      }

      for (const action of botActions) {
        switch (action.kind) {
          case "create-bot":
            state.name = botName;
            state.adapter = desiredBot.spec.runtime.adapter;
            state.modelPolicy = desiredBot.spec.modelPolicy;
            if (desiredBot.spec.runtime.placement === undefined) delete state.placement;
            else state.placement = desiredBot.spec.runtime.placement;
            applied++;
            break;
          case "update-bot":
            state.adapter = desiredBot.spec.runtime.adapter;
            state.modelPolicy = desiredBot.spec.modelPolicy;
            if (desiredBot.spec.runtime.placement === undefined) delete state.placement;
            else state.placement = desiredBot.spec.runtime.placement;
            state.charter = desiredBot.prompts.charter.declared;
            applied++;
            break;
          case "write-charter": {
            const promptPath = desiredBot.prompts.charter.path;
            if (promptPath === null) throw new PlanError(`Charter prompt for "${botName}" is unresolved`);
            const content = readFileSync(promptPath, "utf8");
            if (hashPrompt(content) !== action.sha256) {
              throw new PlanError(`Stale plan for bot "${botName}" charter prompt; re-run plan`);
            }
            writeStoredPrompt(botDir, desiredBot.prompts.charter.declared, content);
            state.charter = desiredBot.prompts.charter.declared;
            applied++;
            break;
          }
          case "write-job-prompt": {
            const job = desiredBot.prompts.jobs.find((candidate) => candidate.name === action.job);
            if (job === undefined || job.prompt.path === null) {
              throw new PlanError(`Job "${action.job}" prompt for "${botName}" is unresolved`);
            }
            const content = readFileSync(job.prompt.path, "utf8");
            if (hashPrompt(content) !== action.sha256) {
              throw new PlanError(
                `Stale plan for bot "${botName}" job "${action.job}" prompt; re-run plan`,
              );
            }
            writeStoredPrompt(botDir, job.prompt.declared, content);
            applied++;
            break;
          }
          case "create-job": {
            const job = desiredBot.prompts.jobs.find((candidate) => candidate.name === action.job);
            const specJob = desiredBot.spec.prompts.jobs.find(
              (candidate) => candidate.name === action.job,
            );
            if (job === undefined || specJob === undefined) {
              throw new PlanError(`Job "${action.job}" is not declared on bot "${botName}"`);
            }
            state.jobs = state.jobs.filter((existing) => existing.name !== action.job);
            state.jobs.push(jobStateFromSpec(specJob, job.prompt.declared));
            applied++;
            break;
          }
          case "update-job": {
            const target = state.jobs.find((existing) => existing.name === action.job);
            const job = desiredBot.prompts.jobs.find((candidate) => candidate.name === action.job);
            const specJob = desiredBot.spec.prompts.jobs.find(
              (candidate) => candidate.name === action.job,
            );
            if (target === undefined) {
              throw new PlanError(`Job "${action.job}" is missing from runtime state for "${botName}"`);
            }
            if (job === undefined || specJob === undefined) {
              throw new PlanError(`Job "${action.job}" is not declared on bot "${botName}"`);
            }
            state.jobs = state.jobs.map((existing) =>
              existing.name === action.job
                ? jobStateFromSpec(specJob, job.prompt.declared)
                : existing,
            );
            applied++;
            break;
          }
          case "remove-job":
            state.jobs = state.jobs.filter((existing) => existing.name !== action.job);
            applied++;
            break;
          case "write-secret": {
            if (this.secretsDir === undefined) {
              throw new PlanError("LocalAdapter requires secretsDir to apply secrets");
            }
            const source = this.secretSourcePath(desired, botName, action.secret);
            if (!existsSync(source) || !statSync(source).isFile()) {
              throw new PlanError(
                `Secret source is missing for "${action.secret}" on bot "${botName}"`,
              );
            }
            const content = readFileSync(source);
            const target = secretFile(botDir, action.secret);
            const secretsRoot = path.dirname(target);
            mkdirSync(secretsRoot, { recursive: true, mode: 0o700 });
            chmodSync(secretsRoot, 0o700);
            atomicWrite(target, content, 0o600);
            applied++;
            break;
          }
          case "remove-secret": {
            const target = secretFile(botDir, action.secret);
            if (existsSync(target)) unlinkSync(target);
            applied++;
            break;
          }
          case "update-mcp":
            state.mcp = mcpRuntimeConfigForBot(desired, botName);
            applied++;
            break;
          case "update-agent-config": {
            const resolved = resolveAgentConfigForBot(desired, botName);
            if (
              resolved.sha256 !== action.sha256 ||
              resolved.profile !== action.profile
            ) {
              throw new PlanError(
                `Stale plan for bot "${botName}" agent config; re-run plan`,
              );
            }
            const target = path.join(botDir, AGENT_CONFIG_FILENAME);
            if (existsSync(target)) {
              if (backupDirAbs === undefined) {
                throw new PlanError(
                  `Cannot back up existing agent config for bot "${botName}"`,
                );
              }
              writeFileInPlace(target, resolved.content, {
                backupPath: path.join(backupDirAbs, AGENT_CONFIG_FILENAME),
              });
            } else {
              writeFileSync(target, resolved.content, { mode: 0o600 });
              chmodSync(target, 0o600);
            }
            state.agentConfig = { profile: resolved.profile, sha256: resolved.sha256 };
            applied++;
            break;
          }
          case "remove-bot":
          case "no-op":
            break;
        }
      }

      if (desired.sharedModelPolicy !== undefined) {
        state.sharedModel = desired.sharedModelPolicy.model;
      } else {
        delete state.sharedModel;
      }
      atomicWrite(path.join(botDir, "state.json"), `${JSON.stringify(state, null, 2)}\n`, 0o600);
      changedBots.add(botName);
    }

    const sortedChanged = [...changedBots].sort(compareText);
    this.appendHistory({
      timestamp,
      actor: this.actor,
      action: "apply",
      changedBots: sortedChanged,
      actions: actionable,
      backups,
    });
    return { applied, backups, changedBots: sortedChanged };
  }

  async verify(desired: Fold): Promise<DriftFinding[]> {
    const snapshot = await this.inspect();
    return driftFindings(this.plan(desired, snapshot));
  }

  async secretStatus(fold: Fold): Promise<SecretStatusRow[]> {
    const snapshot = await this.inspect();
    const liveBots = new Map(snapshot.bots.map((bot) => [bot.name, bot]));
    const rows: SecretStatusRow[] = [];
    const desiredByBot = new Map<string, Set<string>>();
    const sortedBots = [...fold.bots].sort((a, b) => compareText(a.name, b.name));
    for (const bot of sortedBots) {
      const names = [...(bot.spec.runtime.secrets ?? [])].sort(compareText);
      desiredByBot.set(bot.name, new Set(names));
      const liveBot = liveBots.get(bot.name);
      for (const name of names) {
        const scope = secretScopeFor(fold, bot.name, name);
        let sourceStatus: SecretStatusRow["sourceStatus"] = "unconfigured";
        let sourceSha256: string | null = null;
        if (this.secretsDir !== undefined) {
          const source = this.secretSourcePath(fold, bot.name, name);
          if (existsSync(source) && statSync(source).isFile()) {
            sourceStatus = "present";
            sourceSha256 = hashSecret(readFileSync(source));
          } else {
            sourceStatus = "missing";
          }
        }
        const liveSecret = liveBot?.secrets.find((entry) => entry.name === name);
        const runtimeStatus: SecretStatusRow["runtimeStatus"] =
          liveSecret !== undefined ? "present" : "missing";
        const runtimeSha256 = liveSecret?.sha256 ?? null;
        let status: SecretStatusRow["status"];
        if (sourceStatus === "missing") status = "missing-source";
        else if (sourceStatus === "unconfigured") status = "unconfigured";
        else if (runtimeStatus === "missing") status = "missing-runtime";
        else if (sourceSha256 === runtimeSha256) status = "in-sync";
        else status = "rotate";
        const row: SecretStatusRow = {
          bot: bot.name,
          name,
          scope,
          sourceStatus,
          sourceSha256,
          runtimeStatus,
          runtimeSha256,
          status,
        };
        const binding = bot.spec.runtime.secretBindings?.find((entry) => entry.secret === name);
        if (binding !== undefined) row.binding = { ...binding };
        rows.push(row);
      }
    }
    const sortedLive = [...snapshot.bots].sort((a, b) => compareText(a.name, b.name));
    for (const liveBot of sortedLive) {
      const desired = desiredByBot.get(liveBot.name) ?? new Set<string>();
      for (const secret of [...liveBot.secrets].sort((a, b) => compareText(a.name, b.name))) {
        if (desired.has(secret.name)) continue;
        rows.push({
          bot: liveBot.name,
          name: secret.name,
          scope: "orphan",
          sourceStatus: "undeclared",
          sourceSha256: null,
          runtimeStatus: "present",
          runtimeSha256: secret.sha256,
          status: "orphan",
        });
      }
    }
    rows.sort(
      (a, b) => compareText(a.bot, b.bot) || compareText(a.name, b.name),
    );
    return rows;
  }

  async readPrompt(bot: string, declared: string): Promise<string | null> {
    const botDir = path.join(this.root, "bots", bot);
    if (!existsSync(botDir)) return null;
    const target = storedFile(botDir, declared);
    if (!existsSync(target) || !statSync(target).isFile()) return null;
    return readFileSync(target, "utf8");
  }

  async signals(): Promise<WatchSignals> {
    const file = path.join(this.root, "watch.json");
    if (!existsSync(file)) return { adapter: this.id, bots: [] };
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      throw new Error("Invalid watch signals file: watch.json is not valid JSON");
    }
    if (!isRecord(raw) || !Array.isArray(raw.bots)) {
      throw new Error("Invalid watch signals file: expected a bots array");
    }
    const bots: WatchBotSignals[] = raw.bots.map((entry, index) => {
      if (!isRecord(entry) || typeof entry.name !== "string" || typeof entry.alive !== "boolean") {
        throw new Error(`Invalid watch signals entry at bots[${index}]`);
      }
      const signal: WatchBotSignals = { name: entry.name, alive: entry.alive };
      if (entry.lastHeartbeatAt === null || typeof entry.lastHeartbeatAt === "string") {
        signal.lastHeartbeatAt = entry.lastHeartbeatAt;
      }
      if (entry.model === null || typeof entry.model === "string") {
        signal.model = entry.model;
      }
      if (entry.keys !== undefined) {
        if (
          !Array.isArray(entry.keys) ||
          !entry.keys.every(
            (key) =>
              isRecord(key) &&
              typeof key.name === "string" &&
              typeof key.present === "boolean",
          )
        ) {
          throw new Error(`Invalid watch signals keys at bots[${index}]`);
        }
        signal.keys = entry.keys.map((key) => ({
          name: (key as WatchKeyStatus).name,
          present: (key as WatchKeyStatus).present,
        }));
      }
      if (entry.runs !== undefined) {
        if (!Array.isArray(entry.runs)) {
          throw new Error(`Invalid watch signals runs at bots[${index}]`);
        }
        signal.runs = entry.runs.map((run, runIndex) => {
          if (
            !isRecord(run) ||
            typeof run.id !== "string" ||
            typeof run.startedAt !== "string" ||
            (run.status !== "success" && run.status !== "failed" && run.status !== "running")
          ) {
            throw new Error(`Invalid watch signals run at bots[${index}].runs[${runIndex}]`);
          }
          const parsed: WatchRun = {
            id: run.id,
            startedAt: run.startedAt,
            status: run.status,
          };
          if (typeof run.job === "string") parsed.job = run.job;
          if (run.finishedAt === null || typeof run.finishedAt === "string") {
            parsed.finishedAt = run.finishedAt;
          }
          return parsed;
        });
      }
      return signal;
    });
    bots.sort((a, b) => compareText(a.name, b.name));
    return { adapter: this.id, bots };
  }

  listHistory(): HistoryEntry[] {
    const file = path.join(this.root, "history.jsonl");
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line, index) => {
        try {
          return JSON.parse(line) as HistoryEntry;
        } catch {
          throw new Error(`Invalid history entry at line ${index + 1}`);
        }
      });
  }

  async restoreBackup(bot: string, backupRelative?: string): Promise<RestoreResult> {
    const botBackupsRoot = path.join(this.root, "backups", bot);
    if (!existsSync(botBackupsRoot)) {
      throw new PlanError(`No backups found for bot "${bot}"`);
    }

    let backupRel: string;
    if (backupRelative !== undefined) {
      const candidate = path.resolve(this.root, backupRelative);
      const relative = path.relative(botBackupsRoot, candidate);
      if (isOutside(botBackupsRoot, candidate) || relative === "") {
        throw new PlanError(`Backup path is outside backups for bot "${bot}"`);
      }
      if (!existsSync(candidate) || !statSync(candidate).isDirectory()) {
        throw new PlanError(`Backup not found: ${backupRelative}`);
      }
      backupRel = path.relative(this.root, candidate).split(path.sep).join("/");
    } else {
      const directories = readdirSync(botBackupsRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort(compareText);
      if (directories.length === 0) {
        throw new PlanError(`No backups found for bot "${bot}"`);
      }
      backupRel = path.posix.join("backups", bot, directories[directories.length - 1]);
    }

    const backupDir = path.join(this.root, backupRel);
    const backupState = path.join(backupDir, "state.json");
    if (!existsSync(backupState)) {
      throw new PlanError(`Backup is missing state.json: ${backupRel}`);
    }

    const botDir = path.join(this.root, "bots", bot);
    mkdirSync(botDir, { recursive: true, mode: 0o700 });
    chmodSync(botDir, 0o700);
    atomicWrite(path.join(botDir, "state.json"), readFileSync(backupState, "utf8"), 0o600);
    const liveFiles = path.join(botDir, "files");
    rmSync(liveFiles, { recursive: true, force: true });
    const backupFiles = path.join(backupDir, "files");
    if (existsSync(backupFiles)) {
      cpSync(backupFiles, liveFiles, { recursive: true });
    }
    const liveAgentConfig = path.join(botDir, AGENT_CONFIG_FILENAME);
    const backupAgentConfig = path.join(backupDir, AGENT_CONFIG_FILENAME);
    if (existsSync(backupAgentConfig)) {
      cpSync(backupAgentConfig, liveAgentConfig);
      chmodSync(liveAgentConfig, 0o600);
    } else if (existsSync(liveAgentConfig)) {
      unlinkSync(liveAgentConfig);
    }

    const timestamp = this.clock().toISOString();
    this.appendHistory({
      timestamp,
      actor: this.actor,
      action: "restore",
      changedBots: [bot],
      actions: [],
      backups: [backupRel],
      bot,
      backup: backupRel,
    });
    return { bot, backup: backupRel, actor: this.actor, timestamp };
  }

  private secretSourcePath(fold: Fold, botName: string, secretName: string): string {
    if (this.secretsDir === undefined) {
      throw new PlanError("LocalAdapter requires secretsDir to resolve secret sources");
    }
    const scope = secretScopeFor(fold, botName, secretName);
    const candidate =
      scope === "shared"
        ? path.join(this.secretsDir, "shared", secretName)
        : path.join(this.secretsDir, "bots", botName, secretName);
    if (isOutside(this.secretsDir, candidate)) {
      throw new PlanError(`Secret source path escapes secrets directory: "${secretName}"`);
    }
    return candidate;
  }

  private secretFingerprints(fold: Fold): Record<string, Record<string, string>> | undefined {
    if (this.secretsDir === undefined) return undefined;
    const fingerprints: Record<string, Record<string, string>> = {};
    for (const bot of fold.bots) {
      const names = bot.spec.runtime.secrets ?? [];
      if (names.length === 0) continue;
      const botFingerprints: Record<string, string> = {};
      for (const name of names) {
        const source = this.secretSourcePath(fold, bot.name, name);
        if (!existsSync(source) || !statSync(source).isFile()) {
          throw new PlanError(`Secret source is missing for "${name}" on bot "${bot.name}"`);
        }
        botFingerprints[name] = hashSecret(readFileSync(source));
      }
      fingerprints[bot.name] = botFingerprints;
    }
    return fingerprints;
  }

  private appendHistory(entry: HistoryEntry): void {
    const file = path.join(this.root, "history.jsonl");
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
  }

  private backupBot(botName: string, stamp: string): string | null {
    const botDir = path.join(this.root, "bots", botName);
    if (!existsSync(botDir)) return null;

    let backupDir = path.join(this.root, "backups", botName, stamp);
    let suffix = 2;
    while (existsSync(backupDir)) {
      backupDir = path.join(this.root, "backups", botName, `${stamp}-${suffix}`);
      suffix++;
    }
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    chmodSync(backupDir, 0o700);

    const stateFile = path.join(botDir, "state.json");
    if (existsSync(stateFile)) {
      cpSync(stateFile, path.join(backupDir, "state.json"));
    }
    const filesDir = path.join(botDir, "files");
    if (existsSync(filesDir)) {
      cpSync(filesDir, path.join(backupDir, "files"), { recursive: true });
    }
    const agentConfigFile = path.join(botDir, AGENT_CONFIG_FILENAME);
    if (existsSync(agentConfigFile) && statSync(agentConfigFile).isFile()) {
      cpSync(agentConfigFile, path.join(backupDir, AGENT_CONFIG_FILENAME));
    }

    return path.relative(this.root, backupDir).split(path.sep).join("/");
  }
}
