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
}
