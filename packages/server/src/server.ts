import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import path from "node:path";
import {
  adoptFromAdapter,
  agentConfigMetadataForBot,
  AgentConfigError,
  applyRewriteProposals,
  createJob,
  createOpenRouterRewriteProvider,
  DockerAdapter,
  getOrcaRuntimeStatus,
  previewAdoptionFromAdapter,
  previewBotConfigUpdate,
  previewOrcaRuntimeUpdate,
  previewProvision,
  previewRemoveBot,
  proposeRewrites,
  provisionBot,
  ProvisionError,
  removeBot,
  OrcaRuntimeUpdateError,
  updateOrcaRuntime,
  BotNotFoundError,
  saveCapabilityCatalog,
  deleteJob,
  diffPrompts,
  dispatchAlerts,
  editPrompt,
  editSharedModel,
  FoldInputError,
  getBotConfig,
  getJob,
  listCapabilities,
  listJobs,
  listWorkloadTemplates,
  loadFold,
  loadSkillsLibrary,
  LocalAdapter,
  LocalCommandRunner,
  OrcaAdapter,
  PlanError,
  previewJobMutation,
  type ProvisionBotInput,
  previewPromptEdit,
  readPromptContent,
  resolveJobModelPolicies,
  resolveMcpConfig,
  resolveModelPolicies,
  runWatchChecks,
  saveMcpPresets,
  saveSkillsLibrary,
  updateBotConfig,
  updateJob,
  writeRewriteRunLog,
} from "@charterfold/core";
import type {
  Adapter,
  CommandRunner,
  CustomCapability,
  Fold,
  HistoryEntry,
  McpServerEntry,
  JobMutationRequest,
  JobPatch,
  ModelCatalogInfo,
  OrcaRuntimeFetch,
  OrcaRuntimeManagerOptions,
  OrcaRuntimeStatus,
  OrcaRuntimeUpdatePreview,
  PromptSelector,
  RestartInfo,
  RestartResult,
  RestoreResult,
  RewriteApplyProposal,
  SkillDefinition,
  BotConfigUpdateRequest,
  RewriteProvider,
  RewriteRequest,
  SecretStatusRow,
} from "@charterfold/core";

export interface ServerOptions {
  foldRoot: string;
  stateRoot: string;
  secretsDir?: string;
  consoleDir?: string;
  token?: string;
  /** Explicit adapter id; inferred from a uniform fold when omitted. */
  adapter?: string;
  /** Command runner for live adapters; defaults to LocalCommandRunner. */
  runner?: CommandRunner;
  remoteRuntimeRoot?: string;
  /** Root holding the Orca runtime manifest and build contexts. */
  runtimeRoot?: string;
  orcaRuntimeFetch?: OrcaRuntimeFetch;
  orcaRuntimeClock?: () => Date;
  orcaRuntimeVerifyTimeoutMs?: number;
  orcaRuntimePollIntervalMs?: number;
  orcaRuntimeSleep?: (ms: number) => Promise<void>;
  orcaContainers?: string[];
  orcaBin?: string;
  orcaUser?: string;
  orcaAgent?: string;
  /** Injectable rewrite provider for tests or custom model routing. */
  rewriteProvider?: RewriteProvider;
  /** OpenRouter endpoint override when the default provider is built from env. */
  openRouterEndpoint?: string;
  /** Directory of workload templates (defaults to the repo/bundled templates). */
  templatesDir?: string;
}

const MAX_BODY_BYTES = 1024 * 1024;

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

class RequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "RequestError";
    this.status = status;
  }
}

function baseHeaders(): Record<string, string> {
  return {
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const body = `${JSON.stringify(payload)}\n`;
  res.writeHead(status, {
    ...baseHeaders(),
    ...extraHeaders,
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

function isAuthorized(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const provided = header.slice("Bearer ".length).trim();
  if (provided.length === 0) return false;
  const expectedDigest = createHash("sha256").update(token, "utf8").digest();
  const providedDigest = createHash("sha256").update(provided, "utf8").digest();
  return timingSafeEqual(expectedDigest, providedDigest);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_BODY_BYTES) {
      throw new RequestError(413, "Request body too large");
    }
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text.length === 0) throw new RequestError(400, "Request body is required");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new RequestError(400, "Invalid JSON body");
  }
}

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

function selectorFromBody(body: Record<string, unknown>): PromptSelector {
  if (typeof body.bot !== "string" || body.bot.length === 0) {
    throw new RequestError(400, "bot is required");
  }
  if (body.target !== "charter" && body.target !== "job") {
    throw new RequestError(400, 'target must be "charter" or "job"');
  }
  const selector: PromptSelector = { bot: body.bot, target: body.target };
  if (body.target === "job") {
    if (typeof body.job !== "string" || body.job.length === 0) {
      throw new RequestError(400, 'job is required for target "job"');
    }
    selector.job = body.job;
  }
  return selector;
}

const JOB_PATCH_FIELDS = [
  "schedule",
  "prompt",
  "timezone",
  "agent",
  "model",
  "effort",
  "runsIn",
  "precheck",
  "enabled",
  "promptContent",
] as const;

function stringListFromBody(
  value: unknown,
  field: string,
): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new RequestError(400, `${field} must be a list of strings`);
  }
  return value as string[];
}

