import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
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
import { editPrompt, editSharedModel, loadFold, resolveAgentConfigForBot } from "@charterfold/core";

const BIN = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
const REPO_ROOT = path.resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const EXAMPLE_FOLD = path.join(REPO_ROOT, "examples", "examplebot");

function runCli(args: string[], cwd: string = REPO_ROOT) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: "utf8",
  });
}

function runCliAsync(
  args: string[],
  env: Record<string, string> = {},
  cwd: string = REPO_ROOT,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd,
      env: { ...process.env, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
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

function makeLocalFold(options: { secrets?: boolean; runtimeExtra?: string } = {}) {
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
${options.runtimeExtra ?? ""}${secretsLine}modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
  jobs:
    - name: daily-review
      schedule: "0 10 * * *"
      prompt: prompts/daily-review.md
monitoring:
  staleRunMinutes: 60
  alerts: [webhook:ops]
`,
  );
  writeFileSync(path.join(foldRoot, "prompts", "SOUL.md"), "# Charter\n");
  writeFileSync(path.join(foldRoot, "prompts", "daily-review.md"), "# Job\n");
  if (options.secrets) {
    mkdirSync(path.join(secretsDir, "bots", "examplebot"), { recursive: true });
    writeFileSync(path.join(secretsDir, "bots", "examplebot", "provider-key"), CLI_SECRET);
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
    assert.equal(payload.applied, 6);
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

test("secrets command exposes redacted fingerprints and detects rotation", () => {
  const fixture = makeLocalFold({ secrets: true });
  try {
    const applied = runCli([
      "apply",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
    ]);
    assert.equal(applied.status, 0);

    const initial = runCli([
      "secrets",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
      "--json",
    ]);
    assert.equal(initial.status, 0);
    assert.equal(initial.stdout.includes(CLI_SECRET), false);
    const payload = JSON.parse(initial.stdout);
    assert.equal(payload.secrets.length, 1);
    assert.equal(payload.secrets[0].bot, "examplebot");
    assert.equal(payload.secrets[0].name, "provider-key");
    assert.equal(payload.secrets[0].scope, "bot");
    assert.equal(payload.secrets[0].sourceStatus, "present");
    assert.equal(payload.secrets[0].runtimeStatus, "present");
    assert.equal(payload.secrets[0].status, "in-sync");
    assert.match(payload.secrets[0].sourceSha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(payload.summary, {
      total: 1,
      inSync: 1,
      rotate: 0,
      missingSource: 0,
      missingRuntime: 0,
      unconfigured: 0,
      orphan: 0,
    });

    const human = runCli([
      "secrets",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
    ]);
    assert.equal(human.status, 0);
    assert.match(
      human.stdout,
      /SECRET examplebot\/provider-key scope=bot source=present runtime=present status=in-sync fp=[0-9a-f]{12}/,
    );
    assert.equal(human.stdout.includes(CLI_SECRET), false);

    const rotated = "cli-rotated-secret-value-2";
    writeFileSync(
      path.join(fixture.secretsDir, "bots", "examplebot", "provider-key"),
      rotated,
    );
    const plan = runCli([
      "plan",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
      "--json",
    ]);
    assert.equal(plan.status, 0);
    assert.equal(plan.stdout.includes(rotated), false);
    assert.deepEqual(JSON.parse(plan.stdout).actions, [
      { kind: "write-secret", bot: "examplebot", secret: "provider-key", mode: "update" },
    ]);

    const rotateStatus = runCli([
      "secrets",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
      "--json",
    ]);
    assert.equal(rotateStatus.status, 0);
    assert.equal(JSON.parse(rotateStatus.stdout).secrets[0].status, "rotate");

    const applyRotated = runCli([
      "apply",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
      "--json",
    ]);
    assert.equal(applyRotated.status, 0);
    assert.equal(applyRotated.stdout.includes(rotated), false);
    assert.equal(JSON.parse(applyRotated.stdout).applied, 1);
    assert.equal(
      readFileSync(
        path.join(fixture.stateRoot, "bots", "examplebot", "secrets", "provider-key"),
        "utf8",
      ),
      rotated,
    );

    const unconfigured = runCli(["secrets", fixture.foldRoot, "--state", fixture.stateRoot, "--json"]);
    assert.equal(unconfigured.status, 0);
    const unconfiguredPayload = JSON.parse(unconfigured.stdout);
    assert.equal(unconfiguredPayload.secrets[0].sourceStatus, "unconfigured");
    assert.equal(unconfiguredPayload.secrets[0].status, "unconfigured");
  } finally {
    fixture.cleanup();
  }
});

test("plan infers orca adapter, reports container provisioning and remaining owner actions", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-cli-orca-"));
  try {
    const stateRoot = path.join(root, "state");
    const result = runCli([
      "plan",
      "examples/examplebot",
      "--state",
      stateRoot,
      "--json",
    ]);
    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.adapter, "orca");
    const kinds = payload.actions.map((action: { kind: string }) => action.kind);
    assert.equal(kinds.includes("create-bot"), true);
    assert.equal(kinds.includes("update-container"), true);
    const containerAction = payload.actions.find(
      (action: { kind: string }) => action.kind === "update-container",
    );
    assert.equal(containerAction.mode, "create");
    assert.match(containerAction.composeSha256, /^[0-9a-f]{64}$/);
    const ownerActions: string[] = payload.actions
      .filter((action: { kind: string }) => action.kind === "owner-action")
      .map((action: { action: string }) => action.action);
    for (const expected of ["create-bot", "pair-environment", "init-home-chat", "set-avatar"]) {
      assert.equal(ownerActions.includes(expected), true, expected);
    }
    assert.equal(existsSync(path.join(stateRoot, "history.jsonl")), false);
    assert.equal(existsSync(path.join(stateRoot, "bots")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("orca plan emits deterministic container provisioning without leaking secret values", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-cli-orca-provision-"));
  const canary = "cli-orca-secret-canary-never-seen";
  try {
    const foldRoot = path.join(root, "fold");
    const stateRoot = path.join(root, "state");
    const secretsDir = path.join(root, "secrets");
    const dataDir = path.join(root, "data");
    mkdirSync(path.join(foldRoot, "bots"), { recursive: true });
    mkdirSync(path.join(foldRoot, "prompts"), { recursive: true });
    mkdirSync(path.join(secretsDir, "bots", "examplebot"), { recursive: true });
    writeFileSync(
      path.join(foldRoot, "model-policy.yaml"),
      "apiVersion: policy/v1alpha1\nkind: ModelPolicy\nshared:\n  model: provider/example-model\n",
    );
    writeFileSync(path.join(foldRoot, "prompts", "SOUL.md"), "# Charter\n");
    writeFileSync(path.join(secretsDir, "bots", "examplebot", "provider-key"), canary);
    writeFileSync(
      path.join(foldRoot, "bots", "examplebot.yaml"),
      `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
runtime:
  adapter: orca
  placement: host:worker-1
  image:
    recipe: example-runtime
    override:
      base: example/runtime-base:1.2.3
  container:
    name: examplebot-orca
    hostname: examplebot-orca
    user: node
  ports:
    - publish: 6700
      target: 6700
  volumes:
    - source: ${dataDir}
      target: /home/node/.orca
  secrets:
    - provider-key
  secretBindings:
    - secret: provider-key
      targetDir: /run/secrets
      fileName: provider_api_key
      consumer: env-at-startup
      envName: PROVIDER_API_KEY
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
`,
    );
    const args = [
      "plan",
      foldRoot,
      "--state",
      stateRoot,
      "--secrets-dir",
      secretsDir,
      "--json",
    ];
    const first = runCli(args);
    assert.equal(first.status, 0, first.stderr);
    const second = runCli(args);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(first.stdout, second.stdout);
    assert.equal(first.stdout.includes(canary), false);
    const payload = JSON.parse(first.stdout);
    const actions = payload.actions as Array<{ kind: string; mode?: string; changes?: string[] }>;
    const container = actions.find((action) => action.kind === "update-container");
    assert.ok(container);
    assert.equal(container.mode, "create");
    assert.equal(container.changes?.includes("secretBindings"), true);
    assert.equal(actions.some((action) => action.kind === "owner-action"), true);
    assert.equal(existsSync(path.join(stateRoot, "bots")), false);
    assert.equal(existsSync(path.join(stateRoot, "history.jsonl")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("plan infers docker/ssh adapter from spec.runtime.adapter and emits container actions", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-cli-docker-"));
  const foldRoot = path.join(root, "fold");
  const stateRoot = path.join(root, "state");
  try {
    mkdirSync(path.join(foldRoot, "bots"), { recursive: true });
    mkdirSync(path.join(foldRoot, "prompts"), { recursive: true });
    writeFileSync(
      path.join(foldRoot, "model-policy.yaml"),
      "apiVersion: policy/v1alpha1\nkind: ModelPolicy\nshared:\n  model: provider/example-model\n",
    );
    writeFileSync(path.join(foldRoot, "prompts", "SOUL.md"), "# Charter\n");
    writeFileSync(
      path.join(foldRoot, "bots", "examplebot.yaml"),
      `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
runtime:
  adapter: docker
  placement: host:worker-1
  image:
    recipe: example-runtime
  container:
    name: examplebot-runtime
    user: node
  ports:
    - bind: 192.0.2.10
      publish: 6700
      target: 6700
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
`,
    );
    const plan = runCli(["plan", foldRoot, "--state", stateRoot, "--json"]);
    assert.equal(plan.status, 0, plan.stderr);
    assert.equal(plan.stderr, "");
    const payload = JSON.parse(plan.stdout);
    assert.equal(payload.adapter, "docker");
    const kinds = payload.actions.map((action: { kind: string }) => action.kind);
    assert.equal(kinds.includes("create-bot"), true);
    assert.equal(kinds.includes("update-container"), true);
    assert.equal(existsSync(path.join(stateRoot, "bots")), false);

    const sshPlan = runCli([
      "plan",
      foldRoot.replace("fold", "fold"),
      "--adapter",
      "ssh",
      "--state",
      stateRoot,
      "--json",
    ]);
    assert.equal(sshPlan.status, 2);
    assert.match(sshPlan.stderr, /unsupported adapter\(s\) for bot: docker/);
  } finally {
    rmSync(root, { recursive: true, force: true });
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
      "kubernetes",
      "--state",
      fixture.stateRoot,
    ]);
    assert.equal(unsupportedAdapter.status, 2);
    assert.match(unsupportedAdapter.stderr, /adapter "kubernetes" is not implemented/);

    const exampleFold = runCli([
      "plan",
      "examples/examplebot",
      "--adapter",
      "local",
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
      rmSync(path.join(missingSource.secretsDir, "bots", "examplebot", "provider-key"));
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

test("restart requires --bot and --confirm and rejects adapters without containers", () => {
  const fixture = makeLocalFold();
  try {
    const noBot = runCli([
      "restart",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--confirm",
    ]);
    assert.equal(noBot.status, 2);
    assert.match(noBot.stderr, /restart requires --bot <name>/);

    const noConfirm = runCli([
      "restart",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--bot",
      "examplebot",
    ]);
    assert.equal(noConfirm.status, 2);
    assert.match(noConfirm.stderr, /restart requires --confirm/);

    const unknown = runCli([
      "restart",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--bot",
      "missingbot",
      "--confirm",
    ]);
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /bot "missingbot" not found in fold/);

    const unsupported = runCli([
      "restart",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--bot",
      "examplebot",
      "--confirm",
    ]);
    assert.equal(unsupported.status, 2);
    assert.match(unsupported.stderr, /restart is not supported by the local adapter/);
    assert.doesNotMatch(unsupported.stderr, /\n\s+at /);
  } finally {
    fixture.cleanup();
  }
});

test("remove previews read-only, requires --bot and --confirm, backs up and cleans up", () => {
  const fixture = makeLocalFold({ secrets: true });
  try {
    const applied = runCli([
      "apply",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
      "--json",
    ]);
    assert.equal(applied.status, 0);
    assert.equal(existsSync(path.join(fixture.stateRoot, "bots/examplebot")), true);

    const noBot = runCli(["remove", fixture.foldRoot, "--preview"]);
    assert.equal(noBot.status, 2);
    assert.match(noBot.stderr, /remove requires --bot <name>/);

    const noConfirm = runCli(["remove", fixture.foldRoot, "--bot", "examplebot"]);
    assert.equal(noConfirm.status, 2);
    assert.match(noConfirm.stderr, /remove requires --confirm/);

    const both = runCli([
      "remove",
      fixture.foldRoot,
      "--bot",
      "examplebot",
      "--preview",
      "--confirm",
    ]);
    assert.equal(both.status, 2);
    assert.match(both.stderr, /use either --preview or --confirm/);

    const unknown = runCli([
      "remove",
      fixture.foldRoot,
      "--bot",
      "missingbot",
      "--preview",
    ]);
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /Bot "missingbot" not found in fold/);
    assert.doesNotMatch(unknown.stderr, /\n\s+at /);

    const preview = runCli([
      "remove",
      fixture.foldRoot,
      "--bot",
      "examplebot",
      "--preview",
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
      "--json",
    ]);
    assert.equal(preview.status, 0);
    const previewPayload = JSON.parse(preview.stdout);
    assert.equal(previewPayload.preview, true);
    assert.equal(previewPayload.bot, "examplebot");
    assert.deepEqual(
      previewPayload.files.map((file: { path: string }) => file.path),
      ["bots/examplebot.yaml", "prompts/SOUL.md", "prompts/daily-review.md"],
    );
    assert.equal(previewPayload.runtime.remove, true);
    assert.equal(previewPayload.runtime.adapter, "local");
    assert.equal(previewPayload.runtime.exists, true);
    assert.equal(previewPayload.runtime.action, "remove");
    assert.equal(previewPayload.secrets.remove, true);
    assert.equal(previewPayload.secrets.count, 1);
    assert.deepEqual(previewPayload.secrets.files, [
      {
        name: "provider-key",
        source: "bots/examplebot/provider-key",
        declared: true,
        exists: true,
      },
    ]);
    assert.equal(preview.stdout.includes(CLI_SECRET), false);
    assert.equal(existsSync(path.join(fixture.foldRoot, "bots/examplebot.yaml")), true);
    assert.equal(existsSync(path.join(fixture.stateRoot, "bots/examplebot")), true);
    assert.equal(existsSync(path.join(fixture.secretsDir, "bots/examplebot/provider-key")), true);

    const humanPreview = runCli([
      "remove",
      fixture.foldRoot,
      "--bot",
      "examplebot",
      "--preview",
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
    ]);
    assert.equal(humanPreview.status, 0);
    assert.match(humanPreview.stdout, /REMOVE preview examplebot/);
    assert.match(humanPreview.stdout, /RUNTIME remove exists=true \(Live runtime state will be removed\)/);
    assert.match(humanPreview.stdout, /SECRET-SOURCE bots\/examplebot\/provider-key .* delete/);
    assert.equal(humanPreview.stdout.includes(CLI_SECRET), false);

    const keepPreview = runCli([
      "remove",
      fixture.foldRoot,
      "--bot",
      "examplebot",
      "--preview",
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
      "--keep-runtime",
      "--keep-secrets",
      "--json",
    ]);
    assert.equal(keepPreview.status, 0);
    const keepPayload = JSON.parse(keepPreview.stdout);
    assert.equal(keepPayload.runtime.action, "keep");
    assert.equal(keepPayload.secrets.remove, false);
    assert.match(keepPayload.secrets.message, /kept/);

    const noState = runCli(["remove", fixture.foldRoot, "--bot", "examplebot", "--confirm"]);
    assert.equal(noState.status, 2);
    assert.match(noState.stderr, /remove --confirm requires --state <dir>/);

    const removed = runCli([
      "remove",
      fixture.foldRoot,
      "--bot",
      "examplebot",
      "--confirm",
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
      "--json",
    ]);
    assert.equal(removed.status, 0);
    const payload = JSON.parse(removed.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.preview, false);
    assert.equal(removed.stdout.includes(CLI_SECRET), false);
    assert.equal(existsSync(path.join(fixture.foldRoot, "bots/examplebot.yaml")), false);
    assert.equal(existsSync(path.join(fixture.foldRoot, "prompts/SOUL.md")), false);
    assert.equal(payload.runtime.removed, true);
    assert.equal(existsSync(path.join(fixture.stateRoot, "bots/examplebot")), false);
    assert.equal(payload.secrets.deleted, true);
    assert.equal(existsSync(path.join(fixture.secretsDir, "bots/examplebot/provider-key")), false);
    for (const backup of payload.backups as string[]) {
      assert.equal(existsSync(path.join(fixture.stateRoot, backup)), true);
    }
    const history = readFileSync(path.join(fixture.stateRoot, "history.jsonl"), "utf8");
    assert.match(history, /"action":"remove-bot"/);
    assert.match(history, /"removedSecrets":\["bots\/examplebot\/provider-key"\]/);
    assert.equal(history.includes(CLI_SECRET), false);

    const validated = runCli(["validate", fixture.foldRoot, "--json"]);
    assert.equal(validated.status, 0);
    const validation = JSON.parse(validated.stdout);
    assert.equal(validation.ok, true);
    assert.equal(validation.summary.bots, 0);
  } finally {
    fixture.cleanup();
  }

  // --keep-runtime and --keep-secrets leave the runtime state and secret files in place.
  const second = makeLocalFold({ secrets: true });
  try {
    const applied = runCli([
      "apply",
      second.foldRoot,
      "--state",
      second.stateRoot,
      "--secrets-dir",
      second.secretsDir,
      "--json",
    ]);
    assert.equal(applied.status, 0);
    const kept = runCli([
      "remove",
      second.foldRoot,
      "--bot",
      "examplebot",
      "--confirm",
      "--state",
      second.stateRoot,
      "--secrets-dir",
      second.secretsDir,
      "--keep-runtime",
      "--keep-secrets",
      "--json",
    ]);
    assert.equal(kept.status, 0);
    const payload = JSON.parse(kept.stdout);
    assert.equal(payload.runtime.action, "keep");
    assert.equal(payload.runtime.removed, false);
    assert.equal(payload.secrets.deleted, false);
    assert.equal(existsSync(path.join(second.foldRoot, "bots/examplebot.yaml")), false);
    assert.equal(existsSync(path.join(second.stateRoot, "bots/examplebot")), true);
    assert.equal(existsSync(path.join(second.secretsDir, "bots/examplebot/provider-key")), true);
    assert.equal(kept.stdout.includes(CLI_SECRET), false);
  } finally {
    second.cleanup();
  }
});

test("list shows bots with effective model policy, MCP config, runtime, and source", () => {
  const fixture = makeLocalFold({
    secrets: true,
    runtimeExtra: `  image:
    recipe: example-runtime
    override:
      base: example/runtime:1.2.3
  ports:
    - publish: 8787
      target: 8787
  secretBindings:
    - secret: provider-key
      targetDir: /run/secrets
      fileName: provider_key
      consumer: env-at-startup
      envName: PROVIDER_API_KEY
`,
  });
  try {
    writeFileSync(
      path.join(fixture.foldRoot, "mcp.yaml"),
      `apiVersion: mcp/v1alpha1
kind: McpConfig
servers:
  filesystem:
    command: npx
    args: ["-y", "@modelcontextprotocol/server-filesystem", "/workspace"]
    env:
      FS_TOKEN:
        secret: provider-key
      LOG_LEVEL:
        value: info
`,
    );
    const json = runCli(["list", fixture.foldRoot, "--json"]);
    assert.equal(json.status, 0);
    const payload = JSON.parse(json.stdout);
    assert.equal(payload.ok, true);
    const resolvedAgentConfig = resolveAgentConfigForBot(
      loadFold(fixture.foldRoot),
      "examplebot",
    );
    assert.deepEqual(payload.bots, [
      {
        name: "examplebot",
        file: "bots/examplebot.yaml",
        adapter: "local",
        placement: "host:worker-1",
        declared: "shared",
        effectiveModel: "provider/example-model",
        effectiveEffort: null,
        policySource: "shared",
        jobs: [
          {
            name: "daily-review",
            schedule: "0 10 * * *",
            prompt: "prompts/daily-review.md",
            timezone: null,
            agent: null,
            enabled: true,
            runsIn: "new",
            model: null,
            effort: null,
            precheck: null,
            effectiveModel: "provider/example-model",
            modelSource: "shared",
            effectiveEffort: null,
            effectiveEffortSource: null,
          },
        ],
        mcp: {
          servers: [
            {
              name: "filesystem",
              command: "npx",
              args: ["-y", "@modelcontextprotocol/server-filesystem", "/workspace"],
              env: [
                { key: "FS_TOKEN", secret: "provider-key" },
                { key: "LOG_LEVEL", value: "info" },
              ],
              source: "default",
            },
          ],
          disabled: [],
        },
        agentConfig: {
          profile: resolvedAgentConfig.profile,
          sha256: resolvedAgentConfig.sha256,
          model: resolvedAgentConfig.model,
          modelSource: resolvedAgentConfig.modelSource,
          servers: resolvedAgentConfig.servers,
          disabled: resolvedAgentConfig.disabled,
          secretEnv: resolvedAgentConfig.secretEnv,
        },
        runtime: {
          image: {
            recipe: "example-runtime",
            override: { base: "example/runtime:1.2.3" },
          },
          ports: [{ publish: 8787, target: 8787, protocol: "tcp" }],
          secretBindings: [
            {
              secret: "provider-key",
              targetDir: "/run/secrets",
              fileName: "provider_key",
              readOnly: true,
              consumer: "env-at-startup",
              envName: "PROVIDER_API_KEY",
            },
          ],
        },
      },
    ]);
    assert.deepEqual(payload.summary, { bots: 1, unresolved: 0 });
    assert.deepEqual(payload.bots[0].agentConfig.secretEnv, [
      { server: "filesystem", key: "FS_TOKEN", secret: "provider-key" },
    ]);
    assert.equal(json.stdout.includes(CLI_SECRET), false);

    const human = runCli(["list", fixture.foldRoot]);
    assert.equal(human.status, 0);
    assert.match(
      human.stdout,
      new RegExp(
        `BOT examplebot adapter=local placement=host:worker-1 declared=shared effective=provider/example-model source=shared effort=- mcp=filesystem disabled=- agentConfig=opencode:${resolvedAgentConfig.sha256.slice(0, 12)} image=example-runtime`,
      ),
    );
    assert.match(human.stdout, /POLICY: 1 resolved, 0 unresolved/);

    const secrets = runCli([
      "secrets",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
      "--json",
    ]);
    assert.equal(secrets.status, 0);
    assert.equal(secrets.stdout.includes(CLI_SECRET), false);
    const secretPayload = JSON.parse(secrets.stdout);
    assert.deepEqual(secretPayload.secrets[0].binding, {
      secret: "provider-key",
      targetDir: "/run/secrets",
      fileName: "provider_key",
      readOnly: true,
      consumer: "env-at-startup",
      envName: "PROVIDER_API_KEY",
    });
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

test("history renders edit-model and edit-prompt entries", () => {
  const fixture = makeLocalFold();
  try {
    const stateOpts = { stateRoot: fixture.stateRoot, actor: "cli-tester" };
    editSharedModel(fixture.foldRoot, "provider/new-model", stateOpts);
    editPrompt(
      fixture.foldRoot,
      { bot: "examplebot", target: "charter" },
      "# Charter edited\n",
      stateOpts,
    );
    const human = runCli(["history", "--state", fixture.stateRoot]);
    assert.equal(human.status, 0);
    assert.match(human.stdout, /edit-model model=provider\/new-model/);
    assert.match(
      human.stdout,
      /edit-prompt bot=examplebot target=charter file=prompts\/SOUL\.md/,
    );
    const json = runCli(["history", "--state", fixture.stateRoot, "--json"]);
    assert.equal(json.status, 0);
    const payload = JSON.parse(json.stdout);
    assert.deepEqual(
      payload.entries.map((entry: { action: string }) => entry.action),
      ["edit-model", "edit-prompt"],
    );
  } finally {
    fixture.cleanup();
  }
});

test("status and watch summarize checks and dispatch dry-run alerts", () => {
  const fixture = makeLocalFold({ secrets: true });
  try {
    const applied = runCli([
      "apply",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
    ]);
    assert.equal(applied.status, 0);
    const watchFile = path.join(fixture.stateRoot, "watch.json");
    const healthySignals = {
      bots: [
        {
          name: "examplebot",
          alive: true,
          model: "provider/example-model",
          keys: [{ name: "provider-key", present: true }],
          runs: [
            {
              id: "run-1",
              job: "daily-review",
              startedAt: "2026-12-18T15:00:00Z",
              finishedAt: "2026-12-18T15:01:00Z",
              status: "success",
            },
          ],
          container: {
            name: "examplebot-runtime",
            running: true,
            bots: ["examplebot"],
            isolation: "ok",
            secretModes: [
              {
                dir: "/run/secrets",
                dirMode: "700",
                files: [{ name: "provider-key", mode: "600" }],
              },
            ],
          },
          automations: [{ name: "daily-review", id: "auto-1", enabled: true }],
          modelCatalog: ["provider/example-model"],
          agentConfigModel: "provider/example-model",
          owner: { homeChat: true, avatar: true },
        },
      ],
    };
    writeFileSync(watchFile, JSON.stringify(healthySignals));

    const healthy = runCli([
      "status",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--now",
      "2026-12-18T16:00:00Z",
      "--json",
    ]);
    assert.equal(healthy.status, 0);
    const healthyPayload = JSON.parse(healthy.stdout);
    assert.equal(healthyPayload.ok, true);
    assert.deepEqual(healthyPayload.findings, []);
    assert.deepEqual(healthyPayload.summary, { bots: 1, errors: 0, warnings: 0 });

    const healthyHuman = runCli([
      "status",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--now",
      "2026-12-18T16:00:00Z",
    ]);
    assert.equal(healthyHuman.status, 0);
    assert.match(healthyHuman.stdout, /WATCH: 0 errors, 0 warnings, 1 bot/);

    const watchHealthy = runCli([
      "watch",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--now",
      "2026-12-18T16:00:00Z",
    ]);
    assert.equal(watchHealthy.status, 0);
    assert.match(watchHealthy.stdout, /WATCH: 0 errors, 0 warnings, 1 bot/);
    assert.match(watchHealthy.stdout, /ALERTS: 0/);
    assert.doesNotMatch(watchHealthy.stdout, /ALERT dry-run/);

    writeFileSync(
      watchFile,
      JSON.stringify({
        bots: [
          {
            name: "examplebot",
            alive: false,
            model: "provider/wrong-model",
            keys: [{ name: "provider-key", present: false }],
            runs: [
              {
                id: "run-1",
                job: "daily-review",
                startedAt: "2026-12-18T13:00:00Z",
                finishedAt: "2026-12-18T13:01:00Z",
                status: "failed",
              },
            ],
          },
        ],
      }),
    );
    const badStatus = runCli([
      "status",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--now",
      "2026-12-18T16:00:00Z",
      "--json",
    ]);
    assert.equal(badStatus.status, 1);
    const badPayload = JSON.parse(badStatus.stdout);
    assert.equal(badPayload.ok, false);
    const badCodes = new Set(
      badPayload.findings.map((finding: { code: string }) => finding.code),
    );
    for (const code of [
      "watch.unhealthy",
      "watch.model-mismatch",
      "watch.key-missing",
      "watch.last-run-failed",
      "watch.stale-run",
    ]) {
      assert.equal(badCodes.has(code), true, code);
    }

    const badWatch = runCli([
      "watch",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--now",
      "2026-12-18T16:00:00Z",
      "--json",
    ]);
    assert.equal(badWatch.status, 1);
    assert.equal(badWatch.stdout.includes(CLI_SECRET), false);
    const badWatchPayload = JSON.parse(badWatch.stdout);
    assert.equal(badWatchPayload.alerts.length >= 5, true);
    assert.equal(
      badWatchPayload.alerts.every(
        (alert: { status: string; alert: string }) =>
          alert.status === "dry-run" && alert.alert === "webhook:ops",
      ),
      true,
    );

    const badWatchHuman = runCli([
      "watch",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--now",
      "2026-12-18T16:00:00Z",
    ]);
    assert.equal(badWatchHuman.status, 1);
    assert.match(
      badWatchHuman.stdout,
      /ALERT dry-run webhook:ops bot=examplebot code=watch\.unhealthy/,
    );

    writeFileSync(watchFile, JSON.stringify(healthySignals));
    writeFileSync(path.join(fixture.foldRoot, "prompts", "SOUL.md"), "# Drifted\n");
    const drifted = runCli([
      "status",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--now",
      "2026-12-18T16:00:00Z",
      "--json",
    ]);
    assert.equal(drifted.status, 1);
    const driftPayload = JSON.parse(drifted.stdout);
    assert.equal(
      driftPayload.findings.some(
        (finding: { code: string }) => finding.code === "drift.charter-prompt",
      ),
      true,
    );

    writeFileSync(path.join(fixture.foldRoot, "prompts", "SOUL.md"), "# Charter\n");
    rmSync(watchFile);
    const unknown = runCli([
      "status",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--now",
      "2026-12-18T16:00:00Z",
      "--json",
    ]);
    assert.equal(unknown.status, 0);
    const unknownPayload = JSON.parse(unknown.stdout);
    assert.equal(unknownPayload.ok, true);
    const warningCodes = new Set(
      unknownPayload.findings.map((finding: { code: string }) => finding.code),
    );
    assert.equal(warningCodes.has("watch.liveness-unknown"), true);
    assert.equal(warningCodes.has("watch.no-run-history"), true);

    const badNow = runCli([
      "status",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--now",
      "not-a-date",
    ]);
    assert.equal(badNow.status, 2);
    assert.match(badNow.stderr, /invalid --now timestamp/);
  } finally {
    fixture.cleanup();
  }
});

test("adopt CLI previews read-only, requires confirmation, adopts with history, and converges to no-op", () => {
  const fixture = makeLocalFold({ secrets: true });
  const adoptedRoot = path.join(path.dirname(fixture.foldRoot), "adopted");
  try {
    const applied = runCli([
      "apply",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
    ]);
    assert.equal(applied.status, 0, applied.stderr);

    const noConfirm = runCli([
      "adopt",
      adoptedRoot,
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
    ]);
    assert.equal(noConfirm.status, 2);
    assert.match(noConfirm.stderr, /requires --confirm/);

    const preview = runCli([
      "adopt",
      adoptedRoot,
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
      "--preview",
      "--json",
    ]);
    assert.equal(preview.status, 0, preview.stderr);
    assert.equal(preview.stdout.includes(CLI_SECRET), false);
    const previewPayload = JSON.parse(preview.stdout);
    assert.equal(previewPayload.preview, true);
    assert.equal(previewPayload.report.ok, true);
    assert.equal(previewPayload.report.requiresOverride, false);
    assert.equal(existsSync(adoptedRoot), false);

    const adopted = runCli([
      "adopt",
      adoptedRoot,
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
      "--confirm",
      "--json",
    ]);
    assert.equal(adopted.status, 0, adopted.stderr);
    assert.equal(adopted.stdout.includes(CLI_SECRET), false);
    const adoptedPayload = JSON.parse(adopted.stdout);
    assert.equal(adoptedPayload.ok, true);
    assert.equal(adoptedPayload.preview, false);
    assert.equal(adoptedPayload.written.includes("bots/examplebot.yaml"), true);
    assert.equal(adoptedPayload.written.includes("model-policy.yaml"), true);
    assert.equal(JSON.stringify(adoptedPayload.backups), "[]");
    assert.equal(existsSync(path.join(adoptedRoot, "bots", "examplebot.yaml")), true);

    const validate = runCli(["validate", adoptedRoot, "--json"]);
    assert.equal(validate.status, 0);
    assert.equal(JSON.parse(validate.stdout).ok, true);

    const plan = runCli([
      "plan",
      adoptedRoot,
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
      "--json",
    ]);
    assert.equal(plan.status, 0, plan.stderr);
    assert.equal(JSON.parse(plan.stdout).summary.changes, 0);

    const history = runCli(["history", "--state", fixture.stateRoot]);
    assert.equal(history.status, 0);
    assert.match(history.stdout, / adopt bots=examplebot files=/);

    const again = runCli([
      "adopt",
      adoptedRoot,
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
      "--preview",
      "--json",
    ]);
    assert.equal(again.status, 0, again.stderr);
    const againPayload = JSON.parse(again.stdout);
    assert.equal(againPayload.report.summary.changedFiles, 0);
  } finally {
    fixture.cleanup();
  }
});

test("jobs CLI lists, previews, confirms, enables/disables, creates, and deletes automations", () => {
  const fixture = makeLocalFold({ secrets: true });
  try {
    const alphaFile = path.join(fixture.foldRoot, "bots", "examplebot.yaml");
    const original = readFileSync(alphaFile, "utf8");
    const list = runCli(["jobs", "list", fixture.foldRoot, "--json"]);
    assert.equal(list.status, 0);
    assert.equal(list.stderr, "");
    assert.equal(list.stdout.includes(CLI_SECRET), false);
    const listPayload = JSON.parse(list.stdout);
    assert.equal(listPayload.summary.total, 1);
    assert.equal(listPayload.jobs[0].bot, "examplebot");
    assert.equal(listPayload.jobs[0].job, "daily-review");
    assert.equal(listPayload.jobs[0].effectiveModel, "provider/example-model");

    const filtered = runCli(["jobs", "list", fixture.foldRoot, "--bot", "examplebot", "--json"]);
    assert.equal(JSON.parse(filtered.stdout).jobs.length, 1);
    const missingBot = runCli(["jobs", "list", fixture.foldRoot, "--bot", "ghost"]);
    assert.equal(missingBot.status, 2);
    assert.match(missingBot.stderr, /Bot "ghost" not found/);

    const get = runCli([
      "jobs",
      "get",
      fixture.foldRoot,
      "--bot",
      "examplebot",
      "--job",
      "daily-review",
      "--json",
    ]);
    assert.equal(get.status, 0);
    assert.equal(JSON.parse(get.stdout).job.schedule, "0 10 * * *");
    const missingJob = runCli([
      "jobs",
      "get",
      fixture.foldRoot,
      "--bot",
      "examplebot",
      "--job",
      "ghost",
    ]);
    assert.equal(missingJob.status, 2);
    assert.match(missingJob.stderr, /not found on bot/);

    const preview = runCli([
      "jobs",
      "update",
      fixture.foldRoot,
      "--bot",
      "examplebot",
      "--job",
      "daily-review",
      "--schedule",
      "0 11 * * *",
      "--preview",
      "--json",
    ]);
    assert.equal(preview.status, 0);
    const previewPayload = JSON.parse(preview.stdout);
    assert.equal(previewPayload.preview.changed, true);
    assert.deepEqual(previewPayload.preview.changes, ["schedule"]);
    assert.equal(preview.stdout.includes(CLI_SECRET), false);
    assert.equal(readFileSync(alphaFile, "utf8"), original);

    const noConfirm = runCli([
      "jobs",
      "update",
      fixture.foldRoot,
      "--bot",
      "examplebot",
      "--job",
      "daily-review",
      "--schedule",
      "0 11 * * *",
    ]);
    assert.equal(noConfirm.status, 2);
    assert.match(noConfirm.stderr, /requires --confirm/);
    assert.equal(readFileSync(alphaFile, "utf8"), original);

    const confirmed = runCli([
      "jobs",
      "update",
      fixture.foldRoot,
      "--bot",
      "examplebot",
      "--job",
      "daily-review",
      "--schedule",
      "0 11 * * *",
      "--enabled",
      "false",
      "--precheck-command",
      "npx",
      "--precheck-arg=--version",
      "--precheck-timeout",
      "30",
      "--confirm",
      "--state",
      fixture.stateRoot,
      "--json",
    ]);
    assert.equal(confirmed.status, 0);
    assert.equal(confirmed.stdout.includes(CLI_SECRET), false);
    const confirmedPayload = JSON.parse(confirmed.stdout);
    assert.equal(confirmedPayload.changed, true);
    assert.deepEqual(confirmedPayload.changes, ["enabled", "precheck", "schedule"]);
    assert.equal(confirmedPayload.backups.length, 1);
    const updated = JSON.parse(
      runCli([
        "jobs",
        "get",
        fixture.foldRoot,
        "--bot",
        "examplebot",
        "--job",
        "daily-review",
        "--json",
      ]).stdout,
    ).job;
    assert.equal(updated.schedule, "0 11 * * *");
    assert.equal(updated.enabled, false);
    assert.deepEqual(updated.precheck, {
      command: "npx",
      args: ["--version"],
      timeoutSeconds: 30,
    });
    const history = runCli(["history", "--state", fixture.stateRoot, "--json"]);
    assert.equal(history.status, 0);
    const historyPayload = JSON.parse(history.stdout);
    assert.equal(historyPayload.entries.at(-1).action, "edit-job");
    assert.equal(historyPayload.entries.at(-1).job, "daily-review");
    assert.equal(history.stdout.includes(CLI_SECRET), false);

    const created = runCli([
      "jobs",
      "create",
      fixture.foldRoot,
      "--bot",
      "examplebot",
      "--job",
      "nightly-audit",
      "--schedule",
      "0 3 * * *",
      "--prompt",
      "prompts/nightly-audit.md",
      "--content",
      "# Audit\n",
      "--timezone",
      "Etc/UTC",
      "--agent",
      "opencode",
      "--effort",
      "low",
      "--runs-in",
      "existing",
      "--confirm",
      "--state",
      fixture.stateRoot,
      "--json",
    ]);
    assert.equal(created.status, 0);
    assert.equal(JSON.parse(created.stdout).changed, true);
    assert.equal(
      readFileSync(path.join(fixture.foldRoot, "prompts", "nightly-audit.md"), "utf8"),
      "# Audit\n",
    );

    const afterCreate = runCli(["jobs", "list", fixture.foldRoot, "--json"]);
    assert.deepEqual(
      JSON.parse(afterCreate.stdout).jobs.map((job: { job: string }) => job.job),
      ["daily-review", "nightly-audit"],
    );

    const deleted = runCli([
      "jobs",
      "delete",
      fixture.foldRoot,
      "--bot",
      "examplebot",
      "--job",
      "nightly-audit",
      "--confirm",
      "--state",
      fixture.stateRoot,
      "--json",
    ]);
    assert.equal(deleted.status, 0);
    assert.equal(JSON.parse(deleted.stdout).changed, true);
    const afterDelete = runCli(["jobs", "list", fixture.foldRoot, "--json"]);
    assert.deepEqual(
      JSON.parse(afterDelete.stdout).jobs.map((job: { job: string }) => job.job),
      ["daily-review"],
    );

    const plainHistory = runCli(["history", "--state", fixture.stateRoot]);
    assert.match(plainHistory.stdout, /edit-job bot=examplebot job=daily-review/);
  } finally {
    fixture.cleanup();
  }
});

test("prompt rewrite previews diffs and writes only with --confirm", async () => {
  const fixture = makeLocalFold();
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages?: Array<{ content?: string }>;
      };
      const user = body.messages?.[1]?.content ?? "";
      const inspectMode = user.includes("Do not rewrite");
      const content = inspectMode
        ? JSON.stringify({
            summary: "Audit complete",
            items: [
              {
                target: "charter",
                summary: "Charter needs escalation rules",
                issues: ["No escalation path"],
                suggestions: ["Document escalation"],
              },
            ],
          })
        : JSON.stringify({
            summary: "tightened",
            items: [
              {
                target: "charter",
                summary: "Updated charter",
                changes: ["Appended provider note"],
                content: "# Charter\nrewritten by fake provider\n",
              },
            ],
          });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 5, completion_tokens: 6, total_tokens: 11 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("server did not bind");
  const env = {
    CHARTERFOLD_OPENROUTER_API_KEY: "test-key",
    CHARTERFOLD_OPENROUTER_ENDPOINT: `http://127.0.0.1:${address.port}/chat`,
  };
  try {
    const preview = await runCliAsync(
      [
        "prompt",
        "rewrite",
        fixture.foldRoot,
        "--bot",
        "examplebot",
        "--target",
        "charter",
        "--instruction",
        "tighten it",
        "--max-tokens",
        "400",
        "--json",
      ],
      env,
    );
    assert.equal(preview.status, 0);
    assert.equal(preview.stderr, "");
    const previewPayload = JSON.parse(preview.stdout) as {
      ok: boolean;
      preview: boolean;
      mode: string;
      maxTokens: number;
      modelPolicy: { model: string };
      bots: Array<{
        bot: string;
        ok: boolean;
        items: Array<{ changed: boolean; patch: string; summary: string }>;
      }>;
    };
    assert.equal(previewPayload.ok, true);
    assert.equal(previewPayload.preview, true);
    assert.equal(previewPayload.mode, "rewrite");
    assert.equal(previewPayload.maxTokens, 400);
    assert.equal(previewPayload.modelPolicy.model, "provider/example-model");
    assert.equal(previewPayload.bots[0].ok, true);
    assert.equal(previewPayload.bots[0].items[0].changed, true);
    assert.match(previewPayload.bots[0].items[0].patch, /\+rewritten by fake provider/);
    assert.equal(readFileSync(path.join(fixture.foldRoot, "prompts", "SOUL.md"), "utf8"), "# Charter\n");
    assert.equal(existsSync(path.join(fixture.stateRoot, "history.jsonl")), false);

    const inspect = await runCliAsync(
      [
        "prompt",
        "rewrite",
        fixture.foldRoot,
        "--bot",
        "examplebot",
        "--target",
        "charter",
        "--mode",
        "inspect",
        "--instruction",
        "audit it",
        "--json",
      ],
      env,
    );
    assert.equal(inspect.status, 0);
    const inspectPayload = JSON.parse(inspect.stdout) as {
      mode: string;
      bots: Array<{ items: Array<{ issues: string[]; suggestions: string[]; proposedContent: null }> }>;
    };
    assert.equal(inspectPayload.mode, "inspect");
    assert.deepEqual(inspectPayload.bots[0].items[0].issues, ["No escalation path"]);
    assert.deepEqual(inspectPayload.bots[0].items[0].suggestions, ["Document escalation"]);
    assert.equal(inspectPayload.bots[0].items[0].proposedContent, null);

    const confirmed = await runCliAsync(
      [
        "prompt",
        "rewrite",
        fixture.foldRoot,
        "--bot",
        "examplebot",
        "--target",
        "charter",
        "--instruction",
        "tighten it",
        "--confirm",
        "--state",
        fixture.stateRoot,
        "--json",
      ],
      env,
    );
    assert.equal(confirmed.status, 0);
    const confirmedPayload = JSON.parse(confirmed.stdout) as {
      preview: boolean;
      applied: { summary: { changed: number }; changedBots: string[] };
    };
    assert.equal(confirmedPayload.preview, false);
    assert.equal(confirmedPayload.applied.summary.changed, 1);
    assert.deepEqual(confirmedPayload.applied.changedBots, ["examplebot"]);
    assert.equal(
      readFileSync(path.join(fixture.foldRoot, "prompts", "SOUL.md"), "utf8"),
      "# Charter\nrewritten by fake provider\n",
    );
    const history = runCli(["history", "--state", fixture.stateRoot, "--json"]);
    const entries = JSON.parse(history.stdout).entries as Array<{ action: string }>;
    assert.equal(entries.at(-1)?.action, "edit-prompt");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fixture.cleanup();
  }
});

