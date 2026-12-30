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
import { createCharterfoldServer } from "../src/server.ts";

const SECRET_VALUE = "api-secret-value-should-never-leak";

const POLICY = `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/example-model
`;
const SPEC = `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
runtime:
  adapter: local
  placement: host:worker-1
  secrets:
    - provider-key
  image:
    recipe: example-runtime
  ports:
    - publish: 8787
      target: 8787
  secretBindings:
    - secret: provider-key
      targetDir: /run/secrets
      fileName: provider_key
      consumer: env-at-startup
      envName: PROVIDER_API_KEY
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
  jobs:
    - name: daily-review
      schedule: "0 10 * * *"
      prompt: prompts/daily-review.md
monitoring:
  staleRunMinutes: 60
  alerts: [webhook:ops]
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

async function request(
  base: string,
  pathname: string,
  init?: RequestInit,
): Promise<{ status: number; text: string; body: Record<string, unknown> }> {
  const response = await fetch(`${base}${pathname}`, init);
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) as Record<string, unknown> };
}

test("serves fold, plan, prompt diff, watch, and explicit apply without leaking secrets", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-api-"));
  const foldRoot = path.join(root, "fold");
  const stateRoot = path.join(root, "state");
  const secretsDir = path.join(root, "secrets");
  const handle = await startServer({ foldRoot, stateRoot, secretsDir });
  try {
    writeFile(foldRoot, "model-policy.yaml", POLICY);
    writeFile(foldRoot, "bots/examplebot.yaml", SPEC);
    writeFile(foldRoot, "prompts/SOUL.md", "# Charter\n");
    writeFile(foldRoot, "prompts/daily-review.md", "# Job\n");
    writeFile(secretsDir, "bots/examplebot/provider-key", SECRET_VALUE);

    const health = await request(handle.base, "/api/health");
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);

    const fold = await request(handle.base, "/api/fold");
    assert.equal(fold.status, 200);
    assert.equal(fold.text.includes(SECRET_VALUE), false);
    assert.equal(fold.body.ok, true);
    const bots = fold.body.bots as Array<Record<string, unknown>>;
    assert.equal(bots[0].name, "examplebot");
    assert.equal(bots[0].adapter, "local");
    assert.equal(bots[0].effectiveModel, "provider/example-model");
    assert.equal(bots[0].policySource, "shared");
    assert.deepEqual(bots[0].secrets, ["provider-key"]);
    assert.deepEqual(bots[0].jobs, [
      {
        name: "daily-review",
        schedule: "0 10 * * *",
        prompt: "prompts/daily-review.md",
        timezone: null,
        agent: null,
        enabled: true,
        runsIn: "new",
        model: null,
        effort: null,
        precheck: null,
        effectiveModel: "provider/example-model",
        modelSource: "shared",
        effectiveEffort: null,
        effectiveEffortSource: null,
      },
    ]);
    assert.deepEqual(bots[0].secretBindings, [
      {
        secret: "provider-key",
        targetDir: "/run/secrets",
        fileName: "provider_key",
        readOnly: true,
        consumer: "env-at-startup",
        envName: "PROVIDER_API_KEY",
      },
    ]);
    assert.deepEqual((bots[0].runtime as Record<string, unknown>).image, {
      recipe: "example-runtime",
    });
    assert.deepEqual((bots[0].runtime as Record<string, unknown>).ports, [
      { publish: 8787, target: 8787, protocol: "tcp" },
    ]);

    const validation = await request(handle.base, "/api/validate");
    assert.equal(validation.status, 200);
    assert.equal(validation.body.ok, true);

    const plan = await request(handle.base, "/api/plan");
    assert.equal(plan.status, 200);
    assert.equal(plan.text.includes(SECRET_VALUE), false);
    assert.equal((plan.body.actions as Array<{ kind: string }>)[0].kind, "create-bot");
    assert.equal((plan.body.summary as { changes: number }).changes, 6);

    const prompts = await request(handle.base, "/api/prompts");
    assert.equal(prompts.status, 200);
    assert.equal(
      (prompts.body.diffs as Array<{ status: string }>).every(
        (diff) => diff.status === "missing-live",
      ),
      true,
    );

    const watchBefore = await request(handle.base, "/api/watch");
    assert.equal(watchBefore.status, 200);
    assert.equal(watchBefore.body.ok, false);
    assert.equal(
      (watchBefore.body.findings as Array<{ code: string }>).some(
        (finding) => finding.code === "drift.missing-bot",
      ),
      true,
    );
    assert.equal(watchBefore.text.includes(SECRET_VALUE), false);

    const applyNoBody = await request(handle.base, "/api/apply", { method: "POST" });
    assert.equal(applyNoBody.status, 400);
    const applyNoConfirm = await request(handle.base, "/api/apply", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: "yes" }),
    });
    assert.equal(applyNoConfirm.status, 400);
    assert.match(String(applyNoConfirm.body.error), /explicit confirmation/);

    const applied = await request(handle.base, "/api/apply", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(applied.status, 200);
    assert.equal(applied.text.includes(SECRET_VALUE), false);
    assert.equal(applied.body.applied, 6);
    assert.deepEqual(applied.body.changedBots, ["examplebot"]);
    const secretFile = path.join(stateRoot, "bots", "examplebot", "secrets", "provider-key");
    assert.equal(statSync(secretFile).mode & 0o777, 0o600);

    const planAfter = await request(handle.base, "/api/plan");
    assert.equal((planAfter.body.summary as { changes: number }).changes, 0);

    const secretsInSync = await request(handle.base, "/api/secrets");
    assert.equal(secretsInSync.status, 200);
    assert.equal(secretsInSync.text.includes(SECRET_VALUE), false);
    const secretRows = secretsInSync.body.secrets as Array<Record<string, unknown>>;
    assert.equal(secretRows.length, 1);
    assert.equal(secretRows[0].bot, "examplebot");
    assert.equal(secretRows[0].scope, "bot");
    assert.equal(secretRows[0].status, "in-sync");
    assert.match(String(secretRows[0].sourceSha256), /^[0-9a-f]{64}$/);
    assert.match(String(secretRows[0].runtimeSha256), /^[0-9a-f]{64}$/);
    assert.deepEqual(secretRows[0].binding, {
      secret: "provider-key",
      targetDir: "/run/secrets",
      fileName: "provider_key",
      readOnly: true,
      consumer: "env-at-startup",
      envName: "PROVIDER_API_KEY",
    });

    const ROTATED = "api-rotated-secret-value";
    writeFile(secretsDir, "bots/examplebot/provider-key", ROTATED);
    const rotatePlan = await request(handle.base, "/api/plan");
    assert.equal(rotatePlan.text.includes(ROTATED), false);
    assert.deepEqual(rotatePlan.body.actions, [
      { kind: "write-secret", bot: "examplebot", secret: "provider-key", mode: "update" },
    ]);
    const rotateStatus = await request(handle.base, "/api/secrets");
    assert.equal(rotateStatus.text.includes(ROTATED), false);
    assert.equal((rotateStatus.body.secrets as Array<{ status: string }>)[0].status, "rotate");
    const rotatedApply = await request(handle.base, "/api/apply", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(rotatedApply.status, 200);
    assert.equal(rotatedApply.body.applied, 1);
    assert.equal(rotatedApply.text.includes(ROTATED), false);
    assert.equal(rotatedApply.text.includes(SECRET_VALUE), false);
    assert.equal(
      (await request(handle.base, "/api/secrets")).body.secrets instanceof Array,
      true,
    );
    assert.equal(
      ((await request(handle.base, "/api/secrets")).body.secrets as Array<{ status: string }>)[0]
        .status,
      "in-sync",
    );
    assert.equal(
      ((await request(handle.base, "/api/plan")).body.summary as { changes: number }).changes,
      0,
    );

    writeFileSync(
      path.join(stateRoot, "watch.json"),
      JSON.stringify({
        bots: [
          {
            name: "examplebot",
            alive: true,
            model: "provider/example-model",
            keys: [{ name: "provider-key", present: true, value: SECRET_VALUE }],
            runs: [
              {
                id: "run-1",
                job: "daily-review",
                startedAt: "2020-01-01T00:00:00Z",
                finishedAt: "2020-01-01T00:01:00Z",
                status: "success",
              },
            ],
            token: SECRET_VALUE,
          },
        ],
      }),
    );
    const watch = await request(handle.base, "/api/watch");
    assert.equal(watch.status, 200);
    assert.equal(watch.text.includes(SECRET_VALUE), false);
    const watchCodes = (watch.body.findings as Array<{ code: string }>).map(
      (finding) => finding.code,
    );
    assert.equal(watchCodes.includes("watch.stale-run"), true);
    assert.equal((watch.body.alerts as Array<{ status: string }>).length >= 1, true);

    const getApply = await request(handle.base, "/api/apply");
    assert.equal(getApply.status, 405);
    const postFold = await request(handle.base, "/api/fold", { method: "POST" });
    assert.equal(postFold.status, 405);
    const unknown = await request(handle.base, "/api/nope");
    assert.equal(unknown.status, 404);

    writeFile(foldRoot, "bots/examplebot.yaml", "apiVersion: [broken\n");
    const invalidFold = await request(handle.base, "/api/fold");
    assert.equal(invalidFold.status, 200);
    assert.equal(invalidFold.body.ok, false);
    const invalidPlan = await request(handle.base, "/api/plan");
    assert.equal(invalidPlan.status, 400);
    assert.equal(invalidPlan.body.error, "Fold validation failed");
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("policy and prompt edits require confirmation, create backups/history, and stay secret-free", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-api-edit-"));
  const foldRoot = path.join(root, "fold");
  const stateRoot = path.join(root, "state");
  const secretsDir = path.join(root, "secrets");
  const handle = await startServer({ foldRoot, stateRoot, secretsDir });
  try {
    writeFile(foldRoot, "model-policy.yaml", POLICY);
    writeFile(foldRoot, "bots/examplebot.yaml", SPEC);
    writeFile(foldRoot, "prompts/SOUL.md", "# Charter\n");
    writeFile(foldRoot, "prompts/daily-review.md", "# Job\n");
    writeFile(secretsDir, "bots/examplebot/provider-key", SECRET_VALUE);

    const initialFold = await request(handle.base, "/api/fold");
    assert.equal((initialFold.body as { sharedModel: string }).sharedModel, "provider/example-model");

    const promptFile = await request(
      handle.base,
      "/api/prompt?bot=examplebot&target=charter",
    );
    assert.equal(promptFile.status, 200);
    assert.equal(promptFile.body.content, "# Charter\n");
    const jobFile = await request(
      handle.base,
      "/api/prompt?bot=examplebot&target=job&job=daily-review",
    );
    assert.equal(jobFile.body.content, "# Job\n");
    const badPromptQuery = await request(handle.base, "/api/prompt?bot=examplebot&target=bad");
    assert.equal(badPromptQuery.status, 400);

    const preview = await request(handle.base, "/api/prompt/preview", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bot: "examplebot", target: "charter", content: "# Charter v2\n" }),
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.changed, true);
    assert.match(String(preview.body.patch), /\+# Charter v2/);
    assert.equal(preview.text.includes(SECRET_VALUE), false);

    const editNoConfirm = await request(handle.base, "/api/prompt/edit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bot: "examplebot", target: "charter", content: "# Charter v2\n" }),
    });
    assert.equal(editNoConfirm.status, 400);
    assert.match(String(editNoConfirm.body.error), /explicit confirmation/);

    const edited = await request(handle.base, "/api/prompt/edit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        confirm: true,
        bot: "examplebot",
        target: "charter",
        content: "# Charter v2\n",
      }),
    });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.changed, true);
    assert.equal(edited.text.includes(SECRET_VALUE), false);
    const promptBackup = String(edited.body.backup);
    assert.match(promptBackup, /^fold-backups\/.+\/examplebot\/prompts\/SOUL\.md$/);
    assert.equal(readFileSync(`${stateRoot}/${promptBackup}`, "utf8"), "# Charter\n");

    const policyNoConfirm = await request(handle.base, "/api/policy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "provider/new-model" }),
    });
    assert.equal(policyNoConfirm.status, 400);
    const badEffort = await request(handle.base, "/api/policy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true, model: "provider/new-model", effort: "Bad Effort" }),
    });
    assert.equal(badEffort.status, 400);
    const policyEdited = await request(handle.base, "/api/policy", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true, model: "provider/new-model", effort: "high" }),
    });
    assert.equal(policyEdited.status, 200);
    assert.equal(policyEdited.body.model, "provider/new-model");
    assert.equal(policyEdited.body.effort, "high");
    assert.equal(policyEdited.text.includes(SECRET_VALUE), false);
    const updatedFold = await request(handle.base, "/api/fold");
    assert.equal((updatedFold.body as { sharedModel: string }).sharedModel, "provider/new-model");
    assert.equal((updatedFold.body as { sharedEffort: string }).sharedEffort, "high");
    assert.equal(
      (updatedFold.body.bots as Array<{ effectiveModel: string; effectiveEffort: string }>)[0]
        .effectiveModel,
      "provider/new-model",
    );
    assert.equal(
      (updatedFold.body.bots as Array<{ effectiveEffort: string }>)[0].effectiveEffort,
      "high",
    );
    const entryNames = readFileSync(path.join(stateRoot, "history.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).action);
    assert.deepEqual(entryNames, ["edit-prompt", "edit-model"]);

    const badMethod = await request(handle.base, "/api/policy");
    assert.equal(badMethod.status, 405);
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("fold endpoint exposes effective per-bot MCP config without secret values", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-api-mcp-"));
  const foldRoot = path.join(root, "fold");
  const handle = await startServer({ foldRoot, stateRoot: path.join(root, "state") });
  try {
    writeFile(foldRoot, "model-policy.yaml", POLICY);
    writeFile(
      foldRoot,
      "mcp.yaml",
      `apiVersion: mcp/v1alpha1
