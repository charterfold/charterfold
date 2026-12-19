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
import type {
  Adapter,
  ApplyResult,
  DriftFinding,
  HistoryEntry,
  OwnerAction,
  PlanAction,
  RuntimeBot,
  RuntimeJob,
  RuntimeProvisioningSnapshot,
  RuntimeSnapshot,
  WatchSignals,
} from "./adapter.ts";
import { resolveAgentConfigForBot } from "./agent-config.ts";
import { sanitizeSignalsFile } from "./docker.ts";
import type { CommandRunner } from "./docker.ts";
import { mcpRuntimeConfigForBot } from "./mcp.ts";
import { driftFindings, hashPrompt, PlanError, planFold } from "./plan.ts";
import { resolveJobModelPolicies, resolveModelPolicies } from "./policy.ts";
import type { BotJobSpec, Fold, McpRuntimeConfig, ModelPolicy } from "./types.ts";
import { compareText } from "./util.ts";

export interface OrcaAdapterOptions {
  root: string;
  secretsDir?: string;
  runner?: CommandRunner;
  clock?: () => Date;
  actor?: string;
}

interface OrcaLocalState {
  version: 1;
  name: string;
  adapter: string;
  placement?: string;
  modelPolicy: ModelPolicy;
  mcp?: McpRuntimeConfig;
  sharedModel?: string;
}

interface ContainerEntry {
  name: string;
  bots: string[];
}

interface RuntimeInspectData {
  botName?: string;
  homeChat: boolean;
  avatar: boolean;
  modelCatalog?: string[];
  runs?: unknown[];
  automations: Record<string, unknown>[];
  agentConfigPath: string;
  promptRoot: string;
  charterPrompt: string;
  promptFiles: string[];
  sharedModel?: string;
  provisioning?: RuntimeProvisioningSnapshot;
}

interface AutomationRecord {
  id: string;
  name: string;
  ownerOverride: boolean;
  raw: Record<string, unknown>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseLabels(raw: unknown): Record<string, string> {
  if (isRecord(raw)) {
    const labels: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === "string") labels[key] = value;
    }
    return labels;
  }
  if (typeof raw !== "string") return {};
  const labels: Record<string, string> = {};
  for (const part of raw.split(",")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    labels[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return labels;
}

function botsFromLabels(labels: Record<string, string>): string[] {
  const names: string[] = [];
  for (const key of ["charterfold.bot", "charterfold.bots"]) {
    const value = labels[key];
    if (value === undefined) continue;
    for (const part of value.split(",")) {
      const name = part.trim();
      if (name.length > 0 && !names.includes(name)) names.push(name);
    }
  }
  return names.sort(compareText);
}

function atomicWrite(file: string, data: string, mode: number): void {
  const target = path.resolve(file);
  const dir = path.dirname(target);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, data, { mode });
  chmodSync(temp, mode);
  renameSync(temp, target);
}

/**
 * Orca runtime adapter. Read-only inspection and in-container runtime CLI
 * operations go through the injected command runner (`docker …` commands on
 * the control host). Tests use a fake runner; no live host is touched.
 */
export class OrcaAdapter implements Adapter {
  readonly id = "orca";
  private readonly root: string;
  private readonly runner: CommandRunner;
  private readonly clock: () => Date;
  private readonly actor: string;

  constructor(options: OrcaAdapterOptions) {
    this.root = path.resolve(options.root);
    if (options.runner === undefined) {
      throw new PlanError("OrcaAdapter requires an injected command runner");
    }
    this.runner = options.runner;
    this.clock = options.clock ?? (() => new Date());
    this.actor = options.actor ?? process.env.USER ?? "unknown";
  }

