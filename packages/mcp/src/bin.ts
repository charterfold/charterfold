#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { HttpApiBackend, LocalBackend } from "./backend.ts";
import { createMcpHttpServer } from "./http.ts";
import { runStdioServer } from "./protocol.ts";
import type { McpContext } from "./protocol.ts";

const USAGE = `Usage: charterfold-mcp [options]

Serve the Charterfold control plane over the Model Context Protocol.
Speaks MCP over stdio by default, or Streamable HTTP when --http-port is set.

Modes:
  Local fold mode (default):
    Reads the fold and adapter state directly (same core logic as CLI/API).
    --fold <dir>                  Fold root (or CHARTERFOLD_FOLD; default: .)
    --state <dir>                 Adapter state root (or CHARTERFOLD_STATE_DIR)
    --secrets-dir <dir>           Secret source files (or CHARTERFOLD_SECRETS_DIR)
    --adapter <id>                Adapter: local, orca, docker, ssh (or CHARTERFOLD_ADAPTER)
    --remote-runtime-root <dir>   Remote runtime root for docker/ssh adapters
    --runtime-root <dir>          Orca runtime manifest/build-context root (or CHARTERFOLD_RUNTIME_ROOT)

  Remote API mode:
    --api-url <url>               Charterfold API base URL (or CHARTERFOLD_API_URL)
    --token-file <path>           Read API bearer token from a 0600 file
                                  (or CHARTERFOLD_API_TOKEN / CHARTERFOLD_API_TOKEN_FILE)

Transport:
  --stdio                       Use stdio transport (default)
  --http-port <port>            Serve Streamable HTTP MCP on this port (or CHARTERFOLD_MCP_HTTP_PORT)
  --http-host <host>            Bind host for HTTP (default: 127.0.0.1)
  --http-path <path>            HTTP endpoint path (default: /mcp)
  --http-token-file <path>      Require bearer token from a 0600 file for HTTP
                                (or CHARTERFOLD_MCP_HTTP_TOKEN / CHARTERFOLD_MCP_HTTP_TOKEN_FILE)

Mutations:
  --enable-mutations            Opt in to confirm-gated mutating tools
                                (or CHARTERFOLD_MCP_ENABLE_MUTATIONS=1)
  --help, -h                    Show this help

Read-only tools are enabled by default. Mutating tools are omitted unless
--enable-mutations/CHARTERFOLD_MCP_ENABLE_MUTATIONS is set, and every mutation
also requires per-call confirm: true. Secret values are never returned,
logged or accepted via argv; pass secret paths/tokens via env or 0600 files.`;

function fail(message: string): never {
  process.stderr.write(`charterfold-mcp: ${message}\n`);
  process.exit(2);
}

