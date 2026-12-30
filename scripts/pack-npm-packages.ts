#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const TSC = path.join(ROOT, "node_modules", "typescript", "bin", "tsc");
const OUT = path.join(ROOT, "dist-pack");

function fail(message: string): never {
  process.stderr.write(`pack-npm-packages: ${message}\n`);
  process.exit(1);
}

function run(command: string, args: string[], cwd = ROOT): string {
  const result = spawnSync(command, args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    process.stderr.write(result.stdout ?? "");
    process.stderr.write(result.stderr ?? "");
    fail(`${command} ${args.join(" ")} failed (exit ${result.status ?? 1})`);
  }
  return result.stdout.trim();
}

function buildPackage(relative: string): void {
  const dir = path.join(ROOT, relative);
  const dist = path.join(dir, "dist");
  rmSync(dist, { recursive: true, force: true });
  run(process.execPath, [TSC, "-p", path.join(dir, "tsconfig.build.json")]);
  if (!existsSync(path.join(dist, "index.js")) && !existsSync(path.join(dist, "server.js"))) {
    fail(`${relative} build did not emit JavaScript in dist/`);
  }
}

function stageAndPack(relative: string, overrides: Record<string, unknown>): string {
  const sourceDir = path.join(ROOT, relative);
  const original = JSON.parse(readFileSync(path.join(sourceDir, "package.json"), "utf8")) as Record<string, unknown>;
  const staging = mkdtempSync(path.join(os.tmpdir(), "charterfold-pack-"));
  try {
    cpSync(path.join(sourceDir, "dist"), path.join(staging, "dist"), { recursive: true });
    const readme = path.join(sourceDir, "README.md");
    if (existsSync(readme)) cpSync(readme, path.join(staging, "README.md"));
    const license = path.join(ROOT, "LICENSE");
    if (existsSync(license)) cpSync(license, path.join(staging, "LICENSE"));
    const bin = path.join(staging, "dist", "bin.js");
    if (existsSync(bin)) chmodSync(bin, 0o755);
    const published: Record<string, unknown> = {
      ...original,
      ...overrides,
      files: ["dist", "README.md", "LICENSE"],
    };
    // Strip fields that only make sense in the workspace source checkout.
    delete published.devDependencies;
    writeFileSync(path.join(staging, "package.json"), `${JSON.stringify(published, null, 2)}\n`);
    const packed = run(
      "npm",
      ["pack", "--ignore-scripts", "--pack-destination", OUT],
      staging,
    );
    const tarball = packed.split("\n").filter(Boolean).pop() ?? "";
    if (!existsSync(path.join(OUT, tarball))) fail(`npm pack did not produce ${tarball}`);
    const listing = run("tar", ["-tzf", path.join(OUT, tarball)]);
    if (
      listing
        .split("\n")
        .some((entry) => entry.endsWith(".ts") && !entry.endsWith(".d.ts"))
    ) {
      fail(`${tarball} contains TypeScript sources; publish must ship compiled JavaScript only`);
    }
    return path.join(OUT, tarball);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

buildPackage("packages/core");
buildPackage("packages/mcp");

const coreTarball = stageAndPack("packages/core", {
  main: "./dist/index.js",
  types: "./dist/index.d.ts",
  exports: {
    ".": {
      types: "./dist/index.d.ts",
      import: "./dist/index.js",
    },
  },
});
const mcpTarball = stageAndPack("packages/mcp", {
  main: "./dist/server.js",
  types: "./dist/server.d.ts",
  bin: { "charterfold-mcp": "./dist/bin.js" },
  exports: {
    ".": {
      types: "./dist/server.d.ts",
      import: "./dist/server.js",
    },
  },
});

process.stdout.write(`packed ${path.relative(ROOT, coreTarball)}\npacked ${path.relative(ROOT, mcpTarball)}\n`);