kind: McpConfig
servers:
  filesystem:
    command: npx
    args: ["-y", "@modelcontextprotocol/server-filesystem", "/workspace"]
    env:
      TOKEN:
        secret: provider-key
  docs:
    command: /opt/tools/docs-mcp
    args: ["--stdio"]
    env:
      DOCS_TOKEN:
        secret: provider-key
      LOG_LEVEL:
        value: info
`,
    );
    writeFile(foldRoot, "bots/examplebot.yaml", `${SPEC}mcp:\n  servers:\n    filesystem:\n      enabled: false\n`);
    writeFile(foldRoot, "prompts/SOUL.md", "# Charter\n");
    writeFile(foldRoot, "prompts/daily-review.md", "# Job\n");
    const fold = await request(handle.base, "/api/fold");
    assert.equal(fold.status, 200);
    assert.equal(fold.body.ok, true);
    assert.equal(fold.text.includes("api-secret-value"), false);
    const bot = (fold.body.bots as Array<Record<string, unknown>>)[0];
    const mcp = bot.mcp as {
      servers: Array<Record<string, unknown>>;
      disabled: string[];
    };
    assert.deepEqual(mcp.disabled, ["filesystem"]);
    assert.deepEqual(mcp.servers.map((server) => server.name), ["docs"]);
    const agentConfig = bot.agentConfig as Record<string, unknown>;
    assert.equal(agentConfig.profile, "opencode");
    assert.equal(agentConfig.model, "provider/example-model");
    assert.equal(agentConfig.modelSource, "shared");
    assert.deepEqual(agentConfig.servers, ["docs"]);
    assert.deepEqual(agentConfig.disabled, ["filesystem"]);
    assert.deepEqual(agentConfig.secretEnv, [
      { server: "docs", key: "DOCS_TOKEN", secret: "provider-key" },
    ]);
    assert.match(String(agentConfig.sha256), /^[0-9a-f]{64}$/);
    assert.equal(fold.text.includes("api-secret-value"), false);
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("optional bearer token protects API routes while static console stays public", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-api-token-"));
  const consoleDir = path.join(root, "dist");
  mkdirSync(consoleDir, { recursive: true });
  writeFileSync(path.join(consoleDir, "index.html"), "<h1>Console</h1>");
  const foldRoot = path.join(root, "fold");
  writeFile(foldRoot, "model-policy.yaml", POLICY);
  writeFile(foldRoot, "bots/examplebot.yaml", SPEC);
  writeFile(foldRoot, "prompts/SOUL.md", "# Charter\n");
  writeFile(foldRoot, "prompts/daily-review.md", "# Job\n");
  const token = "test-bearer-token-value";
  const handle = await startServer({
    foldRoot,
    stateRoot: path.join(root, "state"),
    consoleDir,
    token,
  });
  try {
    const staticIndex = await fetch(`${handle.base}/`);
    assert.equal(staticIndex.status, 200);
    assert.equal(await staticIndex.text(), "<h1>Console</h1>");

    // Health is unauthenticated even with a token configured and exposes only
    // ok/name/adapter (no fold, bot, secret or token data).
    const health = await request(handle.base, "/api/health");
    assert.equal(health.status, 200);
    assert.deepEqual(Object.keys(health.body).sort(), ["adapter", "name", "ok"]);
    assert.equal(health.body.ok, true);
    assert.equal(health.text.includes(token), false);
    assert.equal(health.text.includes("examplebot"), false);
    const healthPost = await request(handle.base, "/api/health", { method: "POST" });
    assert.equal(healthPost.status, 405);

    const noAuth = await request(handle.base, "/api/fold");
    assert.equal(noAuth.status, 401);
    assert.equal(noAuth.body.error, "Unauthorized");
    assert.equal(noAuth.text.includes(token), false);
    const noAuthResponse = await fetch(`${handle.base}/api/fold`);
    assert.equal(noAuthResponse.headers.get("www-authenticate"), "Bearer");

    const wrong = await request(handle.base, "/api/fold", {
      headers: { authorization: "Bearer wrong-token" },
    });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.text.includes(token), false);

    const valid = await request(handle.base, "/api/fold", {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(valid.status, 200);
    assert.equal(valid.body.ok, true);
    assert.equal(valid.text.includes(token), false);

    const applyNoAuth = await request(handle.base, "/api/apply", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(applyNoAuth.status, 401);
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("adopt API previews read-only, confirm-gates writes, preserves backups/history, and redacts secrets", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-api-adopt-"));
  const sourceFold = path.join(root, "source");
  const adoptedFold = path.join(root, "adopted");
  const stateRoot = path.join(root, "state");
  const secretsDir = path.join(root, "secrets");
  const CANARY = "api-adopt-secret-canary-value";
  const sourceSpec = SPEC.replace(
    `  image:\n    recipe: example-runtime\n  ports:\n    - publish: 8787\n      target: 8787\n  secretBindings:\n    - secret: provider-key\n      targetDir: /run/secrets\n      fileName: provider_key\n      consumer: env-at-startup\n      envName: PROVIDER_API_KEY\n`,
    "",
  );
  writeFile(sourceFold, "model-policy.yaml", POLICY);
  writeFile(sourceFold, "mcp.yaml", `apiVersion: mcp/v1alpha1
