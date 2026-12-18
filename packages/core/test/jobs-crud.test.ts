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
import {
  createJob,
  deleteJob,
  getJob,
  listJobs,
  loadFold,
  LocalAdapter,
  PlanError,
  previewJobMutation,
  updateJob,
} from "../src/index.ts";

const POLICY = `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/example-model
`;

function write(root: string, relative: string, content: string): void {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function alphaSpec(extra = ""): string {
  return `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: alpha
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
    - name: weekly-digest
      schedule: "0 8 * * 1"
      prompt: prompts/weekly-digest.md
    - name: legacy
      schedule: "30 4 * * *"
      prompt: prompts/daily-review.md
      enabled: false
${extra}`;
}

function betaSpec(): string {
  return `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: beta
runtime:
  adapter: local
  placement: host:worker-2
modelPolicy:
  model: provider/beta-model
prompts:
  charter: prompts/SOUL.md
  jobs:
    - name: other-job
      schedule: "0 6 * * *"
      prompt: prompts/other.md
`;
}

function setup() {
  const base = mkdtempSync(path.join(os.tmpdir(), "charterfold-jobs-crud-"));
  const foldRoot = path.join(base, "fold");
  const stateRoot = path.join(base, "state");
  const secretsDir = path.join(base, "secrets");
  write(foldRoot, "model-policy.yaml", POLICY);
  write(foldRoot, "bots/alpha.yaml", alphaSpec());
  write(foldRoot, "bots/beta.yaml", betaSpec());
  write(foldRoot, "prompts/SOUL.md", "# Charter\n");
  write(foldRoot, "prompts/daily-review.md", "# Daily\n");
  write(foldRoot, "prompts/weekly-digest.md", "# Weekly\n");
  write(foldRoot, "prompts/other.md", "# Other\n");
  write(secretsDir, "bots/alpha/provider-key", "jobs-crud-secret-canary");
  return {
    base,
    foldRoot,
    stateRoot,
    secretsDir,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

test("lists and reads jobs by stable (bot, job) key and rejects unknown or cross-bot targets", () => {
  const fixture = setup();
  try {
    const jobs = listJobs(fixture.foldRoot);
    assert.deepEqual(
      jobs.map((job) => `${job.bot}/${job.job}`),
      ["alpha/daily-review", "alpha/legacy", "alpha/weekly-digest", "beta/other-job"],
    );
    assert.equal(jobs[0].effectiveModel, "provider/example-model");
    assert.equal(jobs[0].modelSource, "shared");
    assert.equal(jobs[0].enabled, true);
    assert.equal(jobs[0].runsIn, "new");
    assert.equal(jobs[0].timezone, null);
    assert.match(String(jobs[0].promptSha256), /^[0-9a-f]{64}$/);
    assert.equal(jobs[1].enabled, false);
    assert.equal(jobs[3].effectiveModel, "provider/beta-model");
    assert.equal(jobs[3].modelSource, "bot-exception");

    assert.deepEqual(
      listJobs(fixture.foldRoot, { bot: "beta" }).map((job) => job.job),
      ["other-job"],
    );
    const daily = getJob(fixture.foldRoot, "alpha", "daily-review");
    assert.equal(daily.schedule, "0 10 * * *");
    assert.equal(daily.prompt, "prompts/daily-review.md");

    assert.throws(() => getJob(fixture.foldRoot, "ghost", "daily-review"), PlanError);
    assert.throws(() => getJob(fixture.foldRoot, "alpha", "ghost"), PlanError);
    assert.throws(
      () => previewJobMutation(fixture.foldRoot, { action: "delete", bot: "alpha", job: "other-job" }),
      /not found on bot "alpha"/,
    );
    assert.throws(
      () => updateJob(fixture.foldRoot, "alpha", "other-job", { enabled: false }, { stateRoot: fixture.stateRoot }),
      /not found on bot "alpha"/,
    );
    const betaSource = readFileSync(path.join(fixture.foldRoot, "bots", "beta.yaml"), "utf8");
    assert.equal(betaSource, betaSpec());
  } finally {
    fixture.cleanup();
  }
});

test("previews and applies independent job CRUD with backups, history, and per-job plan actions", async () => {
  const fixture = setup();
  try {
    const CANARY = "jobs-crud-secret-canary";
    const adapter = new LocalAdapter({
      root: fixture.stateRoot,
      secretsDir: fixture.secretsDir,
      actor: "tester",
    });
    const fold = loadFold(fixture.foldRoot);
    assert.equal(fold.ok, true);
    await adapter.apply(fold, adapter.plan(fold, await adapter.inspect()));
    assert.deepEqual(await adapter.verify(fold), []);
    const historyBefore = adapter.listHistory().length;
    const alphaFile = path.join(fixture.foldRoot, "bots", "alpha.yaml");
    const alphaBefore = readFileSync(alphaFile, "utf8");

    // Preview is read-only and reports the diff.
    const createPreview = previewJobMutation(fixture.foldRoot, {
      action: "create",
      bot: "alpha",
      job: "nightly-audit",
      schedule: "0 3 * * *",
      prompt: "prompts/nightly-audit.md",
      promptContent: "# Audit\n",
      timezone: "Etc/UTC",
      agent: "opencode",
      model: "provider/job-model",
      effort: "high",
      runsIn: "existing",
      precheck: { command: "npx", args: ["--version"], timeoutSeconds: 30 },
      enabled: false,
    });
    assert.equal(createPreview.changed, true);
    assert.equal(createPreview.before, null);
    assert.equal(createPreview.after?.job, "nightly-audit");
    assert.equal(createPreview.after?.effectiveModel, "provider/job-model");
    assert.equal(createPreview.after?.modelSource, "job-exception");
    assert.equal(createPreview.after?.enabled, false);
    assert.match(String(createPreview.patch), /nightly-audit/);
    assert.match(String(createPreview.promptPatch), /# Audit/);
    assert.equal(readFileSync(alphaFile, "utf8"), alphaBefore);
    assert.equal(existsSync(path.join(fixture.foldRoot, "prompts", "nightly-audit.md")), false);
    assert.equal(adapter.listHistory().length, historyBefore);
    assert.equal(JSON.stringify(createPreview).includes(CANARY), false);

    // Create writes the job and prompt file, backs up the old spec, and records history.
    const created = createJob(
      fixture.foldRoot,
      {
        bot: "alpha",
        job: "nightly-audit",
        schedule: "0 3 * * *",
        prompt: "prompts/nightly-audit.md",
        promptContent: "# Audit\n",
        timezone: "Etc/UTC",
        agent: "opencode",
        model: "provider/job-model",
        effort: "high",
        runsIn: "existing",
        precheck: { command: "npx", args: ["--version"], timeoutSeconds: 30 },
        enabled: false,
      },
      { stateRoot: fixture.stateRoot, actor: "tester", now: new Date("2026-12-18T19:00:00Z") },
    );
    assert.equal(created.changed, true);
    assert.deepEqual(created.changes, ["create"]);
    assert.equal(created.backups.length, 1);
    assert.match(created.backups[0], /^fold-backups\/.+bots\/alpha\.yaml$/);
    assert.equal(
      readFileSync(path.join(fixture.stateRoot, created.backups[0]), "utf8"),
      alphaBefore,
    );
    assert.equal(statSync(path.join(fixture.stateRoot, created.backups[0])).mode & 0o777, 0o600);
    assert.equal(
      readFileSync(path.join(fixture.foldRoot, "prompts", "nightly-audit.md"), "utf8"),
      "# Audit\n",
    );
    assert.equal(JSON.stringify(created).includes(CANARY), false);
    const alphaAfterCreate = readFileSync(alphaFile, "utf8");
    assert.match(alphaAfterCreate, /daily-review/);
    assert.match(alphaAfterCreate, /weekly-digest/);
    assert.match(alphaAfterCreate, /legacy/);
    const createdFold = loadFold(fixture.foldRoot);
    assert.equal(createdFold.ok, true);
    const createdJob = getJob(fixture.foldRoot, "alpha", "nightly-audit");
    assert.equal(createdJob.schedule, "0 3 * * *");
    assert.equal(createdJob.timezone, "Etc/UTC");
    assert.equal(createdJob.enabled, false);
    assert.deepEqual(createdJob.precheck, {
      command: "npx",
      args: ["--version"],
      timeoutSeconds: 30,
    });
    assert.equal(createdJob.effectiveModel, "provider/job-model");
    assert.equal(createdJob.modelSource, "job-exception");

    const historyAfterCreate = adapter.listHistory();
    assert.equal(historyAfterCreate.length, historyBefore + 1);
    const createEntry = historyAfterCreate[historyAfterCreate.length - 1];
    assert.equal(createEntry.action, "edit-job");
    assert.equal(createEntry.bot, "alpha");
    assert.equal(createEntry.job, "nightly-audit");
    assert.equal(createEntry.jobAction, "create");
    assert.deepEqual(createEntry.changes, ["create"]);
    assert.equal(createEntry.declared, "prompts/nightly-audit.md");
    assert.equal(JSON.stringify(historyAfterCreate).includes(CANARY), false);
    assert.equal(JSON.stringify(historyAfterCreate).includes("# Audit"), false);

    const createPlan = adapter.plan(createdFold, await adapter.inspect());
    const createKinds = createPlan.map((action) => action.kind);
    assert.equal(createKinds.includes("write-job-prompt"), true);
    assert.equal(createKinds.includes("create-job"), true);
    assert.equal(createKinds.includes("create-bot"), false);
    assert.equal(createKinds.includes("update-bot"), false);
    assert.equal(createKinds.includes("remove-bot"), false);
    await adapter.apply(createdFold, createPlan);
    assert.deepEqual(await adapter.verify(createdFold), []);

    // Updating all automation fields only updates that job and does not recreate the bot.
    const updatePreview = previewJobMutation(fixture.foldRoot, {
      action: "update",
      bot: "alpha",
      job: "nightly-audit",
      schedule: "0 4 * * *",
      timezone: "America/New_York",
      agent: "planner",
      model: null,
      effort: "low",
      runsIn: "new",
      precheck: { command: "/usr/local/bin/precheck", args: ["--quiet"], timeoutSeconds: 60 },
      enabled: true,
    });
    assert.equal(updatePreview.changed, true);
    assert.equal(updatePreview.after?.model, null);
    assert.equal(updatePreview.after?.effectiveModel, "provider/example-model");
    assert.equal(updatePreview.after?.modelSource, "shared");
    const updated = updateJob(
      fixture.foldRoot,
      "alpha",
      "nightly-audit",
      {
        schedule: "0 4 * * *",
        timezone: "America/New_York",
        agent: "planner",
        model: null,
        effort: "low",
        runsIn: "new",
        precheck: { command: "/usr/local/bin/precheck", args: ["--quiet"], timeoutSeconds: 60 },
        enabled: true,
      },
      { stateRoot: fixture.stateRoot, actor: "tester", now: new Date("2026-12-18T19:05:00Z") },
    );
    assert.equal(updated.changed, true);
    assert.deepEqual(updated.changes, [
      "agent",
      "effort",
      "enabled",
      "model",
      "precheck",
      "runsIn",
      "schedule",
      "timezone",
    ]);
    assert.equal(updated.backups.length, 1);
    assert.equal(JSON.stringify(updated).includes(CANARY), false);
    const updatedFold = loadFold(fixture.foldRoot);
    assert.equal(updatedFold.ok, true);
    const updatePlan = adapter.plan(updatedFold, await adapter.inspect());
    assert.deepEqual(
      updatePlan.filter((action) => action.kind !== "no-op").map((action) => action.kind),
      ["update-job"],
    );
    await adapter.apply(updatedFold, updatePlan);
    assert.deepEqual(await adapter.verify(updatedFold), []);
    const live = await adapter.inspect();
    const liveJob = live.bots
      .find((bot) => bot.name === "alpha")
      ?.prompts.jobs.find((job) => job.name === "nightly-audit");
    assert.equal(liveJob?.enabled, true);
    assert.equal(liveJob?.timezone, "America/New_York");
    assert.equal(liveJob?.model, undefined);

    // Disable/enable updates only enabled and keeps the stable key.
    const disabled = updateJob(
      fixture.foldRoot,
      "alpha",
      "nightly-audit",
      { enabled: false },
      { stateRoot: fixture.stateRoot, actor: "tester", now: new Date("2026-12-18T19:10:00Z") },
    );
    assert.equal(disabled.changed, true);
    assert.deepEqual(disabled.changes, ["enabled"]);
    assert.equal(getJob(fixture.foldRoot, "alpha", "nightly-audit").enabled, false);
    const reEnabled = updateJob(
      fixture.foldRoot,
      "alpha",
      "nightly-audit",
      { enabled: null },
      { stateRoot: fixture.stateRoot, actor: "tester", now: new Date("2026-12-18T19:15:00Z") },
    );
    assert.equal(reEnabled.changed, true);
    assert.deepEqual(reEnabled.changes, ["enabled"]);
    assert.equal(getJob(fixture.foldRoot, "alpha", "nightly-audit").enabled, true);

    // Updating prompt content only changes that job's prompt and records hashes, not contents.
    const weeklyPrompt = path.join(fixture.foldRoot, "prompts", "weekly-digest.md");
    const dailyPrompt = path.join(fixture.foldRoot, "prompts", "daily-review.md");
    const beforeDaily = readFileSync(dailyPrompt, "utf8");
    const promptPreview = previewJobMutation(fixture.foldRoot, {
      action: "update",
      bot: "alpha",
      job: "weekly-digest",
      promptContent: "# Weekly v2\n",
    });
    assert.equal(promptPreview.changed, true);
    assert.deepEqual(promptPreview.changes, ["promptContent"]);
    assert.equal(promptPreview.patch, null);
    assert.match(String(promptPreview.promptPatch), /# Weekly v2/);
    assert.equal(readFileSync(weeklyPrompt, "utf8"), "# Weekly\n");
    const promptUpdated = updateJob(
      fixture.foldRoot,
      "alpha",
      "weekly-digest",
      { promptContent: "# Weekly v2\n" },
      { stateRoot: fixture.stateRoot, actor: "tester", now: new Date("2026-12-18T19:20:00Z") },
    );
    assert.equal(promptUpdated.changed, true);
    assert.equal(promptUpdated.patch, null);
    assert.equal(promptUpdated.backups.length, 1);
    assert.match(promptUpdated.backups[0], /alpha\/prompts\/weekly-digest\.md$/);
    assert.equal(readFileSync(weeklyPrompt, "utf8"), "# Weekly v2\n");
    assert.equal(readFileSync(dailyPrompt, "utf8"), beforeDaily);
    const lastHistory = adapter.listHistory().at(-1);
    assert.equal(lastHistory?.action, "edit-job");
    assert.equal(lastHistory?.job, "weekly-digest");
    assert.equal(lastHistory?.jobAction, "update");
    assert.deepEqual(lastHistory?.changes, ["promptContent"]);
    assert.match(String(lastHistory?.promptOldSha256), /^[0-9a-f]{64}$/);
    assert.match(String(lastHistory?.promptNewSha256), /^[0-9a-f]{64}$/);
    assert.equal(JSON.stringify(lastHistory).includes("# Weekly v2"), false);
    const promptFold = loadFold(fixture.foldRoot);
    assert.equal(promptFold.ok, true);
    const promptPlan = adapter.plan(promptFold, await adapter.inspect());
    const promptActions = promptPlan.filter((action) => action.kind !== "no-op");
    assert.deepEqual(
      promptActions.map((action) => [action.kind, action.bot, "job" in action ? action.job : null]),
      [["write-job-prompt", "alpha", "weekly-digest"]],
    );
    await adapter.apply(promptFold, promptPlan);
    assert.deepEqual(await adapter.verify(promptFold), []);

    // Delete removes only that job from desired state; its prompt file remains.
    const deletePreview = previewJobMutation(fixture.foldRoot, {
      action: "delete",
      bot: "alpha",
      job: "nightly-audit",
    });
    assert.equal(deletePreview.changed, true);
    assert.equal(deletePreview.after, null);
    assert.match(String(deletePreview.patch), /nightly-audit/);
    const deleted = deleteJob(
      fixture.foldRoot,
      "alpha",
      "nightly-audit",
      { stateRoot: fixture.stateRoot, actor: "tester", now: new Date("2026-12-18T19:25:00Z") },
    );
    assert.equal(deleted.changed, true);
    assert.deepEqual(deleted.changes, ["delete"]);
    assert.equal(existsSync(path.join(fixture.foldRoot, "prompts", "nightly-audit.md")), true);
    const deleteFold = loadFold(fixture.foldRoot);
    assert.equal(deleteFold.ok, true);
    assert.throws(() => getJob(fixture.foldRoot, "alpha", "nightly-audit"), PlanError);
    const deletePlan = adapter.plan(deleteFold, await adapter.inspect());
    assert.deepEqual(
      deletePlan.filter((action) => action.kind !== "no-op").map((action) => action.kind),
      ["remove-job"],
    );
    await adapter.apply(deleteFold, deletePlan);
    assert.deepEqual(await adapter.verify(deleteFold), []);

    // Removing a bot covers its jobs through remove-bot (no orphaned job actions).
    rmSync(path.join(fixture.foldRoot, "bots", "beta.yaml"));
    const botRemovedFold = loadFold(fixture.foldRoot);
    assert.equal(botRemovedFold.ok, true);
    const removeBotPlan = adapter.plan(botRemovedFold, await adapter.inspect());
    assert.deepEqual(removeBotPlan, [
      { kind: "no-op", bot: "alpha" },
      { kind: "remove-bot", bot: "beta" },
    ]);
    await adapter.apply(botRemovedFold, removeBotPlan);
    const liveAfterBotRemove = await adapter.inspect();
    assert.equal(liveAfterBotRemove.bots.some((bot) => bot.name === "beta"), false);
    assert.equal(JSON.stringify(adapter.listHistory()).includes(CANARY), false);
  } finally {
    fixture.cleanup();
  }
});

test("rejects duplicate, invalid, and escaping job mutations without writing", () => {
  const fixture = setup();
  try {
    const alphaFile = path.join(fixture.foldRoot, "bots", "alpha.yaml");
    const before = readFileSync(alphaFile, "utf8");
    const options = { stateRoot: fixture.stateRoot, actor: "tester" };

    assert.throws(
      () =>
        createJob(
          fixture.foldRoot,
          {
            bot: "alpha",
            job: "daily-review",
            schedule: "0 1 * * *",
            prompt: "prompts/daily-review.md",
          },
          options,
        ),
      /already exists/,
    );
    assert.throws(
      () =>
        createJob(
          fixture.foldRoot,
          {
            bot: "alpha",
            job: "bad-schedule",
            schedule: "not cron",
            prompt: "prompts/daily-review.md",
          },
          options,
        ),
      PlanError,
    );
    assert.throws(
      () =>
        createJob(
          fixture.foldRoot,
          {
            bot: "alpha",
            job: "bad-zone",
            schedule: "0 1 * * *",
            prompt: "prompts/daily-review.md",
            timezone: "Not/AZone",
          },
          options,
        ),
      PlanError,
    );
    assert.throws(
      () =>
        createJob(
          fixture.foldRoot,
          {
            bot: "alpha",
            job: "bad-precheck",
            schedule: "0 1 * * *",
            prompt: "prompts/daily-review.md",
            precheck: { command: "sh", args: ["-c", "echo nope"] },
          },
          options,
        ),
      PlanError,
    );
    assert.throws(
      () =>
        createJob(
          fixture.foldRoot,
          {
            bot: "alpha",
            job: "absolute",
            schedule: "0 1 * * *",
            prompt: "/etc/hosts",
          },
          options,
        ),
      PlanError,
    );
    assert.throws(
      () =>
        createJob(
          fixture.foldRoot,
          {
            bot: "alpha",
            job: "escape",
            schedule: "0 1 * * *",
            prompt: "../outside.md",
          },
          options,
        ),
      PlanError,
    );
    assert.throws(
      () =>
        createJob(
          fixture.foldRoot,
          {
            bot: "alpha",
            job: "missing-prompt",
            schedule: "0 1 * * *",
            prompt: "prompts/missing.md",
          },
          options,
        ),
      PlanError,
    );
    assert.throws(
      () =>
        updateJob(
          fixture.foldRoot,
          "alpha",
          "daily-review",
          { prompt: "../escape.md" },
          options,
        ),
      PlanError,
    );
    assert.throws(
      () =>
        updateJob(
          fixture.foldRoot,
          "alpha",
          "daily-review",
          { schedule: "bad cron" },
          options,
        ),
      PlanError,
    );
    assert.throws(
      () =>
        updateJob(
          fixture.foldRoot,
          "alpha",
          "daily-review",
          { precheck: { command: "bash", args: ["-c", "true"] } },
          options,
        ),
      PlanError,
    );
    assert.equal(readFileSync(alphaFile, "utf8"), before);

    const noop = updateJob(
      fixture.foldRoot,
      "alpha",
      "daily-review",
      { schedule: "0 10 * * *", enabled: true },
      options,
    );
    assert.equal(noop.changed, false);
    assert.equal(noop.patch, null);
    assert.deepEqual(noop.backups, []);
    assert.equal(readFileSync(alphaFile, "utf8"), before);
    assert.equal(new LocalAdapter({ root: fixture.stateRoot }).listHistory().length, 0);
  } finally {
    fixture.cleanup();
  }
});
