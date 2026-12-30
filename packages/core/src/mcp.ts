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
import { stringify as stringifyYaml } from "yaml";
import type { HistoryEntry } from "./adapter.ts";
import type {
  Finding,
  Fold,
  LoadedBot,
  McpEffectiveConfig,
  McpEffectiveServer,
  McpEnvEntry,
  McpRuntimeConfig,
  McpRuntimeServer,
  McpServerEntry,
} from "./types.ts";
import { hashPrompt, PlanError } from "./plan.ts";
import { isShellFreeExecutable } from "./runtime.ts";
import { compareText, isOutside } from "./util.ts";

export const MCP_CONFIG_FILENAME = "mcp.yaml";

const SERVER_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const SECRET_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;


function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export interface McpParseContext {
  bot?: string;
  fieldPrefix: string;
}

export function parseMcpServerMap(
  rawMap: unknown,
  context: McpParseContext,
): { servers: McpServerEntry[]; findings: Finding[] } {
  const findings: Finding[] = [];
  const error = (code: string, field: string, message: string): void => {
    const finding: Finding = { code, severity: "error", field, message };
    if (context.bot !== undefined) finding.bot = context.bot;
    findings.push(finding);
  };
  if (!isRecord(rawMap)) {
    error("mcp.not-object", context.fieldPrefix, "MCP servers must be a mapping of name to definition");
    return { servers: [], findings };
  }
  const servers: McpServerEntry[] = [];
  for (const [name, rawEntry] of Object.entries(rawMap).sort(([a], [b]) => compareText(a, b))) {
    const field = `${context.fieldPrefix}.${name}`;
    const before = findings.length;
    if (!SERVER_NAME_RE.test(name)) {
      error("mcp.server-name", field, "MCP server name must be a lowercase identifier ([a-z0-9][a-z0-9-]*)");
    }
    if (!isRecord(rawEntry)) {
      error("mcp.not-object", field, "MCP server definition must be a mapping");
      continue;
    }
    let enabled = true;
    if (rawEntry.enabled !== undefined) {
      if (typeof rawEntry.enabled !== "boolean") {
        error("mcp.enabled", `${field}.enabled`, "enabled must be a boolean");
      } else {
        enabled = rawEntry.enabled;
      }
    }
    let command: string | undefined;
    if (rawEntry.command !== undefined) {
      if (!nonEmptyString(rawEntry.command) || !isShellFreeExecutable(rawEntry.command)) {
        error(
          "mcp.command",
          `${field}.command`,
          "command must be a safe executable name/path without whitespace or shell operators (npx, uvx, /opt/tools/server, ...); shell interpreters are rejected",
        );
      } else {
        command = rawEntry.command;
      }
    } else if (enabled) {
      error("mcp.command", `${field}.command`, "command is required for an enabled MCP server");
    }

    const args: string[] = [];
    if (rawEntry.args !== undefined) {
      if (!Array.isArray(rawEntry.args)) {
        error("mcp.args", `${field}.args`, "args must be a list of strings");
      } else {
        rawEntry.args.forEach((arg, index) => {
          if (typeof arg !== "string" || arg.includes("\0")) {
            error("mcp.args", `${field}.args[${index}]`, "args entries must be strings without NUL bytes");
          } else {
            args.push(arg);
          }
        });
      }
    }

    const env: McpEnvEntry[] = [];
    if (rawEntry.env !== undefined) {
      if (!isRecord(rawEntry.env)) {
        error("mcp.env", `${field}.env`, "env must be a mapping of key to secret/value reference");
      } else {
        for (const [key, rawValue] of Object.entries(rawEntry.env).sort(([a], [b]) => compareText(a, b))) {
          const envField = `${field}.env.${key}`;
          if (!ENV_KEY_RE.test(key)) {
            error("mcp.env", envField, "env key must match [A-Za-z_][A-Za-z0-9_]*");
          }
          if (!isRecord(rawValue)) {
            error("mcp.env", envField, 'env values must be {"secret": "<name>"} or {"value": "<string>"}');
            continue;
          }
          const hasSecret = rawValue.secret !== undefined;
          const hasValue = rawValue.value !== undefined;
          if (hasSecret === hasValue) {
            error("mcp.env", envField, 'env value must set exactly one of "secret" or "value"');
            continue;
          }
          if (hasSecret) {
            if (typeof rawValue.secret !== "string" || !SECRET_NAME_RE.test(rawValue.secret)) {
              error("mcp.env", envField, "env secret reference must be a lowercase secret name");
            } else {
              env.push({ key, secret: rawValue.secret });
            }
          } else if (typeof rawValue.value !== "string") {
            error("mcp.env", envField, "env value must be a string");
          } else {
            env.push({ key, value: rawValue.value });
          }
        }
      }
    }

    if (findings.length === before) {
      const server: McpServerEntry = { name, enabled, args, env };
      if (command !== undefined) server.command = command;
      servers.push(server);
    }
  }
  return { servers, findings };
}