  async inspect(): Promise<RuntimeSnapshot> {
    const ps = await this.runner.run("docker", ["ps", "--format", "{{json .}}"]);
    if (ps.exitCode === 127 || /not found|ENOENT/i.test(ps.stderr)) {
      return { adapter: this.id, bots: [] };
    }
    if (ps.exitCode !== 0) {
      throw new PlanError(`Cannot list Orca containers: ${firstLine(ps.stderr || ps.stdout)}`);
    }
    const containers = this.parseContainers(ps.stdout);
    const bots: RuntimeBot[] = [];
    let modelCatalog: string[] | undefined;
    let sharedModel: string | undefined;
    for (const container of containers) {
      if (container.bots.length === 0) continue;
      const inspectResult = await this.runner.run("docker", ["inspect", container.name]);
      if (inspectResult.exitCode !== 0) continue;
      const inspectRaw = parseJson(inspectResult.stdout);
      const inspectData = Array.isArray(inspectRaw) ? inspectRaw[0] : inspectRaw;
      const inspectObj = isRecord(inspectData) ? inspectData : {};
      const config = isRecord(inspectObj.Config) ? inspectObj.Config : {};
      const state = isRecord(inspectObj.State) ? inspectObj.State : {};
      const labels = {
        ...parseLabels(inspectObj.Labels),
        ...parseLabels(config.Labels),
      };
      const labelBots = botsFromLabels(labels);
      const containerBots = labelBots.length > 0 ? labelBots : container.bots;
      const isolation = containerBots.length > 1 ? "multi-bot" : "ok";
      const runtime = await this.runRuntimeInspect(container.name);
      if (runtime.modelCatalog !== undefined) {
        const merged = new Set([...(modelCatalog ?? []), ...runtime.modelCatalog]);
        modelCatalog = [...merged].sort(compareText);
      }
      const promptHashes = new Map<string, string | null>();
      for (const file of runtime.promptFiles) {
        const cat = await this.runner.run("docker", [
          "exec",
          container.name,
          "cat",
          path.posix.join(runtime.promptRoot, file),
        ]);
        promptHashes.set(file, cat.exitCode === 0 ? hashPrompt(cat.stdout) : null);
      }
      const configCat = await this.runner.run("docker", [
        "exec",
        container.name,
        "cat",
        runtime.agentConfigPath,
      ]);
      const agentConfigSha = configCat.exitCode === 0 ? hashPrompt(configCat.stdout) : null;
      const jobs: RuntimeJob[] = runtime.automations.map((automation) => {
        const name = typeof automation.name === "string" ? automation.name : "";
        const promptPath = typeof automation.prompt === "string" ? automation.prompt : "";
        const job: RuntimeJob = {
          name,
          schedule: typeof automation.schedule === "string" ? automation.schedule : "",
          prompt: { declared: promptPath, sha256: promptHashes.get(promptPath) ?? null },
        };
        if (typeof automation.timezone === "string") job.timezone = automation.timezone;
        if (typeof automation.agent === "string") job.agent = automation.agent;
        if (typeof automation.model === "string") job.model = automation.model;
        if (typeof automation.effort === "string") job.effort = automation.effort;
        if (automation.runsIn === "new" || automation.runsIn === "existing") {
          job.runsIn = automation.runsIn;
        }
        if (isRecord(automation.precheck) && typeof automation.precheck.command === "string") {
          const precheck: NonNullable<RuntimeJob["precheck"]> = {
            command: automation.precheck.command,
          };
          if (
            Array.isArray(automation.precheck.args) &&
            automation.precheck.args.every((arg) => typeof arg === "string")
          ) {
            precheck.args = [...(automation.precheck.args as string[])];
          }
          if (typeof automation.precheck.timeoutSeconds === "number") {
            precheck.timeoutSeconds = automation.precheck.timeoutSeconds;
          }
          job.precheck = precheck;
        }
        if (typeof automation.enabled === "boolean") job.enabled = automation.enabled;
        if (typeof automation.id === "string") job.automationId = automation.id;
        if (automation.ownerOverride === true) job.ownerOverride = true;
        return job;
      });
      const charterSha = promptHashes.get(runtime.charterPrompt) ?? null;
      for (const botName of containerBots) {
        const local = this.readLocalState(botName);
        if (sharedModel === undefined) {
          sharedModel = runtime.sharedModel ?? local?.sharedModel;
        }
        const bot: RuntimeBot = {
          name: botName,
          adapter: this.id,
          modelPolicy: local?.modelPolicy ?? "shared",
          secrets: [],
          prompts: {
            charter: { declared: runtime.charterPrompt, sha256: charterSha },
            jobs,
          },
          container: {
            name: container.name,
            running: state.Running !== false,
            hostname: typeof config.Hostname === "string" ? config.Hostname : undefined,
            user: typeof config.User === "string" ? config.User : undefined,
            bots: containerBots,
            isolation,
            agentConfigPath: runtime.agentConfigPath,
            promptRoot: runtime.promptRoot,
          },
          owner: {
            avatar: runtime.avatar,
            homeChat: runtime.homeChat,
          },
        };
        if (local?.placement !== undefined) bot.placement = local.placement;
        if (local?.mcp !== undefined) bot.mcp = local.mcp;
        if (runtime.provisioning !== undefined) bot.provisioning = runtime.provisioning;
        if (runtime.botName !== undefined) bot.alias = runtime.botName;
        if (agentConfigSha !== null) {
          bot.agentConfig = { profile: "opencode", sha256: agentConfigSha };
        }
        bots.push(bot);
      }
    }
    bots.sort((a, b) => compareText(a.name, b.name));
    const snapshot: RuntimeSnapshot = { adapter: this.id, bots };
    if (modelCatalog !== undefined) snapshot.modelCatalog = modelCatalog;
    if (sharedModel !== undefined) snapshot.sharedModel = sharedModel;
    return snapshot;
  }