function envFlag(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function readTokenFile(pathname: string, label: string): string {
  let content: string;
  try {
    content = readFileSync(pathname, "utf8").trim();
  } catch (error) {
    fail(`cannot read ${label} file: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (content.length === 0) fail(`${label} file is empty`);
  return content;
}

let parsed;
try {
  parsed = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: false,
    strict: true,
    options: {
      help: { type: "boolean", short: "h", default: false },
      stdio: { type: "boolean", default: false },
      fold: { type: "string" },
      state: { type: "string" },
      "secrets-dir": { type: "string" },
      adapter: { type: "string" },
      "remote-runtime-root": { type: "string" },
      "runtime-root": { type: "string" },
      "api-url": { type: "string" },
      "token-file": { type: "string" },
      "enable-mutations": { type: "boolean", default: false },
      "http-port": { type: "string" },
      "http-host": { type: "string" },
      "http-path": { type: "string" },
      "http-token-file": { type: "string" },
    },
  });
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

if (parsed.values.help) {
  process.stdout.write(`${USAGE}\n`);
  process.exit(0);
}

const values = parsed.values;
const env = process.env;
const apiUrlInput = values["api-url"] ?? env.CHARTERFOLD_API_URL;
const remoteMode = apiUrlInput !== undefined && apiUrlInput.trim() !== "";
const enableMutations =
  values["enable-mutations"] === true || envFlag(env.CHARTERFOLD_MCP_ENABLE_MUTATIONS);

let backend: LocalBackend | HttpApiBackend;
if (remoteMode) {
  let apiUrl: URL;
  try {
    apiUrl = new URL(apiUrlInput.trim());
  } catch {
    fail("invalid --api-url / CHARTERFOLD_API_URL");
  }
  if (apiUrl.protocol !== "http:" && apiUrl.protocol !== "https:") {
    fail("--api-url must use http or https");
  }
  let token = env.CHARTERFOLD_API_TOKEN ?? env.CHARTERFOLD_MCP_API_TOKEN;
  const tokenFile = values["token-file"] ?? env.CHARTERFOLD_API_TOKEN_FILE;
  if (tokenFile !== undefined && tokenFile.trim() !== "") {
    token = readTokenFile(tokenFile, "API token");
  }
  if (token !== undefined) token = token.trim();
  backend = new HttpApiBackend({
    apiUrl: apiUrl.toString(),
    ...(token !== undefined && token.length > 0 ? { token } : {}),
  });
} else {
  const foldRoot = values.fold ?? env.CHARTERFOLD_FOLD ?? ".";
  const stateRoot = values.state ?? env.CHARTERFOLD_STATE_DIR;
  if (stateRoot === undefined || stateRoot.trim() === "") {
    fail("missing --state <dir> (or CHARTERFOLD_STATE_DIR) for local fold mode");
  }
  const secretsDir = values["secrets-dir"] ?? env.CHARTERFOLD_SECRETS_DIR;
  const adapter = values.adapter ?? env.CHARTERFOLD_ADAPTER;
  const remoteRuntimeRoot = values["remote-runtime-root"] ?? env.CHARTERFOLD_REMOTE_RUNTIME_ROOT;
  const runtimeRoot = values["runtime-root"] ?? env.CHARTERFOLD_RUNTIME_ROOT;
  backend = new LocalBackend({
    foldRoot,
    stateRoot,
    ...(secretsDir !== undefined && secretsDir.trim() !== "" ? { secretsDir } : {}),
    ...(adapter !== undefined && adapter.trim() !== "" ? { adapter: adapter.trim() } : {}),
    ...(remoteRuntimeRoot !== undefined && remoteRuntimeRoot.trim() !== ""
      ? { remoteRuntimeRoot: remoteRuntimeRoot.trim() }
      : {}),
    ...(runtimeRoot !== undefined && runtimeRoot.trim() !== ""
      ? { runtimeRoot: runtimeRoot.trim() }
      : {}),
  });
}

const context: McpContext = { backend, enableMutations };

const httpPortText = values["http-port"] ?? env.CHARTERFOLD_MCP_HTTP_PORT;
if (httpPortText !== undefined) {
  if (values.stdio === true) fail("use either --stdio or --http-port, not both");
  const port = Number(httpPortText);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    fail(`invalid --http-port: ${httpPortText}`);
  }
  const host = values["http-host"] ?? env.CHARTERFOLD_MCP_HTTP_HOST ?? "127.0.0.1";
  const pathname = values["http-path"] ?? env.CHARTERFOLD_MCP_HTTP_PATH ?? "/mcp";
  if (!pathname.startsWith("/")) fail("--http-path must start with /");
  let token = env.CHARTERFOLD_MCP_HTTP_TOKEN;
  const tokenFile = values["http-token-file"] ?? env.CHARTERFOLD_MCP_HTTP_TOKEN_FILE;
  if (tokenFile !== undefined && tokenFile.trim() !== "") {
    token = readTokenFile(tokenFile, "HTTP token");
  }
  if (token !== undefined) token = token.trim();
  const server = createMcpHttpServer(context, {
    host,
    port,
    path: pathname,
    ...(token !== undefined && token.length > 0 ? { token } : {}),
  });
  server.listen(port, host, () => {
    const address = server.address();
    const actualPort = typeof address === "object" && address !== null ? address.port : port;
    process.stderr.write(`charterfold-mcp listening on http://${host}:${actualPort}${pathname}\n`);
  });
  const shutdown = (): void => {
    server.close(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
} else {
  runStdioServer(context);
}
