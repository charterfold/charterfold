import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";

const ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const DIR = path.join(ROOT, "templates", "runtime");

function fail(message: string): never {
  throw new Error(`runtime template check failed: ${message}`);
}

function read(relative: string): string {
  return readFileSync(path.join(DIR, relative), "utf8");
}

function run(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) {
  return spawnSync(command, args, {
    cwd: options.cwd ?? ROOT,
    env: { PATH: process.env.PATH ?? "", ...options.env },
    encoding: "utf8",
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hex64(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value) || /^0+$/.test(value)) {
    fail(`${label} must be a non-trivial 64-char lowercase sha256`);
  }
  return value;
}

function collectShellScripts(dir: string): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) result.push(...collectShellScripts(target));
    else if (entry.name.endsWith(".sh")) result.push(target);
  }
  return result.sort();
}

const recipeText = read("recipe.yaml");
const recipeDoc = parseDocument(recipeText, { strict: true });
if (recipeDoc.errors.length > 0) fail(`recipe.yaml invalid: ${recipeDoc.errors[0].message}`);
const recipe = recipeDoc.toJS() as unknown;
if (!isRecord(recipe)) fail("recipe.yaml must be a mapping");
assert.equal(recipe.apiVersion, "runtime/v1alpha1");
assert.equal(recipe.kind, "RuntimeRecipe");
assert.equal(recipe.name, "example-runtime");

const baseImage = recipe.baseImage;
if (!isRecord(baseImage)) fail("baseImage missing");
assert.equal(baseImage.nodeVersion, "26.0.0");
assert.equal(baseImage.image, "node:26.0.0-bookworm-slim");
assert.match(String(baseImage.platform), /linux\/amd64/);
assert.match(String(baseImage.platform), /linux\/arm64/);

const release = recipe.runtimeRelease;
if (!isRecord(release)) fail("runtimeRelease missing");
assert.equal(release.version, "1.2.3");
if (typeof release.baseUrl !== "string" || !release.baseUrl.startsWith("https://downloads.example.invalid/")) {
  fail("runtimeRelease.baseUrl must use the fictional example.invalid domain");
}
assert.equal(release.installPath, "/opt/example-runtime");
if (!isRecord(release.sha256)) fail("runtimeRelease.sha256 missing");
const runtimeAmd64 = hex64(release.sha256.amd64, "runtime sha256 amd64");
const runtimeArm64 = hex64(release.sha256.arm64, "runtime sha256 arm64");

const agentCli = recipe.agentCli;
if (!isRecord(agentCli)) fail("agentCli missing");
assert.equal(typeof agentCli.package, "string");
assert.equal(agentCli.version, "1.0.0");

const githubCli = recipe.githubCli;
if (!isRecord(githubCli)) fail("githubCli missing");
assert.equal(githubCli.version, "2.63.2");
if (!isRecord(githubCli.sha256)) fail("githubCli.sha256 missing");
const ghAmd64 = hex64(githubCli.sha256.amd64, "gh sha256 amd64");
const ghArm64 = hex64(githubCli.sha256.arm64, "gh sha256 arm64");

const user = recipe.user;
if (!isRecord(user)) fail("user missing");
assert.equal(user.name, "node");
assert.equal(user.home, "/home/node");
assert.equal(user.uid, 1000);
assert.equal(recipe.entrypoint, "/usr/local/bin/charterfold-entrypoint");
assert.deepEqual(recipe.volumes, [
  "/home/node/.config",
  "/home/node/.orca",
  "/home/node/.agents/skills",
]);

const profiles = recipe.toolProfiles;
if (!isRecord(profiles) || !Array.isArray(profiles.available)) fail("toolProfiles missing");
assert.deepEqual(profiles.default, []);
const profileNames = (profiles.available as unknown[]).map((entry) => {
  if (!isRecord(entry) || typeof entry.name !== "string") fail("tool profile missing name");
  return entry.name;
});
assert.deepEqual(profileNames, [
  "github-cli",
  "git",
  "node",
  "curl",
  "playwright-cli",
  "document-tools",
  "python-tools",
  "skills",
]);

