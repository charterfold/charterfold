import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  hashPrompt,
  loadFold,
  planFold,
  PlanError,
  resolveAgentConfigForBot,
} from "../src/index.ts";
import type { RuntimeSnapshot } from "../src/index.ts";

const SOUL = "# Charter\n";
const JOB = "# Job\n";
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

function withFold(files: Record<string, string>, callback: (root: string) => void): void {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-plan-"));
  try {
    const allFiles = { "model-policy.yaml": MODEL_POLICY, ...files };
    for (const [relative, content] of Object.entries(allFiles)) {
      const target = path.join(root, relative);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    callback(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function baseSnapshot(): RuntimeSnapshot {
  return {
    adapter: "local",
    bots: [
      {
        name: "examplebot",
        adapter: "local",
        placement: "host:worker-1",
        modelPolicy: "shared",
        secrets: [],
        prompts: {
          charter: { sha256: hashPrompt(SOUL) },
          jobs: [
            {
              name: "daily-review",
              schedule: "0 10 * * *",
              prompt: { sha256: hashPrompt(JOB) },
            },
          ],
        },
      },
    ],
  };
}

test("plans create actions for a missing bot", () => {
  withFold(
    {
      "bots/examplebot.yaml": localSpec("examplebot", { secrets: ["provider-key"] }),
      "prompts/SOUL.md": SOUL,
      "prompts/daily-review.md": JOB,
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, true);
      const actions = planFold(fold, { adapter: "local", bots: [] });
      const agent = resolveAgentConfigForBot(fold, "examplebot");
      assert.deepEqual(actions, [
        {
          kind: "create-bot",
          bot: "examplebot",
          adapter: "local",
          placement: "host:worker-1",
          modelPolicy: "shared",
        },
        {
          kind: "update-agent-config",
          bot: "examplebot",
          profile: agent.profile,
          mode: "create",
          sha256: agent.sha256,
          model: agent.model,
          servers: agent.servers,
          disabled: agent.disabled,
        },
        { kind: "write-charter", bot: "examplebot", mode: "create", sha256: hashPrompt(SOUL) },
        {
          kind: "write-job-prompt",
          bot: "examplebot",
          job: "daily-review",
          mode: "create",
          sha256: hashPrompt(JOB),
        },
        { kind: "create-job", bot: "examplebot", job: "daily-review", schedule: "0 10 * * *" },
        { kind: "write-secret", bot: "examplebot", secret: "provider-key", mode: "create" },
      ]);
    },
  );
});

test("plans a no-op when desired and live state match", () => {
  withFold(
    {
      "bots/examplebot.yaml": localSpec("examplebot"),
      "prompts/SOUL.md": SOUL,
      "prompts/daily-review.md": JOB,
    },
    (root) => {
      const fold = loadFold(root);
      const snapshot = baseSnapshot();
      const agent = resolveAgentConfigForBot(fold, "examplebot");
      snapshot.bots[0].agentConfig = { profile: agent.profile, sha256: agent.sha256 };
      snapshot.bots[0].mcp = { servers: [], disabled: [] };
      assert.deepEqual(planFold(fold, snapshot), [{ kind: "no-op", bot: "examplebot" }]);
    },
  );
});

test("plans updates, removals, and missing secrets deterministically", () => {
  withFold(
    {
      "bots/examplebot.yaml": localSpec("examplebot", { secrets: ["provider-key"] }),
      "prompts/SOUL.md": SOUL,
      "prompts/daily-review.md": JOB,
    },
    (root) => {
      const fold = loadFold(root);
      const snapshot: RuntimeSnapshot = {
        adapter: "local",
        bots: [
          {
            name: "examplebot",
            adapter: "local",
            placement: "host:old",
            modelPolicy: { model: "provider/old-model" },
            secrets: [{ name: "stale-secret", sha256: "old-hash" }],
            prompts: {
              charter: { sha256: "old-charter" },
              jobs: [
                {
                  name: "daily-review",
                  schedule: "0 0 * * *",
                  prompt: { sha256: "old-job-prompt" },
                },
                { name: "old-job", schedule: "0 1 * * *", prompt: { sha256: null } },
              ],
            },
          },
        ],
      };
      const actions = planFold(fold, snapshot);
      const agent = resolveAgentConfigForBot(fold, "examplebot");
      assert.deepEqual(actions, [
        {
          kind: "update-bot",
          bot: "examplebot",
          changes: ["modelPolicy", "placement"],
        },
        {
          kind: "update-agent-config",
          bot: "examplebot",
          profile: agent.profile,
          mode: "update",
          sha256: agent.sha256,
          model: agent.model,
          servers: agent.servers,
          disabled: agent.disabled,
        },
        { kind: "write-charter", bot: "examplebot", mode: "update", sha256: hashPrompt(SOUL) },
        {
          kind: "write-job-prompt",
          bot: "examplebot",
          job: "daily-review",
          mode: "update",
          sha256: hashPrompt(JOB),
        },
        {
          kind: "update-job",
          bot: "examplebot",
          job: "daily-review",
          changes: ["schedule"],
          schedule: "0 10 * * *",
        },
        { kind: "remove-job", bot: "examplebot", job: "old-job" },
        { kind: "write-secret", bot: "examplebot", secret: "provider-key", mode: "create" },
        { kind: "remove-secret", bot: "examplebot", secret: "stale-secret" },
      ]);
      assert.deepEqual(planFold(fold, snapshot), actions);
    },
  );
});

test("ignores bots for other adapters and removes undeclared runtime bots", () => {
  const otherAdapterSpec = localSpec("orcabot").replace("adapter: local", "adapter: orca");
  withFold(
    {
      "bots/orcabot.yaml": otherAdapterSpec,
      "prompts/SOUL.md": SOUL,
      "prompts/daily-review.md": JOB,
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, true);
      assert.deepEqual(planFold(fold, { adapter: "local", bots: [] }), []);
    },
  );

  withFold(
    {
      "bots/examplebot.yaml": localSpec("examplebot"),
      "prompts/SOUL.md": SOUL,
      "prompts/daily-review.md": JOB,
    },
    (root) => {
      const fold = loadFold(root);
      const snapshot: RuntimeSnapshot = {
        adapter: "local",
        bots: [
          {
            name: "ghostbot",
            adapter: "local",
            modelPolicy: "shared",
            secrets: [],
            prompts: { charter: { sha256: null }, jobs: [] },
          },
        ],
      };
      const actions = planFold(fold, snapshot);
      assert.equal(actions[0].kind, "create-bot");
      assert.deepEqual(actions[actions.length - 1], { kind: "remove-bot", bot: "ghostbot" });
    },
  );
});

test("refuses to plan an invalid fold", () => {
  withFold({"bots/examplebot.yaml": localSpec("examplebot")}, (root) => {
    const fold = loadFold(root);
    assert.equal(fold.ok, false);
    assert.throws(() => planFold(fold, { adapter: "local", bots: [] }), PlanError);
  });
});
