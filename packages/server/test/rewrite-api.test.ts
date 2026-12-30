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
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createCharterfoldServer } from "../src/server.ts";
import type { RewriteBotInput, RewriteProvider } from "@charterfold/core";

const SECRET_VALUE = "rewrite-api-secret-canary-should-never-leak";

const POLICY = `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/example-model
  effort: high
`;
const SPEC = `apiVersion: bots/v1alpha1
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

function writeFile(root: string, relative: string, content: string): void {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

async function startServer(options: Parameters<typeof createCharterfoldServer>[0]) {
  const server = createCharterfoldServer(options);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("server did not bind");
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function postJson(
  base: string,
  pathname: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const response = await fetch(`${base}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    // streaming endpoints return NDJSON
  }
  return { status: response.status, text, body: parsed };
}

function makeFixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-rewrite-api-"));
  const foldRoot = path.join(root, "fold");
  const stateRoot = path.join(root, "state");
  const secretsDir = path.join(root, "secrets");
  writeFile(foldRoot, "model-policy.yaml", POLICY);
  writeFile(foldRoot, "bots/examplebot.yaml", SPEC);
  writeFile(foldRoot, "prompts/SOUL.md", "# Charter\nbe helpful\n");
  writeFile(foldRoot, "prompts/daily-review.md", "# Job\nreview\n");
  writeFile(secretsDir, "bots/examplebot/provider-key", SECRET_VALUE);
  return {
    root,
    foldRoot,
    stateRoot,
    secretsDir,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function fakeProvider(seen: RewriteBotInput[]): RewriteProvider {
  return {
    complete(input) {
      seen.push(input);
      return {
        summary: input.mode === "inspect" ? "Audit complete" : "Rewritten",
        items: input.targets.map((target) =>
          input.mode === "inspect"
            ? {
                target: target.target,
                ...(target.job !== undefined ? { job: target.job } : {}),
                ...(target.automationId !== undefined
                  ? { automationId: target.automationId }
                  : {}),
                summary: "Finding",
                issues: ["Needs clarity"],
                suggestions: ["Clarify the rule"],
              }
            : {
                target: target.target,
                ...(target.job !== undefined ? { job: target.job } : {}),
                ...(target.automationId !== undefined
                  ? { automationId: target.automationId }
                  : {}),
                summary: "Updated",
                changes: ["Applied instruction"],
                content: `${target.content}${input.instruction}\n`,
              },
        ),
      };
    },
  };
}

test("rewrite API previews, inspects, streams progress, logs runs, and applies only on confirm", async () => {
  const fixture = makeFixture();
  const seen: RewriteBotInput[] = [];
  const handle = await startServer({
    foldRoot: fixture.foldRoot,
    stateRoot: fixture.stateRoot,
    secretsDir: fixture.secretsDir,
    rewriteProvider: fakeProvider(seen),
  });
  try {
    const preview = await postJson(handle.base, "/api/prompt/rewrite", {
      bots: ["examplebot"],
      target: "both",
      instruction: "Be concise",
      maxTokens: 400,
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.ok, true);
    assert.equal(preview.body.preview, true);
    assert.equal(preview.body.mode, "rewrite");
    assert.equal(preview.body.maxTokens, 400);
    assert.equal(preview.text.includes(SECRET_VALUE), false);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].targets.length, 2);
    assert.equal(seen[0].maxTokens, 400);
    assert.equal(JSON.stringify(seen).includes(SECRET_VALUE), false);
    const bots = preview.body.bots as Array<{
      bot: string;
      ok: boolean;
      items: Array<Record<string, unknown>>;
    }>;
    assert.equal(bots.length, 1);
    assert.equal(bots[0].bot, "examplebot");
    assert.equal(bots[0].items.length, 2);
    assert.equal(bots[0].items[0].changed, true);
    assert.match(String(bots[0].items[0].patch), /\+Be concise/);
    assert.equal(
      readFileSync(path.join(fixture.foldRoot, "prompts", "SOUL.md"), "utf8"),
      "# Charter\nbe helpful\n",
    );
    assert.equal(existsSync(path.join(fixture.stateRoot, "history.jsonl")), false);
    // Run log written mode 0600 and secret/instruction/content-free.
    const runDir = path.join(fixture.stateRoot, "rewrite-runs");
    const runFiles = readdirSync(runDir).filter((name) => name.endsWith(".json"));
    assert.equal(runFiles.length, 1);
    const runPath = path.join(runDir, runFiles[0]);
    assert.equal(statSync(runPath).mode & 0o777, 0o600);
    const runRaw = readFileSync(runPath, "utf8");
    assert.equal(runRaw.includes(SECRET_VALUE), false);
    assert.equal(runRaw.includes("Be concise"), false);

    const inspect = await postJson(handle.base, "/api/prompt/rewrite", {
      bots: ["examplebot"],
      target: "charter",
      mode: "inspect",
      instruction: "Audit",
    });
    assert.equal(inspect.status, 200);
    assert.equal(inspect.body.mode, "inspect");
    const inspectBots = inspect.body.bots as Array<{
      items: Array<{ issues: string[]; suggestions: string[]; proposedContent: null }>;
    }>;
    assert.deepEqual(inspectBots[0].items[0].issues, ["Needs clarity"]);
    assert.deepEqual(inspectBots[0].items[0].suggestions, ["Clarify the rule"]);
    assert.equal(inspectBots[0].items[0].proposedContent, null);

    const stream = await fetch(`${handle.base}/api/prompt/rewrite/stream`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        bots: ["examplebot"],
        target: "charter",
        instruction: "Stream it",
      }),
    });
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get("content-type") ?? "", /x-ndjson/);
    const streamText = await stream.text();
    assert.equal(streamText.includes(SECRET_VALUE), false);
    const lines = streamText
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const types = lines.map((line) => line.type);
    assert.equal(types[0], "start");
    assert.equal(types.includes("bot-start"), true);
    assert.equal(types.includes("bot-complete"), true);
    assert.equal(types.at(-1), "complete");
    const finalResult = lines.at(-1)?.result as {
      bots: Array<{ items: Array<Record<string, unknown>> }>;
    };
    assert.equal(finalResult.bots[0].items[0].changed, true);

    const noConfirm = await postJson(handle.base, "/api/prompt/rewrite/apply", {
      proposals: [bots[0].items[0]],
    });
    assert.equal(noConfirm.status, 400);
    assert.equal(
      readFileSync(path.join(fixture.foldRoot, "prompts", "SOUL.md"), "utf8"),
      "# Charter\nbe helpful\n",
    );

    const applied = await postJson(handle.base, "/api/prompt/rewrite/apply", {
      confirm: true,
      proposals: [bots[0].items[0]],
    });
    assert.equal(applied.status, 200);
    assert.equal(applied.body.ok, true);
    assert.equal(applied.body.preview, false);
    assert.equal(applied.text.includes(SECRET_VALUE), false);
    assert.equal(
      readFileSync(path.join(fixture.foldRoot, "prompts", "SOUL.md"), "utf8"),
      "# Charter\nbe helpful\nBe concise\n",
    );
    const history = readFileSync(path.join(fixture.stateRoot, "history.jsonl"), "utf8");
    assert.equal(history.includes("Be concise"), false);
    assert.equal(history.includes(SECRET_VALUE), false);
    assert.match(history, /"action":"edit-prompt"/);

    writeFile(fixture.foldRoot, "prompts/daily-review.md", "# Changed elsewhere\n");
    const stale = await postJson(handle.base, "/api/prompt/rewrite/apply", {
      confirm: true,
      proposals: [bots[0].items[1]],
    });
    assert.equal(stale.status, 400);
    assert.match(String(stale.body.error), /Stale rewrite proposal/);
    assert.equal(
      readFileSync(path.join(fixture.foldRoot, "prompts", "daily-review.md"), "utf8"),
      "# Changed elsewhere\n",
    );
  } finally {
    await handle.close();
    fixture.cleanup();
  }
});

