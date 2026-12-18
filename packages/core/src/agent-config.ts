import { createHash } from "node:crypto";
import { resolveMcpConfig } from "./mcp.ts";
import { resolveModelPolicies } from "./policy.ts";
import type { ModelPolicySource } from "./policy.ts";
import type {
  AgentConfigProfile,
  Fold,
  McpEffectiveConfig,
  McpEnvEntry,
} from "./types.ts";
import { compareText } from "./util.ts";

export const DEFAULT_AGENT_CONFIG_PROFILE: AgentConfigProfile = "opencode";
export const AGENT_CONFIG_PROFILES: readonly AgentConfigProfile[] = ["opencode", "generic"];

export class AgentConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentConfigError";
  }
}

export interface AgentConfigMcpServer {
  name: string;
  command: string;
  args: string[];
  env: McpEnvEntry[];
}

export interface AgentConfigInput {
  model: string;
  mcp: Pick<McpEffectiveConfig, "servers"> | { servers: AgentConfigMcpServer[] };
}

export interface RenderedAgentConfig {
  profile: AgentConfigProfile;
  document: Record<string, unknown>;
  content: string;
  sha256: string;
}

export interface AgentConfigSecretEnv {
  server: string;
  key: string;
  secret: string;
}

export interface AgentConfigMetadata {
  profile: AgentConfigProfile;
  sha256: string | null;
  model: string | null;
  modelSource: ModelPolicySource;
  servers: string[];
  disabled: string[];
  secretEnv: AgentConfigSecretEnv[];
}

export interface ResolvedAgentConfig extends AgentConfigMetadata {
  sha256: string;
  model: string;
  document: Record<string, unknown>;
  content: string;
}

function isProfile(value: string): value is AgentConfigProfile {
  return (AGENT_CONFIG_PROFILES as readonly string[]).includes(value);
}

function renderEnvironment(env: McpEnvEntry[]): Record<string, string> {
  const rendered: Record<string, string> = {};
  for (const entry of [...env].sort((a, b) => compareText(a.key, b.key))) {
    rendered[entry.key] =
      entry.secret !== undefined ? `{secret:${entry.secret}}` : (entry.value ?? "");
  }
  return rendered;
}

function sortedServers(servers: AgentConfigMcpServer[]): AgentConfigMcpServer[] {
  return [...servers].sort((a, b) => compareText(a.name, b.name));
}

/**
 * Render a bot's effective model policy and MCP config into an agent config
 * document. The output is canonical for identical inputs and contains only
 * `{secret:<name>}` placeholders for secret environment entries, never values.
 */
export function renderAgentConfig(
  profile: AgentConfigProfile,
  input: AgentConfigInput,
): RenderedAgentConfig {
  const model = input.model.trim();
  if (model.length === 0) {
    throw new AgentConfigError("Agent config requires a resolved model");
  }
  if (!isProfile(profile)) {
    throw new AgentConfigError(
      `Unknown agent config profile "${String(profile)}"; available profiles: ${AGENT_CONFIG_PROFILES.join(", ")}`,
    );
  }

  let document: Record<string, unknown>;
  if (profile === "opencode") {
    const mcp: Record<string, unknown> = {};
    for (const server of sortedServers(input.mcp.servers)) {
      const entry: Record<string, unknown> = {
        type: "local",
        command: [server.command, ...server.args],
        enabled: true,
      };
      if (server.env.length > 0) entry.environment = renderEnvironment(server.env);
      mcp[server.name] = entry;
    }
    document = {
      $schema: "https://opencode.ai/config.json",
      model,
      mcp,
    };
  } else {
    const mcpServers: Record<string, unknown> = {};
    for (const server of sortedServers(input.mcp.servers)) {
      const entry: Record<string, unknown> = {
        command: server.command,
        args: [...server.args],
      };
      if (server.env.length > 0) entry.env = renderEnvironment(server.env);
      mcpServers[server.name] = entry;
    }
    document = {
      model,
      mcpServers,
    };
  }

  const content = `${JSON.stringify(document, null, 2)}\n`;
  const sha256 = createHash("sha256").update(content, "utf8").digest("hex");
  return { profile, document, content, sha256 };
}

export function resolveAgentConfigForBot(
  fold: Fold,
  botName: string,
  profile: AgentConfigProfile = DEFAULT_AGENT_CONFIG_PROFILE,
): ResolvedAgentConfig {
  const bot = fold.bots.find((entry) => entry.name === botName);
  if (bot === undefined) {
    throw new AgentConfigError(`Bot "${botName}" not found in fold`);
  }
  const policy = resolveModelPolicies(fold).find((entry) => entry.bot === botName);
  if (policy === undefined) {
    throw new AgentConfigError(`Model policy for bot "${botName}" is not resolved`);
  }
  if (policy.model === null) {
    throw new AgentConfigError(`Model policy for bot "${botName}" is unresolved`);
  }
  const mcp = resolveMcpConfig(fold).get(botName) ?? { servers: [], disabled: [] };
  const rendered = renderAgentConfig(profile, { model: policy.model, mcp });
  const secretEnv: AgentConfigSecretEnv[] = [];
  for (const server of [...mcp.servers].sort((a, b) => compareText(a.name, b.name))) {
    for (const entry of [...server.env].sort((a, b) => compareText(a.key, b.key))) {
      if (entry.secret !== undefined) {
        secretEnv.push({ server: server.name, key: entry.key, secret: entry.secret });
      }
    }
  }
  return {
    profile: rendered.profile,
    sha256: rendered.sha256,
    model: policy.model,
    modelSource: policy.source,
    servers: [...mcp.servers].map((server) => server.name).sort(compareText),
    disabled: [...mcp.disabled].sort(compareText),
    secretEnv,
    document: rendered.document,
    content: rendered.content,
  };
}

export function agentConfigMetadataForBot(
  fold: Fold,
  botName: string,
  profile: AgentConfigProfile = DEFAULT_AGENT_CONFIG_PROFILE,
): AgentConfigMetadata {
  const bot = fold.bots.find((entry) => entry.name === botName);
  if (bot === undefined) {
    throw new AgentConfigError(`Bot "${botName}" not found in fold`);
  }
  const policy = resolveModelPolicies(fold).find((entry) => entry.bot === botName);
  const mcp = resolveMcpConfig(fold).get(botName) ?? { servers: [], disabled: [] };
  const secretEnv: AgentConfigSecretEnv[] = [];
  for (const server of [...mcp.servers].sort((a, b) => compareText(a.name, b.name))) {
    for (const entry of [...server.env].sort((a, b) => compareText(a.key, b.key))) {
      if (entry.secret !== undefined) {
        secretEnv.push({ server: server.name, key: entry.key, secret: entry.secret });
      }
    }
  }
  const metadata: AgentConfigMetadata = {
    profile,
    sha256: null,
    model: policy?.model ?? null,
    modelSource: policy?.source ?? "unresolved",
    servers: [...mcp.servers].map((server) => server.name).sort(compareText),
    disabled: [...mcp.disabled].sort(compareText),
    secretEnv,
  };
  if (policy !== undefined && policy.model !== null) {
    const rendered = renderAgentConfig(profile, { model: policy.model, mcp });
    metadata.sha256 = rendered.sha256;
  }
  return metadata;
}
