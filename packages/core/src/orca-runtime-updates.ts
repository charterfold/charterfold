import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { HistoryEntry } from "./adapter.ts";
import { LocalCommandRunner } from "./docker.ts";
import type { CommandRunner } from "./docker.ts";
import { PlanError } from "./plan.ts";
import { resolveJobModelPolicies, resolveModelPolicies } from "./policy.ts";
import type { Fold } from "./types.ts";
import { compareText } from "./util.ts";

export const ORCA_RUNTIME_MANIFEST = "manifest.json";
const DEFAULT_RELEASE_REPO = "stablyai/orca";
const DEFAULT_RELEASE_ASSET = "orca-server-linux-x64.tar.gz";
const DEFAULT_RELEASE_CHECKSUMS = "orca-server-sha256sums.txt";
const DEFAULT_VERIFY_TIMEOUT_MS = 60_000;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const VERSION_RE = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const IMAGE_REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const BOT_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;
const CONTAINER_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const AGENT_RE = /^[a-z0-9][a-z0-9._-]*$/;
const BUILD_ARG_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ASSET_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const TAG_PREFIX_RE = /^[A-Za-z0-9._-]*$/;
const ROLLBACK_NOTE =
  "If a build or container fails, bots already recreated roll back to their previous image and the previous server tarball is restored. Other console actions stay untouched.";

export interface OrcaRuntimeFetchResponse {
  ok: boolean;
  status: number;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  json?(): Promise<unknown>;
}

export type OrcaRuntimeFetch = (
  url: string,
  init?: { headers?: Record<string, string> },
) => Promise<OrcaRuntimeFetchResponse>;

export interface OrcaRuntimeManagerOptions {
  runtimeRoot?: string;
  fold?: Fold;
  runner?: CommandRunner;
  fetch?: OrcaRuntimeFetch;
  clock?: () => Date;
  actor?: string;
  stateRoot?: string;
  orcaBin?: string;
  runtimeUser?: string;
  targetVersion?: string;
  verifyTimeoutMs?: number;
  pollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface OrcaRuntimeBaseStatus {
  image: string;
  tag: string | null;
  context: string;
  dockerfile: string;
  tarball: string;
  tarballPresent: boolean;
  sourceUrl: string | null;
  checksumsUrl: string | null;
}

export interface OrcaRuntimeBotStatus {
  name: string;
  container: string;
  image: string;
  tag: string | null;
  context: string;
  dockerfile: string;
  composeFile: string;
  composeService: string;
  running: boolean;
  runningVersion: string | null;
  runningImage: string | null;
  targetVersion: string | null;
  updateNeeded: boolean;
  models: string[];
  warnings: string[];
}

export type OrcaRuntimeTargetSource = "explicit" | "latest" | null;

export interface OrcaRuntimeStatus {
  ok: true;
  supported: boolean;
  reason?: string;
  warnings: string[];
  latestVersion: string | null;
  targetVersion: string | null;
  targetSource: OrcaRuntimeTargetSource;
  lastAppliedVersion: string | null;
  releaseError: string | null;
  updateAvailable: boolean;
  upToDate: boolean;
  checkedAt: string;
  base: OrcaRuntimeBaseStatus | null;
  bots: OrcaRuntimeBotStatus[];
}

export interface OrcaRuntimeUpdatePreview extends OrcaRuntimeStatus {
  preview: true;
  ready: boolean;
  rollbackNote: string;
}

export interface OrcaRuntimeUpdateStep {
  step: string;
  status: "done" | "failed" | "skipped";
  bot?: string;
  message?: string;
}

export interface OrcaRuntimeRollbackOutcome {
  attempted: boolean;
  succeeded: boolean;
  restoredBots: string[];
  failedBots: string[];
  tarballRestored: boolean;
  manifestRestored: boolean;
  errors: string[];
}

export interface OrcaRuntimeUpdateBotResult {
  name: string;
  container: string;
  image: string;
  from: string | null;
  to: string;
  built: boolean;
  recreated: boolean;
  verified: boolean;
  rolledBack: boolean;
}

export interface OrcaRuntimeUpdateResult {
  ok: boolean;
  preview: false;
  supported: boolean;
  targetVersion: string;
  fromVersion: string | null;
  base: {
    image: string;
    tag: string;
    built: boolean;
    backupPath: string | null;
  };
  bots: OrcaRuntimeUpdateBotResult[];
  steps: OrcaRuntimeUpdateStep[];
  error?: { step: string; bot?: string; models?: string[]; message: string };
  rollback: OrcaRuntimeRollbackOutcome;
  historyRecorded: boolean;
  manifestUpdated: boolean;
  timestamp: string;
}

export class OrcaRuntimeUpdateError extends PlanError {
  readonly result: OrcaRuntimeUpdateResult;

  constructor(message: string, result: OrcaRuntimeUpdateResult) {
    super(message);
    this.name = "OrcaRuntimeUpdateError";
    this.result = result;
  }
}

interface ParsedManifestBase {
  image: string;
  context: string;
  contextAbs: string;
  dockerfile: string;
  dockerfileAbs: string;
  tarball: string;
  tarballAbs: string;
  versionArg: string;
}

interface ParsedManifestBot {
  name: string;
  image: string;
  context: string;
  contextAbs: string;
  dockerfile: string;
  dockerfileAbs: string;
  composeFile: string;
  composeFileAbs: string;
  composeService: string;
  container: string;
  baseArg: string;
  versionArg: string;
  agent: string;
  user?: string;
}

interface ParsedManifest {
  rootAbs: string;
  rootReal: string;
  manifestPath: string;
  manifestMode: number;
  raw: Record<string, unknown>;
  schemaVersion: 1;
  lastAppliedVersion: string | null;
  release: {
    repo: string;
    tagPrefix: string;
    asset: string;
    checksumsAsset: string;
  };
  base: ParsedManifestBase;
  bots: ParsedManifestBot[];
  verify: {
    timeoutMs?: number;
    pollIntervalMs?: number;
  };
}

interface BuildInputCheck {
  errors: string[];
  warnings: string[];
}

interface LiveContainerState {
  running: boolean;
  image: string | null;
  user: string;
  error?: string;
}

class StepFailure extends Error {
  readonly step: string;
  readonly bot?: string;
  readonly models?: string[];