test("runtime commands validate subcommand, confirm and unsupported runtime roots", () => {
  const fixture = makeLocalFold();
  try {
    const missingSubcommand = runCli(["runtime", fixture.foldRoot]);
    assert.equal(missingSubcommand.status, 2);
    assert.match(missingSubcommand.stderr, /requires a subcommand/);

    const noConfirm = runCli(["runtime", "update", fixture.foldRoot]);
    assert.equal(noConfirm.status, 2);
    assert.match(noConfirm.stderr, /runtime update requires --confirm/);

    const noRoot = runCli(["runtime", "update", fixture.foldRoot, "--confirm"]);
    assert.equal(noRoot.status, 2);
    assert.match(noRoot.stderr, /runtime root is not configured/);

    const missingRuntime = fixture.foldRoot;
    const status = runCli([
      "runtime",
      "status",
      fixture.foldRoot,
      "--runtime-root",
      missingRuntime,
      "--json",
    ]);
    assert.equal(status.status, 0);
    const payload = JSON.parse(status.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.supported, false);
    assert.match(String(payload.reason), /manifest\.json/);
    assert.equal(status.stdout.includes(CLI_SECRET), false);

    const preview = runCli([
      "runtime",
      "preview",
      fixture.foldRoot,
      "--runtime-root",
      missingRuntime,
      "--json",
    ]);
    assert.equal(preview.status, 0);
    const previewPayload = JSON.parse(preview.stdout);
    assert.equal(previewPayload.preview, true);
    assert.equal(previewPayload.supported, false);
    assert.equal(previewPayload.ready, false);
  } finally {
    fixture.cleanup();
  }
});
