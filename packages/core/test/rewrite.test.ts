import assert from "node:assert/strict";
import {
  chmodSync,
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
import {
  applyRewriteProposals,
  createOpenRouterRewriteProvider,
  loadFold,
  LocalAdapter,
  PlanError,
  proposeRewrites,
  writeRewriteRunLog,
} from "../src/index.ts";
import type {
  RewriteBotInput,
  RewriteProvider,
  RewriteResult,
} from "../src/index.ts";

const SECRET_CANARY = "rewrite-secret-canary-should-never-leak";
const POLICY = `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: openrouter/example-model
  effort: high
`;
const BOT_A = `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
  repo: example/examplebot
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

test("proposes scoped per-bot rewrites with diffs and writes nothing until confirmed", async () => {
  const fixture = makeFold();
  try {
    const inputs: RewriteBotInput[] = [];
    const progress: string[] = [];
    const provider: RewriteProvider = {
      async complete(input) {
        inputs.push(input);
        return {
          summary: "Tightened charter",
          items: input.targets.map((target) =>
            target.target === "charter"
              ? {
                  target: "charter",
                  summary: "Appended the instruction",
                  changes: ["Added the concise rule"],
                  content: `${target.content}${input.instruction}\n`,
                }
              : {
                  target: "job",
                  job: target.job,
                  automationId: target.automationId,
                  summary: "Already concise",
                  changes: [],
                  content: target.content,
                },
          ),
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        };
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
    // One provider call for the bot, covering all requested targets together.
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0].targets.length, 2);
    assert.equal(inputs[0].mode, "rewrite");
    assert.equal(inputs[0].metadata?.repo, "example/examplebot");
    assert.equal(inputs[0].messages.length, 2);
    assert.equal(inputs[0].messages[1].content.includes("Be concise"), true);
    assert.equal(inputs[0].messages[1].content.includes("# Charter"), true);
    assert.equal(JSON.stringify(inputs).includes(SECRET_CANARY), false);

    assert.equal(result.mode, "rewrite");
    assert.equal(result.modelPolicy.model, "openrouter/example-model");
    assert.equal(result.modelPolicy.effort, "high");
    assert.equal(result.modelPolicy.source, "shared");
    assert.equal(result.bots.length, 1);
    const bot = result.bots[0];
    assert.equal(bot.bot, "examplebot");
    assert.equal(bot.ok, true);
    assert.equal(bot.items.length, 2);
    assert.equal(bot.items[0].target, "charter");
    assert.equal(bot.items[0].changed, true);
    assert.equal(bot.items[0].patch?.includes("+Be concise"), true);
    assert.equal(bot.items[0].proposedContent?.endsWith("Be concise\n"), true);
    assert.equal(bot.items[0].originalContent.includes("# Charter"), true);
    assert.equal(bot.items[1].job, "daily-review");
    assert.equal(bot.items[1].changed, false);
    assert.equal(bot.items[1].unchanged, true);
    assert.equal(bot.items[1].patch, null);
    assert.deepEqual(result.summary, {
      totalBots: 1,
      totalTargets: 2,
      ok: 2,
      failed: 0,
      changed: 1,
      unchanged: 1,
    });
    assert.equal(JSON.stringify(result).includes(SECRET_CANARY), false);
    assert.equal(progress[0], "start");
    assert.equal(progress.includes("bot-start"), true);
    assert.equal(progress.includes("bot-complete"), true);
    assert.equal(progress.at(-1), "complete");
    // Nothing was written and no history exists yet.
    assert.equal(
      readFileSync(path.join(fixture.foldRoot, "prompts", "SOUL.md"), "utf8"),
      "# Charter\nbe helpful\n",
    );
    assert.equal(existsSync(path.join(fixture.stateRoot, "history.jsonl")), false);

    const applied = applyRewriteProposals(
      fixture.foldRoot,
      [
        {
          bot: bot.items[0].bot,
          target: bot.items[0].target,
          proposedContent: bot.items[0].proposedContent as string,
          oldSha256: bot.items[0].oldSha256,
        },
      ],
      { stateRoot: fixture.stateRoot, actor: "tester", now: new Date("2026-12-29T12:00:00Z") },
    );
    assert.equal(applied.summary.changed, 1);
    assert.deepEqual(applied.changedBots, ["examplebot"]);
    assert.equal(applied.results[0].changed, true);
    assert.match(
      applied.results[0].backup ?? "",
      /^fold-backups\/.+\/examplebot\/prompts\/SOUL\.md$/,
    );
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

test("filters jobs, passes the charter as reference for job-only runs, and supports model/effort/maxTokens overrides", async () => {
  const fixture = makeFold();
  try {
    const inputs: RewriteBotInput[] = [];
    const result = await proposeRewrites(
      fixture.foldRoot,
      {
        bots: ["examplebot", "otherbot"],
        target: "job",
        jobs: ["daily-review"],
        instruction: "Tighten",
        model: "provider/other-model",
        effort: "low",
        maxTokens: 512,
      },
      {
        complete: (input) => {
          inputs.push(input);
          return {
            items: input.targets.map((target) => ({
              target: "job" as const,
              job: target.job,
              automationId: target.automationId,
              content: target.content,
            })),
          };
        },
      },
    );
    // Only examplebot has the matching job, so only one bot call is made.
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0].targets.length, 1);
    assert.equal(inputs[0].targets[0].job, "daily-review");
    assert.equal(inputs[0].charterReference, "# Charter\nbe helpful\n");
    assert.equal(inputs[0].model, "provider/other-model");
    assert.equal(inputs[0].effort, "low");
    assert.equal(inputs[0].maxTokens, 512);
    assert.equal(result.modelPolicy.source, "request");
    assert.equal(result.maxTokens, 512);
    assert.equal(result.summary.changed, 0);
    assert.equal(result.summary.unchanged, 1);

    await assert.rejects(
      () =>
        proposeRewrites(
          fixture.foldRoot,
          { target: "job", jobs: ["missing"], instruction: "x" },
          { complete: () => ({ items: [] }) },
        ),
      PlanError,
    );
    await assert.rejects(
      () =>
        proposeRewrites(
          fixture.foldRoot,
          { bots: ["nobody"], instruction: "x" },
          { complete: () => ({ items: [] }) },
        ),
      PlanError,
    );
    await assert.rejects(
      () =>
        proposeRewrites(
          fixture.foldRoot,
          { target: "charter", jobs: ["daily-review"], instruction: "x" },
          { complete: () => ({ items: [] }) },
        ),
      PlanError,
    );
    await assert.rejects(
      () =>
        proposeRewrites(
          fixture.foldRoot,
          { instruction: "x", model: "bad model" },
          { complete: () => ({ items: [] }) },
        ),
      PlanError,
    );
    await assert.rejects(
      () =>
        proposeRewrites(
          fixture.foldRoot,
          { instruction: "x", mode: "bad" as "inspect" },
          { complete: () => ({ items: [] }) },
        ),
      PlanError,
    );
    await assert.rejects(
      () =>
        proposeRewrites(
          fixture.foldRoot,
          { instruction: "x", maxTokens: 0 },
          { complete: () => ({ items: [] }) },
        ),
      PlanError,
    );
  } finally {
    fixture.cleanup();
  }
});

test("inspect mode returns findings without rewrites or writes", async () => {
  const fixture = makeFold();
  try {
    const result = await proposeRewrites(
      fixture.foldRoot,
      { bots: ["examplebot"], target: "charter", instruction: "Audit", mode: "inspect" },
      {
        complete: (input) => ({
          summary: "Audit complete",
          items: input.targets.map(() => ({
            target: "charter" as const,
            summary: "Charter is mostly clear",
            issues: ["Missing escalation rule"],
            suggestions: ["Add an escalation path"],
          })),
        }),
      },
    );
    assert.equal(result.mode, "inspect");
    assert.equal(result.summary.changed, 0);
    const item = result.bots[0].items[0];
    assert.equal(item.ok, true);
    assert.equal(item.changed, false);
    assert.equal(item.proposedContent, null);
    assert.deepEqual(item.issues, ["Missing escalation rule"]);
    assert.deepEqual(item.suggestions, ["Add an escalation path"]);
    assert.equal(
      readFileSync(path.join(fixture.foldRoot, "prompts", "SOUL.md"), "utf8"),
      "# Charter\nbe helpful\n",
    );
    assert.equal(existsSync(path.join(fixture.stateRoot, "history.jsonl")), false);
  } finally {
    fixture.cleanup();
  }
});

test("per-bot provider failures and omitted targets do not abort other bots", async () => {
  const fixture = makeFold();
  try {
    const result = await proposeRewrites(
      fixture.foldRoot,
      { target: "charter", instruction: "Rewrite" },
      {
        complete: (input) => {
          if (input.bot === "examplebot") throw new Error("provider exploded");
          return {
            items: input.targets.map((target) => ({
              target: "charter" as const,
              content: `${target.content}changed\n`,
            })),
          };
        },
      },
    );
    assert.equal(result.bots.length, 2);
    const failed = result.bots.find((bot) => bot.bot === "examplebot");
    const ok = result.bots.find((bot) => bot.bot === "otherbot");
    assert.equal(failed?.ok, false);
    assert.match(failed?.error ?? "", /provider exploded/);
    assert.equal(failed?.items.every((item) => !item.ok), true);
    assert.equal(ok?.ok, true);
    assert.equal(ok?.items[0].changed, true);

    const omitted = await proposeRewrites(
      fixture.foldRoot,
      { bots: ["otherbot"], target: "charter", instruction: "Rewrite" },
      { complete: () => ({ items: [] }) },
    );
    assert.equal(omitted.bots[0].items[0].ok, false);
    assert.match(omitted.bots[0].items[0].error ?? "", /omitted this target/);
  } finally {
    fixture.cleanup();
  }
});

test("rejects stale proposals before writing any prompt and supports cancellation", async () => {
  const fixture = makeFold();
  try {
    const result = await proposeRewrites(
      fixture.foldRoot,
      { bots: ["examplebot"], instruction: "Tighten" },
      {
        complete: (input) => ({
          items: input.targets.map((target) => ({
            target: target.target,
            ...(target.job !== undefined ? { job: target.job } : {}),
            content: `${target.content}tight\n`,
          })),
        }),
      },
    );
    writeFile(fixture.foldRoot, "prompts/SOUL.md", "# Changed elsewhere\n");
    assert.throws(
      () =>
        applyRewriteProposals(
          fixture.foldRoot,
          result.bots[0].items
            .filter((item) => item.changed && item.proposedContent !== null)
            .map((item) => ({
              bot: item.bot,
              target: item.target,
              ...(item.job !== undefined ? { job: item.job } : {}),
              proposedContent: item.proposedContent as string,
              oldSha256: item.oldSha256,
            })),
          { stateRoot: fixture.stateRoot },
        ),
      /Stale rewrite proposal/,
    );
    assert.equal(
      readFileSync(path.join(fixture.foldRoot, "prompts", "daily-review.md"), "utf8"),
      "# Daily\nreview issues\n",
    );
    assert.equal(existsSync(path.join(fixture.stateRoot, "history.jsonl")), false);

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () =>
        proposeRewrites(
          fixture.foldRoot,
          { bots: ["otherbot"], target: "charter", instruction: "Tighten" },
          { complete: () => ({ items: [] }) },
          { signal: controller.signal },
        ),
      /Rewrite cancelled/,
    );
  } finally {
    fixture.cleanup();
  }
});

test("OpenRouter provider parses structured JSON, strips the openrouter/ prefix, streams, and reports truncation", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fakeFetch: typeof fetch = async (url, init) => {
    calls.push({ url: String(url), init: init ?? {} });
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                summary: "done",
                items: [
                  {
                    target: "charter",
                    summary: "Tightened",
                    changes: ["Removed filler"],
                    content: "# Charter\nrewritten\n",
                  },
                ],
              }),
            },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const provider = createOpenRouterRewriteProvider({
    apiKey: "test-key",
    fetchImpl: fakeFetch,
  });
  const input: RewriteBotInput = {
    bot: "examplebot",
    mode: "rewrite",
    instruction: "Tighten",
    model: "openrouter/example/model",
    effort: "high",
    maxTokens: 400,
    targets: [
      { target: "charter", declared: "prompts/SOUL.md", content: "# Charter\n" },
    ],
    messages: [
      { role: "system", content: "system" },
      { role: "user", content: "user" },
    ],
  };
  const result = await provider.complete(input);
  assert.equal((calls[0].init.headers as Record<string, string>).authorization, "Bearer test-key");
  const body = JSON.parse(String(calls[0].init.body)) as Record<string, unknown>;
  assert.equal(body.model, "example/model");
  assert.equal(body.max_tokens, 400);
  assert.deepEqual(body.reasoning, { effort: "high" });
  assert.equal(body.stream, false);
  assert.equal(result.summary, "done");
  assert.equal(result.items[0].target, "charter");
  assert.equal(result.items[0].content, "# Charter\nrewritten\n");
  assert.equal(result.usage?.totalTokens, 19);

  // Streaming response split mid-JSON.
  const payload = JSON.stringify({
    summary: "streamed",
    items: [{ target: "job", job: "daily-review", automationId: "daily-review", content: "# Job\nnew\n" }],
  });
  const mid = Math.floor(payload.length / 2);
  const chunks = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: payload.slice(0, mid) } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: payload.slice(mid) }, finish_reason: "stop" }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } })}\n\n`,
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
  const streamed = await streaming.complete(
    { ...input, targets: [{ target: "job", job: "daily-review", declared: "p", content: "# Job\n" }] },
    { onDelta: (delta) => deltas.push(delta) },
  );
  assert.equal(deltas.length, 2);
  assert.equal(streamed.items[0].job, "daily-review");
  assert.equal(streamed.summary, "streamed");
  assert.equal(streamed.usage?.totalTokens, 7);

  const truncated = createOpenRouterRewriteProvider({
    apiKey: "test-key",
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: "{}" }, finish_reason: "length" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  });
  await assert.rejects(
    async () => await truncated.complete(input),
    /truncated.*Raise Max output tokens/,
  );

  const failing = createOpenRouterRewriteProvider({
    apiKey: "test-key",
    fetchImpl: async () => new Response('{"error":"nope"}', { status: 401 }),
  });
  await assert.rejects(async () => await failing.complete(input), /status 401/);
});