  constructor(step: string, message: string, bot?: string, models?: string[]) {
    super(message);
    this.name = "StepFailure";
    this.step = step;
    if (bot !== undefined) this.bot = bot;
    if (models !== undefined) this.models = models;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function firstLine(text: string): string {
  return (text.trim().split("\n")[0] ?? "").slice(0, 240);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeVersion(raw: string, field: string): string {
  const trimmed = raw.trim();
  if (!VERSION_RE.test(trimmed)) {
    throw new PlanError(`${field} must be a valid Orca version (for example 1.4.329)`);
  }
  return trimmed.startsWith("v") ? trimmed.slice(1) : trimmed;
}

function requireString(
  raw: Record<string, unknown>,
  field: string,
  label: string,
  fallback?: string,
): string {
  const value = raw[field] === undefined ? fallback : raw[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new PlanError(`${label}.${field} must be a non-empty string`);
  }
  return value.trim();
}

function validateImageRepo(value: string, field: string): string {
  if (!IMAGE_REPO_RE.test(value) || value.includes("..")) {
    throw new PlanError(`${field} must be an image repository name without a tag`);
  }
  return value;
}

function validateBuildArg(value: string, field: string): string {
  if (!BUILD_ARG_RE.test(value)) {
    throw new PlanError(`${field} must be a valid build argument name`);
  }
  return value;
}

function nearestExistingAncestor(target: string): string {
  let cursor = target;
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return cursor;
}

function resolveContainedPath(
  rootAbs: string,
  rootReal: string,
  baseAbs: string,
  relative: string,
  field: string,
): string {
  if (
    typeof relative !== "string" ||
    relative.trim().length === 0 ||
    relative.includes("\0") ||
    path.isAbsolute(relative)
  ) {
    throw new PlanError(`${field} must be a relative path inside the runtime root`);
  }
  const normalized = relative.replace(/\\/g, "/");
  if (normalized.startsWith("/")) {
    throw new PlanError(`${field} must be a relative path inside the runtime root`);
  }
  const target = path.resolve(baseAbs, normalized);
  const withinBase = path.relative(baseAbs, target);
  if (withinBase === "" || withinBase === ".." || withinBase.startsWith(`..${path.sep}`) || path.isAbsolute(withinBase)) {
    const rootScoped = path.resolve(baseAbs) === path.resolve(rootAbs);
    throw new PlanError(
      `${field} escapes ${rootScoped ? "the runtime root" : "its build context"}`,
    );
  }
  const withinRoot = path.relative(rootAbs, target);
  if (withinRoot === "" || withinRoot === ".." || withinRoot.startsWith(`..${path.sep}`) || path.isAbsolute(withinRoot)) {
    throw new PlanError(`${field} escapes the runtime root`);
  }
  const existing = nearestExistingAncestor(target);
  const realExisting = realpathSync(existing);
  const suffix = path.relative(existing, target);
  const resolvedReal = path.resolve(realExisting, suffix);
  const realWithinRoot = path.relative(rootReal, resolvedReal);
  if (
    realWithinRoot === ".." ||
    realWithinRoot.startsWith(`..${path.sep}`) ||
    path.isAbsolute(realWithinRoot)
  ) {
    throw new PlanError(`${field} resolves outside the runtime root`);
  }
  return target;
}

function parseManifest(runtimeRoot: string): ParsedManifest {
  const rootAbs = path.resolve(runtimeRoot);
  if (!existsSync(rootAbs) || !statSync(rootAbs).isDirectory()) {
    throw new PlanError("the configured Orca runtime root directory does not exist");
  }
  const rootReal = realpathSync(rootAbs);
  const manifestPath = path.join(rootAbs, ORCA_RUNTIME_MANIFEST);
  if (!existsSync(manifestPath) || !statSync(manifestPath).isFile()) {
    throw new PlanError(`${ORCA_RUNTIME_MANIFEST} is missing from the configured runtime root`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
  } catch (error) {
    throw new PlanError(`${ORCA_RUNTIME_MANIFEST} is not valid JSON: ${firstLine(errorMessage(error))}`);
  }
  if (!isRecord(parsed)) {
    throw new PlanError(`${ORCA_RUNTIME_MANIFEST} must be a JSON object`);
  }
  if (parsed.schemaVersion !== 1) {
    throw new PlanError(`${ORCA_RUNTIME_MANIFEST} schemaVersion must be 1`);
  }

  const rawRelease = isRecord(parsed.release) ? parsed.release : {};
  const release = {
    repo:
      typeof rawRelease.repo === "string" && rawRelease.repo.trim().length > 0
        ? rawRelease.repo.trim()
        : DEFAULT_RELEASE_REPO,
    tagPrefix:
      typeof rawRelease.tagPrefix === "string"
        ? rawRelease.tagPrefix
        : "v",
    asset:
      typeof rawRelease.asset === "string" && rawRelease.asset.trim().length > 0
        ? rawRelease.asset.trim()
        : DEFAULT_RELEASE_ASSET,
    checksumsAsset:
      typeof rawRelease.checksumsAsset === "string" && rawRelease.checksumsAsset.trim().length > 0
        ? rawRelease.checksumsAsset.trim()
        : DEFAULT_RELEASE_CHECKSUMS,
  };
  if (!REPO_RE.test(release.repo)) {
    throw new PlanError("release.repo must be a GitHub owner/repo pair");
  }
  if (!TAG_PREFIX_RE.test(release.tagPrefix)) {
    throw new PlanError("release.tagPrefix must contain only tag-safe characters");
  }
  if (!ASSET_RE.test(release.asset)) {
    throw new PlanError("release.asset must be a safe asset filename");
  }
  if (!ASSET_RE.test(release.checksumsAsset)) {
    throw new PlanError("release.checksumsAsset must be a safe asset filename");
  }

  if (!isRecord(parsed.base)) {
    throw new PlanError("manifest.base must be a mapping");
  }
  const rawBase = parsed.base;
  const baseContext = requireString(rawBase, "context", "manifest.base");
  const baseContextAbs = resolveContainedPath(
    rootAbs,
    rootReal,
    rootAbs,
    baseContext,
    "manifest.base.context",
  );
  const baseDockerfile = requireString(rawBase, "dockerfile", "manifest.base", "Dockerfile");
  const baseDockerfileAbs = resolveContainedPath(
    rootAbs,
    rootReal,
    baseContextAbs,
    baseDockerfile,
    "manifest.base.dockerfile",
  );
  const baseTarball = requireString(rawBase, "tarball", "manifest.base");
  const baseTarballAbs = resolveContainedPath(
    rootAbs,
    rootReal,
    baseContextAbs,
    baseTarball,
    "manifest.base.tarball",
  );
  const baseImage = validateImageRepo(
    requireString(rawBase, "image", "manifest.base"),
    "manifest.base.image",
  );
  const baseVersionArg = validateBuildArg(
    typeof rawBase.versionArg === "string" && rawBase.versionArg.trim().length > 0
      ? rawBase.versionArg.trim()
      : "ORCA_VERSION",
    "manifest.base.versionArg",
  );
  const base: ParsedManifestBase = {
    image: baseImage,
    context: baseContext.replace(/\\/g, "/"),
    contextAbs: baseContextAbs,
    dockerfile: baseDockerfile.replace(/\\/g, "/"),
    dockerfileAbs: baseDockerfileAbs,
    tarball: baseTarball.replace(/\\/g, "/"),
    tarballAbs: baseTarballAbs,
    versionArg: baseVersionArg,
  };

  if (!Array.isArray(parsed.bots)) {
    throw new PlanError("manifest.bots must be a list");
  }
  const bots: ParsedManifestBot[] = [];
  const seenNames = new Set<string>();
  const seenContainers = new Set<string>();
  for (const [index, rawBot] of parsed.bots.entries()) {
    const label = `manifest.bots[${index}]`;
    if (!isRecord(rawBot)) throw new PlanError(`${label} must be a mapping`);
    const name = requireString(rawBot, "name", label);
    if (!BOT_NAME_RE.test(name)) {
      throw new PlanError(`${label}.name must be a lowercase bot identifier`);
    }
    if (seenNames.has(name)) throw new PlanError(`duplicate bot "${name}" in manifest.bots`);
    seenNames.add(name);
    const image = validateImageRepo(requireString(rawBot, "image", label), `${label}.image`);
    const context = requireString(rawBot, "context", label);
    const contextAbs = resolveContainedPath(rootAbs, rootReal, rootAbs, context, `${label}.context`);
    const dockerfile = requireString(rawBot, "dockerfile", label, "Dockerfile");
    const dockerfileAbs = resolveContainedPath(
      rootAbs,
      rootReal,
      contextAbs,
      dockerfile,
      `${label}.dockerfile`,
    );
    const composeFile = requireString(rawBot, "composeFile", label);
    const composeFileAbs = resolveContainedPath(
      rootAbs,
      rootReal,
      rootAbs,
      composeFile,
      `${label}.composeFile`,
    );
    const composeService =
      typeof rawBot.composeService === "string" && rawBot.composeService.trim().length > 0
        ? rawBot.composeService.trim()
        : "orca";
    if (!CONTAINER_RE.test(composeService)) {
      throw new PlanError(`${label}.composeService must be a safe service name`);
    }
    const container = requireString(rawBot, "container", label);
    if (!CONTAINER_RE.test(container)) {
      throw new PlanError(`${label}.container must be a safe container name`);
    }
    if (seenContainers.has(container)) {
      throw new PlanError(`duplicate container "${container}" in manifest.bots`);
    }
    seenContainers.add(container);
    const baseArg = validateBuildArg(
      typeof rawBot.baseArg === "string" && rawBot.baseArg.trim().length > 0
        ? rawBot.baseArg.trim()
        : "BASE_IMAGE",
      `${label}.baseArg`,
    );
    const versionArg = validateBuildArg(
      typeof rawBot.versionArg === "string" && rawBot.versionArg.trim().length > 0
        ? rawBot.versionArg.trim()
        : "ORCA_VERSION",
      `${label}.versionArg`,
    );
    const agent =
      typeof rawBot.agent === "string" && rawBot.agent.trim().length > 0
        ? rawBot.agent.trim()
        : "opencode";
    if (!AGENT_RE.test(agent)) throw new PlanError(`${label}.agent must be a safe agent id`);
    let user: string | undefined;
    if (rawBot.user !== undefined) {
      if (typeof rawBot.user !== "string" || rawBot.user.trim().length === 0) {
        throw new PlanError(`${label}.user must be a non-empty string`);
      }
      user = rawBot.user.trim();
    }
    bots.push({
      name,
      image,
      context: context.replace(/\\/g, "/"),
      contextAbs,
      dockerfile: dockerfile.replace(/\\/g, "/"),
      dockerfileAbs,
      composeFile: composeFile.replace(/\\/g, "/"),
      composeFileAbs,
      composeService,
      container,
      baseArg,
      versionArg,
      agent,
      ...(user !== undefined ? { user } : {}),
    });
  }
  bots.sort((a, b) => compareText(a.name, b.name));

  let lastAppliedVersion: string | null = null;
  if (parsed.lastAppliedVersion !== null && parsed.lastAppliedVersion !== undefined) {
    if (typeof parsed.lastAppliedVersion !== "string") {
      throw new PlanError("manifest.lastAppliedVersion must be a string");
    }
    lastAppliedVersion = normalizeVersion(parsed.lastAppliedVersion, "manifest.lastAppliedVersion");
  }
  let verifyTimeoutMs: number | undefined;
  let verifyPollIntervalMs: number | undefined;
  if (parsed.verify !== undefined) {
    if (!isRecord(parsed.verify)) throw new PlanError("manifest.verify must be a mapping");
    for (const [field, assign] of [
      ["timeoutMs", (value: number) => (verifyTimeoutMs = value)],
      ["pollIntervalMs", (value: number) => (verifyPollIntervalMs = value)],
    ] as const) {
      const value = parsed.verify[field];
      if (value === undefined) continue;
      if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
        throw new PlanError(`manifest.verify.${field} must be a positive integer`);
      }
      assign(value);
    }
  }

  return {
    rootAbs,
    rootReal,
    manifestPath,
    manifestMode: statSync(manifestPath).mode & 0o777,
    raw: parsed,
    schemaVersion: 1,
    lastAppliedVersion,
    release,
    base,
    bots,
    verify: {
      ...(verifyTimeoutMs !== undefined ? { timeoutMs: verifyTimeoutMs } : {}),
      ...(verifyPollIntervalMs !== undefined ? { pollIntervalMs: verifyPollIntervalMs } : {}),
    },
  };
}

function runtimeRunner(options: OrcaRuntimeManagerOptions): CommandRunner {
  return options.runner ?? new LocalCommandRunner();
}

function runtimeFetch(options: OrcaRuntimeManagerOptions): OrcaRuntimeFetch | undefined {
  if (options.fetch !== undefined) return options.fetch;
  const candidate = (globalThis as { fetch?: unknown }).fetch;
  return typeof candidate === "function" ? (candidate as OrcaRuntimeFetch) : undefined;
}

function runtimeClock(options: OrcaRuntimeManagerOptions): () => Date {
  return options.clock ?? (() => new Date());
}

function sleepFor(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function releaseUrls(
  manifest: ParsedManifest,
  targetVersion: string,
): { sourceUrl: string; checksumsUrl: string } {
  const tag = `${manifest.release.tagPrefix}${targetVersion}`;
  const base = `https://github.com/${manifest.release.repo}/releases/download/${tag}`;
  return {
    sourceUrl: `${base}/${manifest.release.asset}`,
    checksumsUrl: `${base}/${manifest.release.checksumsAsset}`,
  };
}

function configuredModelsByBot(fold: Fold | undefined): Map<string, string[]> {
  const result = new Map<string, Set<string>>();
  if (fold === undefined) return new Map();
  const ensure = (bot: string): Set<string> => {
    let set = result.get(bot);
    if (set === undefined) {
      set = new Set<string>();
      result.set(bot, set);
    }
    return set;
  };
  for (const policy of resolveModelPolicies(fold)) {
    if (typeof policy.model === "string" && policy.model.length > 0) {
      ensure(policy.bot).add(policy.model);
    }
  }
  for (const policy of resolveJobModelPolicies(fold)) {
    if (typeof policy.model === "string" && policy.model.length > 0) {
      ensure(policy.bot).add(policy.model);
    }
  }
  return new Map(
    [...result.entries()].map(([bot, models]) => [bot, [...models].sort(compareText)]),
  );
}

function checkBuildInputs(manifest: ParsedManifest): BuildInputCheck {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!existsSync(manifest.base.contextAbs) || !statSync(manifest.base.contextAbs).isDirectory()) {
    errors.push(`base context directory is missing: ${manifest.base.context}`);
  }
  if (
    !existsSync(manifest.base.dockerfileAbs) ||
    !statSync(manifest.base.dockerfileAbs).isFile()
  ) {
    errors.push(`base Dockerfile is missing: ${posixJoin(manifest.base.context, manifest.base.dockerfile)}`);
  }
  if (!existsSync(manifest.base.tarballAbs) || !statSync(manifest.base.tarballAbs).isFile()) {
    warnings.push(
      `base tarball is missing: ${posixJoin(manifest.base.context, manifest.base.tarball)} (update will download it)`,
    );
  }
  for (const bot of manifest.bots) {
    if (!existsSync(bot.contextAbs) || !statSync(bot.contextAbs).isDirectory()) {
      errors.push(`image context directory for bot "${bot.name}" is missing: ${bot.context}`);
    }
    if (!existsSync(bot.dockerfileAbs) || !statSync(bot.dockerfileAbs).isFile()) {
      errors.push(
        `Dockerfile for bot "${bot.name}" is missing: ${posixJoin(bot.context, bot.dockerfile)}`,
      );
    }
    if (!existsSync(bot.composeFileAbs) || !statSync(bot.composeFileAbs).isFile()) {
      errors.push(`compose file for bot "${bot.name}" is missing: ${bot.composeFile}`);
    }
  }
  return { errors, warnings };
}

function posixJoin(...parts: string[]): string {
  return path.posix.join(...parts.map((part) => part.replace(/\\/g, "/")));
}

async function fetchLatestReleaseVersion(
  fetchImpl: OrcaRuntimeFetch | undefined,
  manifest: ParsedManifest,
): Promise<string> {
  if (fetchImpl === undefined) {
    throw new PlanError("latest Orca release lookup requires a fetch implementation");
  }
  const url = `https://api.github.com/repos/${manifest.release.repo}/releases/latest`;
  let response: OrcaRuntimeFetchResponse;
  try {
    response = await fetchImpl(url, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "charterfold" },
    });
  } catch (error) {
    throw new PlanError(`latest Orca release lookup failed: ${firstLine(errorMessage(error))}`);
  }
  if (!response.ok) {
    throw new PlanError(`latest Orca release lookup failed (HTTP ${response.status})`);
  }
  let body: unknown;
  try {
    if (typeof response.json !== "function") {
      throw new Error("response has no JSON body");
    }
    body = await response.json();
  } catch (error) {
    throw new PlanError(`latest Orca release response was invalid: ${firstLine(errorMessage(error))}`);
  }
  if (!isRecord(body) || typeof body.tag_name !== "string" || body.tag_name.trim().length === 0) {
    throw new PlanError("latest Orca release response did not include tag_name");
  }
  let tag = body.tag_name.trim();
  if (
    manifest.release.tagPrefix.length > 0 &&
    tag.startsWith(manifest.release.tagPrefix)
  ) {
    tag = tag.slice(manifest.release.tagPrefix.length);
  } else if (tag.startsWith("v")) {
    tag = tag.slice(1);
  }
  return normalizeVersion(tag, "latest Orca release version");
}

async function inspectContainer(
  bot: ParsedManifestBot,
  options: OrcaRuntimeManagerOptions,
  runner: CommandRunner,
): Promise<LiveContainerState> {
  const result = await runner.run("docker", ["inspect", bot.container]);
  if (result.exitCode !== 0) {
    return {
      running: false,
      image: null,
      user: bot.user ?? options.runtimeUser ?? "node",
      error: `container "${bot.container}" is not available`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout) as unknown;
  } catch {
    return {
      running: false,
      image: null,
      user: bot.user ?? options.runtimeUser ?? "node",
      error: `docker inspect returned invalid JSON for container "${bot.container}"`,
    };
  }
  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  if (!isRecord(entry)) {
    return {
      running: false,
      image: null,
      user: bot.user ?? options.runtimeUser ?? "node",
      error: `container "${bot.container}" could not be inspected`,
    };
  }
  const state = isRecord(entry.State) ? entry.State : {};
  const config = isRecord(entry.Config) ? entry.Config : {};
  const running = state.Running === true;
  const image = typeof config.Image === "string" && config.Image.length > 0 ? config.Image : null;
  const user =
    typeof config.User === "string" && config.User.trim().length > 0
      ? config.User.trim()
      : bot.user ?? options.runtimeUser ?? "node";
  return { running, image, user };
}

async function readRunningVersion(
  bot: ParsedManifestBot,
  user: string,
  options: OrcaRuntimeManagerOptions,
  runner: CommandRunner,
): Promise<string | null> {
  const orcaBin = options.orcaBin ?? "orca-ide";
  const result = await runner.run("docker", [
    "exec",
    "-u",
    user,
    bot.container,
    orcaBin,
    "--version",
  ]);
  if (result.exitCode !== 0) return null;
  const match = /(?:^|\s)v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)/.exec(
    result.stdout.trim(),
  );
  return match?.[1] ?? null;
}

async function readModelCatalog(
  bot: ParsedManifestBot,
  user: string,
  options: OrcaRuntimeManagerOptions,
  runner: CommandRunner,
): Promise<{ models: Set<string> | null; error: string | null }> {
  const orcaBin = options.orcaBin ?? "orca-ide";
  const result = await runner.run("docker", [
    "exec",
    "-u",
    user,
    bot.container,
    orcaBin,
    "agent",
    "models",
    "--agent",
    bot.agent,
    "--json",
  ]);
  if (result.exitCode !== 0) {
    return { models: null, error: firstLine(result.stderr || result.stdout) || "catalog command failed" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout) as unknown;
  } catch {
    return { models: null, error: "model catalog returned invalid JSON" };
  }
  if (!isRecord(parsed) || parsed.ok === false) {
    return { models: null, error: "model catalog command failed" };
  }
  const resultObj = isRecord(parsed.result) ? parsed.result : {};
  if (!Array.isArray(resultObj.models)) {
    return { models: null, error: "model catalog did not include a models list" };
  }
  const models = new Set<string>();
  for (const model of resultObj.models) {
    if (isRecord(model) && typeof model.id === "string" && model.id.length > 0) {
      models.add(model.id);
    }
  }
  return { models, error: null };
}

function unsupportedStatus(
  reason: string,
  clock: () => Date,
): OrcaRuntimeStatus {
  const checkedAt = clock().toISOString();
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
    checkedAt,
    base: null,
    bots: [],
  };
}

