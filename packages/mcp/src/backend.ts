import { readFileSync } from "node:fs";
import {
  adoptFromAdapter,
  agentConfigMetadataForBot,
  applyRewriteProposals,
  createJob,
  createOpenRouterRewriteProvider,
  deleteJob,
  diffPrompts,
  dispatchAlerts,
  DockerAdapter,
  editPrompt,
  editSharedModel,
  getBotConfig,
  getJob,
  getOrcaRuntimeStatus,
  listCapabilities,
  listJobs,
  listWorkloadTemplates,
  loadFold,
  loadSkillsLibrary,
  LocalAdapter,
  LocalCommandRunner,
  OrcaAdapter,
  PlanError,
  previewAdoptionFromAdapter,
  previewBotConfigUpdate,
  previewJobMutation,
  previewOrcaRuntimeUpdate,
  previewProvision,
  previewRemoveBot,
  proposeRewrites,
  provisionBot,
  removeBot,
  readPromptContent,
  resolveJobModelPolicies,
  resolveMcpConfig,
  resolveModelPolicies,
  runWatchChecks,
  saveCapabilityCatalog,
  saveMcpPresets,
  saveSkillsLibrary,
  updateBotConfig,
  updateJob,
  updateOrcaRuntime,
  writeRewriteRunLog,
} from "@charterfold/core";
import type {
  Adapter,
  BotConfigUpdateRequest,
  CommandRunner,
  CustomCapability,
  Fold,
  HistoryEntry,
  JobCreateInput,
  JobMutationRequest,
  JobPatch,
  McpServerEntry,
  ModelCatalogInfo,
  OrcaRuntimeFetch,
  OrcaRuntimeManagerOptions,
  PromptDiff,
  PromptSelector,
  ProvisionBotInput,
  RestartResult,
  RestoreResult,
  RewriteApplyProposal,
  RewriteProvider,
  RewriteRequest,
  SecretStatusRow,
  SkillDefinition,
} from "@charterfold/core";

export interface LocalBackendOptions {
  foldRoot: string;
  stateRoot: string;
  secretsDir?: string;
  adapter?: string;
  remoteRuntimeRoot?: string;
  runtimeRoot?: string;
  runner?: CommandRunner;
  orcaRuntimeFetch?: OrcaRuntimeFetch;
  orcaRuntimeVerifyTimeoutMs?: number;
  orcaRuntimePollIntervalMs?: number;
  orcaRuntimeSleep?: (ms: number) => Promise<void>;
  orcaContainers?: string[];
  orcaBin?: string;
  orcaUser?: string;
  orcaAgent?: string;
  rewriteProvider?: RewriteProvider;
  openRouterEndpoint?: string;
  now?: () => Date;
}

export interface RemoteBackendOptions {
  apiUrl: string;
  token?: string;
}

export interface AdoptOptions {
  override?: boolean;
  sharedModel?: string;
  sharedEffort?: string;
}

export interface AdoptPreviewOptions {
  sharedModel?: string;
  sharedEffort?: string;
}

export interface BotRemoveFlags {
  removeRuntime?: boolean;
  removeSecrets?: boolean;
}

export interface CharterfoldBackend {
  fold(): Promise<unknown>;
  validate(): Promise<unknown>;
  list(): Promise<unknown>;
  effective(bot?: string): Promise<unknown>;
  plan(): Promise<unknown>;
  models(): Promise<unknown>;
  promptRead(selector: PromptSelector): Promise<unknown>;
  promptDiff(bot?: string): Promise<unknown>;
  promptRewritePreview(request: RewriteRequest): Promise<unknown>;
  jobsList(bot?: string): Promise<unknown>;
  jobGet(bot: string, job: string): Promise<unknown>;
  jobPreview(request: JobMutationRequest): Promise<unknown>;
  history(): Promise<unknown>;
  secrets(): Promise<unknown>;
  status(): Promise<unknown>;
  watch(): Promise<unknown>;
  adoptPreview(options: AdoptPreviewOptions): Promise<unknown>;
  templatesList(): Promise<unknown>;
  capabilitiesList(): Promise<unknown>;
  capabilitiesSave(capabilities: CustomCapability[]): Promise<unknown>;
  mcpPresetsList(): Promise<unknown>;
  mcpPresetsSave(servers: McpServerEntry[]): Promise<unknown>;
  skillsList(): Promise<unknown>;
  skillsSave(skills: SkillDefinition[]): Promise<unknown>;
  botConfigGet(bot: string): Promise<unknown>;
  botConfigPreview(bot: string, request: BotConfigUpdateRequest): Promise<unknown>;
  botConfigUpdate(bot: string, request: BotConfigUpdateRequest): Promise<unknown>;
  botRestart(bot: string): Promise<unknown>;
  orcaRuntimeStatus(targetVersion?: string): Promise<unknown>;
  orcaRuntimePreview(targetVersion?: string): Promise<unknown>;
  orcaRuntimeUpdate(targetVersion?: string): Promise<unknown>;
  botRemovePreview(bot: string, flags?: BotRemoveFlags): Promise<unknown>;
  botRemove(bot: string, flags?: BotRemoveFlags): Promise<unknown>;
  provisionPreview(input: ProvisionBotInput): Promise<unknown>;
  provision(input: ProvisionBotInput): Promise<unknown>;
  apply(): Promise<unknown>;
  policyEdit(model: string, effort?: string | null): Promise<unknown>;
  promptEdit(selector: PromptSelector, content: string): Promise<unknown>;
  promptRestore(bot: string, backup?: string): Promise<unknown>;
  rewriteApply(proposals: RewriteApplyProposal[]): Promise<unknown>;
  adopt(options: AdoptOptions): Promise<unknown>;
  jobCreate(input: JobCreateInput): Promise<unknown>;
  jobUpdate(bot: string, job: string, patch: JobPatch): Promise<unknown>;
  jobDelete(bot: string, job: string): Promise<unknown>;
}

