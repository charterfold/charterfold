#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createCharterfoldServer } from "./server.ts";

const DEFAULT_CONSOLE_DIR = fileURLToPath(new URL("../../console/dist", import.meta.url));

const USAGE = `Usage: charterfold-server [options]

Serve the Charterfold HTTP API and built console.

Options:
  --fold <dir>          Fold root to serve (default: .)
  --state <dir>         Adapter state root (or CHARTERFOLD_STATE_DIR)
  --secrets-dir <dir>   Secret source files for apply
  --adapter <id>        Adapter to serve: local, orca, docker, ssh (default: inferred from fold)
  --remote-runtime-root <dir>  Remote runtime root for docker/ssh adapters
  --runtime-root <dir>  Orca runtime manifest/build-context root (or CHARTERFOLD_RUNTIME_ROOT)
  --console-dir <dir>   Built console directory (default: packages/console/dist)
  --host <host>         Bind host (default: 127.0.0.1)
  --port <port>         Bind port (default: 8787)
  --token-file <path>   Require Bearer token from a file (or CHARTERFOLD_API_TOKEN)
  --help, -h            Show this help

By default the API binds loopback and has no auth; if exposed, set a token via
CHARTERFOLD_API_TOKEN or --token-file (avoid putting secrets in argv). GET
/api/health stays unauthenticated for uptime probes. It never returns secret
values.`;

function fail(message: string): never {
  process.stderr.write(`charterfold-server: ${message}\n`);
  process.exit(2);
}

let parsed;
try {
  parsed = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: false,
    strict: true,
    options: {
      help: { type: "boolean", short: "h", default: false },
      fold: { type: "string" },
      state: { type: "string" },
      "secrets-dir": { type: "string" },
      adapter: { type: "string" },
      "remote-runtime-root": { type: "string" },
      "runtime-root": { type: "string" },
      "console-dir": { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      "token-file": { type: "string" },
    },
  });
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
}

if (parsed.values.help) {
  process.stdout.write(`${USAGE}\n`);
  process.exit(0);
}

const foldRoot = parsed.values.fold ?? ".";
const stateRoot = parsed.values.state ?? process.env.CHARTERFOLD_STATE_DIR;
if (stateRoot === undefined || stateRoot.trim() === "") {
  fail("missing --state <dir> (or CHARTERFOLD_STATE_DIR)");
}
const host = parsed.values.host ?? "127.0.0.1";
const portText = parsed.values.port ?? "8787";
const port = Number(portText);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  fail(`invalid --port: ${portText}`);
}

let token = process.env.CHARTERFOLD_API_TOKEN;
if (parsed.values["token-file"] !== undefined) {
  try {
    token = readFileSync(parsed.values["token-file"], "utf8").trim();
  } catch (error) {
    fail(`cannot read token file: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (token.length === 0) fail("token file is empty");
}
if (token !== undefined) {
  token = token.trim();
  if (token.length === 0) token = undefined;
}

const runtimeRoot = parsed.values["runtime-root"] ?? process.env.CHARTERFOLD_RUNTIME_ROOT;
const server = createCharterfoldServer({
  foldRoot,
  stateRoot,
  secretsDir: parsed.values["secrets-dir"],
  consoleDir: parsed.values["console-dir"] ?? DEFAULT_CONSOLE_DIR,
  token,
  ...(parsed.values.adapter !== undefined ? { adapter: parsed.values.adapter } : {}),
  ...(parsed.values["remote-runtime-root"] !== undefined
    ? { remoteRuntimeRoot: parsed.values["remote-runtime-root"] }
    : {}),
  ...(runtimeRoot !== undefined && runtimeRoot.trim() !== ""
    ? { runtimeRoot: runtimeRoot.trim() }
    : {}),
});

server.listen(port, host, () => {
  const address = server.address();
  const actualPort = typeof address === "object" && address !== null ? address.port : port;
  process.stdout.write(`Charterfold server listening on http://${host}:${actualPort}\n`);
});

const shutdown = (): void => {
  server.close(() => process.exit(0));
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