const baseDockerfile = read("Dockerfile.base");
const requiredBaseFragments = [
  `ARG NODE_IMAGE=${baseImage.image}`,
  "FROM ${NODE_IMAGE}",
  `ARG RUNTIME_VERSION=${release.version}`,
  `ARG RUNTIME_BASE_URL=${release.baseUrl}`,
  `ARG RUNTIME_SHA256_AMD64=${runtimeAmd64}`,
  `ARG RUNTIME_SHA256_ARM64=${runtimeArm64}`,
  `ARG AGENT_CLI_PACKAGE=${agentCli.package}`,
  `ARG AGENT_CLI_VERSION=${agentCli.version}`,
  `ARG GH_VERSION=${githubCli.version}`,
  `ARG GH_SHA256_AMD64=${ghAmd64}`,
  `ARG GH_SHA256_ARM64=${ghArm64}`,
  "sha256sum -c -",
  "procps",
  "git",
  "curl",
  "COPY entrypoint.sh",
  "COPY profiles /opt/charterfold/profiles",
  "/opt/charterfold/profiles/install.sh",
  "USER node",
  "VOLUME [",
  "ENTRYPOINT [",
  "TOOL_PROFILES",
];
for (const fragment of requiredBaseFragments) {
  if (!baseDockerfile.includes(fragment)) fail(`Dockerfile.base missing ${JSON.stringify(fragment)}`);
}
const baseLines = baseDockerfile.trimEnd().split("\n");
const lastUser = [...baseLines].reverse().find((line) => line.startsWith("USER "));
if (lastUser !== "USER node") fail("Dockerfile.base must end as USER node");

const botDockerfile = read("Dockerfile.bot");
for (const fragment of [
  "ARG BASE_IMAGE=example/runtime-base:1.2.3",
  "FROM ${BASE_IMAGE}",
  "COPY gh-wrapper.sh /usr/local/libexec/charterfold/gh-wrapper",
  "COPY git-credential-helper.sh /usr/local/libexec/charterfold/git-credential-helper",
  "COPY load-secret-env.sh /usr/local/libexec/charterfold/load-secret-env.sh",
  "COPY entrypoint.sh /usr/local/bin/charterfold-entrypoint",
  "USER node",
  "ENTRYPOINT [",
]) {
  if (!botDockerfile.includes(fragment)) {
    fail(`Dockerfile.bot missing ${JSON.stringify(fragment)}`);
  }
}
for (const forbidden of ["apt-get", "npm install", "pip install", "curl ", "sha256sum"]) {
  if (botDockerfile.includes(forbidden)) {
    fail(`Dockerfile.bot must stay thin and not include ${JSON.stringify(forbidden)}`);
  }
}

