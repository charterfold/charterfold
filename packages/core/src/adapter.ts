import type {
  AgentConfigProfile,
  Fold,
  JobPrecheckSpec,
  McpRuntimeConfig,
  ModelPolicy,
  RuntimeAgentConfig,
  RuntimeContainerSpec,
  RuntimeImageSpec,
  RuntimePortSpec,
  RuntimeSecretBinding,
  RuntimeVolumeSpec,
} from "./types.ts";

export interface RuntimePrompt {
  declared?: string;
  sha256: string | null;
}

export interface RuntimeProvisioningSnapshot {
  image?: RuntimeImageSpec;
  container?: RuntimeContainerSpec;
  ports?: RuntimePortSpec[];
  volumes?: RuntimeVolumeSpec[];
  env?: Record<string, string>;
  secretBindings?: RuntimeSecretBinding[];
}

export interface RuntimeJob {
  name: string;
  schedule: string;
  prompt: RuntimePrompt;
  timezone?: string;
  agent?: string;
  model?: string;
  effort?: string;
  runsIn?: "new" | "existing";
  precheck?: JobPrecheckSpec;
  enabled?: boolean;
  automationId?: string;
  ownerOverride?: boolean;
}

export interface RuntimeSecret {
  name: string;
  sha256: string | null;
}

export interface RuntimeMountInfo {
  source: string;
  target: string;
  readOnly: boolean;
}

export interface RuntimeContainerInfo {
  name: string;
  running: boolean;
  hostname?: string;
  user?: string;
  bots: string[];
  isolation: "ok" | "multi-bot";
  agentConfigPath?: string;
  promptRoot?: string;
  mounts?: RuntimeMountInfo[];
  image?: string;
  labels?: Record<string, string>;
  restart?: string;
  shmSize?: number;
  memoryMax?: number;
  memorySwapMax?: number;
  env?: Record<string, string>;
  ports?: string[];
  command?: string[];
}

export interface PromptLookup {
  target: "charter" | "job";
  job?: string;
}

export interface RuntimeBotOwner {
  avatar: boolean;
  homeChat: boolean;
}

export interface RuntimeBot {
  name: string;
  adapter: string;
  placement?: string;
  alias?: string;
  modelPolicy: ModelPolicy;
  secrets: RuntimeSecret[];
  mcp?: McpRuntimeConfig;
  agentConfig?: RuntimeAgentConfig;
  runtimeSpecSha256?: string | null;
  container?: RuntimeContainerInfo;
  owner?: RuntimeBotOwner;
  provisioning?: RuntimeProvisioningSnapshot;
  /** False when the Orca container exists but the owner has not created the bot card yet. */
  botExists?: boolean;
  prompts: {
    charter: RuntimePrompt;
    jobs: RuntimeJob[];
  };
}

export interface ModelCatalogEffort {
  value: string;
  label?: string;
}

export interface ModelCatalogEntry {
  id: string;
  label?: string;
  efforts: ModelCatalogEffort[];
  defaultEffort: string | null;
  isDefault?: boolean;
}

export interface ModelCatalogInfo {
  models: ModelCatalogEntry[];
  source: string;
  fetchedAt: string | null;
  error: string | null;
}

export interface RuntimeSnapshot {
  adapter: string;
  bots: RuntimeBot[];
  modelCatalog?: string[];
  modelCatalogInfo?: ModelCatalogInfo;
  sharedModel?: string;
  sharedEffort?: string;
}

export interface OwnerAction {
  bot: string;
  action: "create-bot" | "set-avatar" | "init-home-chat" | "pair-environment";
  status: "pending";
  message: string;
}

export type PlanAction =
  | {
      kind: "create-bot";
      bot: string;
      adapter: string;
      placement?: string;
      modelPolicy: ModelPolicy;
    }
  | { kind: "update-bot"; bot: string; changes: string[] }
  | { kind: "remove-bot"; bot: string }
  | { kind: "write-charter"; bot: string; mode: "create" | "update"; sha256: string }
  | {
      kind: "write-job-prompt";
      bot: string;
      job: string;
      mode: "create" | "update";
      sha256: string;
      automationId?: string;
    }
  | { kind: "create-job"; bot: string; job: string; schedule: string; automationId?: string }
  | {
      kind: "update-job";
      bot: string;
      job: string;
      changes: string[];
      schedule: string;
      automationId?: string;
    }
  | { kind: "remove-job"; bot: string; job: string; automationId?: string }
  | { kind: "write-secret"; bot: string; secret: string; mode: "create" | "update" }
  | { kind: "remove-secret"; bot: string; secret: string }
  | { kind: "update-mcp"; bot: string; servers: string[]; disabled: string[] }
  | {
      kind: "update-skills";
      bot: string;
      skills: Array<{ name: string; access: "read-only" | "read-write"; sha256: string }>;
    }
  | {
      kind: "update-agent-config";
      bot: string;
      profile: AgentConfigProfile;
      mode: "create" | "update";
      sha256: string;
      model: string;
      servers: string[];
      disabled: string[];
    }
  | {
      kind: "update-container";
      bot: string;
      mode: "create" | "update";
      changes: string[];
      composeSha256: string;
    }
  | { kind: "owner-action"; bot: string; action: OwnerAction["action"]; status: "pending"; message: string }
  | { kind: "no-op"; bot: string };

export interface ApplyResult {
  applied: number;
  backups: string[];
  changedBots: string[];
  ownerActions?: OwnerAction[];
}