function rewriteRequestFromBody(body: Record<string, unknown>): RewriteRequest {
  if (typeof body.instruction !== "string" || body.instruction.trim().length === 0) {
    throw new RequestError(400, "instruction is required");
  }
  if (
    body.mode !== undefined &&
    body.mode !== "inspect" &&
    body.mode !== "rewrite"
  ) {
    throw new RequestError(400, 'mode must be "inspect" or "rewrite"');
  }
  if (
    body.target !== undefined &&
    body.target !== "charter" &&
    body.target !== "job" &&
    body.target !== "both"
  ) {
    throw new RequestError(400, 'target must be "charter", "job", or "both"');
  }
  if (
    body.model !== undefined &&
    (typeof body.model !== "string" || body.model.trim().length === 0)
  ) {
    throw new RequestError(400, "model must be a non-empty string");
  }
  if (
    body.effort !== undefined &&
    body.effort !== null &&
    typeof body.effort !== "string"
  ) {
    throw new RequestError(400, "effort must be a string or null");
  }
  let maxTokens: number | null | undefined;
  if (body.maxTokens !== undefined && body.maxTokens !== null && body.maxTokens !== "") {
    const value =
      typeof body.maxTokens === "number" ? body.maxTokens : Number(body.maxTokens);
    if (!Number.isInteger(value) || value < 1 || value > 1_000_000) {
      throw new RequestError(400, "maxTokens must be an integer between 1 and 1000000");
    }
    maxTokens = value;
  } else if (body.maxTokens === null) {
    maxTokens = null;
  }
  const bots = stringListFromBody(body.bots, "bots");
  const jobs = stringListFromBody(body.jobs, "jobs");
  return {
    instruction: body.instruction,
    ...(body.mode !== undefined ? { mode: body.mode } : {}),
    ...(body.target !== undefined ? { target: body.target } : {}),
    ...(bots !== undefined ? { bots } : {}),
    ...(jobs !== undefined ? { jobs } : {}),
    ...(body.model !== undefined ? { model: body.model as string } : {}),
    ...(body.effort !== undefined ? { effort: body.effort as string | null } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
  };
}

function rewriteApplyProposalsFromBody(body: Record<string, unknown>): RewriteApplyProposal[] {
  if (!Array.isArray(body.proposals) || body.proposals.length === 0) {
    throw new RequestError(400, "proposals must be a non-empty list");
  }
  return body.proposals.map((entry) => {
    if (!isRecord(entry)) throw new RequestError(400, "each proposal must be an object");
    if (typeof entry.bot !== "string" || entry.bot.length === 0) {
      throw new RequestError(400, "proposal bot is required");
    }
    if (entry.target !== "charter" && entry.target !== "job") {
      throw new RequestError(400, 'proposal target must be "charter" or "job"');
    }
    if (entry.target === "job" && (typeof entry.job !== "string" || entry.job.length === 0)) {
      throw new RequestError(400, 'proposal job is required for target "job"');
    }
    if (typeof entry.proposedContent !== "string") {
      throw new RequestError(400, "proposal proposedContent must be a string");
    }
    if (entry.oldSha256 !== undefined && typeof entry.oldSha256 !== "string") {
      throw new RequestError(400, "proposal oldSha256 must be a string");
    }
    return {
      bot: entry.bot,
      target: entry.target,
      ...(entry.target === "job" ? { job: entry.job as string } : {}),
      proposedContent: entry.proposedContent,
      ...(entry.oldSha256 !== undefined ? { oldSha256: entry.oldSha256 as string } : {}),
    };
  });
}

function rewriteProviderForServer(options: ServerOptions): RewriteProvider | string {
  if (options.rewriteProvider !== undefined) return options.rewriteProvider;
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
  const endpoint =
    options.openRouterEndpoint ?? process.env.CHARTERFOLD_OPENROUTER_ENDPOINT;
  return createOpenRouterRewriteProvider({
    apiKey,
    ...(endpoint !== undefined && endpoint.trim() !== "" ? { endpoint } : {}),
  });
}

function jobPatchFromBody(body: Record<string, unknown>): JobPatch {
  const patch: JobPatch = {};
  for (const field of JOB_PATCH_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
    const value = body[field];
    if (field === "promptContent") {
      if (typeof value !== "string") {
        throw new RequestError(400, "promptContent must be a string");
      }
      patch.promptContent = value;
      continue;
    }
    if (field === "precheck") {
      if (value !== null && !isRecord(value)) {
        throw new RequestError(400, "precheck must be an object or null");
      }
      (patch as Record<string, unknown>).precheck = value;
      continue;
    }
    if (field === "enabled" && value !== null && typeof value !== "boolean") {
      throw new RequestError(400, "enabled must be a boolean or null");
    }
    if (field === "runsIn" && value !== null && value !== "new" && value !== "existing") {
      throw new RequestError(400, 'runsIn must be "new", "existing", or null');
    }
    if (field !== "enabled" && field !== "runsIn" && value !== null && typeof value !== "string") {
      throw new RequestError(400, `${field} must be a string or null`);
    }
    (patch as Record<string, unknown>)[field] = value;
  }
  return patch;
}

function jobRequestFromBody(body: Record<string, unknown>, actionInput: unknown): JobMutationRequest {
  if (typeof body.bot !== "string" || body.bot.length === 0) {
    throw new RequestError(400, "bot is required");
  }
  if (typeof body.job !== "string" || body.job.length === 0) {
    throw new RequestError(400, "job is required");
  }
  if (actionInput !== "create" && actionInput !== "update" && actionInput !== "delete") {
    throw new RequestError(400, 'action must be "create", "update", or "delete"');
  }
  if (actionInput === "delete") {
    for (const field of JOB_PATCH_FIELDS) {
      if (Object.prototype.hasOwnProperty.call(body, field)) {
        throw new RequestError(400, `delete does not accept ${field}`);
      }
    }
    return { action: "delete", bot: body.bot, job: body.job };
  }
  const patch = jobPatchFromBody(body);
  if (actionInput === "create") {
    if (typeof body.schedule !== "string" || typeof body.prompt !== "string") {
      throw new RequestError(400, "schedule and prompt are required when creating a job");
    }
    return {
      action: "create",
      bot: body.bot,
      job: body.job,
      ...patch,
      schedule: body.schedule,
      prompt: body.prompt,
    };
  }
  if (Object.keys(patch).length === 0) {
    throw new RequestError(400, "update requires at least one job field or promptContent");
  }
  return { action: "update", bot: body.bot, job: body.job, ...patch };
}

function provisionInputFromBody(body: Record<string, unknown>): ProvisionBotInput {
  if (typeof body.name !== "string" || body.name.length === 0) {
    throw new RequestError(400, "name is required");
  }
  if (body.modelPolicy === undefined) {
    throw new RequestError(400, "modelPolicy is required");
  }
  if (!isRecord(body.charter) || typeof body.charter.content !== "string") {
    throw new RequestError(400, "charter.content is required");
  }
  if (!isRecord(body.runtime) || typeof body.runtime.adapter !== "string") {
    throw new RequestError(400, "runtime.adapter is required");
  }
  const input: ProvisionBotInput = {
    name: body.name,
    modelPolicy: body.modelPolicy as ProvisionBotInput["modelPolicy"],
    charter: {
      content: body.charter.content,
      ...(typeof body.charter.path === "string" && body.charter.path.length > 0
        ? { path: body.charter.path }
        : {}),
    },
    runtime: body.runtime as unknown as ProvisionBotInput["runtime"],
  };
  if (typeof body.repo === "string" && body.repo.length > 0) input.repo = body.repo;
  if (typeof body.githubIdentity === "string" && body.githubIdentity.length > 0) {
    input.githubIdentity = body.githubIdentity;
  }
  if (typeof body.forge === "string" && body.forge.length > 0) input.forge = body.forge;
  if (typeof body.gitHost === "string" && body.gitHost.length > 0) input.gitHost = body.gitHost;
  if (typeof body.identity === "string" && body.identity.length > 0) {
    input.identity = body.identity;
  }
  if (body.skills !== undefined) {
    if (!Array.isArray(body.skills)) {
      throw new RequestError(400, "skills must be a list");
    }
    input.skills = body.skills.map((entry) => {
      if (!isRecord(entry) || typeof entry.name !== "string") {
        throw new RequestError(400, "each skill grant needs a name");
      }
      if (entry.access !== "read-only" && entry.access !== "read-write") {
        throw new RequestError(400, "skill grant access must be read-only or read-write");
      }
      return { name: entry.name, access: entry.access };
    });
  }
  if (body.mcp !== undefined) {
    if (!isRecord(body.mcp) || !Array.isArray(body.mcp.servers)) {
      throw new RequestError(400, "mcp.servers must be a list");
    }
    input.mcp = { servers: body.mcp.servers as ProvisionBotInput["mcp"] extends infer T ? T extends { servers: infer S } ? S : never : never };
  }
  if (body.secrets !== undefined) {
    if (!Array.isArray(body.secrets)) {
      throw new RequestError(400, "secrets must be a list");
    }
    input.secrets = body.secrets.map((entry) => {
      if (!isRecord(entry) || typeof entry.name !== "string") {
        throw new RequestError(400, "each secret needs a name");
      }
      if (entry.value !== undefined && typeof entry.value !== "string") {
        throw new RequestError(400, "secret value must be a string");
      }
      if (entry.binding !== undefined && !isRecord(entry.binding)) {
        throw new RequestError(400, "secret binding must be an object");
      }
      return {
        name: entry.name,
        ...(typeof entry.value === "string" ? { value: entry.value } : {}),
        ...(isRecord(entry.binding)
          ? { binding: entry.binding as unknown as NonNullable<ProvisionBotInput["secrets"]>[number]["binding"] }
          : {}),
      };
    });
  }
  return input;
}

function tryLoadFold(foldRoot: string): Fold | null {
  try {
    return loadFold(foldRoot);
  } catch {
    return null;
  }
}

function activeAdapterId(options: ServerOptions): string {
  const explicit = options.adapter?.trim();
  if (explicit !== undefined && explicit.length > 0) return explicit;
  const fold = tryLoadFold(options.foldRoot);
  if (fold === null) return "local";
  const ids = [...new Set(fold.bots.map((bot) => bot.spec.runtime.adapter))].sort();
  if (ids.length === 1) return ids[0];
  if (ids.length > 1) return "mixed";
  return "local";
}

function createAdapterForFold(fold: Fold | null, options: ServerOptions): Adapter | string {
  const explicit = options.adapter?.trim();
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
    return `fold mixes adapters (${foldIds.join(", ")}); a server instance serves one adapter at a time`;
  }
  const unsupported = foldIds.filter((entry) => entry !== id);
  if (unsupported.length > 0) {
    return `unsupported adapter(s): ${unsupported.join(", ")}; available adapter: ${id}`;
  }
  if (id === "local") {
    return new LocalAdapter({ root: options.stateRoot, secretsDir: options.secretsDir });
  }
  const runner = options.runner ?? new LocalCommandRunner();
  if (id === "docker" || id === "ssh") {
    const dockerOptions: ConstructorParameters<typeof DockerAdapter>[0] = {
      id,
      root: options.stateRoot,
      secretsDir: options.secretsDir,
      runner,
    };
    if (options.remoteRuntimeRoot !== undefined) {
      dockerOptions.remoteRoot = options.remoteRuntimeRoot;
    }
    return new DockerAdapter(dockerOptions);
  }
  if (id === "orca") {
    return new OrcaAdapter({
      root: options.stateRoot,
      ...(options.secretsDir !== undefined ? { secretsDir: options.secretsDir } : {}),
      runner,
      ...(options.orcaContainers !== undefined ? { containers: options.orcaContainers } : {}),
      ...(options.orcaBin !== undefined ? { orcaBin: options.orcaBin } : {}),
      ...(options.orcaUser !== undefined ? { runtimeUser: options.orcaUser } : {}),
      ...(options.orcaAgent !== undefined ? { agent: options.orcaAgent } : {}),
    });
  }
  return `adapter "${id}" is not implemented; available adapters: local, docker, ssh, orca`;
}