type ExtendedAdapter = Adapter & {
  listHistory?: () => HistoryEntry[];
  restoreBackup?: (bot: string, backupRelative?: string) => Promise<RestoreResult>;
  secretStatus?: (desired: Fold) => Promise<SecretStatusRow[]>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function foldPayload(fold: Fold) {
  const policies = new Map(resolveModelPolicies(fold).map((policy) => [policy.bot, policy]));
  const mcpConfigs = resolveMcpConfig(fold);
  const jobPolicies = new Map(
    resolveJobModelPolicies(fold).map((policy) => [`${policy.bot}\0${policy.job}`, policy]),
  );
  const bots = fold.bots.map((bot) => {
    const policy = policies.get(bot.name);
    return {
      name: bot.name,
      file: bot.specRelativePath,
      adapter: bot.spec.runtime.adapter,
      placement: bot.spec.runtime.placement ?? null,
      declared: bot.spec.modelPolicy,
      effectiveModel: policy?.model ?? null,
      effectiveEffort: policy?.effort ?? null,
      policySource: policy?.source ?? "unresolved",
      jobs: bot.spec.prompts.jobs.map((job) => {
        const jobPolicy = jobPolicies.get(`${bot.name}\0${job.name}`);
        return {
          name: job.name,
          schedule: job.schedule,
          prompt: job.prompt,
          timezone: job.timezone ?? null,
          agent: job.agent ?? null,
          enabled: job.enabled ?? true,
          runsIn: job.runsIn ?? "new",
          model: job.model ?? null,
          effort: job.effort ?? null,
          precheck: job.precheck ?? null,
          effectiveModel: jobPolicy?.model ?? null,
          modelSource: jobPolicy?.source ?? "unresolved",
          effectiveEffort: jobPolicy?.effort ?? null,
          effectiveEffortSource: jobPolicy?.effortSource ?? null,
        };
      }),
      secrets: bot.spec.runtime.secrets ?? [],
      secretBindings: bot.spec.runtime.secretBindings ?? [],
      mcp: mcpConfigs.get(bot.name) ?? { servers: [], disabled: [] },
      agentConfig: agentConfigMetadataForBot(fold, bot.name),
      runtime: {
        image: bot.spec.runtime.image ?? null,
        container: bot.spec.runtime.container ?? null,
        ports: bot.spec.runtime.ports ?? [],
        volumes: bot.spec.runtime.volumes ?? [],
        env: bot.spec.runtime.env ?? {},
      },
    };
  });
  const errors = fold.findings.filter((finding) => finding.severity === "error").length;
  const warnings = fold.findings.length - errors;
  return {
    ok: fold.ok,
    sharedModel: fold.sharedModelPolicy?.model ?? null,
    sharedEffort: fold.sharedModelPolicy?.effort ?? null,
    bots,
    findings: fold.findings,
    summary: { bots: bots.length, errors, warnings },
  };
}

function botSummary(bot: ReturnType<typeof foldPayload>["bots"][number]) {
  return {
    name: bot.name,
    file: bot.file,
    adapter: bot.adapter,
    placement: bot.placement,
    declared: bot.declared,
    effectiveModel: bot.effectiveModel,
    effectiveEffort: bot.effectiveEffort,
    policySource: bot.policySource,
    jobs: bot.jobs.map((job) => job.name),
    secrets: bot.secrets,
    mcpServers: bot.mcp.servers.map((server) => server.name),
    disabledMcpServers: [...bot.mcp.disabled],
  };
}

function summarizeDiffs(diffs: Awaited<ReturnType<typeof diffPrompts>>) {
  return {
    total: diffs.length,
    same: diffs.filter((diff) => diff.status === "same").length,
    changed: diffs.filter((diff) => diff.status === "changed").length,
    missingLive: diffs.filter((diff) => diff.status === "missing-live").length,
    missingDesired: diffs.filter((diff) => diff.status === "missing-desired").length,
  };
}

function tryLoadFold(foldRoot: string): Fold | null {
  try {
    return loadFold(foldRoot);
  } catch {
    return null;
  }
}

export class LocalBackend implements CharterfoldBackend {
  private readonly options: LocalBackendOptions;

  constructor(options: LocalBackendOptions) {
    this.options = options;
  }

  private createAdapterForFold(fold: Fold | null): Adapter | string {
    const explicit = this.options.adapter?.trim();
    const foldIds = fold === null
      ? []
      : [...new Set(fold.bots.map((bot) => bot.spec.runtime.adapter))].sort();
    const id = explicit !== undefined && explicit.length > 0
      ? explicit
      : foldIds.length === 1
        ? foldIds[0]
        : foldIds.length === 0
          ? "local"
          : "";
    if (id === "") {
      return `fold mixes adapters (${foldIds.join(", ")}); select one adapter at a time`;
    }
    const unsupported = foldIds.filter((entry) => entry !== id);
    if (unsupported.length > 0) {
      return `unsupported adapter(s): ${unsupported.join(", ")}; available adapter: ${id}`;
    }
    if (id === "local") {
      return new LocalAdapter({
        root: this.options.stateRoot,
        ...(this.options.secretsDir !== undefined ? { secretsDir: this.options.secretsDir } : {}),
      });
    }
    const runner = this.options.runner ?? new LocalCommandRunner();
    if (id === "docker" || id === "ssh") {
      const dockerOptions: ConstructorParameters<typeof DockerAdapter>[0] = {
        id,
        root: this.options.stateRoot,
        ...(this.options.secretsDir !== undefined ? { secretsDir: this.options.secretsDir } : {}),
        runner,
      };
      if (this.options.remoteRuntimeRoot !== undefined) {
        dockerOptions.remoteRoot = this.options.remoteRuntimeRoot;
      }
      return new DockerAdapter(dockerOptions);
    }
    if (id === "orca") {
      return new OrcaAdapter({
        root: this.options.stateRoot,
        ...(this.options.secretsDir !== undefined ? { secretsDir: this.options.secretsDir } : {}),
        runner,
        ...(this.options.orcaContainers !== undefined ? { containers: this.options.orcaContainers } : {}),
        ...(this.options.orcaBin !== undefined ? { orcaBin: this.options.orcaBin } : {}),
        ...(this.options.orcaUser !== undefined ? { runtimeUser: this.options.orcaUser } : {}),
        ...(this.options.orcaAgent !== undefined ? { agent: this.options.orcaAgent } : {}),
      });
    }
    return `adapter "${id}" is not implemented; available adapters: local, docker, ssh, orca`;
  }

  private adapterFor(fold: Fold | null): Adapter {
    const adapter = this.createAdapterForFold(fold);
    if (typeof adapter === "string") throw new PlanError(adapter);
    return adapter;
  }

  private validFold(): Fold {
    const fold = loadFold(this.options.foldRoot);
    if (!fold.ok) throw new PlanError("Fold validation failed; run charterfold_validate for findings");
    return fold;
  }

  private rewriteProvider(): RewriteProvider | string {
    if (this.options.rewriteProvider !== undefined) return this.options.rewriteProvider;
    const keyFile = process.env.CHARTERFOLD_OPENROUTER_KEY_FILE;
    let apiKey: string | undefined;
    if (keyFile !== undefined && keyFile.trim() !== "") {
      try {
        apiKey = readFileSync(keyFile, "utf8").trim();
      } catch {
        return "OpenRouter key file is not readable";
      }
      if (apiKey.length === 0) return "OpenRouter key file is empty";
    } else {
      apiKey = process.env.CHARTERFOLD_OPENROUTER_API_KEY ?? process.env.OPENROUTER_API_KEY;
    }
    if (apiKey === undefined || apiKey.trim() === "") {
      return "rewrite provider is not configured; set CHARTERFOLD_OPENROUTER_KEY_FILE, CHARTERFOLD_OPENROUTER_API_KEY, or OPENROUTER_API_KEY";
    }
    const endpoint = this.options.openRouterEndpoint ?? process.env.CHARTERFOLD_OPENROUTER_ENDPOINT;
    return createOpenRouterRewriteProvider({
      apiKey,
      ...(endpoint !== undefined && endpoint.trim() !== "" ? { endpoint } : {}),
    });
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private runtimeOptions(fold: Fold | null): OrcaRuntimeManagerOptions {
    return {
      ...(this.options.runtimeRoot !== undefined
        ? { runtimeRoot: this.options.runtimeRoot }
        : {}),
      ...(fold !== null ? { fold } : {}),
      runner: this.options.runner ?? new LocalCommandRunner(),
      ...(this.options.orcaRuntimeFetch !== undefined
        ? { fetch: this.options.orcaRuntimeFetch }
        : {}),
      clock: () => this.now(),
      stateRoot: this.options.stateRoot,
      ...(this.options.orcaRuntimeVerifyTimeoutMs !== undefined
        ? { verifyTimeoutMs: this.options.orcaRuntimeVerifyTimeoutMs }
        : {}),
      ...(this.options.orcaRuntimePollIntervalMs !== undefined
        ? { pollIntervalMs: this.options.orcaRuntimePollIntervalMs }
        : {}),
      ...(this.options.orcaRuntimeSleep !== undefined
        ? { sleep: this.options.orcaRuntimeSleep }
        : {}),
      ...(this.options.orcaBin !== undefined ? { orcaBin: this.options.orcaBin } : {}),
      ...(this.options.orcaUser !== undefined ? { runtimeUser: this.options.orcaUser } : {}),
    };
  }

  async fold(): Promise<unknown> {
    return foldPayload(loadFold(this.options.foldRoot));
  }

  async validate(): Promise<unknown> {
    const payload = foldPayload(loadFold(this.options.foldRoot));
    return { ok: payload.ok, findings: payload.findings, summary: payload.summary };
  }

  async list(): Promise<unknown> {
    const payload = foldPayload(loadFold(this.options.foldRoot));
    return {
      ok: payload.ok,
      bots: payload.bots.map(botSummary),
      summary: payload.summary,
    };
  }

  async effective(bot?: string): Promise<unknown> {
    const payload = foldPayload(loadFold(this.options.foldRoot));
    const bots =
      bot === undefined ? payload.bots : payload.bots.filter((entry) => entry.name === bot);
    if (bot !== undefined && bots.length === 0) {
      throw new PlanError(`Bot "${bot}" not found in fold`);
    }
    return { ok: payload.ok, bots, summary: { bots: bots.length } };
  }

  async plan(): Promise<unknown> {
    const fold = this.validFold();
    const adapter = this.adapterFor(fold);
    const snapshot = await adapter.inspect();
    const actions = adapter.plan(fold, snapshot);
    const changes = actions.filter((action) => action.kind !== "no-op").length;
    return { ok: true, actions, summary: { changes, noOps: actions.length - changes } };
  }

  async models(): Promise<unknown> {
    const fold = tryLoadFold(this.options.foldRoot);
    const adapter = this.adapterFor(fold);
    let info: ModelCatalogInfo | undefined;
    try {
      const snapshot = await adapter.inspect();
      info = snapshot.modelCatalogInfo;
    } catch (error) {
      const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
      return {
        ok: true,
        adapter: adapter.id,
        models: [],
        source: adapter.id,
        fetchedAt: null,
        error: message,
      };
    }
    if (info === undefined) {
      return {
        ok: true,
        adapter: adapter.id,
        models: [],
        source: adapter.id,
        fetchedAt: null,
        error:
          adapter.id === "local"
            ? null
            : `no model catalog is available for the ${adapter.id} adapter`,
      };
    }
    return { ok: true, adapter: adapter.id, ...info };
  }

  async promptRead(selector: PromptSelector): Promise<unknown> {
    return { ok: true, ...readPromptContent(this.options.foldRoot, selector) };
  }

  async promptDiff(bot?: string): Promise<unknown> {
    const fold = this.validFold();
    const adapter = this.adapterFor(fold);
    const diffs = await diffPrompts(fold, adapter, bot !== undefined ? { bot } : {});
    return { ok: true, diffs, summary: summarizeDiffs(diffs) };
  }

  async promptRewritePreview(request: RewriteRequest): Promise<unknown> {
    const provider = this.rewriteProvider();
    if (typeof provider === "string") throw new PlanError(provider);
    const started = Date.now();
    const result = await proposeRewrites(this.options.foldRoot, request, provider);
    try {
      writeRewriteRunLog(this.options.stateRoot, result, Date.now() - started);
    } catch {
      // Best-effort run log; never fail the tool call on log I/O.
    }
    return { ok: true, preview: true, ...result };
  }

  async jobsList(bot?: string): Promise<unknown> {
    const jobs = listJobs(this.options.foldRoot, bot !== undefined ? { bot } : {});
    return {
      ok: true,
      jobs,
      summary: { total: jobs.length, bots: new Set(jobs.map((job) => job.bot)).size },
    };
  }

  async jobGet(bot: string, job: string): Promise<unknown> {
    return { ok: true, job: getJob(this.options.foldRoot, bot, job) };
  }

  async jobPreview(request: JobMutationRequest): Promise<unknown> {
    return { ok: true, ...previewJobMutation(this.options.foldRoot, request) };
  }

  async history(): Promise<unknown> {
    const fold = tryLoadFold(this.options.foldRoot);
    const adapter = this.adapterFor(fold) as ExtendedAdapter;
    if (typeof adapter.listHistory !== "function") {
      return { ok: true, supported: false, history: [], summary: { total: 0 } };
    }
    const history = adapter.listHistory();
    return {
      ok: true,
      supported: true,
      history,
      summary: { total: history.length },
    };
  }

  async secrets(): Promise<unknown> {
    const fold = this.validFold();
    const adapter = this.adapterFor(fold) as ExtendedAdapter;
    if (typeof adapter.secretStatus !== "function") {
      return {
        ok: true,
        supported: false,
        message: `Secrets are deployment-managed for the ${adapter.id} adapter`,
        secrets: [],
        summary: {
          total: 0,
          inSync: 0,
          rotate: 0,
          missingSource: 0,
          missingRuntime: 0,
          unconfigured: 0,
          orphan: 0,
        },
      };
    }
    const rows = await adapter.secretStatus(fold);
    const summary = {
      total: rows.length,
      inSync: rows.filter((row) => row.status === "in-sync").length,
      rotate: rows.filter((row) => row.status === "rotate").length,
      missingSource: rows.filter((row) => row.status === "missing-source").length,
      missingRuntime: rows.filter((row) => row.status === "missing-runtime").length,
      unconfigured: rows.filter((row) => row.status === "unconfigured").length,
      orphan: rows.filter((row) => row.status === "orphan").length,
    };
    return { ok: true, supported: true, secrets: rows, summary };
  }

  private async runWatch(withAlerts: boolean): Promise<unknown> {
    const fold = this.validFold();
    const adapter = this.adapterFor(fold);
    const snapshot = await adapter.inspect();
    let signals;
    try {
      signals = await adapter.signals();
    } catch (error) {
      const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
      signals = {
        adapter: adapter.id,
        bots: [],
        errors: [{ code: "signal-provider-failed", message }],
      };
    }
    const drift = await adapter.verify(fold);
    const now = this.now();
    const findings = runWatchChecks({ fold, snapshot, signals, drift, now });
    const errors = findings.filter((finding) => finding.severity === "error").length;
    const base = {
      bots: fold.bots.length,
      errors,
      warnings: findings.length - errors,
    };
    if (!withAlerts) {
      return { ok: errors === 0, findings, summary: base };
    }
    const alerts = await dispatchAlerts(findings, fold, { dryRun: true, now });
    return {
      ok: errors === 0,
      findings,
      alerts,
      summary: { ...base, alerts: alerts.length },
    };
  }

  async status(): Promise<unknown> {
    return this.runWatch(false);
  }

  async watch(): Promise<unknown> {
    return this.runWatch(true);
  }

  async adoptPreview(options: AdoptPreviewOptions): Promise<unknown> {
    const fold = tryLoadFold(this.options.foldRoot);
    const adapter = this.adapterFor(fold);
    const report = await previewAdoptionFromAdapter(this.options.foldRoot, adapter, {
      ...(options.sharedModel !== undefined ? { sharedModel: options.sharedModel } : {}),
      ...(options.sharedEffort !== undefined ? { sharedEffort: options.sharedEffort } : {}),
    });
    return { ok: true, preview: true, report };
  }

  async templatesList(): Promise<unknown> {
    return {
      ok: true,
      templates: listWorkloadTemplates().map((template) => ({
        name: template.name,
        description: template.description,
        botName: template.botName,
        ...(template.repo !== undefined ? { repo: template.repo } : {}),
        ...(template.forge !== undefined ? { forge: template.forge } : {}),
        ...(template.gitHost !== undefined ? { gitHost: template.gitHost } : {}),
        ...(template.identity !== undefined ? { identity: template.identity } : {}),
        capabilities: template.capabilities,
        mcpServers: template.mcpServers,
        secrets: template.secrets,
        charter: template.charter,
        charterPath: template.charterPath,
      })),
    };
  }

  async capabilitiesList(): Promise<unknown> {
    const listed = listCapabilities(this.options.foldRoot);
    return {
      ok: listed.findings.filter((finding) => finding.severity === "error").length === 0,
      capabilities: listed.capabilities,
      findings: listed.findings,
    };
  }

  async capabilitiesSave(capabilities: CustomCapability[]): Promise<unknown> {
    return saveCapabilityCatalog(this.options.foldRoot, capabilities, {
      stateRoot: this.options.stateRoot,
    });
  }

  async mcpPresetsList(): Promise<unknown> {
    const fold = this.validFold();
    const effective = resolveMcpConfig(fold);
    const presets = (fold.mcpDefaults ?? []).map((preset) => {
      const usedBots = fold.bots
        .filter((bot) =>
          (effective.get(bot.name)?.servers ?? []).some((server) => server.name === preset.name),
        )
        .map((bot) => bot.name)
        .sort();
      return { ...preset, usedBy: usedBots.length, usedBots };
    });
    return { ok: true, presets };
  }

  async mcpPresetsSave(servers: McpServerEntry[]): Promise<unknown> {
    return saveMcpPresets(this.options.foldRoot, servers, {
      stateRoot: this.options.stateRoot,
    });
  }

  async skillsList(): Promise<unknown> {
    const library = loadSkillsLibrary(this.options.foldRoot);
    return {
      ok: library.findings.filter((finding) => finding.severity === "error").length === 0,
      skills: library.skills.map((skill) => ({
        name: skill.name,
        description: skill.description ?? "",
        path: skill.path,
        grants: skill.grants,
        ...(skill.content !== undefined ? { content: skill.content } : {}),
        ...(skill.resolvedPath !== undefined ? { resolvedPath: skill.resolvedPath } : {}),
      })),
      findings: library.findings,
    };
  }

  async skillsSave(skills: SkillDefinition[]): Promise<unknown> {
    return saveSkillsLibrary(this.options.foldRoot, skills, {
      stateRoot: this.options.stateRoot,
    });
  }

  async botConfigGet(bot: string): Promise<unknown> {
    return { ok: true, config: getBotConfig(this.options.foldRoot, bot) };
  }

  async botConfigPreview(bot: string, request: BotConfigUpdateRequest): Promise<unknown> {
    return previewBotConfigUpdate(this.options.foldRoot, bot, request, {
      stateRoot: this.options.stateRoot,
      ...(this.options.secretsDir !== undefined ? { secretsDir: this.options.secretsDir } : {}),
    });
  }

  async botConfigUpdate(bot: string, request: BotConfigUpdateRequest): Promise<unknown> {
    return updateBotConfig(this.options.foldRoot, bot, request, {
      stateRoot: this.options.stateRoot,
      ...(this.options.secretsDir !== undefined ? { secretsDir: this.options.secretsDir } : {}),
    });
  }

  async botRestart(botName: string): Promise<unknown> {
    const fold = this.validFold();
    const foldBot = fold.bots.find((entry) => entry.name === botName);
    if (foldBot === undefined) throw new PlanError(`Bot "${botName}" not found in fold`);
    const adapter = this.adapterFor(fold);
    if (foldBot.spec.runtime.adapter !== adapter.id) {
      throw new PlanError(
        `Bot "${botName}" uses adapter "${foldBot.spec.runtime.adapter}", not "${adapter.id}"`,
      );
    }
    const candidate = adapter as Adapter & {
      restartBot?: (name: string) => Promise<RestartResult>;
    };
    if (typeof candidate.restartBot !== "function") {
      throw new PlanError(
        `Restart is unavailable for the ${adapter.id} adapter — no container to restart.`,
      );
    }
    const result = await candidate.restartBot(botName);
    return { ok: true, ...result };
  }

  async orcaRuntimeStatus(targetVersion?: string): Promise<unknown> {
    return getOrcaRuntimeStatus({
      ...this.runtimeOptions(tryLoadFold(this.options.foldRoot)),
      ...(targetVersion !== undefined && targetVersion !== ""
        ? { targetVersion }
        : {}),
    });
  }

  async orcaRuntimePreview(targetVersion?: string): Promise<unknown> {
    return previewOrcaRuntimeUpdate({
      ...this.runtimeOptions(tryLoadFold(this.options.foldRoot)),
      ...(targetVersion !== undefined && targetVersion !== ""
        ? { targetVersion }
        : {}),
    });
  }

  async orcaRuntimeUpdate(targetVersion?: string): Promise<unknown> {
    return updateOrcaRuntime({
      ...this.runtimeOptions(tryLoadFold(this.options.foldRoot)),
      ...(targetVersion !== undefined && targetVersion !== ""
        ? { targetVersion }
        : {}),
    });
  }

  async botRemovePreview(bot: string, flags: BotRemoveFlags = {}): Promise<unknown> {
    const adapter = this.adapterFor(tryLoadFold(this.options.foldRoot));
    return previewRemoveBot(this.options.foldRoot, bot, {
      adapter,
      ...(this.options.secretsDir !== undefined ? { secretsDir: this.options.secretsDir } : {}),
      ...(flags.removeRuntime !== undefined ? { removeRuntime: flags.removeRuntime } : {}),
      ...(flags.removeSecrets !== undefined ? { removeSecrets: flags.removeSecrets } : {}),
    });
  }

  async botRemove(bot: string, flags: BotRemoveFlags = {}): Promise<unknown> {
    const adapter = this.adapterFor(tryLoadFold(this.options.foldRoot));
    return removeBot(this.options.foldRoot, bot, {
      stateRoot: this.options.stateRoot,
      adapter,
      ...(this.options.secretsDir !== undefined ? { secretsDir: this.options.secretsDir } : {}),
      ...(flags.removeRuntime !== undefined ? { removeRuntime: flags.removeRuntime } : {}),
      ...(flags.removeSecrets !== undefined ? { removeSecrets: flags.removeSecrets } : {}),
    });
  }

  async provisionPreview(input: ProvisionBotInput): Promise<unknown> {
    return previewProvision(this.options.foldRoot, input, {
      stateRoot: this.options.stateRoot,
      ...(this.options.secretsDir !== undefined ? { secretsDir: this.options.secretsDir } : {}),
    });
  }

  async provision(input: ProvisionBotInput): Promise<unknown> {
    return provisionBot(this.options.foldRoot, input, {
      stateRoot: this.options.stateRoot,
      ...(this.options.secretsDir !== undefined ? { secretsDir: this.options.secretsDir } : {}),
    });
  }

  async apply(): Promise<unknown> {
    const fold = this.validFold();
    const adapter = this.adapterFor(fold);
    const snapshot = await adapter.inspect();
    const actions = adapter.plan(fold, snapshot);
    const result = await adapter.apply(fold, actions);
    return {
      ok: true,
      actions,
      applied: result.applied,
      changedBots: result.changedBots,
      backups: result.backups,
      ...(result.ownerActions !== undefined && result.ownerActions.length > 0
        ? { ownerActions: result.ownerActions }
        : {}),
      summary: {
        applied: result.applied,
        changedBots: result.changedBots.length,
        backups: result.backups.length,
        ...(result.ownerActions !== undefined
          ? { ownerActions: result.ownerActions.length }
          : {}),
      },
    };
  }

  async policyEdit(model: string, effort?: string | null): Promise<unknown> {
    const result = editSharedModel(this.options.foldRoot, model, {
      stateRoot: this.options.stateRoot,
      ...(effort !== undefined ? { effort } : {}),
    });
    return { ok: true, ...result };
  }

  async promptEdit(selector: PromptSelector, content: string): Promise<unknown> {
    const result = editPrompt(this.options.foldRoot, selector, content, {
      stateRoot: this.options.stateRoot,
    });
    return { ok: true, ...result };
  }

  async promptRestore(bot: string, backup?: string): Promise<unknown> {
    const fold = tryLoadFold(this.options.foldRoot);
    const adapter = this.adapterFor(fold) as ExtendedAdapter;
    if (typeof adapter.restoreBackup !== "function") {
      throw new PlanError(`adapter "${adapter.id}" does not support prompt restore`);
    }
    const result = await adapter.restoreBackup(bot, backup);
    return { ok: true, ...result };
  }

  async rewriteApply(proposals: RewriteApplyProposal[]): Promise<unknown> {
    const result = applyRewriteProposals(this.options.foldRoot, proposals, {
      stateRoot: this.options.stateRoot,
    });
    return { ok: true, preview: false, ...result };
  }

  async adopt(options: AdoptOptions): Promise<unknown> {
    const fold = tryLoadFold(this.options.foldRoot);
    const adapter = this.adapterFor(fold);
    const result = await adoptFromAdapter(this.options.foldRoot, adapter, {
      stateRoot: this.options.stateRoot,
      confirm: true,
      override: options.override === true,
      ...(options.sharedModel !== undefined ? { sharedModel: options.sharedModel } : {}),
      ...(options.sharedEffort !== undefined ? { sharedEffort: options.sharedEffort } : {}),
    });
    return { ...result, ok: true, preview: false };
  }

  async jobCreate(input: JobCreateInput): Promise<unknown> {
    const result = createJob(this.options.foldRoot, input, {
      stateRoot: this.options.stateRoot,
    });
    return { ok: true, ...result };
  }

  async jobUpdate(bot: string, job: string, patch: JobPatch): Promise<unknown> {
    const result = updateJob(this.options.foldRoot, bot, job, patch, {
      stateRoot: this.options.stateRoot,
    });
    return { ok: true, ...result };
  }

  async jobDelete(bot: string, job: string): Promise<unknown> {
    const result = deleteJob(this.options.foldRoot, bot, job, {
      stateRoot: this.options.stateRoot,
    });
    return { ok: true, ...result };
  }
}

export class HttpApiBackend implements CharterfoldBackend {
  private readonly apiUrl: string;
  private readonly token: string | undefined;

  constructor(options: RemoteBackendOptions) {
    this.apiUrl = options.apiUrl.replace(/\/+$/, "");
    this.token = options.token;
  }

  private async request(
    method: "GET" | "POST",
    pathname: string,
    body?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (this.token !== undefined && this.token.length > 0) {
      headers.authorization = `Bearer ${this.token}`;
    }
    let response: Response;
    try {
      response = await fetch(`${this.apiUrl}${pathname}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Charterfold API request failed: ${message}`);
    }
    const text = await response.text();
    let parsed: unknown = null;
    if (text.trim().length > 0) {
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        parsed = null;
      }
    }
    if (!response.ok) {
      const message =
        isRecord(parsed) && typeof parsed.error === "string"
          ? parsed.error
          : `Charterfold API returned ${response.status}`;
      throw new Error(message);
    }
    if (isRecord(parsed)) return parsed;
    return { ok: true, result: parsed };
  }

  private query(entries: Record<string, string | undefined>): string {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(entries)) {
      if (value !== undefined && value !== "") search.set(key, value);
    }
    const text = search.toString();
    return text.length > 0 ? `?${text}` : "";
  }

  async fold(): Promise<unknown> {
    return this.request("GET", "/api/fold");
  }

  async validate(): Promise<unknown> {
    const payload = await this.request("GET", "/api/validate");
    return { ok: payload.ok, findings: payload.findings, summary: payload.summary };
  }

  async list(): Promise<unknown> {
    const payload = await this.request("GET", "/api/fold");
    const bots = Array.isArray(payload.bots)
      ? (payload.bots as Array<Record<string, unknown>>).map((bot) => ({
          name: bot.name,
          file: bot.file,
          adapter: bot.adapter,
          placement: bot.placement,
          declared: bot.declared,
          effectiveModel: bot.effectiveModel,
          effectiveEffort: bot.effectiveEffort,
          policySource: bot.policySource,
          jobs: Array.isArray(bot.jobs)
            ? (bot.jobs as Array<Record<string, unknown>>).map((job) => job.name)
            : [],
          secrets: bot.secrets,
          mcpServers: isRecord(bot.mcp) && Array.isArray(bot.mcp.servers)
            ? (bot.mcp.servers as Array<Record<string, unknown>>).map((server) => server.name)
            : [],
          disabledMcpServers:
            isRecord(bot.mcp) && Array.isArray(bot.mcp.disabled) ? bot.mcp.disabled : [],
        }))
      : [];
    return { ok: payload.ok, bots, summary: payload.summary };
  }

  async effective(bot?: string): Promise<unknown> {
    const payload = await this.request("GET", "/api/fold");
    const allBots = Array.isArray(payload.bots)
      ? (payload.bots as Array<Record<string, unknown>>)
      : [];
    const bots = bot === undefined ? allBots : allBots.filter((entry) => entry.name === bot);
    if (bot !== undefined && bots.length === 0) {
      throw new Error(`Bot "${bot}" not found in fold`);
    }
    return { ok: payload.ok, bots, summary: { bots: bots.length } };
  }

  async plan(): Promise<unknown> {
    return this.request("GET", "/api/plan");
  }

  async models(): Promise<unknown> {
    return this.request("GET", "/api/models");
  }

  async promptRead(selector: PromptSelector): Promise<unknown> {
    return this.request(
      "GET",
      `/api/prompt${this.query({
        bot: selector.bot,
        target: selector.target,
        job: selector.job,
      })}`,
    );
  }

  async promptDiff(bot?: string): Promise<unknown> {
    const payload = await this.request("GET", "/api/prompts");
    if (bot === undefined) return payload;
    const diffs = Array.isArray(payload.diffs)
      ? (payload.diffs as PromptDiff[]).filter((diff) => diff.bot === bot)
      : [];
    return { ok: payload.ok, diffs, summary: summarizeDiffs(diffs) };
  }

  async promptRewritePreview(request: RewriteRequest): Promise<unknown> {
    return this.request("POST", "/api/prompt/rewrite", { ...request });
  }

  async jobsList(bot?: string): Promise<unknown> {
    return this.request("GET", `/api/jobs${this.query({ bot })}`);
  }

  async jobGet(bot: string, job: string): Promise<unknown> {
    return this.request("GET", `/api/job${this.query({ bot, job })}`);
  }

  async jobPreview(request: JobMutationRequest): Promise<unknown> {
    return this.request("POST", "/api/job/preview", { ...request });
  }

  async history(): Promise<unknown> {
    return this.request("GET", "/api/history");
  }

  async secrets(): Promise<unknown> {
    return this.request("GET", "/api/secrets");
  }

  async status(): Promise<unknown> {
    const payload = await this.request("GET", "/api/watch");
    return { ok: payload.ok, findings: payload.findings, summary: payload.summary };
  }

  async watch(): Promise<unknown> {
    return this.request("GET", "/api/watch");
  }

  async adoptPreview(options: AdoptPreviewOptions): Promise<unknown> {
    return this.request(
      "GET",
      `/api/adopt${this.query({
        sharedModel: options.sharedModel,
        sharedEffort: options.sharedEffort,
      })}`,
    );
  }

  async templatesList(): Promise<unknown> {
    return this.request("GET", "/api/templates");
  }

  async capabilitiesList(): Promise<unknown> {
    return this.request("GET", "/api/capabilities");
  }

  async capabilitiesSave(capabilities: CustomCapability[]): Promise<unknown> {
    return this.request("POST", "/api/capabilities", { confirm: true, capabilities });
  }

  async mcpPresetsList(): Promise<unknown> {
    return this.request("GET", "/api/mcp-presets");
  }

  async mcpPresetsSave(servers: McpServerEntry[]): Promise<unknown> {
    return this.request("POST", "/api/mcp-presets", { confirm: true, servers });
  }

  async skillsList(): Promise<unknown> {
    return this.request("GET", "/api/skills");
  }

  async skillsSave(skills: SkillDefinition[]): Promise<unknown> {
    return this.request("POST", "/api/skills", { confirm: true, skills });
  }

  async botConfigGet(bot: string): Promise<unknown> {
    return this.request("GET", `/api/bot/config${this.query({ bot })}`);
  }

  async botConfigPreview(bot: string, request: BotConfigUpdateRequest): Promise<unknown> {
    return this.request("POST", "/api/bot/config/preview", { bot, ...request });
  }

  async botConfigUpdate(bot: string, request: BotConfigUpdateRequest): Promise<unknown> {
    return this.request("POST", "/api/bot/config", { confirm: true, bot, ...request });
  }

  async botRestart(bot: string): Promise<unknown> {
    return this.request("POST", "/api/bot/restart", { confirm: true, bot });
  }

  async orcaRuntimeStatus(targetVersion?: string): Promise<unknown> {
    return this.request(
      "GET",
      `/api/orca-runtime${this.query({ target: targetVersion })}`,
    );
  }

  async orcaRuntimePreview(targetVersion?: string): Promise<unknown> {
    return this.request("POST", "/api/orca-runtime/preview", {
      ...(targetVersion !== undefined && targetVersion !== ""
        ? { targetVersion }
        : {}),
    });
  }

  async orcaRuntimeUpdate(targetVersion?: string): Promise<unknown> {
    return this.request("POST", "/api/orca-runtime/update", {
      confirm: true,
      ...(targetVersion !== undefined && targetVersion !== ""
        ? { targetVersion }
        : {}),
    });
  }

  async botRemovePreview(bot: string, flags: BotRemoveFlags = {}): Promise<unknown> {
    return this.request("POST", "/api/bot/remove/preview", {
      bot,
      ...(flags.removeRuntime !== undefined ? { removeRuntime: flags.removeRuntime } : {}),
      ...(flags.removeSecrets !== undefined ? { removeSecrets: flags.removeSecrets } : {}),
    });
  }

  async botRemove(bot: string, flags: BotRemoveFlags = {}): Promise<unknown> {
    return this.request("POST", "/api/bot/remove", {
      confirm: true,
      bot,
      ...(flags.removeRuntime !== undefined ? { removeRuntime: flags.removeRuntime } : {}),
      ...(flags.removeSecrets !== undefined ? { removeSecrets: flags.removeSecrets } : {}),
    });
  }

  async provisionPreview(input: ProvisionBotInput): Promise<unknown> {
    return this.request("POST", "/api/provision/preview", { ...input });
  }

  async provision(input: ProvisionBotInput): Promise<unknown> {
    return this.request("POST", "/api/provision", { confirm: true, ...input });
  }

  async apply(): Promise<unknown> {
    return this.request("POST", "/api/apply", { confirm: true });
  }

  async policyEdit(model: string, effort?: string | null): Promise<unknown> {
    return this.request("POST", "/api/policy", {
      confirm: true,
      model,
      ...(effort !== undefined ? { effort } : {}),
    });
  }

  async promptEdit(selector: PromptSelector, content: string): Promise<unknown> {
    return this.request("POST", "/api/prompt/edit", {
      confirm: true,
      ...selector,
      content,
    });
  }

  async promptRestore(bot: string, backup?: string): Promise<unknown> {
    return this.request("POST", "/api/prompt/restore", {
      confirm: true,
      bot,
      ...(backup !== undefined ? { backup } : {}),
    });
  }

  async rewriteApply(proposals: RewriteApplyProposal[]): Promise<unknown> {
    return this.request("POST", "/api/prompt/rewrite/apply", {
      confirm: true,
      proposals,
    });
  }

  async adopt(options: AdoptOptions): Promise<unknown> {
    return this.request("POST", "/api/adopt", {
      confirm: true,
      override: options.override === true,
      ...(options.sharedModel !== undefined ? { sharedModel: options.sharedModel } : {}),
      ...(options.sharedEffort !== undefined ? { sharedEffort: options.sharedEffort } : {}),
    });
  }

  async jobCreate(input: JobCreateInput): Promise<unknown> {
    return this.request("POST", "/api/job/create", { confirm: true, ...input });
  }

  async jobUpdate(bot: string, job: string, patch: JobPatch): Promise<unknown> {
    return this.request("POST", "/api/job/update", {
      confirm: true,
      bot,
      job,
      ...patch,
    });
  }

  async jobDelete(bot: string, job: string): Promise<unknown> {
    return this.request("POST", "/api/job/delete", { confirm: true, bot, job });
  }
}
