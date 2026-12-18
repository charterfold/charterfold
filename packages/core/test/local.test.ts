import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { hashSecret, loadFold, LocalAdapter, PlanError } from "../src/index.ts";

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
    writePrompt(secretsDir, "bots/examplebot/provider-key", SECRET_VALUE);

    let now = new Date("2026-12-18T16:00:00Z");
    const adapter = new LocalAdapter({ root: stateRoot, secretsDir, clock: () => now });

    assert.deepEqual(await adapter.inspect(), { adapter: "local", bots: [] });
    const fold = loadFold(foldRoot);
    assert.equal(fold.ok, true);

    const initialActions = adapter.plan(fold, await adapter.inspect());
    assert.equal(initialActions[0].kind, "create-bot");
    const result = await adapter.apply(fold, initialActions);
    assert.equal(result.applied, 6);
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
    assert.deepEqual(afterCreate.bots[0].secrets, [
      { name: "provider-key", sha256: hashSecret(Buffer.from(SECRET_VALUE)) },
    ]);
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

test("rotates secrets by fingerprint, scopes shared secrets, and reports redacted status", async () => {
  const foldRoot = mkdtempSync(path.join(os.tmpdir(), "charterfold-local-secrets-fold-"));
  const stateRoot = mkdtempSync(path.join(os.tmpdir(), "charterfold-local-secrets-state-"));
  const secretsDir = mkdtempSync(path.join(os.tmpdir(), "charterfold-local-secrets-src-"));
  const V1 = "secret-v1-canary-abc";
  const V2 = "secret-v2-canary-xyz";
  const SHARED = "shared-org-canary-123";
  try {
    writePrompt(foldRoot, "model-policy.yaml", MODEL_POLICY);
    writePrompt(
      foldRoot,
      "secrets.yaml",
      `apiVersion: secrets/v1alpha1
kind: SecretsPolicy
shared:
  - name: org-token
    allowBots: [alpha, beta]
`,
    );
    writePrompt(
      foldRoot,
      "bots/alpha.yaml",
      localSpec("alpha", { secrets: ["provider-key", "org-token"] }),
    );
    writePrompt(foldRoot, "bots/beta.yaml", localSpec("beta", { secrets: ["org-token"] }));
    writePrompt(foldRoot, "prompts/SOUL.md", SOUL);
    writePrompt(foldRoot, "prompts/daily-review.md", JOB);
    writePrompt(secretsDir, "bots/alpha/provider-key", V1);
    writePrompt(secretsDir, "shared/org-token", SHARED);

    let now = new Date("2026-12-18T17:00:00Z");
    const adapter = new LocalAdapter({
      root: stateRoot,
      secretsDir,
      clock: () => now,
      actor: "tester",
    });
    const fold = loadFold(foldRoot);
    assert.equal(fold.ok, true);
    assert.deepEqual(fold.sharedSecrets, [{ name: "org-token", allowBots: ["alpha", "beta"] }]);

    const before = await adapter.secretStatus(fold);
    assert.equal(before.length, 3);
    assert.equal(
      before.every((row) => row.status === "missing-runtime" && row.sourceStatus === "present"),
      true,
    );
    assert.equal(
      before.find((row) => row.bot === "alpha" && row.name === "org-token")?.scope,
      "shared",
    );

    await adapter.apply(fold, adapter.plan(fold, await adapter.inspect()));
    const status = await adapter.secretStatus(fold);
    assert.equal(
      status.every((row) => row.status === "in-sync" && row.runtimeStatus === "present"),
      true,
    );
    assert.equal(JSON.stringify(status).includes(V1), false);
    assert.equal(JSON.stringify(status).includes(SHARED), false);
    assert.equal(
      status.find((row) => row.bot === "alpha" && row.name === "provider-key")?.scope,
      "bot",
    );
    const alphaSecret = path.join(stateRoot, "bots", "alpha", "secrets", "org-token");
    const betaSecret = path.join(stateRoot, "bots", "beta", "secrets", "org-token");
    assert.equal(readFileSync(alphaSecret, "utf8"), SHARED);
    assert.equal(readFileSync(betaSecret, "utf8"), SHARED);
    assert.equal(statSync(alphaSecret).mode & 0o777, 0o600);
    assert.equal(statSync(path.dirname(alphaSecret)).mode & 0o777, 0o700);

    now = new Date("2026-12-18T17:05:00Z");
    writePrompt(secretsDir, "bots/alpha/provider-key", V2);
    const rotating = await adapter.secretStatus(fold);
    const rotateRow = rotating.find(
      (row) => row.bot === "alpha" && row.name === "provider-key",
    );
    assert.equal(rotateRow?.status, "rotate");
    assert.equal(rotateRow?.sourceSha256, hashSecret(Buffer.from(V2)));
    assert.notEqual(rotateRow?.sourceSha256, rotateRow?.runtimeSha256);

    const rotationPlan = adapter.plan(fold, await adapter.inspect());
    assert.deepEqual(rotationPlan, [
      { kind: "write-secret", bot: "alpha", secret: "provider-key", mode: "update" },
      { kind: "no-op", bot: "beta" },
    ]);
    const rotationResult = await adapter.apply(fold, rotationPlan);
    assert.equal(rotationResult.applied, 1);
    assert.equal(JSON.stringify(rotationResult).includes(V2), false);
    assert.equal(rotationResult.backups.length, 1);
    const backupDir = path.join(stateRoot, rotationResult.backups[0]);
    assert.equal(existsSync(path.join(backupDir, "secrets")), false);
    assert.deepEqual(readdirSync(backupDir).sort(), ["agent-config.json", "files", "state.json"]);
    const rotatedSecret = path.join(
      stateRoot,
      "bots",
      "alpha",
      "secrets",
      "provider-key",
    );
    assert.equal(readFileSync(rotatedSecret, "utf8"), V2);
    assert.equal(statSync(rotatedSecret).mode & 0o777, 0o600);
    assert.equal(readFileSync(betaSecret, "utf8"), SHARED);
    assert.equal(
      (await adapter.secretStatus(fold)).find(
        (row) => row.bot === "alpha" && row.name === "provider-key",
      )?.status,
      "in-sync",
    );
    const serializedHistory = JSON.stringify(adapter.listHistory());
    assert.equal(serializedHistory.includes(V1), false);
    assert.equal(serializedHistory.includes(V2), false);
    assert.equal(serializedHistory.includes(SHARED), false);

    writePrompt(foldRoot, "bots/beta.yaml", localSpec("beta"));
    const updatedFold = loadFold(foldRoot);
    assert.equal(updatedFold.ok, true);
    const orphanRows = await adapter.secretStatus(updatedFold);
    const orphan = orphanRows.find((row) => row.bot === "beta" && row.name === "org-token");
    assert.equal(orphan?.scope, "orphan");
    assert.equal(orphan?.sourceStatus, "undeclared");
    assert.equal(orphan?.status, "orphan");
    assert.deepEqual(adapter.plan(updatedFold, await adapter.inspect()), [
      { kind: "no-op", bot: "alpha" },
      { kind: "remove-secret", bot: "beta", secret: "org-token" },
    ]);
    await adapter.apply(updatedFold, adapter.plan(updatedFold, await adapter.inspect()));
    assert.equal(existsSync(betaSecret), false);
  } finally {
    rmSync(foldRoot, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
    rmSync(secretsDir, { recursive: true, force: true });
  }
});
