import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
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
      path.join(root, "model-policy.yaml"),
      "apiVersion: policy/v1alpha1\nkind: ModelPolicy\nshared:\n  model: provider/example-model\n",
    );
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

const CLI_SECRET = "cli-secret-value-xyz";

function makeLocalFold(options: { secrets?: boolean } = {}) {
  const base = mkdtempSync(path.join(os.tmpdir(), "charterfold-cli-local-"));
  const foldRoot = path.join(base, "fold");
  const stateRoot = path.join(base, "state");
  const secretsDir = path.join(base, "secrets");
  mkdirSync(path.join(foldRoot, "bots"), { recursive: true });
  mkdirSync(path.join(foldRoot, "prompts"), { recursive: true });
  mkdirSync(secretsDir, { recursive: true });
  writeFileSync(
    path.join(foldRoot, "model-policy.yaml"),
    "apiVersion: policy/v1alpha1\nkind: ModelPolicy\nshared:\n  model: provider/example-model\n",
  );
  const secretsLine = options.secrets ? "  secrets:\n    - provider-key\n" : "";
  writeFileSync(
    path.join(foldRoot, "bots", "examplebot.yaml"),
    `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
runtime:
  adapter: local
  placement: host:worker-1
${secretsLine}modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
  jobs:
    - name: daily-review
      schedule: "0 10 * * *"
      prompt: prompts/daily-review.md
`,
  );
  writeFileSync(path.join(foldRoot, "prompts", "SOUL.md"), "# Charter\n");
  writeFileSync(path.join(foldRoot, "prompts", "daily-review.md"), "# Job\n");
  if (options.secrets) {
    writeFileSync(path.join(secretsDir, "provider-key"), CLI_SECRET);
  }
  return {
    foldRoot,
    stateRoot,
    secretsDir,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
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
  assert.match(badFlag.stderr, /Usage: charterfold <command>/);

  const noCommand = runCli([]);
  assert.equal(noCommand.status, 2);
  assert.match(noCommand.stderr, /missing command/);

  const unknown = runCli(["deploy"]);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown command "deploy"/);

  const extra = runCli(["validate", "a", "b"]);
  assert.equal(extra.status, 2);
  assert.match(extra.stderr, /too many arguments/);

  const help = runCli(["validate", "--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: charterfold <command>/);
});

test("plan --json reports actions without secret values", () => {
  const fixture = makeLocalFold({ secrets: true });
  try {
    const result = runCli([
      "plan",
      fixture.foldRoot,
      "--adapter",
      "local",
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
      "--json",
    ]);
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.equal(result.stdout.includes(CLI_SECRET), false);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.adapter, "local");
    assert.equal(payload.actions[0].kind, "create-bot");
    assert.equal(
      payload.actions.some(
        (action: { kind: string; secret?: string }) =>
          action.kind === "write-secret" && action.secret === "provider-key",
      ),
      true,
    );
    const changes = payload.actions.filter(
      (action: { kind: string }) => action.kind !== "no-op",
    ).length;
    assert.equal(payload.summary.changes, changes);

    const human = runCli([
      "plan",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
    ]);
    assert.equal(human.status, 0);
    assert.match(human.stdout, /ACTION create-bot examplebot/);
    assert.match(human.stdout, /PLAN: \d+ changes, 0 no-ops/);
    assert.equal(human.stdout.includes(CLI_SECRET), false);
  } finally {
    fixture.cleanup();
  }
});

test("apply --json applies, secures secrets, and is idempotent", () => {
  const fixture = makeLocalFold({ secrets: true });
  try {
    const first = runCli([
      "apply",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
      "--json",
    ]);
    assert.equal(first.status, 0);
    assert.equal(first.stderr, "");
    assert.equal(first.stdout.includes(CLI_SECRET), false);
    const payload = JSON.parse(first.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.applied, 5);
    assert.deepEqual(payload.changedBots, ["examplebot"]);
    assert.deepEqual(payload.backups, []);
    assert.equal(existsSync(path.join(fixture.stateRoot, "bots", "examplebot", "state.json")), true);
    const secretFile = path.join(
      fixture.stateRoot,
      "bots",
      "examplebot",
      "secrets",
      "provider-key",
    );
    assert.equal(statSync(secretFile).mode & 0o777, 0o600);

    const second = runCli([
      "apply",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
    ]);
    assert.equal(second.status, 0);
    assert.match(second.stdout, /APPLIED: no changes/);

    const third = runCli([
      "apply",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--json",
    ]);
    assert.equal(third.status, 0);
    assert.equal(JSON.parse(third.stdout).applied, 0);
  } finally {
    fixture.cleanup();
  }
});