  plan(desired: Fold, snapshot: RuntimeSnapshot): PlanAction[] {
    const liveBots = new Map(snapshot.bots.map((bot) => [bot.name, bot]));
    const policies = new Map(resolveModelPolicies(desired).map((policy) => [policy.bot, policy]));
    const planSnapshot: RuntimeSnapshot = {
      adapter: snapshot.adapter,
      bots: snapshot.bots.map((bot) => ({ ...bot, prompts: { ...bot.prompts, jobs: [...bot.prompts.jobs] } })),
    };
    for (const bot of planSnapshot.bots) {
      const desiredBot = desired.bots.find((entry) => entry.name === bot.name);
      if (desiredBot === undefined) continue;
      const effectiveModel = policies.get(bot.name)?.model ?? null;
      bot.prompts.jobs = bot.prompts.jobs.map((liveJob) => {
        const desiredJob = desiredBot.spec.prompts.jobs.find((entry) => entry.name === liveJob.name);
        if (
          desiredJob !== undefined &&
          desiredJob.model === undefined &&
          (liveJob.model === effectiveModel || liveJob.model === undefined)
        ) {
          return { ...liveJob, model: undefined };
        }
        return liveJob;
      });
    }
    const base = planFold(desired, planSnapshot, {}).filter(
      (action) => action.kind !== "write-secret" && action.kind !== "remove-secret",
    );
    const desiredBots = new Map(
      desired.bots
        .filter((bot) => bot.spec.runtime.adapter === this.id)
        .map((bot) => [bot.name, bot]),
    );
    const actionsFor = (name: string): PlanAction[] => base.filter((action) => action.bot === name);
    const result: PlanAction[] = [];
    const botNames = [
      ...new Set([
        ...base.map((action) => action.bot),
        ...desiredBots.keys(),
        ...snapshot.bots
          .filter((bot) => desiredBots.has(bot.name) || bot.adapter === this.id)
          .map((bot) => bot.name),
      ]),
    ].sort(compareText);
    for (const botName of botNames) {
      const desiredBot = desiredBots.get(botName);
      if (desiredBot === undefined) {
        result.push(...actionsFor(botName));
        continue;
      }
      const liveBot = liveBots.get(botName);
      if (liveBot === undefined) {
        const create = actionsFor(botName).find((action) => action.kind === "create-bot");
        if (create !== undefined) result.push(create);
        result.push({
          kind: "owner-action",
          bot: botName,
          action: "create-bot",
          status: "pending",
          message: `Bot identity/container for "${botName}" must be created in the Orca UI`,
        });
        continue;
      }
      const actions = actionsFor(botName)
        .filter((action) => action.kind !== "no-op" && action.kind !== "create-bot")
        .map((action): PlanAction => {
          if (action.kind === "update-job" || action.kind === "remove-job") {
            const liveJob = liveBot.prompts.jobs.find((job) => job.name === action.job);
            if (liveJob?.automationId !== undefined) {
              return { ...action, automationId: liveJob.automationId };
            }
          }
          return action;
        });
      if (liveBot.container?.isolation === "multi-bot") {
        // Reported by verify; never silently split a shared container.
      }
      if (liveBot.owner !== undefined) {
        if (!liveBot.owner.avatar) {
          actions.push({
            kind: "owner-action",
            bot: botName,
            action: "set-avatar",
            status: "pending",
            message: `Avatar for "${botName}" is an owner-only action in the Orca UI`,
          });
        }
        if (!liveBot.owner.homeChat) {
          actions.push({
            kind: "owner-action",
            bot: botName,
            action: "init-home-chat",
            status: "pending",
            message: `Home chat initialization for "${botName}" is an owner-only action in the Orca UI`,
          });
        }
      }
      if (actions.length === 0) result.push({ kind: "no-op", bot: botName });
      else result.push(...actions);
    }
    return result;
  }

