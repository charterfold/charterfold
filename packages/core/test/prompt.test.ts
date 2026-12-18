import assert from "node:assert/strict";
import {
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
import { diffPrompts, loadFold, LocalAdapter, PlanError } from "../src/index.ts";

const SOUL = "# Charter\n";
const JOB = "# Job\n";
const SECRET_VALUE = "top-secret-prompt-test-value";

const SPEC = `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
runtime:
  adapter: local
  placement: host:worker-1
  secrets:
    - provider-key
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
  jobs:
    - name: daily-review
      schedule: "0 10 * * *"
      prompt: prompts/daily-review.md
`;

const POLICY = `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/example-model
`;

function writeFile(root: string, relative: string, content: string): void {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

test("diffs prompts, records history without secrets, and restores backups", async () => {
  const foldRoot = mkdtempSync(path.join(os.tmpdir(), "charterfold-prompt-fold-"));
  const stateRoot = mkdtempSync(path.join(os.tmpdir(), "charterfold-prompt-state-"));
  const secretsDir = mkdtempSync(path.join(os.tmpdir(), "charterfold-prompt-secrets-"));
  try {
    writeFile(foldRoot, "model-policy.yaml", POLICY);
    writeFile(foldRoot, "bots/examplebot.yaml", SPEC);
    writeFile(foldRoot, "prompts/SOUL.md", SOUL);
    writeFile(foldRoot, "prompts/daily-review.md", JOB);
    writeFile(secretsDir, "bots/examplebot/provider-key", SECRET_VALUE);

    let now = new Date("2026-12-18T16:00:00Z");
    const adapter = new LocalAdapter({
      root: stateRoot,
      secretsDir,
      clock: () => now,
      actor: "tester",
    });

    const fold = loadFold(foldRoot);
    assert.equal(fold.ok, true);

    const beforeApply = await diffPrompts(fold, adapter);
    assert.deepEqual(
      beforeApply.map((diff) => [diff.target, diff.status]),
      [
        ["charter", "missing-live"],
        ["job", "missing-live"],
      ],
    );
    assert.equal(beforeApply[0].patch?.includes("+# Charter"), true);

    const actions = adapter.plan(fold, await adapter.inspect());
    await adapter.apply(fold, actions);
    assert.equal(await adapter.readPrompt("examplebot", "prompts/SOUL.md"), SOUL);
    assert.equal(await adapter.readPrompt("unknownbot", "prompts/SOUL.md"), null);
    assert.equal(await adapter.readPrompt("examplebot", "prompts/missing.md"), null);

    const afterApply = await diffPrompts(fold, adapter);
    assert.equal(
      afterApply.every((diff) => diff.status === "same" && diff.patch === null),
      true,
    );

    const historyAfterCreate = adapter.listHistory();
    assert.equal(historyAfterCreate.length, 1);
    assert.equal(historyAfterCreate[0].timestamp, "2026-12-18T16:00:00.000Z");
    assert.equal(historyAfterCreate[0].actor, "tester");
    assert.equal(historyAfterCreate[0].action, "apply");
    assert.deepEqual(historyAfterCreate[0].changedBots, ["examplebot"]);
    assert.equal(
      historyAfterCreate[0].actions.some((action) => action.kind === "write-secret"),
      true,
    );
    assert.equal(JSON.stringify(historyAfterCreate).includes(SECRET_VALUE), false);
    assert.equal(statSync(path.join(stateRoot, "history.jsonl")).mode & 0o777, 0o600);

    const changedSoul = "# Charter v2\n";
    writeFile(foldRoot, "prompts/SOUL.md", changedSoul);
    const updatedFold = loadFold(foldRoot);
    const changedDiffs = await diffPrompts(updatedFold, adapter);
    const charterDiff = changedDiffs.find((diff) => diff.target === "charter");
    const jobDiff = changedDiffs.find((diff) => diff.target === "job");
    assert.equal(charterDiff?.status, "changed");
    assert.equal(charterDiff?.patch?.includes("-# Charter"), true);
    assert.equal(charterDiff?.patch?.includes("+# Charter v2"), true);
    assert.equal(jobDiff?.status, "same");
    await assert.rejects(
      () => diffPrompts(updatedFold, adapter, { bot: "nobody" }),
      PlanError,
    );

    now = new Date("2026-12-18T16:05:00Z");
    const updateActions = adapter.plan(updatedFold, await adapter.inspect());
    const updated = await adapter.apply(updatedFold, updateActions);
    assert.equal(updated.backups.length, 1);
    assert.equal(updated.applied, 1);
    assert.equal(await adapter.readPrompt("examplebot", "prompts/SOUL.md"), changedSoul);
    const backupPath = path.join(stateRoot, updated.backups[0]);
    assert.equal(
      readFileSync(path.join(backupPath, "files", "prompts", "SOUL.md"), "utf8"),
      SOUL,
    );

    const historyAfterUpdate = adapter.listHistory();
    assert.equal(historyAfterUpdate.length, 2);
    assert.equal(historyAfterUpdate[1].timestamp, "2026-12-18T16:05:00.000Z");
    assert.equal(historyAfterUpdate[1].actions.some((action) => action.kind === "write-charter"), true);

    now = new Date("2026-12-18T16:10:00Z");
    const restored = await adapter.restoreBackup("examplebot");
    assert.equal(restored.bot, "examplebot");
    assert.equal(restored.actor, "tester");
    assert.equal(restored.timestamp, "2026-12-18T16:10:00.000Z");
    assert.equal(restored.backup, updated.backups[0]);
    assert.equal(await adapter.readPrompt("examplebot", "prompts/SOUL.md"), SOUL);

    const restoredDiffs = await diffPrompts(updatedFold, adapter);
    assert.equal(restoredDiffs.find((diff) => diff.target === "charter")?.status, "changed");
    const historyAfterRestore = adapter.listHistory();
    assert.equal(historyAfterRestore.length, 3);
    assert.equal(historyAfterRestore[2].action, "restore");
    assert.equal(historyAfterRestore[2].bot, "examplebot");
    assert.equal(historyAfterRestore[2].backup, restored.backup);
    assert.equal(JSON.stringify(historyAfterRestore).includes(SECRET_VALUE), false);

    await assert.rejects(
      () => adapter.restoreBackup("examplebot", "../escape"),
      PlanError,
    );
    await assert.rejects(() => adapter.restoreBackup("unknownbot"), PlanError);
    await assert.rejects(
      () => adapter.restoreBackup("examplebot", "backups/examplebot/does-not-exist"),
      PlanError,
    );
  } finally {
    rmSync(foldRoot, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
    rmSync(secretsDir, { recursive: true, force: true });
  }
});