test("plan and apply reject missing state, unsupported adapters, invalid folds, and missing secrets", () => {
  const fixture = makeLocalFold({ secrets: false });
  const stateRoot = path.join(fixture.stateRoot, "unused");
  try {
    const noState = runCli(["plan", fixture.foldRoot]);
    assert.equal(noState.status, 2);
    assert.match(noState.stderr, /requires --state <dir>/);

    const unsupportedAdapter = runCli([
      "plan",
      fixture.foldRoot,
      "--adapter",
      "orca",
      "--state",
      fixture.stateRoot,
    ]);
    assert.equal(unsupportedAdapter.status, 2);
    assert.match(unsupportedAdapter.stderr, /adapter "orca" is not implemented/);

    const exampleFold = runCli([
      "plan",
      "examples/examplebot",
      "--state",
      stateRoot,
    ]);
    assert.equal(exampleFold.status, 2);
    assert.match(exampleFold.stderr, /unsupported adapter\(s\) for bot: orca/);

    withInvalidFold((root) => {
      const invalid = runCli(["plan", root, "--state", stateRoot, "--json"]);
      assert.equal(invalid.status, 1);
      const payload = JSON.parse(invalid.stdout);
      assert.equal(payload.ok, false);
    });

    const missingSource = makeLocalFold({ secrets: true });
    try {
      rmSync(path.join(missingSource.secretsDir, "provider-key"));
      const failed = runCli([
        "apply",
        missingSource.foldRoot,
        "--state",
        missingSource.stateRoot,
        "--secrets-dir",
        missingSource.secretsDir,
      ]);
      assert.equal(failed.status, 2);
      assert.match(failed.stderr, /Secret source is missing for "provider-key"/);
      assert.doesNotMatch(failed.stderr, /\n\s+at /);
    } finally {
      missingSource.cleanup();
    }
  } finally {
    fixture.cleanup();
  }
});

test("list shows bots with effective model policy and source", () => {
  const fixture = makeLocalFold();
  try {
    const json = runCli(["list", fixture.foldRoot, "--json"]);
    assert.equal(json.status, 0);
    const payload = JSON.parse(json.stdout);
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.bots, [
      {
        name: "examplebot",
        file: "bots/examplebot.yaml",
        adapter: "local",
        placement: "host:worker-1",
        declared: "shared",
        effectiveModel: "provider/example-model",
        policySource: "shared",
      },
    ]);
    assert.deepEqual(payload.summary, { bots: 1, unresolved: 0 });

    const human = runCli(["list", fixture.foldRoot]);
    assert.equal(human.status, 0);
    assert.match(
      human.stdout,
      /BOT examplebot adapter=local placement=host:worker-1 declared=shared effective=provider\/example-model source=shared/,
    );
    assert.match(human.stdout, /POLICY: 1 resolved, 0 unresolved/);
  } finally {
    fixture.cleanup();
  }
});