  async apply(desired: Fold, actions: PlanAction[]): Promise<ApplyResult> {
    if (!desired.ok) {
      throw new PlanError("Cannot apply an invalid fold; run 'charterfold validate' first");
    }
    const actionable = actions.filter((action) => action.kind !== "no-op");
    if (actionable.length === 0) return { applied: 0, backups: [], changedBots: [] };
    const snapshot = await this.inspect();
    this.validateModelCatalog(desired, snapshot);
    const policies = new Map(resolveModelPolicies(desired).map((policy) => [policy.bot, policy]));
    const liveBots = new Map(snapshot.bots.map((bot) => [bot.name, bot]));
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
    const ownerActions: OwnerAction[] = [];
    let applied = 0;

    for (const botName of [...byBot.keys()].sort(compareText)) {
      const botActions = byBot.get(botName) as PlanAction[];
      const liveBot = liveBots.get(botName);
      const desiredBot = desiredBots.get(botName);

      const ownerFromAction = (action: Extract<PlanAction, { kind: "owner-action" }>): void => {
        if (ownerActions.some((entry) => entry.bot === action.bot && entry.action === action.action)) {
          return;
        }
        ownerActions.push({
          bot: action.bot,
          action: action.action,
          status: "pending",
          message: action.message,
        });
      };

      if (liveBot === undefined || liveBot.container === undefined) {
        for (const action of botActions) {
          if (action.kind === "owner-action") ownerFromAction(action);
          else if (action.kind === "create-bot") {
            if (!ownerActions.some((entry) => entry.bot === botName && entry.action === "create-bot")) {
              ownerActions.push({
                bot: botName,
                action: "create-bot",
                status: "pending",
                message: `Bot identity/container for "${botName}" must be created in the Orca UI`,
              });
            }
          } else if (action.kind === "remove-bot") {
            throw new PlanError(
              `Removing Orca bot "${botName}" is an owner-only action in the Orca UI`,
            );
          }
        }
        continue;
      }
      if (desiredBot === undefined) {
        if (botActions.some((action) => action.kind === "remove-bot")) {
          throw new PlanError(`Removing Orca bot "${botName}" is an owner-only action in the Orca UI`);
        }
        continue;
      }
      const containerName = liveBot.container.name;
      const agentConfigPath =
        liveBot.container.agentConfigPath ?? "/home/node/.config/opencode/opencode.json";
      const promptRoot =
        liveBot.container.promptRoot ?? "/home/node/.charterfold/files";
      let state = this.readLocalState(botName);
      let stateChanged = false;
      let backupDirAbs: string | undefined;
      const backupRelDir = path.posix.join("backups", botName, stamp);
      let mutationSeen = false;
      const ensureBackupDir = (): string => {
        if (backupDirAbs === undefined) {
          let candidate = path.join(this.root, backupRelDir);
          let suffix = 2;
          while (existsSync(candidate)) {
            candidate = path.join(this.root, `${backupRelDir}-${suffix}`);
            suffix++;
          }
          mkdirSync(candidate, { recursive: true, mode: 0o700 });
          chmodSync(candidate, 0o700);
          backupDirAbs = candidate;
          backups.push(path.relative(this.root, candidate).split(path.sep).join("/"));
        }
        return backupDirAbs;
      };
      const backupRelative = async (remotePath: string, relative: string): Promise<string | null> => {
        const cat = await this.runner.run("docker", ["exec", containerName, "cat", remotePath]);
        if (cat.exitCode !== 0) return null;
        const dir = ensureBackupDir();
        const target = path.join(dir, relative);
        mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        chmodSync(path.dirname(target), 0o700);
        writeFileSync(target, cat.stdout, { mode: 0o600 });
        chmodSync(target, 0o600);
        return cat.stdout;
      };
      const writeContainerFile = async (
        remotePath: string,
        content: string,
        relative: string,
      ): Promise<void> => {
        if (path.posix.basename(remotePath) === "MEMORY.md") {
          throw new PlanError("Refusing to overwrite bot-owned MEMORY.md");
        }
        await backupRelative(remotePath, relative);
        const result = await this.runner.run(
          "docker",
          ["exec", "-i", containerName, "tee", remotePath],
          { stdin: content },
        );
        if (result.exitCode !== 0) {
          throw new PlanError(
            `Cannot write ${remotePath} in container "${containerName}": ${firstLine(result.stderr || result.stdout)}`,
          );
        }
      };
      const readAutomations = async (): Promise<AutomationRecord[]> => {
        const result = await this.runner.run("docker", [
          "exec",
          containerName,
          "orca",
          "automation",
          "list",
          "--json",
        ]);
        if (result.exitCode !== 0) {
          throw new PlanError(`Cannot list automations in "${containerName}": ${firstLine(result.stderr || result.stdout)}`);
        }
        const raw = parseJson(result.stdout);
        const list = Array.isArray(raw)
          ? raw
          : isRecord(raw) && Array.isArray(raw.automations)
            ? raw.automations
            : [];
        return list.map((entry, index) => {
          if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.name !== "string") {
            throw new PlanError(`Invalid automation entry at index ${index}`);
          }
          return { id: entry.id, name: entry.name, ownerOverride: entry.ownerOverride === true, raw: entry };
        });
      };
      const findAutomation = async (
        jobName: string,
        expectedId?: string,
      ): Promise<AutomationRecord | null> => {
        const list = await readAutomations();
        const matches = list.filter((entry) => entry.name === jobName);
        if (matches.length > 1) {
          throw new PlanError(`Ambiguous automations named "${jobName}" on bot "${botName}"`);
        }
        const live = matches[0];
        if (live === undefined) return null;
        if (live.ownerOverride) {
          throw new PlanError(
            `Automation "${jobName}" on bot "${botName}" is owner-overridden; refusing to edit`,
          );
        }
        if (expectedId !== undefined && live.id !== expectedId) {
          throw new PlanError(
            `Automation ID churn for "${jobName}" on bot "${botName}" (expected ${expectedId}, found ${live.id}); re-run plan`,
          );
        }
        return live;
      };
      const alias = liveBot.alias ?? desiredBot.spec.runtime.botName ?? botName;
      const jobPolicies = new Map(
        resolveJobModelPolicies(desired)
          .filter((policy) => policy.bot === botName)
          .map((policy) => [policy.job, policy]),
      );

      for (const action of botActions) {
        if (action.kind !== "owner-action" && action.kind !== "create-bot") mutationSeen = true;
        switch (action.kind) {
          case "owner-action":
            ownerFromAction(action);
            break;
          case "create-bot":
            if (!ownerActions.some((entry) => entry.bot === botName && entry.action === "create-bot")) {
              ownerActions.push({
                bot: botName,
                action: "create-bot",
                status: "pending",
                message: `Bot identity/container for "${botName}" must be created in the Orca UI`,
              });
            }
            break;
          case "update-bot": {
            const next: OrcaLocalState = {
              version: 1,
              name: botName,
              adapter: desiredBot.spec.runtime.adapter,
              modelPolicy: desiredBot.spec.modelPolicy,
            };
            if (desiredBot.spec.runtime.placement !== undefined) {
              next.placement = desiredBot.spec.runtime.placement;
            }
            if (state?.mcp !== undefined) next.mcp = state.mcp;
            state = next;
            stateChanged = true;
            applied++;
            break;
          }
          case "update-mcp": {
            const next: OrcaLocalState = state ?? {
              version: 1,
              name: botName,
              adapter: desiredBot.spec.runtime.adapter,
              modelPolicy: desiredBot.spec.modelPolicy,
            };
            next.mcp = mcpRuntimeConfigForBot(desired, botName);
            state = next;
            stateChanged = true;
            applied++;
            break;
          }
          case "write-charter": {
            const promptPath = desiredBot.prompts.charter.path;
            if (promptPath === null) throw new PlanError(`Charter prompt for "${botName}" is unresolved`);
            const content = readFileSync(promptPath, "utf8");
            if (hashPrompt(content) !== action.sha256) {
              throw new PlanError(`Stale plan for bot "${botName}" charter prompt; re-run plan`);
            }
            const remotePath = path.posix.join(
              promptRoot,
              desiredBot.prompts.charter.declared,
            );
            await writeContainerFile(remotePath, content, `files/${desiredBot.prompts.charter.declared}`);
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
            const remotePath = path.posix.join(promptRoot, job.prompt.declared);
            await writeContainerFile(remotePath, content, `files/${job.prompt.declared}`);
            applied++;
            break;
          }
          case "update-agent-config": {
            const resolved = resolveAgentConfigForBot(desired, botName);
            if (resolved.sha256 !== action.sha256 || resolved.profile !== action.profile) {
              throw new PlanError(`Stale plan for bot "${botName}" agent config; re-run plan`);
            }
            await writeContainerFile(agentConfigPath, resolved.content, "agent-config.json");
            applied++;
            break;
          }
          case "create-job": {
            const job = desiredBot.spec.prompts.jobs.find((entry) => entry.name === action.job);
            const prompt = desiredBot.prompts.jobs.find((entry) => entry.name === action.job);
            if (job === undefined) {
              throw new PlanError(`Job "${action.job}" is not declared on bot "${botName}"`);
            }
            const existing = await findAutomation(action.job);
            if (existing !== null) {
              throw new PlanError(
                `Automation "${action.job}" already exists on bot "${botName}"; re-run plan`,
              );
            }
            const effectiveModel =
              jobPolicies.get(action.job)?.model ??
              policies.get(botName)?.model ??
              "";
            const args = this.automationArgs(
              containerName,
              "create",
              alias,
              job,
              effectiveModel,
              prompt !== undefined ? path.posix.join(promptRoot, prompt.prompt.declared) : undefined,
            );
            await this.runOrca(containerName, args, `create automation "${action.job}"`);
            applied++;
            break;
          }
          case "update-job": {
            const job = desiredBot.spec.prompts.jobs.find((entry) => entry.name === action.job);
            const prompt = desiredBot.prompts.jobs.find((entry) => entry.name === action.job);
            if (job === undefined) {
              throw new PlanError(`Job "${action.job}" is not declared on bot "${botName}"`);
            }
            const live = await findAutomation(action.job, action.automationId);
            if (live === null) {
              throw new PlanError(
                `Automation "${action.job}" is missing on bot "${botName}"; re-run plan`,
              );
            }
            const effectiveModel =
              jobPolicies.get(action.job)?.model ?? policies.get(botName)?.model ?? "";
            const args = this.automationArgs(
              containerName,
              "update",
              alias,
              { ...job, name: job.name },
              effectiveModel,
              prompt !== undefined ? path.posix.join(promptRoot, prompt.prompt.declared) : undefined,
              live.id,
            );
            await this.runOrca(containerName, args, `update automation "${action.job}"`);
            applied++;
            break;
          }
          case "remove-job": {
            const live = await findAutomation(action.job, action.automationId);
            if (live === null) break;
            await this.runOrca(
              containerName,
              ["exec", containerName, "orca", "automation", "delete", "--json", "--id", live.id],
              `delete automation "${action.job}"`,
            );
            applied++;
            break;
          }
          case "write-secret":
          case "remove-secret":
            // Secret values stay deployment-managed; never touched by Orca adapter.
            break;
          case "update-container":
            break;
          case "remove-bot":
            throw new PlanError(`Removing Orca bot "${botName}" is an owner-only action in the Orca UI`);
          case "no-op":
            break;
        }
      }

      if (stateChanged && state !== undefined) {
        if (desired.sharedModelPolicy !== undefined) {
          state.sharedModel = desired.sharedModelPolicy.model;
        } else {
          delete state.sharedModel;
        }
        const stateFile = path.join(this.root, "bots", botName, "state.json");
        if (existsSync(stateFile) && mutationSeen) {
          const dir = ensureBackupDir();
          const target = path.join(dir, "state.json");
          mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
          writeFileSync(target, readFileSync(stateFile), { mode: 0o600 });
          chmodSync(target, 0o600);
        }
        atomicWrite(stateFile, `${JSON.stringify(state, null, 2)}\n`, 0o600);
      }
      if (mutationSeen) changedBots.add(botName);
    }

