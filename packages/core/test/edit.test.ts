import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  editPrompt,
  editSharedModel,
  loadFold,
  LocalAdapter,
  PlanError,
  previewPromptEdit,
  readPromptContent,
} from "../src/index.ts";

const POLICY = `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/old-model
`;
const SPEC = `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
runtime:
  adapter: local
  placement: host:worker-1
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
  jobs:
    - name: daily-review
      schedule: "0 10 * * *"
      prompt: prompts/daily-review.md
`;
const SOUL = "# Charter\n";
const JOB = "# Job\n";

function writeFile(root: string, relative: string, content: string): void {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

test("edits shared model policy atomically with backups and history", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-edit-"));
  const foldRoot = path.join(root, "fold");
  const stateRoot = path.join(root, "state");
  try {
    writeFile(foldRoot, "model-policy.yaml", POLICY);
    writeFile(foldRoot, "bots/examplebot.yaml", SPEC);
    writeFile(foldRoot, "prompts/SOUL.md", SOUL);
    writeFile(foldRoot, "prompts/daily-review.md", JOB);

    const when = new Date("2026-12-18T18:00:00Z");
    const result = editSharedModel(foldRoot, "provider/new-model", {
      stateRoot,
      actor: "tester",
      now: when,
    });
    assert.equal(result.changed, true);
    assert.equal(result.model, "provider/new-model");
    assert.match(result.backup ?? "", /^fold-backups\/.+\/model-policy\.yaml$/);
    assert.equal(readFileSync(path.join(stateRoot, result.backup ?? ""), "utf8"), POLICY);
    assert.equal(existsSync(path.join(foldRoot, "fold-backups")), false);
    const fold = loadFold(foldRoot);
    assert.equal(fold.ok, true);
    assert.deepEqual(fold.sharedModelPolicy, { model: "provider/new-model" });

    const history = new LocalAdapter({ root: stateRoot }).listHistory();
    assert.equal(history.length, 1);
    assert.equal(history[0].action, "edit-model");
    assert.equal(history[0].actor, "tester");
    assert.equal(history[0].model, "provider/new-model");
    assert.deepEqual(history[0].backups, [result.backup]);

    const unchanged = editSharedModel(foldRoot, "provider/new-model", {
      stateRoot,
      actor: "tester",
      now: new Date("2026-12-18T18:05:00Z"),
    });
    assert.equal(unchanged.changed, false);
    assert.equal(new LocalAdapter({ root: stateRoot }).listHistory().length, 1);
    assert.throws(
      () => editSharedModel(foldRoot, "bad model", { stateRoot }),
      PlanError,
    );

    const withEffort = editSharedModel(foldRoot, "provider/new-model", {
      stateRoot,
      actor: "tester",
      effort: "high",
      now: new Date("2026-12-18T18:10:00Z"),
    });
    assert.equal(withEffort.changed, true);
    assert.equal(withEffort.effort, "high");
    assert.deepEqual(loadFold(foldRoot).sharedModelPolicy, {
      model: "provider/new-model",
      effort: "high",
    });
    const modelOnly = editSharedModel(foldRoot, "provider/other-model", {
      stateRoot,
      actor: "tester",
      now: new Date("2026-12-18T18:15:00Z"),
    });
    assert.equal(modelOnly.effort, "high");
    assert.deepEqual(loadFold(foldRoot).sharedModelPolicy, {
      model: "provider/other-model",
      effort: "high",
    });
    const cleared = editSharedModel(foldRoot, "provider/other-model", {
      stateRoot,
      actor: "tester",
      effort: null,
      now: new Date("2026-12-18T18:20:00Z"),
    });
    assert.equal(cleared.effort, undefined);
    assert.deepEqual(loadFold(foldRoot).sharedModelPolicy, { model: "provider/other-model" });
    assert.throws(
      () => editSharedModel(foldRoot, "provider/other-model", { stateRoot, effort: "Bad Effort" }),
      PlanError,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("creates a model policy file when missing to fix shared policy validation", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-edit-model-"));
  const foldRoot = path.join(root, "fold");
  const stateRoot = path.join(root, "state");
  try {
    writeFile(foldRoot, "bots/examplebot.yaml", SPEC);
    writeFile(foldRoot, "prompts/SOUL.md", SOUL);
    writeFile(foldRoot, "prompts/daily-review.md", JOB);
    assert.equal(loadFold(foldRoot).ok, false);
    const result = editSharedModel(foldRoot, "provider/created-model", {
      stateRoot,
      actor: "tester",
    });
    assert.equal(result.changed, true);
    assert.equal(result.backup, undefined);
    const fold = loadFold(foldRoot);
    assert.equal(fold.ok, true);
    assert.equal(fold.sharedModelPolicy?.model, "provider/created-model");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reads, previews, and edits prompts with backups and history", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-edit-prompt-"));
  const foldRoot = path.join(root, "fold");
  const stateRoot = path.join(root, "state");
  try {
    writeFile(foldRoot, "model-policy.yaml", POLICY);
    writeFile(foldRoot, "bots/examplebot.yaml", SPEC);
    writeFile(foldRoot, "prompts/SOUL.md", SOUL);
    writeFile(foldRoot, "prompts/daily-review.md", JOB);

    const current = readPromptContent(foldRoot, { bot: "examplebot", target: "charter" });
    assert.equal(current.content, SOUL);
    assert.equal(current.declared, "prompts/SOUL.md");
    const job = readPromptContent(foldRoot, {
      bot: "examplebot",
      target: "job",
      job: "daily-review",
    });
    assert.equal(job.content, JOB);
    assert.equal(job.job, "daily-review");
    assert.throws(
      () => readPromptContent(foldRoot, { bot: "nobody", target: "charter" }),
      PlanError,
    );
    assert.throws(
      () => readPromptContent(foldRoot, { bot: "examplebot", target: "job", job: "nope" }),
      PlanError,
    );

    const newSoul = "# Charter v2\n";
    const preview = previewPromptEdit(foldRoot, { bot: "examplebot", target: "charter" }, newSoul);
    assert.equal(preview.changed, true);
    assert.equal(preview.patch?.includes("-# Charter"), true);
    assert.equal(preview.patch?.includes("+# Charter v2"), true);
    assert.notEqual(preview.oldSha256, preview.newSha256);
    const samePreview = previewPromptEdit(
      foldRoot,
      { bot: "examplebot", target: "charter" },
      SOUL,
    );
    assert.equal(samePreview.changed, false);
    assert.equal(samePreview.patch, null);

    const when = new Date("2026-12-18T18:10:00Z");
    const saved = editPrompt(
      foldRoot,
      { bot: "examplebot", target: "charter" },
      newSoul,
      { stateRoot, actor: "tester", now: when },
    );
    assert.equal(saved.changed, true);
    assert.match(saved.backup ?? "", /^fold-backups\/.+\/examplebot\/prompts\/SOUL\.md$/);
    assert.equal(readFileSync(path.join(stateRoot, saved.backup ?? ""), "utf8"), SOUL);
    assert.equal(readFileSync(path.join(foldRoot, "prompts", "SOUL.md"), "utf8"), newSoul);
    assert.equal(loadFold(foldRoot).ok, true);

    const history = new LocalAdapter({ root: stateRoot }).listHistory();
    assert.equal(history.length, 1);
    assert.equal(history[0].action, "edit-prompt");
    assert.equal(history[0].bot, "examplebot");
    assert.equal(history[0].target, "charter");
    assert.equal(history[0].declared, "prompts/SOUL.md");
    assert.equal(history[0].oldSha256, preview.oldSha256);
    assert.equal(history[0].newSha256, preview.newSha256);
    assert.deepEqual(history[0].backups, [saved.backup]);
    assert.equal(JSON.stringify(history).includes(newSoul), false);

    const jobSaved = editPrompt(
      foldRoot,
      { bot: "examplebot", target: "job", job: "daily-review" },
      "# Job v2\n",
      { stateRoot, actor: "tester", now: new Date("2026-12-18T18:11:00Z") },
    );
    assert.equal(jobSaved.changed, true);
    assert.equal(jobSaved.job, "daily-review");
    assert.equal(
      readFileSync(path.join(foldRoot, "prompts", "daily-review.md"), "utf8"),
      "# Job v2\n",
    );

    writeFile(foldRoot, "bots/examplebot.yaml", "apiVersion: [broken\n");
    assert.throws(
      () =>
        previewPromptEdit(
          foldRoot,
          { bot: "examplebot", target: "charter" },
          "# Invalid fold edit\n",
        ),
      PlanError,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