test("prompt diff, restore, and history expose reviewable changes without secrets", () => {
  const fixture = makeLocalFold({ secrets: true });
  try {
    const initial = runCli([
      "apply",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
    ]);
    assert.equal(initial.status, 0);

    const cleanDiff = runCli([
      "prompt",
      "diff",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
    ]);
    assert.equal(cleanDiff.status, 0);
    assert.match(cleanDiff.stdout, /PROMPT examplebot charter prompts\/SOUL\.md same/);
    assert.match(cleanDiff.stdout, /No prompt drift\./);

    writeFileSync(path.join(fixture.foldRoot, "prompts", "SOUL.md"), "# Charter changed\n");
    const jsonDiff = runCli([
      "prompt",
      "diff",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--json",
    ]);
    assert.equal(jsonDiff.status, 0);
    assert.equal(jsonDiff.stdout.includes(CLI_SECRET), false);
    const diffPayload = JSON.parse(jsonDiff.stdout);
    assert.equal(diffPayload.summary.changed, 1);
    assert.equal(diffPayload.summary.same, 1);
    const charterDiff = diffPayload.diffs.find(
      (diff: { target: string }) => diff.target === "charter",
    );
    assert.equal(charterDiff.status, "changed");
    assert.equal(charterDiff.patch.includes("+# Charter changed"), true);

    const humanDiff = runCli([
      "prompt",
      "diff",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
    ]);
    assert.equal(humanDiff.status, 0);
    assert.match(humanDiff.stdout, /PROMPT examplebot charter prompts\/SOUL\.md changed/);
    assert.match(humanDiff.stdout, /\+# Charter changed/);

    const updated = runCli([
      "apply",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
    ]);
    assert.equal(updated.status, 0);
    assert.match(updated.stdout, /APPLIED: 1 action, 1 bot, 1 backup/);
    assert.equal(updated.stdout.includes(CLI_SECRET), false);

    const restore = runCli([
      "prompt",
      "restore",
      "--state",
      fixture.stateRoot,
      "--bot",
      "examplebot",
      "--json",
    ]);
    assert.equal(restore.status, 0);
    assert.equal(restore.stdout.includes(CLI_SECRET), false);
    const restorePayload = JSON.parse(restore.stdout);
    assert.equal(restorePayload.ok, true);
    assert.equal(restorePayload.bot, "examplebot");
    assert.match(restorePayload.backup, /^backups\/examplebot\//);
    const stateSoul = path.join(
      fixture.stateRoot,
      "bots",
      "examplebot",
      "files",
      "prompts",
      "SOUL.md",
    );
    assert.equal(readFileSync(stateSoul, "utf8"), "# Charter\n");

    const history = runCli(["history", "--state", fixture.stateRoot, "--json"]);
    assert.equal(history.status, 0);
    assert.equal(history.stdout.includes(CLI_SECRET), false);
    const historyPayload = JSON.parse(history.stdout);
    assert.equal(historyPayload.entries.length, 3);
    assert.equal(historyPayload.entries[2].action, "restore");
    assert.equal(historyPayload.entries[2].bot, "examplebot");
    assert.equal(typeof historyPayload.entries[0].actor, "string");

    const historyHuman = runCli(["history", "--state", fixture.stateRoot]);
    assert.equal(historyHuman.status, 0);
    assert.match(historyHuman.stdout, /restore bot=examplebot backup=backups\/examplebot\//);

    const missingBot = runCli(["prompt", "restore", "--state", fixture.stateRoot]);
    assert.equal(missingBot.status, 2);
    assert.match(missingBot.stderr, /requires --bot/);

    const unknownBot = runCli([
      "prompt",
      "diff",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--bot",
      "nobody",
    ]);
    assert.equal(unknownBot.status, 2);
    assert.match(unknownBot.stderr, /Bot "nobody" not found/);

    const badBackup = runCli([
      "prompt",
      "restore",
      "--state",
      fixture.stateRoot,
      "--bot",
      "examplebot",
      "--backup",
      "backups/examplebot/missing",
    ]);
    assert.equal(badBackup.status, 2);
    assert.match(badBackup.stderr, /Backup not found/);
    assert.doesNotMatch(badBackup.stderr, /\n\s+at /);

    const historyNoState = runCli(["history"]);
    assert.equal(historyNoState.status, 2);
    assert.match(historyNoState.stderr, /requires --state/);

    const badPromptSubcommand = runCli(["prompt", "bogus"]);
    assert.equal(badPromptSubcommand.status, 2);
    assert.match(badPromptSubcommand.stderr, /unknown prompt subcommand "bogus"/);
  } finally {
    fixture.cleanup();
  }
});