export function parseMcpFoldConfig(raw: unknown): {
  servers: McpServerEntry[];
  findings: Finding[];
} {
  const findings: Finding[] = [];
  const error = (code: string, field: string, message: string): void => {
    findings.push({ code, severity: "error", field, message });
  };
  if (!isRecord(raw)) {
    error("mcp.fold.not-object", MCP_CONFIG_FILENAME, "MCP config must be a YAML mapping");
    return { servers: [], findings };
  }
  if (raw.apiVersion !== "mcp/v1alpha1") {
    error("mcp.api-version", "apiVersion", 'apiVersion must be "mcp/v1alpha1"');
  }
  if (raw.kind !== "McpConfig") {
    error("mcp.kind", "kind", 'kind must be "McpConfig"');
  }
  let servers: McpServerEntry[] = [];
  if (raw.servers === undefined) {
    error("mcp.servers", "servers", "servers mapping is required");
  } else {
    const parsed = parseMcpServerMap(raw.servers, { fieldPrefix: "servers" });
    findings.push(...parsed.findings);
    servers = parsed.servers;
  }
  return { servers, findings };
}

export function resolveMcpConfigForBot(
  defaults: McpServerEntry[],
  bot: LoadedBot,
): McpEffectiveConfig {
  const defaultMap = new Map(defaults.map((entry) => [entry.name, entry]));
  const overrideMap = new Map((bot.spec.mcp?.servers ?? []).map((entry) => [entry.name, entry]));
  const names = [...new Set([...defaultMap.keys(), ...overrideMap.keys()])].sort(compareText);
  const servers: McpEffectiveServer[] = [];
  const disabled: string[] = [];
  for (const name of names) {
    const override = overrideMap.get(name);
    const chosen = override ?? defaultMap.get(name);
    if (chosen === undefined) continue;
    if (!chosen.enabled) {
      disabled.push(name);
      continue;
    }
    if (chosen.command === undefined) continue;
    servers.push({
      name,
      command: chosen.command,
      args: [...chosen.args],
      env: chosen.env.map((entry) => ({ ...entry })),
      source: override !== undefined ? "bot" : "default",
    });
  }
  return { servers, disabled };
}

export function resolveMcpConfig(fold: Fold): Map<string, McpEffectiveConfig> {
  const defaults = fold.mcpDefaults ?? [];
  const result = new Map<string, McpEffectiveConfig>();
  for (const bot of [...fold.bots].sort((a, b) => compareText(a.name, b.name))) {
    result.set(bot.name, resolveMcpConfigForBot(defaults, bot));
  }
  return result;
}

export function normalizeMcpRuntimeConfig(config?: McpRuntimeConfig): McpRuntimeConfig {
  if (config === undefined) return { servers: [], disabled: [] };
  const servers: McpRuntimeServer[] = [...config.servers]
    .sort((a, b) => compareText(a.name, b.name))
    .map((server) => ({
      name: server.name,
      command: server.command,
      args: [...server.args],
      env: [...server.env]
        .sort((a, b) => compareText(a.key, b.key))
        .map((entry) => {
          if (entry.secret !== undefined) return { key: entry.key, secret: entry.secret };
          return { key: entry.key, value: entry.value ?? "" };
        }),
    }));
  return { servers, disabled: [...config.disabled].sort(compareText) };
}

export function toMcpRuntimeConfig(config: McpEffectiveConfig): McpRuntimeConfig {
  return normalizeMcpRuntimeConfig({
    servers: config.servers.map(({ name, command, args, env }) => ({
      name,
      command,
      args: [...args],
      env: env.map((entry) => ({ ...entry })),
    })),
    disabled: [...config.disabled],
  });
}

export function mcpRuntimeConfigForBot(fold: Fold, botName: string): McpRuntimeConfig {
  const effective = resolveMcpConfig(fold).get(botName);
  if (effective === undefined) return { servers: [], disabled: [] };
  return toMcpRuntimeConfig(effective);
}

export function mcpConfigsEqual(a?: McpRuntimeConfig, b?: McpRuntimeConfig): boolean {
  return JSON.stringify(normalizeMcpRuntimeConfig(a)) === JSON.stringify(normalizeMcpRuntimeConfig(b));
}

export interface SaveMcpPresetsOptions {
  stateRoot: string;
  actor?: string;
  now?: Date;
}