    const sortedChanged = [...changedBots].sort(compareText);
    if (applied > 0 || backups.length > 0) {
      this.appendHistory({
        timestamp,
        actor: this.actor,
        action: "apply",
        changedBots: sortedChanged,
        actions: actionable,
        backups,
      });
    }
    const result: ApplyResult = { applied, backups, changedBots: sortedChanged };
    if (ownerActions.length > 0) {
      result.ownerActions = ownerActions.sort((a, b) => compareText(a.bot, b.bot) || compareText(a.action, b.action));
    }
    return result;
  }

  async verify(desired: Fold): Promise<DriftFinding[]> {
    const snapshot = await this.inspect();
    const actions = this.plan(desired, snapshot);
    const findings = driftFindings(actions);
    const liveBots = new Map(snapshot.bots.map((bot) => [bot.name, bot]));
    for (const bot of desired.bots) {
      if (bot.spec.runtime.adapter !== this.id) continue;
      const live = liveBots.get(bot.name);
      if (live === undefined) continue;
      if (live.container?.isolation === "multi-bot") {
        findings.push({
          bot: bot.name,
          code: "drift.isolation",
          message: `Container "${live.container.name}" hosts multiple bots (${live.container.bots.join(", ")})`,
        });
      }
      if (live.container?.running === false) {
        findings.push({
          bot: bot.name,
          code: "drift.container-not-running",
          message: `Container "${live.container.name}" is not running`,
        });
      }
      if (
        bot.spec.runtime.botName !== undefined &&
        live.alias !== undefined &&
        live.alias !== bot.spec.runtime.botName
      ) {
        findings.push({
          bot: bot.name,
          code: "drift.bot-alias",
          message: `Runtime bot alias "${live.alias}" differs from declared runtime.botName "${bot.spec.runtime.botName}"`,
        });
      }
      const catalog = snapshot.modelCatalog;
      if (catalog !== undefined) {
        const policy = resolveModelPolicies(desired).find((entry) => entry.bot === bot.name);
        if (policy?.model != null && !catalog.includes(policy.model)) {
          findings.push({
            bot: bot.name,
            code: "drift.model-not-in-catalog",
            message: `Model "${policy.model}" is not in the container model catalog`,
          });
        }
        for (const jobPolicy of resolveJobModelPolicies(desired).filter(
          (entry) => entry.bot === bot.name,
        )) {
          if (jobPolicy.model != null && !catalog.includes(jobPolicy.model)) {
            findings.push({
              bot: bot.name,
              code: "drift.model-not-in-catalog",
              message: `Model "${jobPolicy.model}" for job "${jobPolicy.job}" is not in the container model catalog`,
            });
          }
        }
      }
      for (const liveJob of live.prompts.jobs) {
        if (!liveJob.ownerOverride) continue;
        if (bot.spec.prompts.jobs.some((job) => job.name === liveJob.name)) {
          findings.push({
            bot: bot.name,
            code: "drift.owner-overridden",
            message: `Automation "${liveJob.name}" is owner-overridden; Charterfold will not edit it`,
          });
        }
      }
    }
    return findings;
  }

  async readPrompt(bot: string, declared: string): Promise<string | null> {
    const container = await this.findContainerForBot(bot);
    if (container === null) return null;
    const runtime = await this.runRuntimeInspect(container);
    const result = await this.runner.run("docker", [
      "exec",
      container,
      "cat",
      path.posix.join(runtime.promptRoot, declared),
    ]);
    if (result.exitCode !== 0) return null;
    return result.stdout;
  }

  async signals(): Promise<WatchSignals> {
    return sanitizeSignalsFile(path.join(this.root, "signals.json"), this.id);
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

  private automationArgs(
    container: string,
    op: "create" | "update",
    alias: string,
    job: BotJobSpec,
    effectiveModel: string,
    promptFile: string | undefined,
    automationId?: string,
  ): string[] {
    const args = [
      "exec",
      container,
      "orca",
      "automation",
      op,
      "--json",
      ...(automationId !== undefined ? ["--id", automationId] : []),
      "--bot",
      alias,
      "--name",
      job.name,
      "--schedule",
      job.schedule,
      "--runs-in",
      job.runsIn ?? "new",
      "--model",
      effectiveModel,
    ];
    if (job.timezone !== undefined) args.push("--timezone", job.timezone);
    if (job.agent !== undefined) args.push("--agent", job.agent);
    if (job.effort !== undefined) args.push("--effort", job.effort);
    if (job.precheck !== undefined) {
      args.push("--precheck-command", job.precheck.command);
      for (const arg of job.precheck.args ?? []) args.push("--precheck-arg", arg);
      if (job.precheck.timeoutSeconds !== undefined) {
        args.push("--precheck-timeout", String(job.precheck.timeoutSeconds));
      }
    }
    args.push(job.enabled === false ? "--disabled" : "--enabled");
    if (promptFile !== undefined) args.push("--prompt-file", promptFile);
    return args;
  }

  private async runOrca(
    container: string,
    args: string[],
    description: string,
  ): Promise<void> {
    const result = await this.runner.run("docker", args);
    if (result.exitCode !== 0) {
      throw new PlanError(
        `Cannot ${description} in container "${container}": ${firstLine(result.stderr || result.stdout)}`,
      );
    }
  }

  private validateModelCatalog(desired: Fold, snapshot: RuntimeSnapshot): void {
    const catalog = snapshot.modelCatalog;
    if (catalog === undefined) return;
    for (const bot of desired.bots) {
      if (bot.spec.runtime.adapter !== this.id) continue;
      const policy = resolveModelPolicies(desired).find((entry) => entry.bot === bot.name);
      if (policy?.model != null && !catalog.includes(policy.model)) {
        throw new PlanError(
          `Model "${policy.model}" for bot "${bot.name}" is not in the container model catalog`,
        );
      }
      for (const jobPolicy of resolveJobModelPolicies(desired).filter(
        (entry) => entry.bot === bot.name,
      )) {
        if (jobPolicy.model != null && !catalog.includes(jobPolicy.model)) {
          throw new PlanError(
            `Model "${jobPolicy.model}" for bot "${bot.name}" job "${jobPolicy.job}" is not in the container model catalog`,
          );
        }
      }
    }
  }

  private parseContainers(stdout: string): ContainerEntry[] {
    const entries: ContainerEntry[] = [];
    for (const line of stdout.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      const parsed = parseJson(trimmed);
      if (!isRecord(parsed)) continue;
      const rawNames = typeof parsed.Names === "string" ? parsed.Names : "";
      const name = rawNames.split(",")[0]?.trim().replace(/^\//, "") ?? "";
      if (name.length === 0) continue;
      const labels = parseLabels(parsed.Labels);
      const bots = botsFromLabels(labels);
      entries.push({ name, bots });
    }
    return entries.sort((a, b) => compareText(a.name, b.name));
  }

  private async findContainerForBot(bot: string): Promise<string | null> {
    const ps = await this.runner.run("docker", ["ps", "--format", "{{json .}}"]);
    if (ps.exitCode !== 0) return null;
    for (const entry of this.parseContainers(ps.stdout)) {
      if (entry.bots.includes(bot)) return entry.name;
    }
    return null;
  }

  private async runRuntimeInspect(container: string): Promise<RuntimeInspectData> {
    const result = await this.runner.run("docker", [
      "exec",
      container,
      "orca",
      "runtime",
      "inspect",
      "--json",
    ]);
    if (result.exitCode !== 0) {
      throw new PlanError(
        `Cannot inspect Orca runtime in "${container}": ${firstLine(result.stderr || result.stdout)}`,
      );
    }
    const raw = parseJson(result.stdout);
    if (!isRecord(raw)) throw new PlanError(`Invalid Orca runtime inspect output for "${container}"`);
    const bot = isRecord(raw.bot) ? raw.bot : {};
    const automations = Array.isArray(raw.automations)
      ? raw.automations.filter(isRecord)
      : [];
    const promptFiles = new Set<string>();
    if (typeof raw.charterPrompt === "string") promptFiles.add(raw.charterPrompt);
    if (Array.isArray(raw.promptFiles)) {
      for (const file of raw.promptFiles) {
        if (typeof file === "string") promptFiles.add(file);
      }
    }
    for (const automation of automations) {
      if (typeof automation.prompt === "string") promptFiles.add(automation.prompt);
    }
    const modelCatalog = Array.isArray(raw.modelCatalog)
      ? raw.modelCatalog.filter((entry): entry is string => typeof entry === "string")
      : undefined;
    const data: RuntimeInspectData = {
      homeChat: bot.homeChat === true,
      avatar: bot.avatar === true,
      automations,
      agentConfigPath:
        typeof raw.agentConfigPath === "string"
          ? raw.agentConfigPath
          : "/home/node/.config/opencode/opencode.json",
      promptRoot:
        typeof raw.promptRoot === "string" ? raw.promptRoot : "/home/node/.charterfold/files",
      charterPrompt: typeof raw.charterPrompt === "string" ? raw.charterPrompt : "prompts/SOUL.md",
      promptFiles: [...promptFiles].sort(compareText),
    };
    if (typeof bot.name === "string") data.botName = bot.name;
    if (modelCatalog !== undefined) data.modelCatalog = modelCatalog;
    if (Array.isArray(raw.runs)) data.runs = raw.runs;
    if (typeof raw.sharedModel === "string") data.sharedModel = raw.sharedModel;
    if (isRecord(raw.provisioning)) {
      data.provisioning = raw.provisioning as unknown as RuntimeProvisioningSnapshot;
    }
    return data;
  }

  private readLocalState(botName: string): OrcaLocalState | undefined {
    const file = path.join(this.root, "bots", botName, "state.json");
    if (!existsSync(file)) return undefined;
    try {
      const raw = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (!isRecord(raw) || raw.version !== 1 || raw.name !== botName) return undefined;
      return raw as unknown as OrcaLocalState;
    } catch {
      return undefined;
    }
  }

  private appendHistory(entry: HistoryEntry): void {
    const file = path.join(this.root, "history.jsonl");
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new PlanError(`Invalid JSON from Orca runtime: ${errorMessage(error)}`);
  }
}

function firstLine(text: string): string {
  return (text.trim().split("\n")[0] ?? "").slice(0, 200);
}
