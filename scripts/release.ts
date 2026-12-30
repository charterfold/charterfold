#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

const USAGE = `Usage: npm run release -- <version>

Cut a Charterfold package release:
  1. bump @charterfold/core and @charterfold/mcp package versions
  2. sync workspace @charterfold/core dependency versions and package-lock
  3. commit, tag v<version>, and push main + the tag

Requires a clean main branch and a version like 0.3.0.`;

function run(command: string, args: string[]): void {
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.status !== 0) {
    process.stderr.write(`\nrelease: ${command} ${args.join(" ")} failed\n`);
    process.exit(result.status ?? 1);
  }
}

function capture(command: string, args: string[]): string {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.status !== 0) {
    process.stderr.write(result.stderr ?? "");
    process.exit(result.status ?? 1);
  }
  return result.stdout.trim();
}

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h") || args.length === 0) {
  process.stdout.write(`${USAGE}\n`);
  process.exit(args.length === 0 ? 2 : 0);
}
if (args.length !== 1) {
  process.stderr.write(`release: expected exactly one version argument\n\n${USAGE}\n`);
  process.exit(2);
}

const version = args[0].replace(/^v/, "");
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  process.stderr.write(`release: invalid version "${args[0]}" (expected e.g. 0.3.0)\n`);
  process.exit(2);
}

const branch = capture("git", ["branch", "--show-current"]);
if (branch !== "main") {
  process.stderr.write(`release: must be run on main (current branch: ${branch || "detached"})\n`);
  process.exit(2);
}
if (capture("git", ["status", "--porcelain"]) !== "") {
  process.stderr.write("release: working tree is not clean; commit or stash changes first\n");
  process.exit(2);
}
const existingTag = capture("git", ["tag", "--list", `v${version}`]);
if (existingTag !== "") {
  process.stderr.write(`release: tag v${version} already exists\n`);
  process.exit(2);
}

function updateJson(relative: string, mutate: (data: Record<string, unknown>) => void): void {
  const file = path.join(ROOT, relative);
  const data = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  mutate(data);
  writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
}

function setCoreDependency(relative: string): void {
  updateJson(relative, (data) => {
    const dependencies = data.dependencies;
    if (typeof dependencies !== "object" || dependencies === null || Array.isArray(dependencies)) {
      throw new Error(`${relative} has no dependencies mapping`);
    }
    (dependencies as Record<string, string>)["@charterfold/core"] = version;
  });
}

function setPackageVersion(relative: string): void {
  updateJson(relative, (data) => {
    data.version = version;
  });
}

setPackageVersion("packages/core/package.json");
setPackageVersion("packages/mcp/package.json");
setCoreDependency("packages/mcp/package.json");
setCoreDependency("packages/cli/package.json");
setCoreDependency("packages/server/package.json");

run("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"]);

run("git", [
  "add",
  "packages/core/package.json",
  "packages/mcp/package.json",
  "packages/cli/package.json",
  "packages/server/package.json",
  "package-lock.json",
]);
run("git", ["commit", "-m", `Release v${version}`]);
run("git", ["tag", `v${version}`]);
run("git", ["push", "origin", "main", `v${version}`]);

process.stdout.write(`\nrelease: pushed Release v${version} and tag v${version}\n`);
