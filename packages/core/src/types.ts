export type FindingSeverity = "error" | "warning";

export interface Finding {
  code: string;
  severity: FindingSeverity;
  bot?: string;
  field?: string;
  message: string;
}

export interface JobPrecheckSpec {
  command: string;
  args?: string[];
  timeoutSeconds?: number;
}

export interface BotJobSpec {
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

export type ModelPolicy = "shared" | { model: string; effort?: string };

export interface McpEnvEntry {
  key: string;
  value?: string;
  secret?: string;
}

export interface McpServerEntry {
  name: string;
  enabled: boolean;
  command?: string;
  args: string[];
  env: McpEnvEntry[];
}

export interface McpEffectiveServer {
  name: string;
  command: string;
  args: string[];
  env: McpEnvEntry[];
  source: "default" | "bot";
}

export interface McpEffectiveConfig {
  servers: McpEffectiveServer[];
  disabled: string[];
}

export interface McpRuntimeServer {
  name: string;
  command: string;
  args: string[];
  env: McpEnvEntry[];
}

export interface McpRuntimeConfig {
  servers: McpRuntimeServer[];
  disabled: string[];
}

export interface RuntimeImageOverride {
  base?: string;
  tools?: string[];
}

export interface RuntimeImageSpec {
  recipe: string;
  override?: RuntimeImageOverride;
}

export type RuntimeRestartPolicy = "no" | "always" | "on-failure" | "unless-stopped";

export type AgentConfigProfile = "opencode" | "generic";

export interface RuntimeAgentConfig {
  profile: AgentConfigProfile;
  sha256: string | null;
  model?: string | null;
}

export interface RuntimeContainerSpec {
  name?: string;
  hostname?: string;
  instanceId?: string;
  user?: string;
  restart?: RuntimeRestartPolicy;
  shmSize?: string;
  memoryMax?: string;
  memorySwapMax?: string;
  command?: string;
  args?: string[];
}

export interface RuntimePortSpec {
  bind?: string;
  publish: number;
  target: number;
  protocol?: "tcp" | "udp";
}

export interface RuntimeVolumeSpec {
  type?: "bind" | "volume";
  source: string;
  target: string;
  readOnly?: boolean;
}

export type SecretConsumerKind = "env-at-startup" | "wrapper" | "ssh-deploy-key";
export type SecretWrapperKind = "gh" | "git" | "gh-git";

export interface RuntimeSecretBinding {
  secret: string;
  targetDir: string;
  fileName: string;
  readOnly: boolean;
  consumer: SecretConsumerKind;
  envName?: string;
  wrapperKind?: SecretWrapperKind;
  knownHostsSecret?: string;
}

export interface BotSpec {
  apiVersion: "bots/v1alpha1";
  kind: "Bot";
  metadata: {
    name: string;
    repo?: string;
    /** Legacy GitHub-specific identity; generic `identity` is preferred. */
    githubIdentity?: string;
    /** Optional forge kind/host for git-backed bots (e.g. github, forgejo). */
    forge?: string;
    gitHost?: string;
    /** Generic git/forge identity; `githubIdentity` remains a compatibility alias. */
    identity?: string;
  };
  runtime: {
    adapter: string;
    placement?: string;
    botName?: string;
    secrets?: string[];
    image?: RuntimeImageSpec;
    container?: RuntimeContainerSpec;
    ports?: RuntimePortSpec[];
    volumes?: RuntimeVolumeSpec[];
    env?: Record<string, string>;
    secretBindings?: RuntimeSecretBinding[];
  };
  modelPolicy: ModelPolicy;
  prompts: {
    charter: string;
    jobs: BotJobSpec[];
  };
  monitoring?: {
    staleRunMinutes?: number;
    alerts?: string[];
  };
  mcp?: {
    servers: McpServerEntry[];
  };
}

export interface ResolvedPrompt {
  declared: string;
  path: string | null;
}

export interface LoadedJob {
  name: string;
  schedule: string;
  prompt: ResolvedPrompt;
}

export interface LoadedBot {
  name: string;
  specFile: string;
  specRelativePath: string;
  spec: BotSpec;
  prompts: {
    charter: ResolvedPrompt;
    jobs: LoadedJob[];
  };
}

export interface SharedModelPolicy {
  model: string;
  effort?: string;
}

export interface SharedSecret {
  name: string;
  allowBots: string[];
}

export interface Fold {
  root: string;
  botFiles: string[];
  bots: LoadedBot[];
  findings: Finding[];
  ok: boolean;
  sharedModelPolicy?: SharedModelPolicy;
  sharedSecrets?: SharedSecret[];
  mcpDefaults?: McpServerEntry[];
  skills?: import("./skills.ts").SkillDefinition[];
}