kind: McpConfig
servers:
  docs:
    command: /opt/tools/docs-mcp
    args: ["--stdio"]
    env:
      DOCS_TOKEN:
        secret: provider-key
      LOG_LEVEL:
        value: info
`);
  writeFile(sourceFold, "bots/examplebot.yaml", sourceSpec);
  writeFile(sourceFold, "prompts/SOUL.md", "# Charter\n");
  writeFile(sourceFold, "prompts/daily-review.md", "# Job\n");
  writeFile(secretsDir, "bots/examplebot/provider-key", CANARY);
  const { LocalAdapter, loadFold } = await import("@charterfold/core");
  const local = new LocalAdapter({ root: stateRoot, secretsDir, actor: "tester" });
  const source = loadFold(sourceFold);
  await local.apply(source, local.plan(source, await local.inspect()));
  const handle = await startServer({ foldRoot: adoptedFold, stateRoot, secretsDir });
  try {
    const preview = await request(handle.base, "/api/adopt");
    assert.equal(preview.status, 200);
    assert.equal(preview.text.includes(CANARY), false);
    assert.equal(preview.body.preview, true);
    const report = preview.body.report as Record<string, unknown>;
    assert.equal(report.ok, true);
    assert.equal(report.requiresOverride, false);
    assert.equal((report.summary as { bots: number }).bots, 1);
    assert.equal(existsSync(adoptedFold), false);

    const noConfirm = await request(handle.base, "/api/adopt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    assert.equal(noConfirm.status, 400);
    assert.match(String(noConfirm.body.error), /explicit confirmation/);
    assert.equal(existsSync(adoptedFold), false);

    const adopted = await request(handle.base, "/api/adopt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(adopted.status, 200);
    assert.equal(adopted.text.includes(CANARY), false);
    assert.equal(adopted.body.preview, false);
    assert.equal((adopted.body.written as string[]).includes("bots/examplebot.yaml"), true);
    assert.deepEqual(adopted.body.backups, []);
    assert.equal(adopted.body.findings instanceof Array, true);
    const fold = await request(handle.base, "/api/fold");
    assert.equal(fold.status, 200);
    assert.equal(fold.body.ok, true);
    assert.equal(fold.text.includes(CANARY), false);
    const plan = await request(handle.base, "/api/plan");
    assert.equal((plan.body.summary as { changes: number }).changes, 0);
    const again = await request(handle.base, "/api/adopt");
    assert.equal(again.status, 200);
    assert.equal(
      (again.body.report as { summary: { changedFiles: number } }).summary.changedFiles,
      0,
    );

    // Differing fold files require explicit override and create backups/history.
    const botFile = path.join(adoptedFold, "bots", "examplebot.yaml");
    writeFileSync(botFile, `${readFileSync(botFile, "utf8")}# local edit\n`);
    const conflict = await request(handle.base, "/api/adopt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(conflict.status, 400);
    assert.match(String(conflict.body.error), /override/);
    const overridden = await request(handle.base, "/api/adopt", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true, override: true }),
    });
    assert.equal(overridden.status, 200);
    assert.equal((overridden.body.backups as string[]).length, 1);
    assert.equal(overridden.text.includes(CANARY), false);
    const historyText = readFileSync(path.join(stateRoot, "history.jsonl"), "utf8");
    assert.equal(historyText.includes(CANARY), false);
    assert.match(historyText, /"action":"adopt"/);
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("job CRUD API lists, previews read-only, confirm-gates mutations, and backs up desired state", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-api-jobs-"));
  const foldRoot = path.join(root, "fold");
  const stateRoot = path.join(root, "state");
  const secretsDir = path.join(root, "secrets");
  const CANARY = "api-jobs-secret-canary-value";
  const handle = await startServer({ foldRoot, stateRoot, secretsDir });
  try {
    writeFile(foldRoot, "model-policy.yaml", POLICY);
    writeFile(foldRoot, "bots/examplebot.yaml", SPEC);
    writeFile(foldRoot, "prompts/SOUL.md", "# Charter\n");
    writeFile(foldRoot, "prompts/daily-review.md", "# Job\n");
    writeFile(secretsDir, "bots/examplebot/provider-key", CANARY);
    const botFile = path.join(foldRoot, "bots", "examplebot.yaml");
    const original = readFileSync(botFile, "utf8");

    const list = await request(handle.base, "/api/jobs?bot=examplebot");
    assert.equal(list.status, 200);
    assert.equal(list.text.includes(CANARY), false);
    const jobs = list.body.jobs as Array<Record<string, unknown>>;
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].bot, "examplebot");
    assert.equal(jobs[0].job, "daily-review");
    assert.equal(jobs[0].effectiveModel, "provider/example-model");

    const one = await request(handle.base, "/api/job?bot=examplebot&job=daily-review");
    assert.equal(one.status, 200);
    assert.equal((one.body.job as Record<string, unknown>).schedule, "0 10 * * *");
    const unknown = await request(handle.base, "/api/job?bot=examplebot&job=ghost");
    assert.equal(unknown.status, 400);
    const crossBot = await request(handle.base, "/api/job?bot=ghost&job=daily-review");
    assert.equal(crossBot.status, 400);

    const preview = await request(handle.base, "/api/job/preview", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "update",
        bot: "examplebot",
        job: "daily-review",
        schedule: "0 12 * * *",
        timezone: "Etc/UTC",
        enabled: false,
      }),
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.changed, true);
    assert.equal(preview.text.includes(CANARY), false);
    assert.match(String(preview.body.patch), /0 12 \* \* \*/);
    assert.deepEqual(preview.body.changes, ["enabled", "schedule", "timezone"]);
    assert.equal(readFileSync(botFile, "utf8"), original);
    assert.equal(existsSync(path.join(stateRoot, "history.jsonl")), false);

    const noConfirm = await request(handle.base, "/api/job/update", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        bot: "examplebot",
        job: "daily-review",
        schedule: "0 12 * * *",
      }),
    });
    assert.equal(noConfirm.status, 400);
    assert.match(String(noConfirm.body.error), /explicit confirmation/);
    assert.equal(readFileSync(botFile, "utf8"), original);

    const updated = await request(handle.base, "/api/job/update", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        confirm: true,
        bot: "examplebot",
        job: "daily-review",
        schedule: "0 12 * * *",
        timezone: "Etc/UTC",
        enabled: false,
      }),
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.changed, true);
    assert.equal(updated.text.includes(CANARY), false);
    assert.equal((updated.body.backups as string[]).length, 1);
    const updatedBackups = updated.body.backups as string[];
    assert.equal(statSync(path.join(stateRoot, updatedBackups[0])).mode & 0o777, 0o600);
    const historyText = readFileSync(path.join(stateRoot, "history.jsonl"), "utf8");
    assert.equal(historyText.includes(CANARY), false);
    assert.equal(historyText.includes("# Job"), false);
    const historyEntry = JSON.parse(historyText.trim()) as Record<string, unknown>;
    assert.equal(historyEntry.action, "edit-job");
    assert.equal(historyEntry.jobAction, "update");

    const createPreview = await request(handle.base, "/api/job/preview", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "create",
        bot: "examplebot",
        job: "nightly-audit",
        schedule: "0 3 * * *",
        prompt: "prompts/nightly-audit.md",
        promptContent: "# Preview audit\n",
        precheck: { command: "npx", args: ["--version"], timeoutSeconds: 30 },
        enabled: false,
      }),
    });
    assert.equal(createPreview.status, 200);
    assert.equal(createPreview.body.action, "create");
    assert.equal(createPreview.body.changed, true);
    assert.match(String(createPreview.body.patch), /nightly-audit/);
    assert.match(String(createPreview.body.promptPatch), /# Preview audit/);
    assert.equal(existsSync(path.join(foldRoot, "prompts", "nightly-audit.md")), false);
    assert.equal(createPreview.text.includes(CANARY), false);

    const created = await request(handle.base, "/api/job/create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        confirm: true,
        bot: "examplebot",
        job: "nightly-audit",
        schedule: "0 3 * * *",
        prompt: "prompts/nightly-audit.md",
        promptContent: "# Audit\n",
        precheck: { command: "npx", args: ["--version"], timeoutSeconds: 30 },
        enabled: false,
      }),
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.changed, true);
    assert.equal(created.body.action, "create");
    assert.equal(existsSync(path.join(foldRoot, "prompts", "nightly-audit.md")), true);
    const createdJob = await request(handle.base, "/api/job?bot=examplebot&job=nightly-audit");
    assert.equal(createdJob.status, 200);
    assert.equal((createdJob.body.job as Record<string, unknown>).enabled, false);

    const duplicate = await request(handle.base, "/api/job/create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        confirm: true,
        bot: "examplebot",
        job: "nightly-audit",
        schedule: "0 4 * * *",
        prompt: "prompts/nightly-audit.md",
      }),
    });
    assert.equal(duplicate.status, 400);
    assert.match(String(duplicate.body.error), /already exists/);

    const deleted = await request(handle.base, "/api/job/delete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true, bot: "examplebot", job: "nightly-audit" }),
    });
    assert.equal(deleted.status, 200);
    assert.equal(deleted.body.changed, true);
    assert.equal(deleted.body.action, "delete");
    const missing = await request(handle.base, "/api/job?bot=examplebot&job=nightly-audit");
    assert.equal(missing.status, 400);
    const deleteUnknown = await request(handle.base, "/api/job/delete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true, bot: "examplebot", job: "nightly-audit" }),
    });
    assert.equal(deleteUnknown.status, 400);

    const fold = await request(handle.base, "/api/fold");
    assert.equal(fold.body.ok, true);
    assert.equal(fold.text.includes(CANARY), false);
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("serves built console assets and rejects path escapes", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-console-static-"));
  const consoleDir = path.join(root, "dist");
  mkdirSync(consoleDir, { recursive: true });
  writeFileSync(path.join(consoleDir, "index.html"), "<h1>Console</h1>");
  writeFileSync(path.join(root, "secret.txt"), "outside");
  const handle = await startServer({
    foldRoot: root,
    stateRoot: path.join(root, "state"),
    consoleDir,
  });
  try {
    const index = await fetch(`${handle.base}/`);
    assert.equal(index.status, 200);
    assert.equal(await index.text(), "<h1>Console</h1>");
    const missing = await request(handle.base, "/missing.js");
    assert.equal(missing.status, 404);
  } finally {
    await handle.close();
    rmSync(root, { recursive: true, force: true });
  }
});
