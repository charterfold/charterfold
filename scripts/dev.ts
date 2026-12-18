#!/usr/bin/env node
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const extraArgs = process.argv.slice(2);
const serverArgs = [
  path.join(repoRoot, "packages", "server", "src", "bin.ts"),
  "--fold",
  process.env.CHARTERFOLD_DEV_FOLD ?? path.join(repoRoot, "examples", "localbot"),
  "--state",
  process.env.CHARTERFOLD_DEV_STATE ?? path.join(repoRoot, ".charterfold", "state"),
  ...extraArgs,
];
if (process.env.CHARTERFOLD_DEV_SECRETS_DIR !== undefined) {
  serverArgs.push("--secrets-dir", process.env.CHARTERFOLD_DEV_SECRETS_DIR);
}

const portIndex = extraArgs.indexOf("--port");
const apiUrl =
  process.env.CHARTERFOLD_API_URL ??
  (portIndex >= 0 && extraArgs[portIndex + 1] !== undefined
    ? `http://127.0.0.1:${extraArgs[portIndex + 1]}`
    : "http://127.0.0.1:8787");
const consoleEnv = { ...process.env, CHARTERFOLD_API_URL: apiUrl };
const viteBin = path.join(repoRoot, "node_modules", "vite", "bin", "vite.js");

const children: Array<{ name: string; child: ChildProcess }> = [];
let remaining = 0;
let exitCode = 0;
let stopping = false;

function forward(stream: NodeJS.ReadableStream | null, name: string, target: NodeJS.WriteStream): void {
  if (stream === null) return;
  const lines = createInterface({ input: stream });
  lines.on("line", (line) => target.write(`[${name}] ${line}\n`));
}

function stopAll(exclude?: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): void {
  for (const entry of children) {
    if (entry.child === exclude) continue;
    if (entry.child.exitCode === null && !entry.child.killed) {
      entry.child.kill(signal);
    }
  }
}

function start(
  name: string,
  command: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): void {
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  children.push({ name, child });
  remaining++;
  forward(child.stdout, name, process.stdout);
  forward(child.stderr, name, process.stderr);
  child.on("error", (error) => {
    process.stderr.write(`[${name}] failed to start: ${error.message}\n`);
  });
  child.on("exit", (code, signal) => {
    remaining--;
    if (!stopping) {
      stopping = true;
      exitCode = code ?? (signal !== null ? 1 : 0);
      stopAll(child, "SIGTERM");
      const timer = setTimeout(() => stopAll(child, "SIGKILL"), 4000);
      timer.unref();
    }
    if (remaining === 0) process.exit(exitCode);
  });
}

function shutdown(signal: NodeJS.Signals): void {
  if (stopping) return;
  stopping = true;
  exitCode = 0;
  stopAll(undefined, signal);
  const timer = setTimeout(() => {
    stopAll(undefined, "SIGKILL");
    process.exit(0);
  }, 4000);
  timer.unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

start("api", process.execPath, serverArgs, repoRoot, process.env);
start("console", process.execPath, [viteBin], path.join(repoRoot, "packages", "console"), consoleEnv);
