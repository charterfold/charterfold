import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  applyRewriteProposals,
  createOpenRouterRewriteProvider,
  loadFold,
  LocalAdapter,
  PlanError,
  proposeRewrites,
} from "../src/index.ts";
import type { RewritePromptInput, RewriteProvider } from "../src/index.ts";

const SECRET_CANARY = "rewrite-secret-canary-should-never-leak";
const POLICY = `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/example-model
  effort: high
`;
const BOT_A = `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
runtime:
  adapter: local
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
const BOT_B = `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: otherbot
runtime:
  adapter: local
modelPolicy: shared
prompts:
  charter: prompts/other-SOUL.md
  jobs:
    - name: digest
      schedule: "0 11 * * *"
      prompt: prompts/digest.md
`;

function writeFile(root: string, relative: string, content: string): void {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function makeFold() {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-rewrite-"));
  const foldRoot = path.join(root, "fold");
  const stateRoot = path.join(root, "state");
  const secretsDir = path.join(root, "secrets");
  writeFile(foldRoot, "model-policy.yaml", POLICY);
  writeFile(foldRoot, "bots/examplebot.yaml", BOT_A);
  writeFile(foldRoot, "bots/otherbot.yaml", BOT_B);
  writeFile(foldRoot, "prompts/SOUL.md", "# Charter\nbe helpful\n");
  writeFile(foldRoot, "prompts/daily-review.md", "# Daily\nreview issues\n");
  writeFile(foldRoot, "prompts/other-SOUL.md", "# Other charter\n");
  writeFile(foldRoot, "prompts/digest.md", "# Digest\n");
  writeFile(secretsDir, "bots/examplebot/provider-key", SECRET_CANARY);
  writeFile(foldRoot, ".env", `PROVIDER_KEY=${SECRET_CANARY}\n`);
  return {
    foldRoot,
    stateRoot,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("proposes scoped rewrites with diffs and writes nothing until confirmed", async () => {
  const fixture = makeFold();
  try {
    const inputs: RewritePromptInput[] = [];
    const progress: string[] = [];
    const provider: RewriteProvider = {
      async rewrite(input) {
        inputs.push(input);
        if (input.target === "job") return input.content;
        return `${input.content}${input.instruction}\n`;
      },
    };
    const result = await proposeRewrites(
      fixture.foldRoot,
      { bots: ["examplebot"], target: "both", instruction: "Be concise" },
      provider,
      {
        onProgress: (event) => {
          progress.push(event.type);
        },
      },
    );
    assert.equal(result.modelPolicy.model, "provider/example-model");
    assert.equal(result.modelPolicy.effort, "high");
    assert.equal(result.modelPolicy.source, "shared");
    assert.deepEqual(
      result.proposals.map((proposal) => `${proposal.bot}/${proposal.job ?? "charter"}`),
      ["examplebot/charter", "examplebot/daily-review"],
    );
    assert.equal(result.proposals[0].changed, true);
    assert.equal(result.proposals[0].patch?.includes("+Be concise"), true);
    assert.equal(result.proposals[1].changed, false);
    assert.equal(result.proposals[1].patch, null);
    assert.deepEqual(result.summary, { total: 2, changed: 1, unchanged: 1 });
    assert.equal(inputs.length, 2);
    assert.equal(inputs[0].model, "provider/example-model");
    assert.equal(inputs[0].effort, "high");
    assert.equal(JSON.stringify(inputs).includes(SECRET_CANARY), false);
    assert.equal(JSON.stringify(result).includes(SECRET_CANARY), false);
    assert.equal(progress[0], "start");
    assert.equal(progress.at(-1), "complete");
    assert.equal(progress.includes("target-start"), true);
    // Nothing was written and no history exists yet.
    assert.equal(readFileSync(path.join(fixture.foldRoot, "prompts", "SOUL.md"), "utf8"), "# Charter\nbe helpful\n");
    assert.equal(existsSync(path.join(fixture.stateRoot, "history.jsonl")), false);

    const applied = applyRewriteProposals(
      fixture.foldRoot,
      [result.proposals[0]],
      { stateRoot: fixture.stateRoot, actor: "tester", now: new Date("2026-12-29T12:00:00Z") },
    );
    assert.equal(applied.summary.changed, 1);
    assert.deepEqual(applied.changedBots, ["examplebot"]);
    assert.equal(applied.results[0].changed, true);
    assert.match(applied.results[0].backup ?? "", /^fold-backups\/.+\/examplebot\/prompts\/SOUL\.md$/);
    assert.equal(
      readFileSync(path.join(fixture.stateRoot, applied.results[0].backup ?? ""), "utf8"),
      "# Charter\nbe helpful\n",
    );
    assert.equal(
      readFileSync(path.join(fixture.foldRoot, "prompts", "SOUL.md"), "utf8"),
      "# Charter\nbe helpful\nBe concise\n",
    );
    assert.equal(loadFold(fixture.foldRoot).ok, true);
    const history = new LocalAdapter({ root: fixture.stateRoot }).listHistory();
    assert.equal(history.length, 1);
    assert.equal(history[0].action, "edit-prompt");
    assert.equal(history[0].actor, "tester");
    assert.equal(JSON.stringify(history).includes("Be concise"), false);
  } finally {
    fixture.cleanup();
  }
});

test("filters jobs and supports explicit model policy overrides", async () => {
  const fixture = makeFold();
  try {
    const seen: string[] = [];
    const result = await proposeRewrites(
      fixture.foldRoot,
      {
        bots: ["examplebot", "otherbot"],
        target: "job",
        jobs: ["daily-review"],
        instruction: "Tighten",
        model: "provider/other-model",
        effort: "low",
      },
      {
        rewrite: (input) => {
          seen.push(`${input.bot}/${input.job}`);
          return input.content;
        },
      },
    );
    assert.deepEqual(seen, ["examplebot/daily-review"]);
    assert.equal(result.modelPolicy.model, "provider/other-model");
    assert.equal(result.modelPolicy.effort, "low");
    assert.equal(result.modelPolicy.source, "request");
    assert.equal(result.summary.changed, 0);
    await assert.rejects(
      () =>
        proposeRewrites(
          fixture.foldRoot,
          { target: "job", jobs: ["missing"], instruction: "x" },
          { rewrite: (input) => input.content },
        ),
      PlanError,
    );
    await assert.rejects(
      () =>
        proposeRewrites(
          fixture.foldRoot,
          { bots: ["nobody"], instruction: "x" },
          { rewrite: (input) => input.content },
        ),
      PlanError,
    );
    await assert.rejects(
      () =>
        proposeRewrites(
          fixture.foldRoot,
          { target: "charter", jobs: ["daily-review"], instruction: "x" },
          { rewrite: (input) => input.content },
        ),
      PlanError,
    );
    await assert.rejects(
      () =>
        proposeRewrites(
          fixture.foldRoot,
          { instruction: "x", model: "bad model" },
          { rewrite: (input) => input.content },
        ),
      PlanError,
    );
  } finally {
    fixture.cleanup();
  }
});

test("rejects stale proposals before writing any prompt", async () => {
  const fixture = makeFold();
  try {
    const result = await proposeRewrites(
      fixture.foldRoot,
      { bots: ["examplebot"], instruction: "Tighten" },
      { rewrite: (input) => `${input.content}tight\n` },
    );
    // Simulate a concurrent edit after the preview.
    writeFile(fixture.foldRoot, "prompts/SOUL.md", "# Changed elsewhere\n");
    assert.throws(
      () =>
        applyRewriteProposals(fixture.foldRoot, result.proposals, {
          stateRoot: fixture.stateRoot,
        }),
      /Stale rewrite proposal/,
    );
    assert.equal(
      readFileSync(path.join(fixture.foldRoot, "prompts", "daily-review.md"), "utf8"),
      "# Daily\nreview issues\n",
    );
    assert.equal(existsSync(path.join(fixture.stateRoot, "history.jsonl")), false);
  } finally {
    fixture.cleanup();
  }
});

test("OpenRouter provider posts non-streaming and streaming requests without real network", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fakeFetch: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: "rewritten prompt\n" } }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const provider = createOpenRouterRewriteProvider({
    apiKey: "test-key",
    fetchImpl: fakeFetch,
  });
  const input: RewritePromptInput = {
    bot: "examplebot",
    target: "charter",
    declared: "prompts/SOUL.md",
    content: "# Charter\n",
    instruction: "Tighten",
    model: "provider/example-model",
    effort: "high",
  };
  assert.equal(await provider.rewrite(input), "rewritten prompt\n");
  const body = JSON.parse(String(calls[0].init.body)) as Record<string, unknown>;
  assert.equal(body.model, "provider/example-model");
  assert.deepEqual(body.reasoning, { effort: "high" });
  assert.equal(body.stream, false);
  assert.equal((calls[0].init.headers as Record<string, string>).authorization, "Bearer test-key");

  const chunks = [
    'data: {"choices":[{"delta":{"content":"part "}}]}\n\n',
    'data: {"choices":[{"delta":{"content":"two"}}]}\n\n',
    "data: [DONE]\n\n",
  ];
  const streamFetch: typeof fetch = async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
          controller.close();
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    );
  const streaming = createOpenRouterRewriteProvider({
    apiKey: "test-key",
    fetchImpl: streamFetch,
  });
  const deltas: string[] = [];
  assert.equal(await streaming.rewrite(input, { onDelta: (delta) => deltas.push(delta) }), "part two");
  assert.deepEqual(deltas, ["part ", "two"]);

  const failing = createOpenRouterRewriteProvider({
    apiKey: "test-key",
    fetchImpl: async () => new Response('{"error":"nope"}', { status: 401 }),
  });
  await assert.rejects(async () => await failing.rewrite(input), /status 401/);
});
