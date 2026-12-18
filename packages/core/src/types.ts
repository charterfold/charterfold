export type FindingSeverity = "error" | "warning";

export interface Finding {
  code: string;
  severity: FindingSeverity;
  bot?: string;
  field?: string;
  message: string;
}

export interface BotJobSpec {
  name: string;
  schedule: string;
  prompt: string;
}

export type ModelPolicy = "shared" | { model: string };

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

export interface BotSpec {
  apiVersion: "bots/v1alpha1";
  kind: "Bot";
  metadata: {
    name: string;
    repo?: string;
    githubIdentity?: string;
  };
  runtime: {
    adapter: string;
    placement?: string;
    secrets?: string[];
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
}
