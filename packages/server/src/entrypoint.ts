#!/usr/bin/env node
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI_BIN = fileURLToPath(new URL("../../cli/src/bin.ts", import.meta.url));
const SERVER_BIN = fileURLToPath(new URL("./bin.ts", import.meta.url));

const args = process.argv.slice(2);
const isServer = args[0] === "server";
const childArgs = isServer ? [SERVER_BIN, ...args.slice(1)] : [CLI_BIN, ...args];

const child = spawn(process.execPath, childArgs, { stdio: "inherit", env: process.env });
child.on("error", (error) => {
  process.stderr.write(`charterfold-entrypoint: ${error.message}\n`);
  process.exit(1);
});
child.on("exit", (code, signal) => {
  process.exit(code ?? (signal !== null ? 1 : 0));
});
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    child.kill(signal);
  });
}
