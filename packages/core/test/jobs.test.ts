import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  loadFold,
  LocalAdapter,
  resolveJobModelPolicies,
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

function withFold(files: Record<string, string>, callback: (root: string) => void): void {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-jobs-"));
  try {
    write(root, "model-policy.yaml", POLICY);
    write(root, "prompts/SOUL.md", "# Charter\n");
    for (const [relative, content] of Object.entries(files)) write(root, relative, content);
    callback(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function spec(name: string, jobs: string): string {
  return `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: ${name}
runtime:
  adapter: local
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
${jobs}`;
}

test("parses full scheduled job automation fields and resolves effective job policy", () => {
  withFold(
    {
      "prompts/daily-review.md": "# Job\n",
      "bots/examplebot.yaml": spec(
        "examplebot",
        `  jobs:
    - name: overridden
      schedule: "0 10 * * *"
      prompt: prompts/daily-review.md
      timezone: America/New_York
      agent: opencode
      model: provider/job-model
      effort: high
      runsIn: existing
      precheck:
        command: /usr/local/bin/precheck
        args: ["--quiet"]
        timeoutSeconds: 30
      enabled: false
    - name: inherited
      schedule: "0 11 * * *"
      prompt: prompts/daily-review.md
`,
      ),
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, true);
      assert.deepEqual(fold.findings, []);
      const [overridden, inherited] = fold.bots[0].spec.prompts.jobs;
      assert.deepEqual(overridden, {
        name: "overridden",
        schedule: "0 10 * * *",
        prompt: "prompts/daily-review.md",
        timezone: "America/New_York",
        agent: "opencode",
        model: "provider/job-model",
        effort: "high",
        runsIn: "existing",
        precheck: { command: "/usr/local/bin/precheck", args: ["--quiet"], timeoutSeconds: 30 },
        enabled: false,
      });
      assert.deepEqual(inherited, {
        name: "inherited",
        schedule: "0 11 * * *",
        prompt: "prompts/daily-review.md",
      });
      const policies = resolveJobModelPolicies(fold);
      assert.deepEqual(policies, [
        {
          bot: "examplebot",
          job: "inherited",
          model: "provider/example-model",
          source: "shared",
          effort: null,
          effortSource: null,
        },
        {
          bot: "examplebot",
          job: "overridden",
          model: "provider/job-model",
          source: "job-exception",
          effort: "high",
          effortSource: "job-exception",
        },
      ]);
    },
  );
});

test("rejects invalid job automation fields and precheck shapes", () => {
  withFold(
    {
      "prompts/daily-review.md": "# Job\n",
      "bots/examplebot.yaml": spec(
        "examplebot",
        `  jobs:
    - name: bad
      schedule: "0 10 * * *"
      prompt: prompts/daily-review.md
      timezone: Not/AZone
      agent: Bad Agent
      model: bad model
      effort: Bad_Effort
      runsIn: sometimes
      enabled: "yes"
      precheck:
        command: sh
        args: [123]
        timeoutSeconds: 0
`,
      ),
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, false);
      const codes = new Set(fold.findings.map((finding) => finding.code));
      for (const code of [
        "job.timezone",
        "job.agent",
        "job.model",
        "job.effort",
        "job.runs-in",
        "job.enabled",
        "job.precheck.command",
        "job.precheck.args",
        "job.precheck.timeout-seconds",
      ]) {
        assert.equal(codes.has(code), true, code);
      }
    },
  );
});

test("plans and applies job automation updates/removal independently of bot actions", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-jobs-flow-"));
  const foldRoot = path.join(root, "fold");
  const stateRoot = path.join(root, "state");
  try {
    write(foldRoot, "model-policy.yaml", POLICY);
    write(foldRoot, "prompts/SOUL.md", "# Charter\n");
    write(foldRoot, "prompts/daily-review.md", "# Job\n");
    const initial = spec(
      "examplebot",
      `  jobs:
    - name: daily-review
      schedule: "0 10 * * *"
      prompt: prompts/daily-review.md
`,
    );
    write(foldRoot, "bots/examplebot.yaml", initial);
    const adapter = new LocalAdapter({ root: stateRoot });
    const fold = loadFold(foldRoot);
    assert.equal(fold.ok, true);
    await adapter.apply(fold, adapter.plan(fold, await adapter.inspect()));

    write(
      foldRoot,
      "bots/examplebot.yaml",
      spec(
        "examplebot",
        `  jobs:
    - name: daily-review
      schedule: "0 11 * * *"
      prompt: prompts/daily-review.md
      timezone: Etc/UTC
      agent: opencode
      model: provider/job-model
      effort: low
      runsIn: existing
      precheck:
        command: npx
        args: ["--version"]
      enabled: false
`,
      ),
    );
    const updated = loadFold(foldRoot);
    assert.equal(updated.ok, true);
    const updatePlan = adapter.plan(updated, await adapter.inspect());
    assert.equal(updatePlan.length, 1);
    assert.equal(updatePlan[0].kind, "update-job");
    if (updatePlan[0].kind === "update-job") {
      assert.deepEqual(updatePlan[0].changes, [
        "agent",
        "effort",
        "enabled",
        "model",
        "precheck",
        "runsIn",
        "schedule",
        "timezone",
      ]);
    }
    assert.equal(JSON.stringify(updatePlan).includes("create-bot"), false);
    assert.equal(JSON.stringify(updatePlan).includes("update-bot"), false);
    const updateResult = await adapter.apply(updated, updatePlan);
    assert.equal(updateResult.applied, 1);
    assert.deepEqual(adapter.plan(updated, await adapter.inspect()), [
      { kind: "no-op", bot: "examplebot" },
    ]);
    const live = await adapter.inspect();
    const liveJob = live.bots[0].prompts.jobs[0];
    assert.equal(liveJob.timezone, "Etc/UTC");
    assert.equal(liveJob.model, "provider/job-model");
    assert.equal(liveJob.enabled, false);
    assert.deepEqual(liveJob.precheck, { command: "npx", args: ["--version"] });

    write(foldRoot, "bots/examplebot.yaml", spec("examplebot", ""));
    const removed = loadFold(foldRoot);
    assert.equal(removed.ok, true);
    const removePlan = adapter.plan(removed, await adapter.inspect());
    assert.deepEqual(removePlan, [{ kind: "remove-job", bot: "examplebot", job: "daily-review" }]);
    const removeResult = await adapter.apply(removed, removePlan);
    assert.equal(removeResult.applied, 1);
    assert.deepEqual(adapter.plan(removed, await adapter.inspect()), [
      { kind: "no-op", bot: "examplebot" },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