async function buildStatusForManifest(
  manifest: ParsedManifest,
  options: OrcaRuntimeManagerOptions,
  clock: () => Date,
): Promise<OrcaRuntimeStatus> {
  const warnings: string[] = [];
  const fetchImpl = runtimeFetch(options);
  const runner = runtimeRunner(options);
  const inputCheck = checkBuildInputs(manifest);
  warnings.push(...inputCheck.warnings, ...inputCheck.errors);

  let explicitTarget: string | undefined;
  if (options.targetVersion !== undefined && options.targetVersion.trim().length > 0) {
    explicitTarget = normalizeVersion(options.targetVersion, "targetVersion");
  }
  let latestVersion: string | null = null;
  let releaseError: string | null = null;
  try {
    latestVersion = await fetchLatestReleaseVersion(fetchImpl, manifest);
  } catch (error) {
    releaseError = firstLine(errorMessage(error));
    warnings.push(releaseError);
  }
  const targetVersion = explicitTarget ?? latestVersion;
  const targetSource: OrcaRuntimeTargetSource = explicitTarget !== undefined
    ? "explicit"
    : latestVersion !== null
      ? "latest"
      : null;
  const urls = targetVersion !== null ? releaseUrls(manifest, targetVersion) : null;
  const baseTag =
    targetVersion !== null ? `${manifest.base.image}:${targetVersion}` : null;
  const base: OrcaRuntimeBaseStatus = {
    image: manifest.base.image,
    tag: baseTag,
    context: manifest.base.context,
    dockerfile: manifest.base.dockerfile,
    tarball: manifest.base.tarball,
    tarballPresent:
      existsSync(manifest.base.tarballAbs) && statSync(manifest.base.tarballAbs).isFile(),
    sourceUrl: urls?.sourceUrl ?? null,
    checksumsUrl: urls?.checksumsUrl ?? null,
  };

  const foldBots = new Map(
    (options.fold?.bots ?? []).map((bot) => [bot.name, bot] as const),
  );
  for (const botName of [...foldBots.keys()].sort(compareText)) {
    const foldBot = foldBots.get(botName);
    if (foldBot?.spec.runtime.adapter !== "orca") continue;
    if (!manifest.bots.some((entry) => entry.name === botName)) {
      warnings.push(`fold bot "${botName}" has no entry in the Orca runtime manifest`);
    }
  }
  const modelMap = configuredModelsByBot(options.fold);
  const bots: OrcaRuntimeBotStatus[] = [];
  for (const bot of manifest.bots) {
    const botWarnings: string[] = [];
    if (options.fold !== undefined && !foldBots.has(bot.name)) {
      botWarnings.push(`runtime manifest bot "${bot.name}" is not in the fold`);
    }
    if (!existsSync(bot.contextAbs) || !statSync(bot.contextAbs).isDirectory()) {
      botWarnings.push(`image context directory is missing: ${bot.context}`);
    }
    if (!existsSync(bot.dockerfileAbs) || !statSync(bot.dockerfileAbs).isFile()) {
      botWarnings.push(`Dockerfile is missing: ${posixJoin(bot.context, bot.dockerfile)}`);
    }
    if (!existsSync(bot.composeFileAbs) || !statSync(bot.composeFileAbs).isFile()) {
      botWarnings.push(`compose file is missing: ${bot.composeFile}`);
    }
    const live = await inspectContainer(bot, options, runner);
    if (live.error !== undefined) botWarnings.push(live.error);
    let runningVersion: string | null = null;
    if (live.running) {
      runningVersion = await readRunningVersion(bot, live.user, options, runner);
      if (runningVersion === null) {
        botWarnings.push(`container "${bot.container}" did not report an orca-ide version`);
      }
    } else if (live.error === undefined) {
      botWarnings.push(`container "${bot.container}" is not running`);
    }
    const targetTag = targetVersion !== null ? `${bot.image}:${targetVersion}` : null;
    const updateNeeded =
      targetVersion !== null && (runningVersion !== targetVersion || !live.running);
    bots.push({
      name: bot.name,
      container: bot.container,
      image: bot.image,
      tag: targetTag,
      context: bot.context,
      dockerfile: bot.dockerfile,
      composeFile: bot.composeFile,
      composeService: bot.composeService,
      running: live.running,
      runningVersion,
      runningImage: live.image,
      targetVersion,
      updateNeeded,
      models: modelMap.get(bot.name) ?? [],
      warnings: botWarnings,
    });
    warnings.push(...botWarnings);
  }
  const manifestLag =
    targetVersion !== null && manifest.lastAppliedVersion !== targetVersion;
  const hasDrift = bots.some((bot) => bot.updateNeeded);
  const updateAvailable = targetVersion !== null && (hasDrift || manifestLag);
  const upToDate = targetVersion !== null && !hasDrift && !manifestLag;
  return {
    ok: true,
    supported: true,
    warnings,
    latestVersion,
    targetVersion,
    targetSource,
    lastAppliedVersion: manifest.lastAppliedVersion,
    releaseError,
    updateAvailable,
    upToDate,
    checkedAt: clock().toISOString(),
    base,
    bots,
  };
}

