import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadFold, resolveJobModelPolicies, resolveModelPolicies } from "../src/index.ts";

const SHARED_POLICY = `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/example-model
`;

function botSpec(name: string, policyLine: string): string {
  return `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: ${name}
runtime:
  adapter: local
${policyLine}prompts:
  charter: prompts/SOUL.md
`;
}

function withFold(files: Record<string, string>, callback: (root: string) => void): void {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-policy-"));
  try {
    for (const [relative, content] of Object.entries(files)) {
      const target = path.join(root, relative);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    callback(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("resolves shared and per-bot exception policies with source", () => {
  withFold(
    {
      "model-policy.yaml": SHARED_POLICY,
      "prompts/SOUL.md": "# Charter\n",
      "bots/sharedbot.yaml": botSpec("sharedbot", "modelPolicy: shared\n"),
      "bots/exceptionbot.yaml": botSpec(
        "exceptionbot",
        "modelPolicy:\n  model: provider/exception-model\n",
      ),
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, true);
      assert.deepEqual(fold.sharedModelPolicy, { model: "provider/example-model" });
      const policies = resolveModelPolicies(fold);
      assert.deepEqual(policies, [
        {
          bot: "exceptionbot",
          model: "provider/exception-model",
          effort: null,
          source: "bot-exception",
          declared: { model: "provider/exception-model" },
        },
        {
          bot: "sharedbot",
          model: "provider/example-model",
          effort: null,
          source: "shared",
          declared: "shared",
        },
      ]);
    },
  );
});

test("reports a missing shared policy when a bot uses shared", () => {
  withFold(
    {
      "prompts/SOUL.md": "# Charter\n",
      "bots/examplebot.yaml": botSpec("examplebot", "modelPolicy: shared\n"),
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, false);
      assert.equal(
        fold.findings.some((finding) => finding.code === "fold.shared-model-missing"),
        true,
      );
      assert.deepEqual(resolveModelPolicies(fold), [
        { bot: "examplebot", model: null, effort: null, source: "unresolved", declared: "shared" },
      ]);
    },
  );
});

test("allows explicit exception policy without a shared policy file", () => {
  withFold(
    {
      "prompts/SOUL.md": "# Charter\n",
      "bots/examplebot.yaml": botSpec(
        "examplebot",
        "modelPolicy:\n  model: provider/exception-model\n",
      ),
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, true);
      assert.equal(fold.sharedModelPolicy, undefined);
      assert.equal(resolveModelPolicies(fold)[0].source, "bot-exception");
    },
  );
});

test("parses shared effort and resolves job effort precedence", () => {
  withFold(
    {
      "model-policy.yaml": `${SHARED_POLICY}  effort: high\n`,
      "prompts/SOUL.md": "# Charter\n",
      "bots/sharedbot.yaml": `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: sharedbot
runtime:
  adapter: local
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
  jobs:
    - name: inherited
      schedule: "0 10 * * *"
      prompt: prompts/SOUL.md
    - name: override
      schedule: "0 11 * * *"
      prompt: prompts/SOUL.md
      effort: low
`,
      "bots/exceptionbot.yaml": `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: exceptionbot
runtime:
  adapter: local
modelPolicy:
  model: provider/exception-model
  effort: medium
prompts:
  charter: prompts/SOUL.md
  jobs:
    - name: exception-job
      schedule: "0 12 * * *"
      prompt: prompts/SOUL.md
`,
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, true);
      assert.deepEqual(fold.sharedModelPolicy, { model: "provider/example-model", effort: "high" });
      const policies = resolveModelPolicies(fold);
      assert.equal(policies.find((policy) => policy.bot === "sharedbot")?.effort, "high");
      assert.equal(policies.find((policy) => policy.bot === "exceptionbot")?.effort, "medium");
      const jobs = resolveJobModelPolicies(fold);
      const inherited = jobs.find((job) => job.job === "inherited");
      assert.equal(inherited?.effort, "high");
      assert.equal(inherited?.effortSource, "shared");
      const override = jobs.find((job) => job.job === "override");
      assert.equal(override?.effort, "low");
      assert.equal(override?.effortSource, "job-exception");
      const exceptionJob = jobs.find((job) => job.bot === "exceptionbot");
      assert.equal(exceptionJob?.effort, "medium");
      assert.equal(exceptionJob?.effortSource, "bot-exception");
    },
  );

  withFold(
    {
      "model-policy.yaml": `${SHARED_POLICY}  effort: Bad Effort\n`,
      "prompts/SOUL.md": "# Charter\n",
      "bots/examplebot.yaml": botSpec("examplebot", "modelPolicy: shared\n"),
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, false);
      assert.equal(
        fold.findings.some((finding) => finding.code === "policy.shared.effort"),
        true,
      );
    },
  );
});

test("reports invalid model policy file shapes", () => {
  withFold(
    {
      "model-policy.yaml": "apiVersion: policy/v2\nkind: Thing\nshared: nope\n",
      "prompts/SOUL.md": "# Charter\n",
      "bots/examplebot.yaml": botSpec("examplebot", "modelPolicy: shared\n"),
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, false);
      const codes = new Set(fold.findings.map((finding) => finding.code));
      for (const code of ["policy.api-version", "policy.kind", "policy.shared.model"]) {
        assert.equal(codes.has(code), true, code);
      }
    },
  );

  withFold(
    {
      "model-policy.yaml": "- just a list\n",
      "bots/examplebot.yaml": botSpec("examplebot", "modelPolicy: shared\n"),
      "prompts/SOUL.md": "# Charter\n",
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, false);
      assert.equal(fold.findings.some((finding) => finding.code === "policy.not-object"), true);
    },
  );

  withFold(
    {
      "model-policy.yaml": "apiVersion: [unterminated\n",
      "bots/examplebot.yaml": botSpec("examplebot", "modelPolicy: shared\n"),
      "prompts/SOUL.md": "# Charter\n",
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, false);
      assert.equal(fold.findings.some((finding) => finding.code === "policy.yaml-error"), true);
    },
  );
});