const ORCA_RUNTIME_ROLLBACK_NOTE =
  "If a build or container fails, bots already recreated roll back to their previous image and the previous server tarball is restored. Other console actions stay untouched.";

function orcaRuntimeOptions(
  options: ServerOptions,
  fold: Fold | null,
): OrcaRuntimeManagerOptions {
  return {
    ...(options.runtimeRoot !== undefined ? { runtimeRoot: options.runtimeRoot } : {}),
    ...(fold !== null ? { fold } : {}),
    runner: options.runner ?? new LocalCommandRunner(),
    ...(options.orcaRuntimeFetch !== undefined ? { fetch: options.orcaRuntimeFetch } : {}),
    ...(options.orcaRuntimeClock !== undefined ? { clock: options.orcaRuntimeClock } : {}),
    ...(options.orcaRuntimeVerifyTimeoutMs !== undefined
      ? { verifyTimeoutMs: options.orcaRuntimeVerifyTimeoutMs }
      : {}),
    ...(options.orcaRuntimePollIntervalMs !== undefined
      ? { pollIntervalMs: options.orcaRuntimePollIntervalMs }
      : {}),
    ...(options.orcaRuntimeSleep !== undefined ? { sleep: options.orcaRuntimeSleep } : {}),
    stateRoot: options.stateRoot,
    ...(options.orcaBin !== undefined ? { orcaBin: options.orcaBin } : {}),
    ...(options.orcaUser !== undefined ? { runtimeUser: options.orcaUser } : {}),
  };
}

function orcaRuntimeAdapterIssue(options: ServerOptions): string | null {
  const id = activeAdapterId(options);
  return id === "orca"
    ? null
    : `Orca runtime updates require the orca adapter (active adapter: ${id})`;
}

function unsupportedOrcaRuntimeStatus(reason: string): OrcaRuntimeStatus {
  return {
    ok: true,
    supported: false,
    reason,
    warnings: [reason],
    latestVersion: null,
    targetVersion: null,
    targetSource: null,
    lastAppliedVersion: null,
    releaseError: null,
    updateAvailable: false,
    upToDate: false,
    checkedAt: new Date().toISOString(),
    base: null,
    bots: [],
  };
}

function unsupportedOrcaRuntimePreview(reason: string): OrcaRuntimeUpdatePreview {
  return {
    ...unsupportedOrcaRuntimeStatus(reason),
    preview: true,
    ready: false,
    rollbackNote: ORCA_RUNTIME_ROLLBACK_NOTE,
  };
}

function runtimeTargetFromBody(body: Record<string, unknown>): string | undefined {
  if (body.targetVersion === undefined || body.targetVersion === null) return undefined;
  if (typeof body.targetVersion !== "string" || body.targetVersion.trim().length === 0) {
    throw new RequestError(400, "targetVersion must be a non-empty string");
  }
  return body.targetVersion.trim();
}

async function validateSharedSelection(
  options: ServerOptions,
  fold: Fold,
  modelInput: string,
  effortInput: string | null | undefined,
): Promise<string | null> {
  const adapter = createAdapterForFold(fold, options);
  if (typeof adapter === "string") return null;
  let info;
  try {
    const snapshot = await adapter.inspect();
    info = snapshot.modelCatalogInfo;
  } catch {
    return null;
  }
  if (info === undefined || info.models.length === 0) return null;
  const model = modelInput.trim();
  const entry = info.models.find((candidate) => candidate.id === model);
  if (entry === undefined) {
    return `unknown model "${model}" is not in the live model catalog`;
  }
  const effort =
    effortInput === undefined
      ? (fold.sharedModelPolicy?.effort ?? null)
      : effortInput === null || effortInput.trim().length === 0
        ? null
        : effortInput.trim();
  if (effort !== null && entry.efforts.length > 0 && !entry.efforts.some((candidate) => candidate.value === effort)) {
    return `effort "${effort}" is not supported by model "${model}" (supported: ${entry.efforts.map((candidate) => candidate.value).join(", ")})`;
  }
  return null;
}