export async function getOrcaRuntimeStatus(
  options: OrcaRuntimeManagerOptions,
): Promise<OrcaRuntimeStatus> {
  const clock = runtimeClock(options);
  if (options.runtimeRoot === undefined || options.runtimeRoot.trim().length === 0) {
    return unsupportedStatus(
      "Orca runtime root is not configured (--runtime-root or CHARTERFOLD_RUNTIME_ROOT)",
      clock,
    );
  }
  let manifest: ParsedManifest;
  try {
    manifest = parseManifest(options.runtimeRoot);
  } catch (error) {
    return unsupportedStatus(firstLine(errorMessage(error)), clock);
  }
  return buildStatusForManifest(manifest, options, clock);
}

export async function previewOrcaRuntimeUpdate(
  options: OrcaRuntimeManagerOptions,
): Promise<OrcaRuntimeUpdatePreview> {
  const status = await getOrcaRuntimeStatus(options);
  let ready = false;
  if (status.supported && status.targetVersion !== null) {
    try {
      const manifest = parseManifest(options.runtimeRoot as string);
      const inputs = checkBuildInputs(manifest);
      ready =
        inputs.errors.length === 0 &&
        (options.targetVersion !== undefined || status.releaseError === null);
    } catch {
      ready = false;
    }
  }
  return {
    ...status,
    preview: true,
    ready,
    rollbackNote: ROLLBACK_NOTE,
  };
}

