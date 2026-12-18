#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createCharterfoldServer } from "./server.ts";

const DEFAULT_CONSOLE_DIR = fileURLToPath(new URL("../../console/dist", import.meta.url));

const USAGE = `Usage: charterfold-server [options]

Serve the Charterfold HTTP API and built console.

Options:
  --fold <dir>          Fold root to serve (default: .)
  --state <dir>         Local adapter state root (or CHARTERFOLD_STATE_DIR)
  --secrets-dir <dir>   Secret source files for apply
  --console-dir <dir>   Built console directory (default: packages/console/dist)
  --host <host>         Bind host (default: 127.0.0.1)
  --port <port>         Bind port (default: 8787)
  --help, -h            Show this help

The API has no authentication and is intended for loopback or a private network
behind your own reverse proxy. It never returns secret values.`;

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
      "console-dir": { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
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

const server = createCharterfoldServer({
  foldRoot,
  stateRoot,
  secretsDir: parsed.values["secrets-dir"],
  consoleDir: parsed.values["console-dir"] ?? DEFAULT_CONSOLE_DIR,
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