function adapterSecretStatus(
  adapter: Adapter,
  fold: Fold,
): Promise<SecretStatusRow[]> | null {
  const candidate = adapter as Adapter & {
    secretStatus?: (desired: Fold) => Promise<SecretStatusRow[]>;
  };
  if (typeof candidate.secretStatus !== "function") return null;
  return candidate.secretStatus(fold);
}

function adapterHistory(adapter: Adapter): HistoryEntry[] | null {
  const candidate = adapter as Adapter & { listHistory?: () => HistoryEntry[] };
  if (typeof candidate.listHistory !== "function") return null;
  return candidate.listHistory();
}

function adapterRestore(
  adapter: Adapter,
  bot: string,
  backup?: string,
): Promise<RestoreResult> | null {
  const candidate = adapter as Adapter & {
    restoreBackup?: (botName: string, backupRelative?: string) => Promise<RestoreResult>;
  };
  if (typeof candidate.restoreBackup !== "function") return null;
  return candidate.restoreBackup(bot, backup);
}

function adapterRestartInfo(adapter: Adapter, bot: string): Promise<RestartInfo> {
  const candidate = adapter as Adapter & {
    restartInfo?: (botName: string) => Promise<RestartInfo>;
  };
  if (typeof candidate.restartInfo !== "function") {
    return Promise.resolve({
      bot,
      adapter: adapter.id,
      supported: false,
      reason: `Restart is unavailable for the ${adapter.id} adapter — no container to restart.`,
    });
  }
  return candidate.restartInfo(bot);
}

function adapterRestart(adapter: Adapter, bot: string): Promise<RestartResult> {
  const candidate = adapter as Adapter & {
    restartBot?: (botName: string) => Promise<RestartResult>;
  };
  if (typeof candidate.restartBot !== "function") {
    throw new PlanError(
      `Restart is unavailable for the ${adapter.id} adapter — no container to restart.`,
    );
  }
  return candidate.restartBot(bot);
}