test("rewrite API validates mode, maxTokens, provider configuration, and bearer auth", async () => {
  const fixture = makeFixture();
  const handle = await startServer({
    foldRoot: fixture.foldRoot,
    stateRoot: fixture.stateRoot,
    secretsDir: fixture.secretsDir,
  });
  try {
    const noProvider = await postJson(handle.base, "/api/prompt/rewrite", {
      instruction: "Do it",
    });
    assert.equal(noProvider.status, 400);
    assert.match(String(noProvider.body.error), /rewrite provider is not configured/);
    const badBody = await postJson(handle.base, "/api/prompt/rewrite", {});
    assert.equal(badBody.status, 400);
  } finally {
    await handle.close();
  }
  const authed = await startServer({
    foldRoot: fixture.foldRoot,
    stateRoot: fixture.stateRoot,
    secretsDir: fixture.secretsDir,
    token: "secret-token",
    rewriteProvider: fakeProvider([]),
  });
  try {
    const denied = await postJson(authed.base, "/api/prompt/rewrite", { instruction: "Do it" });
    assert.equal(denied.status, 401);
    const allowed = await postJson(
      authed.base,
      "/api/prompt/rewrite",
      { instruction: "Do it", bots: ["examplebot"], target: "charter" },
      { authorization: "Bearer secret-token" },
    );
    assert.equal(allowed.status, 200);
    const badMode = await postJson(
      authed.base,
      "/api/prompt/rewrite",
      { instruction: "Do it", mode: "bad" },
      { authorization: "Bearer secret-token" },
    );
    assert.equal(badMode.status, 400);
    const badTokens = await postJson(
      authed.base,
      "/api/prompt/rewrite",
      { instruction: "Do it", maxTokens: 0 },
      { authorization: "Bearer secret-token" },
    );
    assert.equal(badTokens.status, 400);
    const inspectConfirm = await postJson(
      authed.base,
      "/api/prompt/rewrite",
      { instruction: "Do it", mode: "inspect", confirm: true },
      { authorization: "Bearer secret-token" },
    );
    assert.equal(inspectConfirm.status, 400);
  } finally {
    await authed.close();
    fixture.cleanup();
  }
});