export interface DriftFinding {
  bot: string;
  code: string;
  message: string;
}

export type HistoryAction =
  | "apply"
  | "restore"
  | "edit-model"
  | "edit-prompt"
  | "edit-job"
  | "adopt"
  | "provision"
  | "edit-capabilities"
  | "edit-mcp"
  | "edit-skills"
  | "edit-config"
  | "restart-container"
  | "remove-bot"
  | "update-orca-runtime";
export type JobMutationAction = "create" | "update" | "delete";

export interface RuntimeUpdateHistoryBot {
  name: string;
  container: string;
  image: string;
  from: string | null;
  to: string;
}

export interface RuntimeUpdateHistory {
  fromVersion: string | null;
  toVersion: string;
  baseImage: string;
  bots: RuntimeUpdateHistoryBot[];
}

export interface HistoryEntry {
  timestamp: string;
  actor: string;
  action: HistoryAction;
  changedBots: string[];
  actions: PlanAction[];
  backups: string[];
  bot?: string;
  backup?: string;
  model?: string;
  effort?: string;
  target?: "charter" | "job";
  job?: string;
  declared?: string;
  oldSha256?: string;
  newSha256?: string;
  jobAction?: JobMutationAction;
  changes?: string[];
  promptOldSha256?: string;
  promptNewSha256?: string;
  files?: string[];
  fileHashes?: Array<{ path: string; sha256: string }>;
  skillGrants?: Array<{ skill: string; access: string }>;
  removedSecrets?: string[];
  runtimeRemoved?: { adapter: string; container?: string };
  secretSources?: string[];
  secrets?: Array<{ name: string; sha256: string | null; written: boolean }>;
  container?: string;
  outcome?: string;
  runtimeUpdate?: RuntimeUpdateHistory;
}

export interface RestartInfo {
  bot: string;
  adapter: string;
  supported: boolean;
  container?: string;
  running?: boolean;
  reason?: string;
}

export interface RestartResult {
  bot: string;
  adapter: string;
  container: string;
  restartedAt: string;
}

export interface RestoreResult {
  bot: string;
  backup: string;
  actor: string;
  timestamp: string;
}

export interface BotRuntimeRemovalInfo {
  bot: string;
  adapter: string;
  /** Whether live runtime state/container exists for the bot. */
  exists: boolean;
  /** Container name when the runtime runs in a container. */
  container?: string;
  running?: boolean;
  /** Other bots sharing the same container (blocks safe removal). */
  sharedWith?: string[];
  /** Actionable reason removal is blocked when the runtime exists. */
  reason?: string;
}

export interface BotRuntimeRemovalResult {
  bot: string;
  adapter: string;
  removed: boolean;
  container?: string;
  /** Runtime-state backups relative to the adapter state root. */
  backups?: string[];
}

export interface WatchKeyStatus {
  name: string;
  present: boolean;
}

export interface WatchPortBinding {
  bind?: string;
  publish: number;
  target: number;
  protocol?: "tcp" | "udp";
  listening: boolean;
}

export interface WatchMountStatus {
  source: string;
  target: string;
  readOnly: boolean;
}

export interface WatchSecretFileMode {
  name: string;
  mode: string;
}

export interface WatchSecretModeSummary {
  dir: string;
  dirMode?: string;
  files: WatchSecretFileMode[];
}

export interface WatchContainerSignal {
  name?: string;
  running: boolean;
  bots?: string[];
  isolation?: "ok" | "multi-bot";
  ports?: WatchPortBinding[];
  mounts?: WatchMountStatus[];
  secretModes?: WatchSecretModeSummary[];
}

export interface WatchAutomationSignal {
  name: string;
  id?: string;
  enabled?: boolean;
  ownerOverride?: boolean;
}

export interface WatchOwnerSignal {
  homeChat: boolean;
  avatar: boolean;
}

export interface WatchSignalError {
  bot?: string;
  code: string;
  message: string;
}

export interface WatchRun {
  id: string;
  job?: string;
  startedAt: string;
  finishedAt?: string | null;
  status: "success" | "failed" | "running";
}

export interface WatchBotSignals {
  name: string;
  alive: boolean;
  lastHeartbeatAt?: string | null;
  model?: string | null;
  keys?: WatchKeyStatus[];
  runs?: WatchRun[];
  container?: WatchContainerSignal;
  automations?: WatchAutomationSignal[];
  modelCatalog?: string[];
  agentConfigModel?: string | null;
  owner?: WatchOwnerSignal;
}

export interface WatchSignals {
  adapter: string;
  bots: WatchBotSignals[];
  modelCatalogInfo?: ModelCatalogInfo;
  errors?: WatchSignalError[];
}

export interface Adapter {
  readonly id: string;
  inspect(): Promise<RuntimeSnapshot>;
  plan(desired: Fold, snapshot: RuntimeSnapshot): PlanAction[];
  apply(desired: Fold, actions: PlanAction[]): Promise<ApplyResult>;
  verify(desired: Fold): Promise<DriftFinding[]>;
  readPrompt(bot: string, declared: string, lookup?: PromptLookup): Promise<string | null>;
  signals(): Promise<WatchSignals>;
  restartInfo?(bot: string): Promise<RestartInfo>;
  restartBot?(bot: string): Promise<RestartResult>;
  runtimeRemovalInfo?(bot: string): Promise<BotRuntimeRemovalInfo>;
  removeBotRuntime?(bot: string): Promise<BotRuntimeRemovalResult>;
}