async function serveConsole(
  req: IncomingMessage,
  res: ServerResponse,
  consoleDir: string,
  pathname: string,
): Promise<void> {
  const root = path.resolve(consoleDir);
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    sendJson(res, 404, { ok: false, error: "Not found" });
    return;
  }
  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const target = path.resolve(root, relative);
  const rel = path.relative(root, target);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    sendJson(res, 404, { ok: false, error: "Not found" });
    return;
  }
  if (!existsSync(target) || !statSync(target).isFile()) {
    sendJson(res, 404, { ok: false, error: "Not found" });
    return;
  }
  const contentType = CONTENT_TYPES[path.extname(target)] ?? "application/octet-stream";
  const size = statSync(target).size;
  res.writeHead(200, {
    ...baseHeaders(),
    "content-type": contentType,
    "content-length": size,
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  createReadStream(target).pipe(res);
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: ServerOptions,
): Promise<void> {
  const method = req.method ?? "GET";
  const url = new URL(req.url ?? "/", "http://localhost");
  const pathname = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;

  if (!pathname.startsWith("/api/")) {
    if (method === "GET" || method === "HEAD") {
      if (options.consoleDir !== undefined) {
        await serveConsole(req, res, options.consoleDir, pathname);
        return;
      }
      if (pathname === "/") {
        sendJson(res, 200, {
          ok: true,
          name: "charterfold",
          message: "Charterfold API. Use /api/* or serve the console build.",
        });
        return;
      }
    }
    sendJson(res, 404, { ok: false, error: "Not found" });
    return;
  }

  // Health is intentionally unauthenticated so uptime probes keep working when
  // bearer-token auth is enabled. It leaks only ok/name/adapter.
  if (pathname === "/api/health") {
    if (method !== "GET") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    sendJson(res, 200, { ok: true, name: "charterfold", adapter: activeAdapterId(options) });
    return;
  }

  if (
    options.token !== undefined &&
    options.token.length > 0 &&
    !isAuthorized(req, options.token)
  ) {
    sendJson(res, 401, { ok: false, error: "Unauthorized" }, { "www-authenticate": "Bearer" });
    return;
  }

  if (pathname === "/api/orca-runtime") {
    if (method !== "GET") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    const issue = orcaRuntimeAdapterIssue(options);
    if (issue !== null) {
      sendJson(res, 200, unsupportedOrcaRuntimeStatus(issue));
      return;
    }
    const target = url.searchParams.get("target");
    const fold = tryLoadFold(options.foldRoot);
    const status = await getOrcaRuntimeStatus({
      ...orcaRuntimeOptions(options, fold),
      ...(target !== null && target.trim().length > 0 ? { targetVersion: target.trim() } : {}),
    });
    sendJson(res, 200, status);
    return;
  }

  if (pathname === "/api/orca-runtime/preview" || pathname === "/api/orca-runtime/update") {
    const isUpdate = pathname === "/api/orca-runtime/update";
    if (method !== "POST" && !(pathname === "/api/orca-runtime/preview" && method === "GET")) {
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    const issue = orcaRuntimeAdapterIssue(options);
    if (issue !== null) {
      if (isUpdate) {
        sendJson(res, 400, { ok: false, error: issue });
      } else {
        sendJson(res, 200, unsupportedOrcaRuntimePreview(issue));
      }
      return;
    }
    let body: Record<string, unknown> = {};
    if (method === "POST") {
      const parsed = await readJsonBody(req);
      if (!isRecord(parsed)) throw new RequestError(400, "JSON object body is required");
      body = parsed;
    }
    const queryTarget = url.searchParams.get("target");
    const targetVersion =
      runtimeTargetFromBody(body) ??
      (queryTarget !== null && queryTarget.trim().length > 0 ? queryTarget.trim() : undefined);
    const fold = tryLoadFold(options.foldRoot);
    const managerOptions = {
      ...orcaRuntimeOptions(options, fold),
      ...(targetVersion !== undefined ? { targetVersion } : {}),
    };
    if (!isUpdate) {
      const preview = await previewOrcaRuntimeUpdate(managerOptions);
      sendJson(res, 200, preview);
      return;
    }
    if (body.confirm !== true) {
      sendJson(res, 400, {
        ok: false,
        error: 'Updating the Orca runtime requires explicit confirmation: send {"confirm": true}',
      });
      return;
    }
    const result = await updateOrcaRuntime(managerOptions);
    sendJson(res, 200, result);
    return;
  }

  if (pathname === "/api/fold" || pathname === "/api/validate") {
    if (method !== "GET") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    const fold = loadFold(options.foldRoot);
    sendJson(res, 200, foldPayload(fold));
    return;
  }

  if (pathname === "/api/history") {
    if (method !== "GET") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    const fold = tryLoadFold(options.foldRoot);
    const adapter = createAdapterForFold(fold, options);
    if (typeof adapter === "string") {
      sendJson(res, 400, { ok: false, error: adapter });
      return;
    }
    const history = adapterHistory(adapter);
    if (history === null) {
      sendJson(res, 200, {
        ok: true,
        supported: false,
        history: [],
        summary: { total: 0 },
      });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      supported: true,
      history,
      summary: { total: history.length },
    });
    return;
  }

  if (pathname === "/api/models") {
    if (method !== "GET") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    const fold = tryLoadFold(options.foldRoot);
    const adapter = createAdapterForFold(fold, options);
    if (typeof adapter === "string") {
      sendJson(res, 400, { ok: false, error: adapter });
      return;
    }
    let info: ModelCatalogInfo | undefined;
    try {
      const snapshot = await adapter.inspect();
      info = snapshot.modelCatalogInfo;
    } catch (error) {
      const message = error instanceof Error ? error.message.split("\n")[0] : String(error);
      sendJson(res, 200, {
        ok: true,
        adapter: adapter.id,
        models: [],
        source: adapter.id,
        fetchedAt: null,
        error: message,
      });
      return;
    }
    if (info === undefined) {
      sendJson(res, 200, {
        ok: true,
        adapter: adapter.id,
        models: [],
        source: adapter.id,
        fetchedAt: null,
        error:
          adapter.id === "local"
            ? null
            : `no model catalog is available for the ${adapter.id} adapter`,
      });
      return;
    }
    sendJson(res, 200, { ok: true, adapter: adapter.id, ...info });
    return;
  }

  if (pathname === "/api/policy") {
    if (method !== "POST") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    const body = await readJsonBody(req);
    if (!isRecord(body) || body.confirm !== true) {
      sendJson(res, 400, {
        ok: false,
        error: 'Editing policy requires explicit confirmation: send {"confirm": true}',
      });
      return;
    }
    if (typeof body.model !== "string" || body.model.trim().length === 0) {
      sendJson(res, 400, { ok: false, error: "model is required" });
      return;
    }
    if (
      body.effort !== undefined &&
      body.effort !== null &&
      typeof body.effort !== "string"
    ) {
      sendJson(res, 400, { ok: false, error: "effort must be a string or null" });
      return;
    }
    const policyFold = tryLoadFold(options.foldRoot);
    if (policyFold !== null && policyFold.ok) {
      const validationError = await validateSharedSelection(
        options,
        policyFold,
        body.model,
        body.effort as string | null | undefined,
      );
      if (validationError !== null) {
        sendJson(res, 400, { ok: false, error: validationError });
        return;
      }
    }
    const result = editSharedModel(options.foldRoot, body.model, {
      stateRoot: options.stateRoot,
      ...(body.effort !== undefined ? { effort: body.effort as string | null } : {}),
    });
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  if (pathname === "/api/prompt") {
    if (method !== "GET") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    const selector = selectorFromBody({
      bot: url.searchParams.get("bot") ?? undefined,
      target: url.searchParams.get("target") ?? undefined,
      job: url.searchParams.get("job") ?? undefined,
    });
    const result = readPromptContent(options.foldRoot, selector);
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  if (pathname === "/api/prompt/preview" || pathname === "/api/prompt/edit") {
    if (method !== "POST") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    const body = await readJsonBody(req);
    if (!isRecord(body)) throw new RequestError(400, "JSON object body is required");
    if (typeof body.content !== "string") {
      throw new RequestError(400, "content must be a string");
    }
    const selector = selectorFromBody(body);
    if (pathname === "/api/prompt/preview") {
      const result = previewPromptEdit(options.foldRoot, selector, body.content);
      sendJson(res, 200, { ok: true, ...result });
      return;
    }
    if (body.confirm !== true) {
      sendJson(res, 400, {
        ok: false,
        error: 'Editing prompt requires explicit confirmation: send {"confirm": true}',
      });
      return;
    }
    const result = editPrompt(options.foldRoot, selector, body.content, {
      stateRoot: options.stateRoot,
    });
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  if (pathname === "/api/prompt/restore") {
    if (method !== "POST") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    const body = await readJsonBody(req);
    if (!isRecord(body)) throw new RequestError(400, "JSON object body is required");
    if (body.confirm !== true) {
      sendJson(res, 400, {
        ok: false,
        error: 'Restoring a prompt requires explicit confirmation: send {"confirm": true}',
      });
      return;
    }
    if (typeof body.bot !== "string" || body.bot.length === 0) {
      throw new RequestError(400, "bot is required");
    }
    if (body.backup !== undefined && typeof body.backup !== "string") {
      throw new RequestError(400, "backup must be a string");
    }
    const fold = tryLoadFold(options.foldRoot);
    const adapter = createAdapterForFold(fold, options);
    if (typeof adapter === "string") {
      sendJson(res, 400, { ok: false, error: adapter });
      return;
    }
    const restoring = adapterRestore(
      adapter,
      body.bot,
      typeof body.backup === "string" ? body.backup : undefined,
    );
    if (restoring === null) {
      sendJson(res, 400, {
        ok: false,
        error: `adapter "${adapter.id}" does not support prompt restore`,
      });
      return;
    }
    const result = await restoring;
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  if (
    pathname === "/api/prompt/rewrite" ||
    pathname === "/api/prompt/rewrite/stream" ||
    pathname === "/api/prompt/rewrite/apply"
  ) {
    if (method !== "POST") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    const body = await readJsonBody(req);
    if (!isRecord(body)) throw new RequestError(400, "JSON object body is required");
    if (pathname === "/api/prompt/rewrite/apply") {
      if (body.confirm !== true) {
        sendJson(res, 400, {
          ok: false,
          error: 'Applying prompt rewrites requires explicit confirmation: send {"confirm": true}',
        });
        return;
      }
      const proposals = rewriteApplyProposalsFromBody(body);
      const result = applyRewriteProposals(options.foldRoot, proposals, {
        stateRoot: options.stateRoot,
      });
      sendJson(res, 200, { ok: true, preview: false, ...result });
      return;
    }
    const request = rewriteRequestFromBody(body);
    const provider = rewriteProviderForServer(options);
    if (typeof provider === "string") {
      sendJson(res, 400, { ok: false, error: provider });
      return;
    }
    if (pathname === "/api/prompt/rewrite") {
      if (request.mode === "inspect" && body.confirm === true) {
        sendJson(res, 400, { ok: false, error: "confirm is only valid in rewrite mode" });
        return;
      }
      const started = Date.now();
      const result = await proposeRewrites(options.foldRoot, request, provider);
      try {
        writeRewriteRunLog(options.stateRoot, result, Date.now() - started);
      } catch {
        // Best-effort run log; never fail the request on log I/O.
      }
      sendJson(res, 200, { ok: true, preview: true, ...result });
      return;
    }
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) controller.abort();
    });
    res.writeHead(200, {
      ...baseHeaders(),
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
    });
    res.flushHeaders();
    const writeEvent = (event: unknown): void => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`${JSON.stringify(event)}\n`);
    };
    try {
      const started = Date.now();
      const result = await proposeRewrites(options.foldRoot, request, provider, {
        signal: controller.signal,
        onProgress: (event) => {
          writeEvent(event);
        },
      });
      try {
        writeRewriteRunLog(options.stateRoot, result, Date.now() - started);
      } catch {
        // Best-effort run log; never fail the stream on log I/O.
      }
    } catch (error) {
      if (controller.signal.aborted) {
        writeEvent({ type: "cancelled" });
      } else {
        const message = error instanceof Error ? error.message : String(error);
        writeEvent({ type: "error", error: message });
      }
    } finally {
      if (!res.writableEnded) res.end();
    }
    return;
  }

  if (pathname === "/api/capabilities") {
    if (method === "GET") {
      const listed = listCapabilities(options.foldRoot);
      const fold = tryLoadFold(options.foldRoot);
      const capabilities = listed.capabilities.map((capability) => {
        const usedBots = (fold?.bots ?? [])
          .filter((bot) => (bot.spec.runtime.image?.override?.tools ?? []).includes(capability.name))
          .map((bot) => bot.name)
          .sort();
        return { ...capability, usedBy: usedBots.length, usedBots };
      });
      sendJson(res, 200, {
        ok: listed.findings.filter((finding) => finding.severity === "error").length === 0,
        capabilities,
        findings: listed.findings,
      });
      return;
    }
    if (method !== "POST") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    const body = await readJsonBody(req);
    if (!isRecord(body)) throw new RequestError(400, "JSON object body is required");
    if (body.confirm !== true) {
      sendJson(res, 400, {
        ok: false,
        error: 'Saving capabilities requires explicit confirmation: send {"confirm": true}',
      });
      return;
    }
    if (!Array.isArray(body.capabilities)) {
      throw new RequestError(400, "capabilities must be a list");
    }
    const custom: CustomCapability[] = body.capabilities.map((entry) => {
      if (!isRecord(entry) || typeof entry.name !== "string") {
        throw new RequestError(400, "each capability needs a name");
      }
      const capability: CustomCapability = { name: entry.name };
      if (typeof entry.description === "string") capability.description = entry.description;
      if (isRecord(entry.install)) {
        capability.install = entry.install as CustomCapability["install"];
      }
      return capability;
    });
    const result = saveCapabilityCatalog(options.foldRoot, custom, {
      stateRoot: options.stateRoot,
    });
    sendJson(res, 200, result);
    return;
  }

  if (pathname === "/api/bot/config" || pathname === "/api/bot/config/preview") {
    if (pathname === "/api/bot/config" && method === "GET") {
      const bot = url.searchParams.get("bot");
      if (bot === null || bot === "") throw new RequestError(400, "bot query parameter is required");
      sendJson(res, 200, { ok: true, config: getBotConfig(options.foldRoot, bot) });
      return;
    }
    if (method !== "POST") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    const body = await readJsonBody(req);
    if (!isRecord(body)) throw new RequestError(400, "JSON object body is required");
    if (typeof body.bot !== "string" || body.bot.length === 0) {
      throw new RequestError(400, "bot is required");
    }
    const request = {
      metadata: isRecord(body.metadata) ? body.metadata : {},
      runtime: isRecord(body.runtime) ? body.runtime : {},
      modelPolicy: body.modelPolicy,
      mcpServers: Array.isArray(body.mcpServers) ? body.mcpServers : undefined,
      ...(Array.isArray(body.skills) ? { skills: body.skills } : {}),
      ...(Array.isArray(body.secretValues) ? { secretValues: body.secretValues } : {}),
      ...(typeof body.expectedSpecSha256 === "string"
        ? { expectedSpecSha256: body.expectedSpecSha256 }
        : {}),
    } as unknown as BotConfigUpdateRequest;
    if (pathname === "/api/bot/config/preview") {
      const preview = previewBotConfigUpdate(options.foldRoot, body.bot, request, {
        stateRoot: options.stateRoot,
        ...(options.secretsDir !== undefined ? { secretsDir: options.secretsDir } : {}),
      });
      sendJson(res, 200, preview);
      return;
    }
    if (body.confirm !== true) {
      sendJson(res, 400, {
        ok: false,
        error: 'Editing bot config requires explicit confirmation: send {"confirm": true}',
      });
      return;
    }
    const result = updateBotConfig(options.foldRoot, body.bot, request, {
      stateRoot: options.stateRoot,
      ...(options.secretsDir !== undefined ? { secretsDir: options.secretsDir } : {}),
    });
    sendJson(res, 200, result);
    return;
  }

  if (pathname === "/api/bot/restart") {
    const fold = loadFold(options.foldRoot);
    if (!fold.ok) {
      sendJson(res, 400, {
        ...foldPayload(fold),
        ok: false,
        error: "Fold validation failed",
      });
      return;
    }
    const adapter = createAdapterForFold(fold, options);
    if (typeof adapter === "string") {
      sendJson(res, 400, { ok: false, error: adapter });
      return;
    }
    if (method === "GET") {
      const bot = url.searchParams.get("bot");
      if (bot === null || bot === "") throw new RequestError(400, "bot query parameter is required");
      const foldBot = fold.bots.find((entry) => entry.name === bot);
      if (foldBot === undefined) throw new RequestError(400, `Bot "${bot}" not found in fold`);
      if (foldBot.spec.runtime.adapter !== adapter.id) {
        throw new RequestError(
          400,
          `Bot "${bot}" uses adapter "${foldBot.spec.runtime.adapter}", not "${adapter.id}"`,
        );
      }
      const info = await adapterRestartInfo(adapter, bot);
      sendJson(res, 200, { ok: true, ...info });
      return;
    }
    if (method !== "POST") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    const body = await readJsonBody(req);
    if (!isRecord(body) || body.confirm !== true) {
      sendJson(res, 400, {
        ok: false,
        error: 'Restarting a container requires explicit confirmation: send {"confirm": true}',
      });
      return;
    }
    if (typeof body.bot !== "string" || body.bot.length === 0) {
      throw new RequestError(400, "bot is required");
    }
    const bot = body.bot;
    const foldBot = fold.bots.find((entry) => entry.name === bot);
    if (foldBot === undefined) throw new RequestError(400, `Bot "${bot}" not found in fold`);
    if (foldBot.spec.runtime.adapter !== adapter.id) {
      throw new RequestError(
        400,
        `Bot "${bot}" uses adapter "${foldBot.spec.runtime.adapter}", not "${adapter.id}"`,
      );
    }
    const result = await adapterRestart(adapter, bot);
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  if (pathname === "/api/skills") {
    if (method === "GET") {
      const library = loadSkillsLibrary(options.foldRoot);
      sendJson(res, 200, {
        ok: library.findings.filter((finding) => finding.severity === "error").length === 0,
        skills: library.skills.map((skill) => ({
          name: skill.name,
          description: skill.description ?? "",
          path: skill.path,
          grants: skill.grants,
          ...(skill.content !== undefined ? { content: skill.content } : {}),
        })),
        findings: library.findings,
      });
      return;
    }
    if (method !== "POST") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    const body = await readJsonBody(req);
    if (!isRecord(body)) throw new RequestError(400, "JSON object body is required");
    if (body.confirm !== true) {
      sendJson(res, 400, {
        ok: false,
        error: 'Saving skills requires explicit confirmation: send {"confirm": true}',
      });
      return;
    }
    if (!Array.isArray(body.skills)) {
      throw new RequestError(400, "skills must be a list");
    }
    const skills: SkillDefinition[] = body.skills.map((entry) => {
      if (!isRecord(entry) || typeof entry.name !== "string") {
        throw new RequestError(400, "each skill needs a name");
      }
      const grants: SkillDefinition["grants"] = [];
      if (Array.isArray(entry.grants)) {
        for (const grant of entry.grants) {
          if (!isRecord(grant) || typeof grant.bot !== "string") continue;
          if (grant.access !== "read-only" && grant.access !== "read-write") {
            throw new RequestError(400, "skill grant access must be read-only or read-write");
          }
          grants.push({ bot: grant.bot, access: grant.access });
        }
      }
      return {
        name: entry.name,
        ...(typeof entry.description === "string" && entry.description.length > 0
          ? { description: entry.description }
          : {}),
        path: typeof entry.path === "string" && entry.path.length > 0
          ? entry.path
          : `skills/${entry.name}`,
        ...(typeof entry.content === "string" ? { content: entry.content } : {}),
        grants,
      };
    });
    const result = saveSkillsLibrary(options.foldRoot, skills, {
      stateRoot: options.stateRoot,
    });
    sendJson(res, 200, result);
    return;
  }

  if (pathname === "/api/mcp-presets") {
    if (method === "GET") {
      const mcpFold = tryLoadFold(options.foldRoot);
      if (mcpFold === null || !mcpFold.ok) {
        sendJson(res, 400, {
          ok: false,
          error: "Fold validation failed",
          ...(mcpFold !== null ? { findings: mcpFold.findings } : {}),
        });
        return;
      }
      const effective = resolveMcpConfig(mcpFold);
      const presets = (mcpFold.mcpDefaults ?? []).map((preset) => {
        const usedBots = mcpFold.bots
          .filter((bot) =>
            (effective.get(bot.name)?.servers ?? []).some((server) => server.name === preset.name),
          )
          .map((bot) => bot.name)
          .sort();
        return { ...preset, usedBy: usedBots.length, usedBots };
      });
      sendJson(res, 200, { ok: true, presets });
      return;
    }
    if (method !== "POST") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    const body = await readJsonBody(req);
    if (!isRecord(body)) throw new RequestError(400, "JSON object body is required");
    if (body.confirm !== true) {
      sendJson(res, 400, {
        ok: false,
        error: 'Saving MCP presets requires explicit confirmation: send {"confirm": true}',
      });
      return;
    }
    if (!Array.isArray(body.servers)) {
      throw new RequestError(400, "servers must be a list");
    }
    const servers = body.servers.map((entry) => {
      if (!isRecord(entry) || typeof entry.name !== "string") {
        throw new RequestError(400, "each MCP preset needs a name");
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
      return {
        name: entry.name,
        enabled: entry.enabled !== false,
        ...(typeof entry.command === "string" ? { command: entry.command } : {}),
        args: Array.isArray(entry.args)
          ? entry.args.filter((arg): arg is string => typeof arg === "string")
          : [],
        env,
      } satisfies McpServerEntry;
    });
    const result = saveMcpPresets(options.foldRoot, servers, {
      stateRoot: options.stateRoot,
    });
    sendJson(res, 200, result);
    return;
  }

  if (pathname === "/api/templates") {
    if (method !== "GET") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    try {
      const templates = listWorkloadTemplates(options.templatesDir).map((template) => ({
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
      }));
      sendJson(res, 200, { ok: true, templates });
    } catch (error) {
      if (error instanceof PlanError) {
        sendJson(res, 400, { ok: false, error: error.message });
        return;
      }
      throw error;
    }
    return;
  }

  if (pathname === "/api/bot/remove/preview" || pathname === "/api/bot/remove") {
    if (method !== "POST") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    const body = await readJsonBody(req);
    if (!isRecord(body)) throw new RequestError(400, "JSON object body is required");
    if (typeof body.bot !== "string" || body.bot.length === 0) {
      throw new RequestError(400, "bot is required");
    }
    const booleanFlag = (value: unknown, field: string): boolean | undefined => {
      if (value === undefined) return undefined;
      if (typeof value !== "boolean") {
        throw new RequestError(400, `${field} must be a boolean`);
      }
      return value;
    };
    const removeRuntime = booleanFlag(body.removeRuntime, "removeRuntime");
    const removeSecrets = booleanFlag(body.removeSecrets, "removeSecrets");
    const removeFold = tryLoadFold(options.foldRoot);
    const removeAdapter = createAdapterForFold(removeFold, options);
    if (typeof removeAdapter === "string") {
      sendJson(res, 400, { ok: false, error: removeAdapter });
      return;
    }
    const removeOptions = {
      ...(options.secretsDir !== undefined ? { secretsDir: options.secretsDir } : {}),
      adapter: removeAdapter,
      ...(removeRuntime !== undefined ? { removeRuntime } : {}),
      ...(removeSecrets !== undefined ? { removeSecrets } : {}),
    };
    if (pathname === "/api/bot/remove/preview") {
      const preview = await previewRemoveBot(options.foldRoot, body.bot, removeOptions);
      sendJson(res, 200, preview);
      return;
    }
    if (body.confirm !== true) {
      sendJson(res, 400, {
        ok: false,
        error: 'Removing a bot requires explicit confirmation: send {"confirm": true}',
      });
      return;
    }
    const result = await removeBot(options.foldRoot, body.bot, {
      stateRoot: options.stateRoot,
      ...removeOptions,
    });
    sendJson(res, 200, result);
    return;
  }

  if (pathname === "/api/provision/preview" || pathname === "/api/provision") {
    if (method !== "POST") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    const body = await readJsonBody(req);
    if (!isRecord(body)) throw new RequestError(400, "JSON object body is required");
    const input = provisionInputFromBody(body);
    const provisionOptions = {
      stateRoot: options.stateRoot,
      ...(options.secretsDir !== undefined ? { secretsDir: options.secretsDir } : {}),
    };
    if (pathname === "/api/provision/preview") {
      const preview = previewProvision(options.foldRoot, input, provisionOptions);
      sendJson(res, 200, preview);
      return;
    }
    if (body.confirm !== true) {
      sendJson(res, 400, {
        ok: false,
        error: 'Provisioning a bot requires explicit confirmation: send {"confirm": true}',
      });
      return;
    }
    const result = provisionBot(options.foldRoot, input, provisionOptions);
    sendJson(res, 200, result);
    return;
  }

  if (pathname === "/api/adopt") {
    const adoptFold = tryLoadFold(options.foldRoot);
    const adapter = createAdapterForFold(adoptFold, options);
    if (typeof adapter === "string") {
      sendJson(res, 400, { ok: false, error: adapter });
      return;
    }
    if (method === "GET") {
      const sharedModel = url.searchParams.get("sharedModel") ?? undefined;
      const sharedEffort = url.searchParams.get("sharedEffort") ?? undefined;
      const report = await previewAdoptionFromAdapter(options.foldRoot, adapter, {
        ...(sharedModel !== undefined && sharedModel !== "" ? { sharedModel } : {}),
        ...(sharedEffort !== undefined && sharedEffort !== "" ? { sharedEffort } : {}),
      });
      sendJson(res, 200, { ok: true, preview: true, report });
      return;
    }
    if (method !== "POST") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    const body = await readJsonBody(req);
    if (!isRecord(body)) throw new RequestError(400, "JSON object body is required");
    if (body.confirm !== true) {
      sendJson(res, 400, {
        ok: false,
        error: 'Adopting requires explicit confirmation: send {"confirm": true}',
      });
      return;
    }
    if (body.sharedModel !== undefined && typeof body.sharedModel !== "string") {
      throw new RequestError(400, "sharedModel must be a string");
    }
    if (body.sharedEffort !== undefined && typeof body.sharedEffort !== "string") {
      throw new RequestError(400, "sharedEffort must be a string");
    }
    const result = await adoptFromAdapter(options.foldRoot, adapter, {
      stateRoot: options.stateRoot,
      confirm: true,
      override: body.override === true,
      ...(typeof body.sharedModel === "string" ? { sharedModel: body.sharedModel } : {}),
      ...(typeof body.sharedEffort === "string" ? { sharedEffort: body.sharedEffort } : {}),
    });
    sendJson(res, 200, { ...result, ok: true, preview: false });
    return;
  }

  if (pathname === "/api/jobs") {
    if (method !== "GET") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    const bot = url.searchParams.get("bot") ?? undefined;
    const jobs = listJobs(options.foldRoot, bot !== undefined ? { bot } : {});
    sendJson(res, 200, {
      ok: true,
      jobs,
      summary: { total: jobs.length, bots: new Set(jobs.map((job) => job.bot)).size },
    });
    return;
  }

  if (pathname === "/api/job") {
    if (method !== "GET") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    const bot = url.searchParams.get("bot");
    const job = url.searchParams.get("job");
    if (bot === null || bot === "" || job === null || job === "") {
      throw new RequestError(400, "bot and job query parameters are required");
    }
    const found = getJob(options.foldRoot, bot, job);
    sendJson(res, 200, { ok: true, job: found });
    return;
  }

  if (
    pathname === "/api/job/preview" ||
    pathname === "/api/job/create" ||
    pathname === "/api/job/update" ||
    pathname === "/api/job/delete"
  ) {
    if (method !== "POST") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    const body = await readJsonBody(req);
    if (!isRecord(body)) throw new RequestError(400, "JSON object body is required");
    if (pathname === "/api/job/preview") {
      const request = jobRequestFromBody(body, body.action);
      const preview = previewJobMutation(options.foldRoot, request);
      sendJson(res, 200, { ok: true, ...preview });
      return;
    }
    if (body.confirm !== true) {
      sendJson(res, 400, {
        ok: false,
        error: 'Editing jobs requires explicit confirmation: send {"confirm": true}',
      });
      return;
    }
    const action = pathname.slice("/api/job/".length);
    const request = jobRequestFromBody(body, action);
    const editOptions = { stateRoot: options.stateRoot };
    const result =
      request.action === "create"
        ? createJob(options.foldRoot, request, editOptions)
        : request.action === "update"
          ? updateJob(options.foldRoot, request.bot, request.job, request, editOptions)
          : deleteJob(options.foldRoot, request.bot, request.job, editOptions);
    sendJson(res, 200, { ok: true, ...result });
    return;
  }

  if (
    pathname === "/api/plan" ||
    pathname === "/api/prompts" ||
    pathname === "/api/watch" ||
    pathname === "/api/secrets" ||
    pathname === "/api/apply"
  ) {
    if (pathname === "/api/apply" ? method !== "POST" : method !== "GET") {
      sendJson(res, 405, { ok: false, error: "Method not allowed" });
      return;
    }
    const fold = loadFold(options.foldRoot);
    if (!fold.ok) {
      sendJson(res, 400, {
        ...foldPayload(fold),
        ok: false,
        error: "Fold validation failed",
      });
      return;
    }
    const adapter = createAdapterForFold(fold, options);
    if (typeof adapter === "string") {
      sendJson(res, 400, { ok: false, error: adapter });
      return;
    }

    if (pathname === "/api/apply") {
      const body = await readJsonBody(req);
      if (!isRecord(body) || body.confirm !== true) {
        sendJson(res, 400, {
          ok: false,
          error: 'Apply requires explicit confirmation: send {"confirm": true}',
        });
        return;
      }
      const snapshot = await adapter.inspect();
      const actions = adapter.plan(fold, snapshot);
      const result = await adapter.apply(fold, actions);
      sendJson(res, 200, {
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
      });
      return;
    }

    if (pathname === "/api/plan") {
      const snapshot = await adapter.inspect();
      const actions = adapter.plan(fold, snapshot);
      const changes = actions.filter((action) => action.kind !== "no-op").length;
      sendJson(res, 200, {
        ok: true,
        actions,
        summary: { changes, noOps: actions.length - changes },
      });
      return;
    }

    if (pathname === "/api/prompts") {
      const diffs = await diffPrompts(fold, adapter);
      const summary = {
        total: diffs.length,
        same: diffs.filter((diff) => diff.status === "same").length,
        changed: diffs.filter((diff) => diff.status === "changed").length,
        missingLive: diffs.filter((diff) => diff.status === "missing-live").length,
        missingDesired: diffs.filter((diff) => diff.status === "missing-desired").length,
      };
      sendJson(res, 200, { ok: true, diffs, summary });
      return;
    }

    if (pathname === "/api/secrets") {
      const status = adapterSecretStatus(adapter, fold);
      if (status === null) {
        sendJson(res, 200, {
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
        });
        return;
      }
      const rows = await status;
      const summary = {
        total: rows.length,
        inSync: rows.filter((row) => row.status === "in-sync").length,
        rotate: rows.filter((row) => row.status === "rotate").length,
        missingSource: rows.filter((row) => row.status === "missing-source").length,
        missingRuntime: rows.filter((row) => row.status === "missing-runtime").length,
        unconfigured: rows.filter((row) => row.status === "unconfigured").length,
        orphan: rows.filter((row) => row.status === "orphan").length,
      };
      sendJson(res, 200, { ok: true, supported: true, secrets: rows, summary });
      return;
    }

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
    const now = new Date();
    const findings = runWatchChecks({ fold, snapshot, signals, drift, now });
    const alerts = await dispatchAlerts(findings, fold, { dryRun: true, now });
    const errors = findings.filter((finding) => finding.severity === "error").length;
    sendJson(res, 200, {
      ok: errors === 0,
      findings,
      alerts,
      summary: {
        bots: fold.bots.length,
        errors,
        warnings: findings.length - errors,
        alerts: alerts.length,
      },
    });
    return;
  }

  sendJson(res, 404, { ok: false, error: "Not found" });
}

export function createCharterfoldServer(options: ServerOptions): Server {
  return createHttpServer((req, res) => {
    handleRequest(req, res, options).catch((error: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (error instanceof RequestError) {
        sendJson(res, error.status, { ok: false, error: error.message });
        return;
      }
      if (error instanceof FoldInputError) {
        sendJson(res, 400, { ok: false, error: error.message });
        return;
      }
      if (error instanceof BotNotFoundError) {
        sendJson(res, 404, { ok: false, error: error.message });
        return;
      }
      if (error instanceof OrcaRuntimeUpdateError) {
        sendJson(res, 400, {
          ...error.result,
          ok: false,
          error: error.message,
        });
        return;
      }
      if (
        error instanceof PlanError ||
        error instanceof AgentConfigError ||
        error instanceof ProvisionError
      ) {
        sendJson(res, 400, { ok: false, error: error.message });
        return;
      }
      sendJson(res, 500, { ok: false, error: "Internal server error" });
    });
  });
}