function tarballBackupPath(manifest: ParsedManifest): string {
  return `${manifest.base.tarballAbs}.previous`;
}

function displayRelativePath(rootAbs: string, targetAbs: string): string {
  return path.relative(rootAbs, targetAbs).split(path.sep).join("/");
}

function writeFileAtomic(filePath: string, data: string | Buffer, mode: number): void {
  const dir = path.dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  writeFileSync(temp, data, { mode });
  chmodSync(temp, mode);
  try {
    renameSync(temp, filePath);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

function parseChecksums(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+?)\s*$/.exec(trimmed);
    if (!match) continue;
    const name = path.posix.basename(match[2].trim());
    map.set(name, match[1].toLowerCase());
  }
  return map;
}

async function fetchReleaseFile(
  fetchImpl: OrcaRuntimeFetch | undefined,
  url: string,
  label: string,
): Promise<OrcaRuntimeFetchResponse> {
  if (fetchImpl === undefined) {
    throw new StepFailure("download", `cannot download ${label}: no fetch implementation is available`);
  }
  let response: OrcaRuntimeFetchResponse;
  try {
    response = await fetchImpl(url, { headers: { "User-Agent": "charterfold" } });
  } catch (error) {
    throw new StepFailure("download", `failed to download ${label}: ${firstLine(errorMessage(error))}`);
  }
  if (!response.ok) {
    throw new StepFailure("download", `failed to download ${label} (HTTP ${response.status})`);
  }
  return response;
}

