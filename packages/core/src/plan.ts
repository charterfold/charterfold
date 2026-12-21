import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolveAgentConfigForBot } from "./agent-config.ts";
import type { DriftFinding, PlanAction, RuntimeJob, RuntimeSnapshot } from "./adapter.ts";
import {
  mcpConfigsEqual,
  resolveMcpConfig,
  toMcpRuntimeConfig,
} from "./mcp.ts";
import { resolveJobModelPolicies } from "./policy.ts";
import type { EffectiveJobModelPolicy } from "./policy.ts";
import type { BotJobSpec, Fold, JobPrecheckSpec, ModelPolicy } from "./types.ts";
import { compareText } from "./util.ts";

export class PlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlanError";
  }
}

export function hashPrompt(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function hashSecret(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

export interface PlanOptions {
  secretFingerprints?: Record<string, Record<string, string>>;
}

function policyEqual(a: ModelPolicy, b: ModelPolicy): boolean {
  if (typeof a === "string" || typeof b === "string") return a === b;
  return a.model === b.model;
}

interface DesiredJob {
  name: string;
  schedule: string;
  promptPath: string | null;
  specJob: BotJobSpec;
}

const JOB_CHANGE_FIELDS = [
  "timezone",
  "agent",
  "model",
  "effort",
  "runsIn",
  "precheck",
  "enabled",
] as const;

interface NormalizedJobConfig {
  timezone: string | undefined;
  agent: string | undefined;
  model: string | undefined;
  effort: string | undefined;
  runsIn: "new" | "existing";
  precheck: { command: string; args: string[]; timeoutSeconds?: number } | undefined;
  enabled: boolean;
}

function normalizePrecheck(
  precheck: JobPrecheckSpec | undefined,
): NormalizedJobConfig["precheck"] {
  if (precheck === undefined) return undefined;
  const normalized: { command: string; args: string[]; timeoutSeconds?: number } = {
    command: precheck.command,
    args: [...(precheck.args ?? [])],
  };
  if (precheck.timeoutSeconds !== undefined) normalized.timeoutSeconds = precheck.timeoutSeconds;
  return normalized;
}

function normalizedJobConfig(
  job: Pick<
    RuntimeJob,
    "timezone" | "agent" | "model" | "effort" | "runsIn" | "precheck" | "enabled"
  >,
): NormalizedJobConfig {
  return {
    timezone: job.timezone,
    agent: job.agent,
    model: job.model,
    effort: job.effort,
    runsIn: job.runsIn ?? "new",
    precheck: normalizePrecheck(job.precheck),
    enabled: job.enabled ?? true,
  };
}

function jobConfigChanges(
  desired: BotJobSpec,
  live: RuntimeJob,
  policy?: EffectiveJobModelPolicy,
): string[] {
  const changes: string[] = [];
  const desiredEffective: BotJobSpec = { ...desired };
  if (desiredEffective.model === undefined && policy?.model != null) {
    desiredEffective.model = policy.model;
  }
  if (desiredEffective.effort === undefined && policy?.effort != null) {
    desiredEffective.effort = policy.effort;
  }
  const liveEffective: RuntimeJob = { ...live };
  if (desired.model === undefined && liveEffective.model === undefined && policy?.model != null) {
    liveEffective.model = policy.model;
  }
  if (desired.effort === undefined && liveEffective.effort === undefined && policy?.effort != null) {
    liveEffective.effort = policy.effort;
  }
  const desiredConfig = normalizedJobConfig(desiredEffective);
  const liveConfig = normalizedJobConfig(liveEffective);
  for (const field of JOB_CHANGE_FIELDS) {
    if (JSON.stringify(desiredConfig[field]) !== JSON.stringify(liveConfig[field])) {
      changes.push(field);
    }
  }
  return changes;
}

function desiredJobs(bot: Fold["bots"][number]): DesiredJob[] {
  return bot.spec.prompts.jobs
    .map((job, index) => ({
      name: job.name,
      schedule: job.schedule,
      promptPath: bot.prompts.jobs[index]?.prompt.path ?? null,
      specJob: job,
    }))
    .sort((a, b) => compareText(a.name, b.name));
}

function promptFileHash(path: string | null): string {
  if (path === null) {
    throw new PlanError("Prompt path is not resolved; run 'charterfold validate' first");
  }
  return hashPrompt(readFileSync(path, "utf8"));
}

export function planFold(
  desired: Fold,
  snapshot: RuntimeSnapshot,
  options: PlanOptions = {},
): PlanAction[] {
  if (!desired.ok) {
    throw new PlanError("Cannot plan an invalid fold; run 'charterfold validate' first");
  }

  const actions: PlanAction[] = [];
  const desiredBots = desired.bots
    .filter((bot) => bot.spec.runtime.adapter === snapshot.adapter)
    .sort((a, b) => compareText(a.name, b.name));
  const jobPolicies = new Map(
    resolveJobModelPolicies(desired).map((policy) => [`${policy.bot}\0${policy.job}`, policy]),
  );
  const liveBots = new Map(snapshot.bots.map((bot) => [bot.name, bot]));
  const desiredNames = new Set(desiredBots.map((bot) => bot.name));
  const desiredMcpConfigs = resolveMcpConfig(desired);

  for (const bot of desiredBots) {
    const live = liveBots.get(bot.name);
    const jobs = desiredJobs(bot);
    const secrets = [...(bot.spec.runtime.secrets ?? [])].sort(compareText);
    const desiredMcp = toMcpRuntimeConfig(
      desiredMcpConfigs.get(bot.name) ?? { servers: [], disabled: [] },
    );
    const mcpChanged = !mcpConfigsEqual(desiredMcp, live?.mcp);
    const desiredAgentConfig = resolveAgentConfigForBot(desired, bot.name);
    const agentConfigChanged =
      live?.agentConfig?.profile !== desiredAgentConfig.profile ||
      live?.agentConfig?.sha256 !== desiredAgentConfig.sha256;
    const before = actions.length;

    if (live === undefined) {
      const create: PlanAction = {
        kind: "create-bot",
        bot: bot.name,
        adapter: bot.spec.runtime.adapter,
        modelPolicy: bot.spec.modelPolicy,
      };
      if (bot.spec.runtime.placement !== undefined) create.placement = bot.spec.runtime.placement;
      actions.push(create);
      if (mcpChanged) {
        actions.push({
          kind: "update-mcp",
          bot: bot.name,
          servers: desiredMcp.servers.map((server) => server.name),
          disabled: desiredMcp.disabled,
        });
      }
      actions.push({
        kind: "update-agent-config",
        bot: bot.name,
        profile: desiredAgentConfig.profile,
        mode: "create",
        sha256: desiredAgentConfig.sha256,
        model: desiredAgentConfig.model,
        servers: desiredAgentConfig.servers,
        disabled: desiredAgentConfig.disabled,
      });
      actions.push({
        kind: "write-charter",
        bot: bot.name,
        mode: "create",
        sha256: promptFileHash(bot.prompts.charter.path),
      });
      for (const job of jobs) {
        actions.push({
          kind: "write-job-prompt",
          bot: bot.name,
          job: job.name,
          mode: "create",
          sha256: promptFileHash(job.promptPath),
        });
        actions.push({
          kind: "create-job",
          bot: bot.name,
          job: job.name,
          schedule: job.schedule,
        });
      }
      for (const secret of secrets) {
        actions.push({ kind: "write-secret", bot: bot.name, secret, mode: "create" });
      }
      continue;
    }

    const changes: string[] = [];
    if (live.adapter !== bot.spec.runtime.adapter) changes.push("adapter");
    if ((live.placement ?? undefined) !== (bot.spec.runtime.placement ?? undefined)) {
      changes.push("placement");
    }
    if (!policyEqual(live.modelPolicy, bot.spec.modelPolicy)) changes.push("modelPolicy");
    if (changes.length > 0) {
      actions.push({ kind: "update-bot", bot: bot.name, changes: changes.sort(compareText) });
    }
    if (mcpChanged) {
      actions.push({
        kind: "update-mcp",
        bot: bot.name,
        servers: desiredMcp.servers.map((server) => server.name),
        disabled: desiredMcp.disabled,
      });
    }
    if (agentConfigChanged) {
      actions.push({
        kind: "update-agent-config",
        bot: bot.name,
        profile: desiredAgentConfig.profile,
        mode: "update",
        sha256: desiredAgentConfig.sha256,
        model: desiredAgentConfig.model,
        servers: desiredAgentConfig.servers,
        disabled: desiredAgentConfig.disabled,
      });
    }

    const charterHash = promptFileHash(bot.prompts.charter.path);
    if (live.prompts.charter.sha256 !== charterHash) {
      actions.push({ kind: "write-charter", bot: bot.name, mode: "update", sha256: charterHash });
    }

    const liveJobs = new Map(live.prompts.jobs.map((job) => [job.name, job]));
    for (const job of jobs) {
      const liveJob = liveJobs.get(job.name);
      const promptHash = promptFileHash(job.promptPath);
      if (liveJob === undefined) {
        actions.push({
          kind: "write-job-prompt",
          bot: bot.name,
          job: job.name,
          mode: "create",
          sha256: promptHash,
        });
        actions.push({
          kind: "create-job",
          bot: bot.name,
          job: job.name,
          schedule: job.schedule,
        });
      } else {
        if (liveJob.prompt.sha256 !== promptHash) {
          actions.push({
            kind: "write-job-prompt",
            bot: bot.name,
            job: job.name,
            mode: "update",
            sha256: promptHash,
          });
        }
        const changes = jobConfigChanges(
          job.specJob,
          liveJob,
          jobPolicies.get(`${bot.name}\0${job.name}`),
        );
        if (liveJob.schedule !== job.schedule) changes.push("schedule");
        if (changes.length > 0) {
          actions.push({
            kind: "update-job",
            bot: bot.name,
            job: job.name,
            changes: changes.sort(compareText),
            schedule: job.schedule,
          });
        }
      }
    }

    const desiredJobNames = new Set(jobs.map((job) => job.name));
    for (const liveJob of [...live.prompts.jobs].sort((a, b) => compareText(a.name, b.name))) {
      if (!desiredJobNames.has(liveJob.name)) {
        actions.push({ kind: "remove-job", bot: bot.name, job: liveJob.name });
      }
    }

    const liveSecrets = new Map(live.secrets.map((secret) => [secret.name, secret]));
    const expectedFingerprints = options.secretFingerprints?.[bot.name];
    for (const secret of secrets) {
      const liveSecret = liveSecrets.get(secret);
      if (liveSecret === undefined) {
        actions.push({ kind: "write-secret", bot: bot.name, secret, mode: "create" });
      } else {
        const expected = expectedFingerprints?.[secret];
        if (expected !== undefined && liveSecret.sha256 !== expected) {
          actions.push({ kind: "write-secret", bot: bot.name, secret, mode: "update" });
        }
      }
    }
    const desiredSecretNames = new Set(secrets);
    for (const liveSecret of [...liveSecrets.keys()].sort(compareText)) {
      if (!desiredSecretNames.has(liveSecret)) {
        actions.push({ kind: "remove-secret", bot: bot.name, secret: liveSecret });
      }
    }

    if (actions.length === before) {
      actions.push({ kind: "no-op", bot: bot.name });
    }
  }

  const extraBots = [...liveBots.keys()].filter((name) => !desiredNames.has(name)).sort(compareText);
  for (const name of extraBots) {
    actions.push({ kind: "remove-bot", bot: name });
  }

  return actions;
}

export function driftFindings(actions: PlanAction[]): DriftFinding[] {
  const findings: DriftFinding[] = [];
  for (const action of actions) {
    switch (action.kind) {
      case "no-op":
        break;
      case "create-bot":
        findings.push({
          bot: action.bot,
          code: "drift.missing-bot",
          message: "Bot is declared but missing from runtime",
        });
        break;
      case "remove-bot":
        findings.push({
          bot: action.bot,
          code: "drift.extra-bot",
          message: "Bot exists in runtime but is not declared",
        });
        break;
      case "update-bot":
        findings.push({
          bot: action.bot,
          code: "drift.bot-settings",
          message: `Bot settings differ: ${action.changes.join(", ")}`,
        });
        break;
      case "write-charter":
        findings.push({
          bot: action.bot,
          code: "drift.charter-prompt",
          message: "Charter prompt differs from declared prompt",
        });
        break;
      case "write-job-prompt":
        findings.push({
          bot: action.bot,
          code: "drift.job-prompt",
          message: `Job "${action.job}" prompt differs from declared prompt`,
        });
        break;
      case "create-job":
        findings.push({
          bot: action.bot,
          code: "drift.job-missing",
          message: `Job "${action.job}" is declared but missing from runtime`,
        });
        break;
      case "update-job":
        findings.push({
          bot: action.bot,
          code: "drift.job-settings",
          message: `Job "${action.job}" settings differ: ${action.changes.join(", ")}`,
        });
        break;
      case "remove-job":
        findings.push({
          bot: action.bot,
          code: "drift.extra-job",
          message: `Job "${action.job}" exists in runtime but is not declared`,
        });
        break;
      case "write-secret":
        findings.push({
          bot: action.bot,
          code: "drift.secret-missing",
          message: `Secret "${action.secret}" is declared but missing from runtime`,
        });
        break;
      case "remove-secret":
        findings.push({
          bot: action.bot,
          code: "drift.extra-secret",
          message: `Secret "${action.secret}" exists in runtime but is not declared`,
        });
        break;
      case "update-mcp":
        findings.push({
          bot: action.bot,
          code: "drift.mcp-config",
          message: `MCP configuration differs (servers: ${action.servers.join(", ") || "none"}; disabled: ${action.disabled.join(", ") || "none"})`,
        });
        break;
      case "update-agent-config":
        findings.push({
          bot: action.bot,
          code: "drift.agent-config",
          message: `Agent config differs (profile: ${action.profile}; model: ${action.model}; servers: ${action.servers.join(", ") || "none"}; disabled: ${action.disabled.join(", ") || "none"})`,
        });
        break;
      case "update-container":
        findings.push({
          bot: action.bot,
          code: "drift.container-config",
          message: `Container runtime config differs: ${action.changes.join(", ") || "compose"}`,
        });
        break;
      case "owner-action":
        findings.push({
          bot: action.bot,
          code: `owner.${action.action}-pending`,
          message: action.message,
        });
        break;
    }
  }
  return findings;
}