// Public URLs in recipes must be fictional placeholders or the public gh release host.
for (const file of ["recipe.yaml", "Dockerfile.base", "Dockerfile.bot", "README.md"]) {
  const text = read(file);
  for (const match of text.matchAll(/https?:\/\/[^\s`"'()]+/g)) {
    const url = match[0];
    if (url.includes("github.com/charterfold/charterfold")) continue;
    if (url.includes(".invalid")) continue;
    if (url.startsWith("https://github.com/cli/cli/releases/")) continue;
    fail(`${file} contains non-placeholder URL ${url}`);
  }
}

const shellScripts = collectShellScripts(DIR);
assert.equal(shellScripts.length >= 8, true);
for (const script of shellScripts) {
  const relative = path.relative(DIR, script);
  const source = readFileSync(script, "utf8");
  if (!source.startsWith("#!/bin/sh\n")) fail(`${relative} must start with #!/bin/sh`);
  if (source.includes("set -x")) fail(`${relative} must not enable shell tracing`);
  if (/\b(?:ghp|github_pat|sk)-[A-Za-z0-9_]{16,}/.test(source)) {
    fail(`${relative} looks like it embeds a token value`);
  }
  const syntax = run("sh", ["-n", script]);
  if (syntax.status !== 0) fail(`${relative} failed sh -n: ${syntax.stderr}`);
}

const requirements = read("profiles/python-tools.requirements.txt")
  .split("\n")
  .map((line) => line.trim())
  .filter((line) => line.length > 0 && !line.startsWith("#"));
assert.equal(requirements.length >= 2, true);
for (const requirement of requirements) {
  if (!/^[A-Za-z0-9_.-]+==[0-9][A-Za-z0-9_.-]*$/.test(requirement)) {
    fail(`unpinned python requirement: ${requirement}`);
  }
}

const installScript = path.join(DIR, "profiles", "install.sh");
const combined = run("sh", [installScript, "--dry-run", profileNames.join(",")]);
if (combined.status !== 0) fail(`profile dry-run failed: ${combined.stderr}`);
for (const expected of [
  "github-cli",
  "gh",
  "git",
  "node",
  "curl",
  "playwright-cli",
  "document-tools",
  "pandoc",
  "python-tools",
  "python3",
  "pip install",
  "skills",
  "mount read-only",
]) {
  if (!combined.stdout.includes(expected)) fail(`profile dry-run missing ${expected}`);
}
const empty = run("sh", [installScript, "--dry-run", ""]);
assert.equal(empty.status, 0);
assert.equal(empty.stdout.trim(), "");
const unknown = run("sh", [installScript, "--dry-run", "unknown-profile"]);
if (unknown.status === 0) fail("unknown tool profile must fail");
assert.match(unknown.stderr, /unknown tool profile/);

// Exercise the entrypoint secret manifest without printing or embedding values.
const tmp = mkdtempSync(path.join(os.tmpdir(), "charterfold-runtime-check-"));
try {
  const canary = "fixture-canary-value-never-echo";
  const secretFile = path.join(tmp, "provider_key");
  const manifest = path.join(tmp, "env-at-startup.list");
  writeFileSync(secretFile, `${canary}\n`, { mode: 0o600 });
  chmodSync(secretFile, 0o600);
  writeFileSync(manifest, `PROVIDER_API_KEY=${secretFile}\n# ignored\nbad-name=${secretFile}\n`);
  const entrypoint = path.join(DIR, "entrypoint.sh");
  const fixture = run(
    "sh",
    [
      entrypoint,
      "sh",
      "-c",
      'if [ "${PROVIDER_API_KEY:-}" = "$EXPECTED_VALUE" ]; then echo loaded; else echo missing; exit 1; fi',
    ],
    { env: { CHARTERFOLD_SECRET_ENV_MANIFEST: manifest, EXPECTED_VALUE: canary } },
  );
  if (fixture.status !== 0) fail(`entrypoint fixture failed: ${fixture.stderr}`);
  assert.equal(fixture.stdout.trim(), "loaded");
  if (fixture.stdout.includes(canary) || fixture.stderr.includes(canary)) {
    fail("entrypoint fixture leaked the secret value");
  }
  assert.equal(statSync(secretFile).mode & 0o777, 0o600);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// Published images resolve templates from /app/templates/{runtime,workloads};
// keep every Dockerfile that ships core copying both directories (#73).
for (const dockerfile of ["Dockerfile", "Dockerfile.mcp"]) {
  const text = readFileSync(path.join(ROOT, dockerfile), "utf8");
  for (const dir of ["templates/runtime", "templates/workloads"]) {
    const escaped = dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const copyLine = new RegExp(
      `^\\s*COPY\\s+(?:\\./)?${escaped}/?\\s+(?:/app/)?(?:\\./)?${escaped}/?\\s*$`,
      "m",
    );
    if (!copyLine.test(text)) {
      fail(`${dockerfile} must COPY ${dir} into the image (core resolves /app/${dir})`);
    }
  }
}

process.stdout.write("runtime templates ok\n");