test("rewrite run logs are secret-free, mode 0600, and keep the latest 50", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-rewrite-log-"));
  try {
    const result: RewriteResult = {
      mode: "rewrite",
      target: "both",
      modelPolicy: { model: "provider/example-model", effort: "high", source: "shared" },
      instruction: `Use ${SECRET_CANARY}`,
      maxTokens: null,
      bots: [
        {
          bot: "examplebot",
          ok: true,
          summary: "done",
          items: [
            {
              bot: "examplebot",
              target: "charter",
              declared: "prompts/SOUL.md",
              ok: true,
              summary: "tightened",
              issues: [],
              suggestions: [],
              changes: ["removed filler"],
              changed: true,
              unchanged: false,
              oldSha256: "a".repeat(64),
              newSha256: "b".repeat(64),
              originalBytes: 10,
              proposedBytes: 12,
              originalContent: `# Charter\n${SECRET_CANARY}\n`,
              proposedContent: `# Charter\nnew ${SECRET_CANARY}\n`,
              patch: `+${SECRET_CANARY}`,
            },
          ],
        },
      ],
      summary: { totalBots: 1, totalTargets: 1, ok: 1, failed: 0, changed: 1, unchanged: 0 },
    };
    const first = writeRewriteRunLog(root, result, 42, new Date("2026-12-29T12:00:00Z"));
    const file = path.join(root, first.path);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
    assert.match(first.path, /^rewrite-runs\/2026-12-29T12-00-00-000Z-rewrite\.json$/);
    const raw = readFileSync(file, "utf8");
    assert.equal(raw.includes(SECRET_CANARY), false);
    assert.equal(raw.includes("removed filler"), false);
    assert.equal(raw.includes("instruction"), false);
    assert.equal(JSON.parse(raw).results[0].changed, true);

    for (let i = 0; i < 52; i += 1) {
      writeRewriteRunLog(root, result, i, new Date(Date.UTC(2026, 11, 29, 12, 0, i)));
    }
    const files = readdirSync(path.join(root, "rewrite-runs")).filter((name) => name.endsWith(".json"));
    assert.equal(files.length, 50);
    chmodSync(root, 0o700);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
