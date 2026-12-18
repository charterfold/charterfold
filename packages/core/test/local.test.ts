import assert from "node:assert/strict";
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
import { loadFold, LocalAdapter, PlanError } from "../src/index.ts";

const SOUL = "# Charter\n";
const JOB = "# Job\n";
const SECRET_VALUE = "super-secret-value-123";
const MODEL_POLICY = `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/example-model
`;

function localSpec(
  name: string,
  options: { placement?: string; schedule?: string; secrets?: string[] } = {},
): string {
  const placement =
    options.placement === undefined ? "  placement: host:worker-1\n" : `  placement: ${options.placement}\n`;
  const secrets = options.secrets
    ? `  secrets:\n${options.secrets.map((secret) => `    - ${secret}`).join("\n")}\n`
    : "";
  const schedule = options.schedule ?? "0 10 * * *";
  return `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: ${name}
runtime:
  adapter: local
${placement}${secrets}modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
  jobs:
    - name: daily-review
      schedule: "${schedule}"
      prompt: prompts/daily-review.md
`;
}

function writePrompt(root: string, relative: string, content: string): void {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

test("applies a fold, secures secrets, backs up changes, and converges to no-op", async () => {
  const foldRoot = mkdtempSync(path.join(os.tmpdir(), "charterfold-local-fold-"));
  const stateRoot = mkdtempSync(path.join(os.tmpdir(), "charterfold-local-state-"));
  const secretsDir = mkdtempSync(path.join(os.tmpdir(), "charterfold-local-secrets-"));
  try {
    writePrompt(foldRoot, "model-policy.yaml", MODEL_POLICY);
    writePrompt(foldRoot, "bots/examplebot.yaml", localSpec("examplebot", { secrets: ["provider-key"] }));
    writePrompt(foldRoot, "prompts/SOUL.md", SOUL);
    writePrompt(foldRoot, "prompts/daily-review.md", JOB);
    writeFileSync(path.join(secretsDir, "provider-key"), SECRET_VALUE);

    let now = new Date("2026-12-18T16:00:00Z");
    const adapter = new LocalAdapter({ root: stateRoot, secretsDir, clock: () => now });

    assert.deepEqual(await adapter.inspect(), { adapter: "local", bots: [] });
    const fold = loadFold(foldRoot);
    assert.equal(fold.ok, true);

    const initialActions = adapter.plan(fold, await adapter.inspect());
    assert.equal(initialActions[0].kind, "create-bot");
    const result = await adapter.apply(fold, initialActions);
    assert.equal(result.applied, 5);
    assert.deepEqual(result.changedBots, ["examplebot"]);
    assert.deepEqual(result.backups, []);
    assert.equal(JSON.stringify(result).includes(SECRET_VALUE), false);

    const botDir = path.join(stateRoot, "bots", "examplebot");
    assert.equal(readFileSync(path.join(botDir, "files", "prompts", "SOUL.md"), "utf8"), SOUL);
    const secretFile = path.join(botDir, "secrets", "provider-key");
    assert.equal(readFileSync(secretFile, "utf8"), SECRET_VALUE);
    assert.equal(statSync(secretFile).mode & 0o777, 0o600);
    assert.equal(statSync(path.dirname(secretFile)).mode & 0o777, 0o700);
    assert.equal(statSync(path.join(botDir, "state.json")).mode & 0o777, 0o600);

    const afterCreate = await adapter.inspect();
    assert.equal(afterCreate.bots.length, 1);
    assert.deepEqual(afterCreate.bots[0].secrets, ["provider-key"]);
    assert.deepEqual(await adapter.verify(fold), []);

    const steadyActions = adapter.plan(fold, afterCreate);
    assert.deepEqual(steadyActions, [{ kind: "no-op", bot: "examplebot" }]);
    assert.deepEqual(await adapter.apply(fold, steadyActions), {
      applied: 0,
      backups: [],
      changedBots: [],
    });

    now = new Date("2026-12-18T16:05:00Z");
    const changedSoul = "# Charter v2\n";
    writePrompt(foldRoot, "prompts/SOUL.md", changedSoul);
    writePrompt(foldRoot, "bots/examplebot.yaml", localSpec("examplebot", {
      placement: "host:worker-2",
      schedule: "0 11 * * *",
      secrets: ["provider-key"],
    }));
    const updatedFold = loadFold(foldRoot);
    const drift = await adapter.verify(updatedFold);
    const driftCodes = new Set(drift.map((finding) => finding.code));
    for (const code of ["drift.bot-settings", "drift.charter-prompt", "drift.job-settings"]) {
      assert.equal(driftCodes.has(code), true, `expected ${code}`);
    }

    const updateActions = adapter.plan(updatedFold, await adapter.inspect());
    const updated = await adapter.apply(updatedFold, updateActions);
    assert.equal(updated.backups.length, 1);
    assert.deepEqual(updated.changedBots, ["examplebot"]);
    const backupDir = path.join(stateRoot, updated.backups[0]);
    assert.equal(
      readFileSync(path.join(backupDir, "files", "prompts", "SOUL.md"), "utf8"),
      SOUL,
    );
    assert.equal(
      JSON.parse(readFileSync(path.join(backupDir, "state.json"), "utf8")).placement,
      "host:worker-1",
    );
    assert.equal(
      readFileSync(path.join(botDir, "files", "prompts", "SOUL.md"), "utf8"),
      changedSoul,
    );
    assert.deepEqual(await adapter.verify(updatedFold), []);

    const noSecretsSpec = localSpec("examplebot", {
      placement: "host:worker-2",
      schedule: "0 11 * * *",
    });
    writePrompt(foldRoot, "bots/examplebot.yaml", noSecretsSpec);
    const noSecretsFold = loadFold(foldRoot);
    const removalActions = adapter.plan(noSecretsFold, await adapter.inspect());
    assert.deepEqual(removalActions, [
      { kind: "remove-secret", bot: "examplebot", secret: "provider-key" },
    ]);
    await adapter.apply(noSecretsFold, removalActions);
    assert.equal(existsSync(secretFile), false);

    const emptyFoldRoot = mkdtempSync(path.join(os.tmpdir(), "charterfold-local-empty-"));
    try {
      mkdirSync(path.join(emptyFoldRoot, "bots"), { recursive: true });
      const emptyFold = loadFold(emptyFoldRoot);
      assert.equal(emptyFold.ok, true);
      assert.deepEqual(adapter.plan(emptyFold, await adapter.inspect()), [
        { kind: "remove-bot", bot: "examplebot" },
      ]);
      const removal = await adapter.apply(
        emptyFold,
        adapter.plan(emptyFold, await adapter.inspect()),
      );
      assert.equal(removal.backups.length, 1);
      assert.equal(existsSync(botDir), false);
      assert.deepEqual(await adapter.inspect(), { adapter: "local", bots: [] });
    } finally {
      rmSync(emptyFoldRoot, { recursive: true, force: true });
    }
  } finally {
    rmSync(foldRoot, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
    rmSync(secretsDir, { recursive: true, force: true });
  }
});

test("rejects applying secrets without a source directory or missing source files", async () => {
  const foldRoot = mkdtempSync(path.join(os.tmpdir(), "charterfold-local-fold-"));
  const stateRoot = mkdtempSync(path.join(os.tmpdir(), "charterfold-local-state-"));
  const stateRoot2 = mkdtempSync(path.join(os.tmpdir(), "charterfold-local-state-"));
  const emptySecretsDir = mkdtempSync(path.join(os.tmpdir(), "charterfold-local-secrets-"));
  try {
    writePrompt(foldRoot, "model-policy.yaml", MODEL_POLICY);
    writePrompt(foldRoot, "bots/examplebot.yaml", localSpec("examplebot", { secrets: ["provider-key"] }));
    writePrompt(foldRoot, "prompts/SOUL.md", SOUL);
    writePrompt(foldRoot, "prompts/daily-review.md", JOB);
    const fold = loadFold(foldRoot);
    const actions = new LocalAdapter({ root: stateRoot }).plan(fold, {
      adapter: "local",
      bots: [],
    });
    await assert.rejects(
      () => new LocalAdapter({ root: stateRoot }).apply(fold, actions),
      (error: unknown) => error instanceof PlanError && /secretsDir/.test(error.message),
    );
    await assert.rejects(
      () => new LocalAdapter({ root: stateRoot2, secretsDir: emptySecretsDir }).apply(fold, actions),
      (error: unknown) =>
        error instanceof PlanError &&
        /provider-key/.test(error.message) &&
        !error.message.includes(SECRET_VALUE),
    );
  } finally {
    rmSync(foldRoot, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
    rmSync(stateRoot2, { recursive: true, force: true });
    rmSync(emptySecretsDir, { recursive: true, force: true });
  }
});