test("rewrite API reads the OpenRouter key from CHARTERFOLD_OPENROUTER_KEY_FILE per request", async () => {
  const fixture = makeFixture();
  const keyFile = path.join(fixture.root, "openrouter.key");
  writeFile(fixture.root, "openrouter.key", "key-file-secret-value\n");
  const requests: string[] = [];
  const fakeOpenRouter = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      requests.push(String(req.headers.authorization ?? ""));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages?: Array<{ content?: string }>;
      };
      const user = body.messages?.[1]?.content ?? "";
      const isCharter = user.includes("target: charter");
      const content = JSON.stringify({
        summary: "key-file run",
        items: [
          {
            target: "charter",
            summary: "ok",
            changes: [],
            content: isCharter ? "# Charter\nfrom key file\n" : "# Charter\n",
          },
        ],
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ message: { content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => fakeOpenRouter.listen(0, "127.0.0.1", resolve));
  const address = fakeOpenRouter.address();
  if (address === null || typeof address === "string") throw new Error("fake provider did not bind");
  const previousKeyFile = process.env.CHARTERFOLD_OPENROUTER_KEY_FILE;
  const previousKey = process.env.CHARTERFOLD_OPENROUTER_API_KEY;
  const previousOpenRouterKey = process.env.OPENROUTER_API_KEY;
  process.env.CHARTERFOLD_OPENROUTER_KEY_FILE = keyFile;
  delete process.env.CHARTERFOLD_OPENROUTER_API_KEY;
  delete process.env.OPENROUTER_API_KEY;
  const handle = await startServer({
    foldRoot: fixture.foldRoot,
    stateRoot: fixture.stateRoot,
    secretsDir: fixture.secretsDir,
    openRouterEndpoint: `http://127.0.0.1:${address.port}/chat`,
  });
  try {
    const response = await postJson(handle.base, "/api/prompt/rewrite", {
      bots: ["examplebot"],
      target: "charter",
      instruction: "Use the key file",
    });
    assert.equal(response.status, 200);
    assert.equal(response.text.includes("key-file-secret-value"), false);
    assert.equal(requests[0], "Bearer key-file-secret-value");
    const bots = response.body.bots as Array<{
      items: Array<{ changed: boolean; proposedContent: string }>;
    }>;
    assert.equal(bots[0].items[0].changed, true);
  } finally {
    await handle.close();
    await new Promise<void>((resolve) => fakeOpenRouter.close(() => resolve()));
    if (previousKeyFile === undefined) delete process.env.CHARTERFOLD_OPENROUTER_KEY_FILE;
    else process.env.CHARTERFOLD_OPENROUTER_KEY_FILE = previousKeyFile;
    if (previousKey === undefined) delete process.env.CHARTERFOLD_OPENROUTER_API_KEY;
    else process.env.CHARTERFOLD_OPENROUTER_API_KEY = previousKey;
    if (previousOpenRouterKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = previousOpenRouterKey;
    fixture.cleanup();
  }
});