export interface SaveMcpPresetsResult {
  ok: true;
  changed: boolean;
  path: string;
  servers: McpServerEntry[];
  oldSha256: string | null;
  newSha256: string;
  backup?: string;
}

export function saveMcpPresets(
  foldRootInput: string,
  serversInput: McpServerEntry[],
  options: SaveMcpPresetsOptions,
): SaveMcpPresetsResult {
  const foldRoot = path.resolve(foldRootInput);
  const servers: Record<string, unknown> = {};
  for (const server of [...serversInput].sort((a, b) => compareText(a.name, b.name))) {
    if (typeof server.name !== "string") throw new PlanError("Each MCP preset needs a name");
    const env: Record<string, unknown> = {};
    for (const entry of server.env ?? []) {
      if (entry.secret !== undefined) env[entry.key] = { secret: entry.secret };
      else env[entry.key] = { value: entry.value ?? "" };
    }
    servers[server.name] = {
      ...(server.command !== undefined ? { command: server.command } : {}),
      ...(Array.isArray(server.args) && server.args.length > 0 ? { args: server.args } : {}),
      ...(Object.keys(env).length > 0 ? { env } : {}),
      ...(server.enabled === false ? { enabled: false } : {}),
    };
  }
  const raw = {
    apiVersion: "mcp/v1alpha1",
    kind: "McpConfig",
    servers,
  };
  const parsed = parseMcpFoldConfig(raw);
  const errors = parsed.findings.filter((finding) => finding.severity === "error");
  if (errors.length > 0) {
    throw new PlanError(errors.map((finding) => finding.message).join("; "));
  }
  const yaml = stringifyYaml(raw, { lineWidth: 0 });
  const content = yaml.endsWith("\n") ? yaml : `${yaml}\n`;
  const target = path.join(foldRoot, MCP_CONFIG_FILENAME);
  const oldContent = existsSync(target) ? readFileSync(target, "utf8") : null;
  const oldSha256 = oldContent !== null ? hashPrompt(oldContent) : null;
  const newSha256 = hashPrompt(content);
  if (oldContent === content) {
    return {
      ok: true,
      changed: false,
      path: MCP_CONFIG_FILENAME,
      servers: parsed.servers,
      oldSha256,
      newSha256,
    };
  }
  const when = options.now ?? new Date();
  const actor = options.actor ?? process.env.USER ?? "unknown";
  let backup: string | undefined;
  if (oldContent !== null) {
    const stamp = when.toISOString().replace(/[:.]/g, "-");
    const rel = path.posix.join("fold-backups", stamp, MCP_CONFIG_FILENAME);
    const backupPath = path.resolve(options.stateRoot, rel);
    if (isOutside(path.resolve(options.stateRoot), backupPath)) {
      throw new PlanError("Backup path escapes state root");
    }
    mkdirSync(path.dirname(backupPath), { recursive: true, mode: 0o700 });
    writeFileSync(backupPath, oldContent, { mode: 0o600 });
    chmodSync(backupPath, 0o600);
    backup = rel;
  }
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temp, content, { mode: 0o644 });
  chmodSync(temp, 0o644);
  renameSync(temp, target);
  mkdirSync(options.stateRoot, { recursive: true, mode: 0o700 });
  const historyFile = path.join(options.stateRoot, "history.jsonl");
  const entry: HistoryEntry = {
    timestamp: when.toISOString(),
    actor,
    action: "edit-mcp",
    changedBots: [],
    actions: [],
    backups: backup !== undefined ? [backup] : [],
    files: [MCP_CONFIG_FILENAME],
    oldSha256: oldSha256 ?? undefined,
    newSha256,
  };
  appendFileSync(historyFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  chmodSync(historyFile, 0o600);
  return {
    ok: true,
    changed: true,
    path: MCP_CONFIG_FILENAME,
    servers: parsed.servers,
    oldSha256,
    newSha256,
    ...(backup !== undefined ? { backup } : {}),
  };
}

export function validateMcpSecrets(
  bots: LoadedBot[],
  defaults: McpServerEntry[],
  findings: Finding[],
): void {
  for (const bot of bots) {
    const declared = new Set(bot.spec.runtime.secrets ?? []);
    const effective = resolveMcpConfigForBot(defaults, bot);
    for (const server of effective.servers) {
      for (const entry of server.env) {
        if (entry.secret !== undefined && !declared.has(entry.secret)) {
          findings.push({
            code: "mcp.unknown-secret",
            severity: "error",
            bot: bot.name,
            field: `mcp.servers.${server.name}.env.${entry.key}`,
            message: `MCP server "${server.name}" env "${entry.key}" references undeclared secret "${entry.secret}"`,
          });
        }
      }
    }
  }
}
