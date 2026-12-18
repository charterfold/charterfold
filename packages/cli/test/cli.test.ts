import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const EXAMPLE_FOLD = path.join(REPO_ROOT, "examples", "examplebot");

function runCli(args: string[], cwd: string = REPO_ROOT) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: "utf8",
  });
}

function withInvalidFold(callback: (root: string) => void): void {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-cli-"));
  try {
    mkdirSync(path.join(root, "bots"), { recursive: true });
    mkdirSync(path.join(root, "prompts"), { recursive: true });
    writeFileSync(path.join(root, "prompts", "SOUL.md"), "# Charter\n");
    writeFileSync(path.join(root, "prompts", "daily-review.md"), "# Job\n");
    writeFileSync(
      path.join(root, "bots", "brokenbot.yaml"),
      `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: brokenbot
runtime:
  adapter: orca
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
  jobs:
    - name: bad-job
      schedule: "not a cron"
      prompt: prompts/daily-review.md
`,
    );
    writeFileSync(
      path.join(root, "bots", "missingpromptbot.yaml"),
      `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: missingpromptbot
runtime:
  adapter: orca
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
  jobs:
    - name: bad-job
      schedule: "0 10 * * *"
      prompt: prompts/missing.md
`,
    );
    callback(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("validate prints a human summary for the example fold", () => {
  const result = runCli(["validate", "examples/examplebot"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^Fold: /);
  assert.match(result.stdout, /OK: 0 errors, 0 warnings, 1 bot/);
  assert.doesNotMatch(result.stdout, /^ERROR/m);
  assert.equal(result.stderr, "");
});

test("validate --json emits only JSON with the expected shape", () => {
  const result = runCli(["validate", "examples/examplebot", "--json"]);
  assert.equal(result.status, 0);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.fold, EXAMPLE_FOLD);
  assert.equal(payload.summary.bots, 1);
  assert.equal(payload.summary.errors, 0);
  assert.equal(payload.summary.warnings, 0);
  assert.deepEqual(payload.findings, []);
  assert.equal(payload.bots.length, 1);
  assert.deepEqual(payload.bots[0], {
    name: "examplebot",
    file: "bots/examplebot.yaml",
    adapter: "orca",
    modelPolicy: "shared",
    charter: "prompts/SOUL.md",
    jobs: [
      {
        name: "daily-review",
        schedule: "0 10 * * *",
        prompt: "prompts/daily-review.md",
      },
    ],
  });
});

test("validate defaults to the current directory", () => {
  const result = runCli(["validate"], EXAMPLE_FOLD);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /OK: 0 errors, 0 warnings, 1 bot/);
});

test("validate exits 1 and lists findings for an invalid fold", () => {
  withInvalidFold((root) => {
    const human = runCli(["validate", root]);
    assert.equal(human.status, 1);
    assert.match(human.stdout, /ERROR brokenbot:prompts\.jobs\[0\]\.schedule \[job\.schedule\]/);
    assert.match(
      human.stdout,
      /ERROR missingpromptbot:prompts\.jobs\[0\]\.prompt \[prompt\.missing\]/,
    );
    assert.match(human.stdout, /INVALID: 2 errors, 0 warnings, 1 bot/);

    const json = runCli(["validate", root, "--json"]);
    assert.equal(json.status, 1);
    const payload = JSON.parse(json.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.summary.errors, 2);
    assert.equal(payload.findings.length, 2);
    assert.equal(payload.bots[0].name, "missingpromptbot");
  });
});

test("usage and input errors exit 2 without stack traces", () => {
  const missing = runCli(["validate", "/definitely/not/a/fold"]);
  assert.equal(missing.status, 2);
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /^charterfold: Cannot read fold root/);
  assert.doesNotMatch(missing.stderr, /\n\s+at /);

  const badFlag = runCli(["validate", "--bogus"]);
  assert.equal(badFlag.status, 2);
  assert.match(badFlag.stderr, /charterfold:/);
  assert.match(badFlag.stderr, /Usage: charterfold validate/);

  const noCommand = runCli([]);
  assert.equal(noCommand.status, 2);
  assert.match(noCommand.stderr, /missing command/);

  const unknown = runCli(["plan"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown command "plan"/);

  const extra = runCli(["validate", "a", "b"]);
  assert.equal(extra.status, 2);
  assert.match(extra.stderr, /too many arguments/);

  const help = runCli(["validate", "--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: charterfold validate/);
});