async function downloadVerifiedTarball(
  manifest: ParsedManifest,
  targetVersion: string,
  options: OrcaRuntimeManagerOptions,
): Promise<{ bytes: Buffer; sourceUrl: string; checksumsUrl: string }> {
  const urls = releaseUrls(manifest, targetVersion);
  const fetchImpl = runtimeFetch(options);
  const checksumsResponse = await fetchReleaseFile(
    fetchImpl,
    urls.checksumsUrl,
    manifest.release.checksumsAsset,
  );
  let checksumsText: string;
  try {
    checksumsText = await checksumsResponse.text();
  } catch (error) {
    throw new StepFailure(
      "download",
      `failed to read ${manifest.release.checksumsAsset}: ${firstLine(errorMessage(error))}`,
    );
  }
  const expected = parseChecksums(checksumsText).get(path.posix.basename(manifest.release.asset));
  if (expected === undefined) {
    throw new StepFailure(
      "verify-checksum",
      `checksum file does not contain ${manifest.release.asset}`,
    );
  }
  const tarballResponse = await fetchReleaseFile(
    fetchImpl,
    urls.sourceUrl,
    manifest.release.asset,
  );
  let bytes: Buffer;
  try {
    bytes = Buffer.from(await tarballResponse.arrayBuffer());
  } catch (error) {
    throw new StepFailure(
      "download",
      `failed to read ${manifest.release.asset}: ${firstLine(errorMessage(error))}`,
    );
  }
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (actual !== expected) {
    throw new StepFailure(
      "verify-checksum",
      `SHA-256 mismatch for ${manifest.release.asset}`,
    );
  }
  return { bytes, ...urls };
}

function replaceTarball(
  manifest: ParsedManifest,
  bytes: Buffer,
  backupAbs: string,
): { backupPath: string | null } {
  const oldExists =
    existsSync(manifest.base.tarballAbs) && statSync(manifest.base.tarballAbs).isFile();
  let backupPath: string | null = null;
  if (oldExists) {
    const backupTemp = `${backupAbs}.tmp-${process.pid}-${Date.now()}`;
    copyFileSync(manifest.base.tarballAbs, backupTemp);
    chmodSync(backupTemp, 0o600);
    renameSync(backupTemp, backupAbs);
    backupPath = displayRelativePath(manifest.rootAbs, backupAbs);
  }
  const temp = `${manifest.base.tarballAbs}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, bytes, { mode: 0o644 });
  chmodSync(temp, 0o644);
  try {
    renameSync(temp, manifest.base.tarballAbs);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
  return { backupPath };
}

function restoreTarball(
  manifest: ParsedManifest,
  backupAbs: string,
  hadPrevious: boolean,
): void {
  if (hadPrevious) {
    if (!existsSync(backupAbs)) {
      throw new Error("previous tarball backup is missing");
    }
    const temp = `${manifest.base.tarballAbs}.restore-${process.pid}-${Date.now()}`;
    copyFileSync(backupAbs, temp);
    chmodSync(temp, 0o644);
    renameSync(temp, manifest.base.tarballAbs);
    return;
  }
  rmSync(manifest.base.tarballAbs, { force: true });
}

function composeArgs(bot: ParsedManifestBot): string[] {
  return [
    "compose",
    "-f",
    bot.composeFileAbs,
    "up",
    "-d",
    "--no-build",
    "--force-recreate",
    bot.composeService,
  ];
}

function composeEnv(
  version: string,
  image: string,
  baseImage: string,
): Record<string, string> {
  return {
    ORCA_VERSION: version,
    ORCA_IMAGE: image,
    ORCA_BASE_IMAGE: `${baseImage}:${version}`,
  };
}

async function verifyRecreatedBot(
  manifest: ParsedManifest,
  bot: ParsedManifestBot,
  user: string,
  targetVersion: string,
  models: string[],
  options: OrcaRuntimeManagerOptions,
  runner: CommandRunner,
): Promise<void> {
  const timeoutMs =
    options.verifyTimeoutMs ??
    manifest.verify.timeoutMs ??
    DEFAULT_VERIFY_TIMEOUT_MS;
  const pollIntervalMs =
    options.pollIntervalMs ??
    manifest.verify.pollIntervalMs ??
    DEFAULT_POLL_INTERVAL_MS;
  const sleep = options.sleep ?? sleepFor;
  const attempts = Math.max(1, Math.ceil(timeoutMs / Math.max(1, pollIntervalMs)));
  let lastVersion: string | null = null;
  let lastMissing: string[] = [...models];
  let catalogEverSucceeded = false;
  let lastCatalogError: string | null = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    lastVersion = await readRunningVersion(bot, user, options, runner);
    if (lastVersion === targetVersion) {
      if (models.length === 0) return;
      const catalog = await readModelCatalog(bot, user, options, runner);
      if (catalog.error === null && catalog.models !== null) {
        catalogEverSucceeded = true;
        lastMissing = models.filter((model) => !catalog.models?.has(model));
        if (lastMissing.length === 0) return;
      } else {
        lastCatalogError = catalog.error;
      }
    }
    if (attempt < attempts - 1) await sleep(pollIntervalMs);
  }
  if (lastVersion !== targetVersion) {
    throw new StepFailure(
      "verify",
      `verify failed for bot "${bot.name}": container did not report Orca ${targetVersion}${lastVersion !== null ? ` (last saw ${lastVersion})` : ""}`,
      bot.name,
    );
  }
  if (models.length > 0) {
    const missing = lastMissing.length > 0 ? lastMissing : models;
    const reason =
      catalogEverSucceeded
        ? `model catalog missing configured model(s): ${missing.join(", ")}`
        : `model catalog did not become ready for configured model(s): ${missing.join(", ")}${lastCatalogError ? ` (${lastCatalogError})` : ""}`;
    throw new StepFailure(
      "verify",
      `verify failed for bot "${bot.name}": ${reason}`,
      bot.name,
      missing,
    );
  }
}

function historyRootFor(manifest: ParsedManifest, options: OrcaRuntimeManagerOptions): string {
  return options.stateRoot !== undefined && options.stateRoot.trim().length > 0
    ? path.resolve(options.stateRoot)
    : path.join(manifest.rootAbs, "state");
}

function appendRuntimeHistory(
  manifest: ParsedManifest,
  options: OrcaRuntimeManagerOptions,
  entry: HistoryEntry,
): void {
  const root = historyRootFor(manifest, options);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const file = path.join(root, "history.jsonl");
  appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
}

export async function updateOrcaRuntime(
  options: OrcaRuntimeManagerOptions,
): Promise<OrcaRuntimeUpdateResult> {
  const clock = runtimeClock(options);
  const timestamp = clock().toISOString();
  if (options.runtimeRoot === undefined || options.runtimeRoot.trim().length === 0) {
    throw new PlanError(
      "Orca runtime root is not configured (--runtime-root or CHARTERFOLD_RUNTIME_ROOT)",
    );
  }
  const manifest = parseManifest(options.runtimeRoot);
  const runner = runtimeRunner(options);
  const fetchImpl = runtimeFetch(options);
  const explicitVersion =
    options.targetVersion !== undefined && options.targetVersion.trim().length > 0
      ? normalizeVersion(options.targetVersion, "targetVersion")
      : undefined;
  const targetVersion =
    explicitVersion ?? (await fetchLatestReleaseVersion(fetchImpl, manifest));
  const inputCheck = checkBuildInputs(manifest);
  if (inputCheck.errors.length > 0) {
    throw new PlanError(`Cannot update Orca runtime: ${inputCheck.errors.join("; ")}`);
  }

  const previous = new Map<
    string,
    { runningVersion: string; runningImage: string; user: string }
  >();
  for (const bot of manifest.bots) {
    const live = await inspectContainer(bot, options, runner);
    if (!live.running) {
      throw new PlanError(
        `Cannot update Orca runtime: container "${bot.container}" for bot "${bot.name}" is not running`,
      );
    }
    if (live.image === null || live.image.length === 0) {
      throw new PlanError(
        `Cannot update Orca runtime: container "${bot.container}" for bot "${bot.name}" has no inspectable image`,
      );
    }
    const runningVersion = await readRunningVersion(bot, live.user, options, runner);
    if (runningVersion === null) {
      throw new PlanError(
        `Cannot update Orca runtime: container "${bot.container}" for bot "${bot.name}" did not report an orca-ide version`,
      );
    }
    previous.set(bot.name, {
      runningVersion,
      runningImage: live.image,
      user: live.user,
    });
  }

  const baseTag = `${manifest.base.image}:${targetVersion}`;
  const modelMap = configuredModelsByBot(options.fold);
  const fromVersion = manifest.lastAppliedVersion;
  const backupAbs = tarballBackupPath(manifest);
  const backupDisplay = displayRelativePath(manifest.rootAbs, backupAbs);
  const oldTarballExisted =
    existsSync(manifest.base.tarballAbs) && statSync(manifest.base.tarballAbs).isFile();
  const oldManifestText = readFileSync(manifest.manifestPath, "utf8");
  const steps: OrcaRuntimeUpdateStep[] = [];
  const botResults = new Map<string, OrcaRuntimeUpdateBotResult>();
  for (const bot of manifest.bots) {
    botResults.set(bot.name, {
      name: bot.name,
      container: bot.container,
      image: bot.image,
      from: previous.get(bot.name)?.runningVersion ?? null,
      to: targetVersion,
      built: false,
      recreated: false,
      verified: false,
      rolledBack: false,
    });
  }

  let tarballReplaced = false;
  let tarballBackupCreated = false;
  let manifestUpdated = false;
  let historyRecorded = false;
  let currentStep = "download";
  let currentBot: string | undefined;
  const attemptedBots: ParsedManifestBot[] = [];

  const rollback = async (): Promise<OrcaRuntimeRollbackOutcome> => {
    const restoredBots: string[] = [];
    const failedBots: string[] = [];
    const errors: string[] = [];
    for (const bot of [...attemptedBots].reverse()) {
      const prev = previous.get(bot.name);
      if (prev === undefined) {
        failedBots.push(bot.name);
        errors.push(`rollback bot "${bot.name}" has no recorded previous version`);
        continue;
      }
      const result = await runner.run("docker", composeArgs(bot), {
        env: composeEnv(prev.runningVersion, prev.runningImage, manifest.base.image),
      });
      if (result.exitCode === 0) {
        restoredBots.push(bot.name);
        const botResult = botResults.get(bot.name);
        if (botResult !== undefined) botResult.rolledBack = true;
      } else {
        failedBots.push(bot.name);
        errors.push(
          `rollback bot "${bot.name}" failed: ${firstLine(result.stderr || result.stdout)}`,
        );
      }
    }
    let tarballRestored = !tarballReplaced;
    if (tarballReplaced) {
      try {
        restoreTarball(manifest, backupAbs, oldTarballExisted);
        tarballRestored = true;
      } catch (error) {
        tarballRestored = false;
        errors.push(`restore tarball failed: ${firstLine(errorMessage(error))}`);
      }
    }
    let manifestRestored = !manifestUpdated;
    if (manifestUpdated) {
      try {
        writeFileAtomic(manifest.manifestPath, oldManifestText, manifest.manifestMode);
        manifestRestored = true;
      } catch (error) {
        manifestRestored = false;
        errors.push(`restore manifest failed: ${firstLine(errorMessage(error))}`);
      }
    }
    const attempted =
      attemptedBots.length > 0 || tarballReplaced || manifestUpdated;
    const succeeded =
      !attempted ||
      (errors.length === 0 &&
        failedBots.length === 0 &&
        (!tarballReplaced || tarballRestored) &&
        (!manifestUpdated || manifestRestored));
    return {
      attempted,
      succeeded,
      restoredBots,
      failedBots,
      tarballRestored,
      manifestRestored,
      errors,
    };
  };

  try {
    currentStep = "download";
    const downloaded = await downloadVerifiedTarball(manifest, targetVersion, options);
    steps.push({ step: "download", status: "done" });
    steps.push({ step: "verify-checksum", status: "done" });
    currentStep = "replace-tarball";
    try {
      const replaced = replaceTarball(manifest, downloaded.bytes, backupAbs);
      tarballReplaced = true;
      tarballBackupCreated = replaced.backupPath !== null || oldTarballExisted;
    } catch (error) {
      throw new StepFailure("replace-tarball", firstLine(errorMessage(error)));
    }
    steps.push({ step: "replace-tarball", status: "done" });

    currentStep = "base-build";
    const baseBuild = await runner.run("docker", [
      "build",
      "-t",
      baseTag,
      "--build-arg",
      `${manifest.base.versionArg}=${targetVersion}`,
      "-f",
      manifest.base.dockerfileAbs,
      manifest.base.contextAbs,
    ]);
    if (baseBuild.exitCode !== 0) {
      throw new StepFailure(
        "base-build",
        `base-build failed (exit ${baseBuild.exitCode}): ${firstLine(baseBuild.stderr || baseBuild.stdout)}`,
      );
    }
    steps.push({ step: "base-build", status: "done" });

    for (const bot of manifest.bots) {
      currentStep = "bot-build";
      currentBot = bot.name;
      const botTag = `${bot.image}:${targetVersion}`;
      const build = await runner.run("docker", [
        "build",
        "-t",
        botTag,
        "--build-arg",
        `${bot.baseArg}=${baseTag}`,
        "--build-arg",
        `${bot.versionArg}=${targetVersion}`,
        "-f",
        bot.dockerfileAbs,
        bot.contextAbs,
      ]);
      if (build.exitCode !== 0) {
        throw new StepFailure(
          "bot-build",
          `bot-build failed for bot "${bot.name}" (exit ${build.exitCode}): ${firstLine(build.stderr || build.stdout)}`,
          bot.name,
        );
      }
      const botResult = botResults.get(bot.name);
      if (botResult !== undefined) botResult.built = true;
      steps.push({ step: "bot-build", status: "done", bot: bot.name });
    }

    for (const bot of manifest.bots) {
      currentStep = "recreate";
      currentBot = bot.name;
      attemptedBots.push(bot);
      const image = `${bot.image}:${targetVersion}`;
      const up = await runner.run("docker", composeArgs(bot), {
        env: composeEnv(targetVersion, image, manifest.base.image),
      });
      if (up.exitCode !== 0) {
        throw new StepFailure(
          "recreate",
          `recreate failed for bot "${bot.name}" (exit ${up.exitCode}): ${firstLine(up.stderr || up.stdout)}`,
          bot.name,
        );
      }
      const botResult = botResults.get(bot.name);
      if (botResult !== undefined) botResult.recreated = true;
      steps.push({ step: "recreate", status: "done", bot: bot.name });
    }

    for (const bot of manifest.bots) {
      currentStep = "verify";
      currentBot = bot.name;
      const prev = previous.get(bot.name);
      await verifyRecreatedBot(
        manifest,
        bot,
        prev?.user ?? bot.user ?? options.runtimeUser ?? "node",
        targetVersion,
        modelMap.get(bot.name) ?? [],
        options,
        runner,
      );
      const botResult = botResults.get(bot.name);
      if (botResult !== undefined) botResult.verified = true;
      steps.push({ step: "verify", status: "done", bot: bot.name });
    }

    currentStep = "manifest";
    currentBot = undefined;
    const nextManifest = {
      ...manifest.raw,
      lastAppliedVersion: targetVersion,
    };
    try {
      writeFileAtomic(
        manifest.manifestPath,
        `${JSON.stringify(nextManifest, null, 2)}\n`,
        manifest.manifestMode,
      );
      manifestUpdated = true;
    } catch (error) {
      throw new StepFailure("manifest", `manifest update failed: ${firstLine(errorMessage(error))}`);
    }
    steps.push({ step: "manifest", status: "done" });

    currentStep = "history";
    const historyEntry: HistoryEntry = {
      timestamp,
      actor: options.actor ?? process.env.USER ?? "unknown",
      action: "update-orca-runtime",
      changedBots: manifest.bots.map((bot) => bot.name).sort(compareText),
      actions: [],
      backups: tarballBackupCreated ? [backupDisplay] : [],
      runtimeUpdate: {
        fromVersion,
        toVersion: targetVersion,
        baseImage: baseTag,
        bots: manifest.bots.map((bot) => ({
          name: bot.name,
          container: bot.container,
          image: `${bot.image}:${targetVersion}`,
          from: previous.get(bot.name)?.runningVersion ?? null,
          to: targetVersion,
        })),
      },
    };
    try {
      appendRuntimeHistory(manifest, options, historyEntry);
      historyRecorded = true;
    } catch (error) {
      throw new StepFailure("history", `history append failed: ${firstLine(errorMessage(error))}`);
    }
    steps.push({ step: "history", status: "done" });

    const noRollback: OrcaRuntimeRollbackOutcome = {
      attempted: false,
      succeeded: true,
      restoredBots: [],
      failedBots: [],
      tarballRestored: false,
      manifestRestored: true,
      errors: [],
    };
    return {
      ok: true,
      preview: false,
      supported: true,
      targetVersion,
      fromVersion,
      base: {
        image: manifest.base.image,
        tag: baseTag,
        built: true,
        backupPath: tarballBackupCreated ? backupDisplay : null,
      },
      bots: manifest.bots.map((bot) => botResults.get(bot.name) as OrcaRuntimeUpdateBotResult),
      steps,
      rollback: noRollback,
      historyRecorded,
      manifestUpdated,
      timestamp,
    };
  } catch (error) {
    const failure =
      error instanceof StepFailure
        ? error
        : new StepFailure(
            currentStep,
            firstLine(errorMessage(error)),
            currentBot,
          );
    steps.push({
      step: failure.step,
      status: "failed",
      ...(failure.bot !== undefined ? { bot: failure.bot } : {}),
      message: failure.message,
    });
    const rollbackOutcome = await rollback();
    steps.push({
      step: "rollback",
      status: rollbackOutcome.succeeded ? "done" : "failed",
      message: rollbackOutcome.attempted
        ? `rolled back ${rollbackOutcome.restoredBots.length} bot(s); tarball ${rollbackOutcome.tarballRestored ? "restored" : "not restored"}`
        : "no changes to roll back",
    });
    const errorInfo: OrcaRuntimeUpdateResult["error"] = {
      step: failure.step,
      message: failure.message,
      ...(failure.bot !== undefined ? { bot: failure.bot } : {}),
      ...(failure.models !== undefined ? { models: failure.models } : {}),
    };
    const result: OrcaRuntimeUpdateResult = {
      ok: false,
      preview: false,
      supported: true,
      targetVersion,
      fromVersion,
      base: {
        image: manifest.base.image,
        tag: baseTag,
        built: steps.some((step) => step.step === "base-build" && step.status === "done"),
        backupPath: tarballBackupCreated ? backupDisplay : null,
      },
      bots: manifest.bots.map((bot) => botResults.get(bot.name) as OrcaRuntimeUpdateBotResult),
      steps,
      error: errorInfo,
      rollback: rollbackOutcome,
      historyRecorded,
      manifestUpdated,
      timestamp,
    };
    const rollbackSummary = rollbackOutcome.attempted
      ? rollbackOutcome.succeeded
        ? `rollback succeeded (${rollbackOutcome.restoredBots.length} bot(s) restored)`
        : `rollback failed: ${rollbackOutcome.errors.join("; ") || "unknown rollback error"}`
      : "no changes were made";
    throw new OrcaRuntimeUpdateError(
      `Orca runtime update failed at ${failure.step}${failure.bot !== undefined ? ` for bot "${failure.bot}"` : ""}: ${failure.message}; ${rollbackSummary}`,
      result,
    );
  }
}
