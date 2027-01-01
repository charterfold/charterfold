import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { HttpApiBackend, LocalBackend } from "../src/backend.ts";
import { createMcpHttpServer } from "../src/http.ts";
import { handleMcpMessage, handleMcpPayload } from "../src/protocol.ts";
import type { McpContext } from "../src/protocol.ts";
import { createCharterfoldServer } from "../../server/src/server.ts";
import type { RewriteBotInput, RewriteProvider } from "@charterfold/core";

const SECRET_VALUE = "mcp-secret-canary-should-never-leak";
const API_TOKEN = "mcp-api-token-canary-should-never-leak";
const HTTP_TOKEN = "mcp-http-token-canary-should-never-leak";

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

function writeFile(root: string, relative: string, content: string): void {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function makeFixture() {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-mcp-"));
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

function localContext(
  fixture: ReturnType<typeof makeFixture>,
  options: { enableMutations?: boolean; rewriteProvider?: RewriteProvider } = {},
): McpContext {
  return {
    backend: new LocalBackend({
      foldRoot: fixture.foldRoot,
      stateRoot: fixture.stateRoot,
      secretsDir: fixture.secretsDir,
      ...(options.rewriteProvider !== undefined
        ? { rewriteProvider: options.rewriteProvider }
        : {}),
    }),
    enableMutations: options.enableMutations === true,
  };
}

function toolResult(response: Record<string, unknown> | null): {
  isError: boolean;
  text: string;
  data: unknown;
} {
  assert.ok(response !== null);
  assert.equal(response.jsonrpc, "2.0");
  const result = response.result as Record<string, unknown>;
  const content = result.content as Array<{ type: string; text: string }>;
  assert.equal(content[0]?.type, "text");
  const text = content[0]?.text ?? "";
  let data: unknown = null;
  if (result.isError !== true) {
    data = JSON.parse(text) as unknown;
  }
  return { isError: result.isError === true, text, data };
}

async function callTool(
  context: McpContext,
  id: number,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ isError: boolean; text: string; data: unknown }> {
  const response = await handleMcpMessage(
    {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    },
    context,
  );
  return toolResult(response);
}

function fakeRewriteProvider(seen: RewriteBotInput[]): RewriteProvider {
  return {
    complete(input) {
      seen.push(input);
      return {
        summary: "Rewritten",
        items: input.targets.map((target) => ({
          target: target.target,
          ...(target.job !== undefined ? { job: target.job } : {}),
          summary: "Clarified",
          content: `${target.content.trimEnd()}\n# proposed\n`,
        })),
      };
    },
  };
}

test("lists read-only tools by default and omits mutating tools until opt-in", async () => {
  const context: McpContext = {
    backend: {
      fold: async () => ({}),
    } as unknown as LocalBackend,
    enableMutations: false,
  };
  const init = await handleMcpMessage(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    },
    context,
  );
  assert.ok(init !== null);
  const initResult = init.result as Record<string, unknown>;
  assert.equal(initResult.protocolVersion, "2025-06-18");
  assert.equal((initResult.serverInfo as Record<string, unknown>).name, "charterfold");
  const initialized = await handleMcpMessage(
    { jsonrpc: "2.0", method: "notifications/initialized" },
    context,
  );
  assert.equal(initialized, null);

  const list = await handleMcpMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" }, context);
  const tools = ((list?.result as Record<string, unknown>).tools ?? []) as Array<{
    name: string;
    inputSchema: Record<string, unknown>;
  }>;
  const names = tools.map((tool) => tool.name);
  for (const expected of [
    "charterfold_orca_runtime_status",
    "charterfold_orca_runtime_preview",
    "charterfold_fold",
    "charterfold_validate",
    "charterfold_list",
    "charterfold_effective",
    "charterfold_plan",
    "charterfold_models",
    "charterfold_prompt_read",
    "charterfold_prompt_diff",
    "charterfold_prompt_rewrite_preview",
    "charterfold_jobs_list",
    "charterfold_job_get",
    "charterfold_job_preview",
    "charterfold_bot_remove_preview",
    "charterfold_history",
    "charterfold_secrets",
    "charterfold_status",
    "charterfold_watch",
    "charterfold_adopt_preview",
  ]) {
    assert.ok(names.includes(expected), `missing read-only tool ${expected}`);
  }
  for (const mutation of [
    "charterfold_orca_runtime_update",
    "charterfold_apply",
    "charterfold_policy_edit",
    "charterfold_prompt_edit",
    "charterfold_prompt_restore",
    "charterfold_prompt_rewrite_apply",
    "charterfold_adopt",
    "charterfold_job_create",
    "charterfold_job_update",
    "charterfold_job_delete",
    "charterfold_bot_restart",
    "charterfold_bot_remove",
  ]) {
    assert.equal(names.includes(mutation), false, `unexpected mutation tool ${mutation}`);
  }
  assert.equal(tools.every((tool) => tool.inputSchema.type === "object"), true);

  const enabled = await handleMcpMessage(
    { jsonrpc: "2.0", id: 3, method: "tools/list" },
    { ...context, enableMutations: true },
  );
  const enabledNames = (
    ((enabled?.result as Record<string, unknown>).tools ?? []) as Array<{ name: string }>
  ).map((tool) => tool.name);
  assert.ok(enabledNames.includes("charterfold_apply"));
  assert.ok(enabledNames.includes("charterfold_orca_runtime_update"));
  assert.ok(enabledNames.includes("charterfold_job_delete"));
  assert.ok(enabledNames.includes("charterfold_bot_restart"));
  assert.ok(enabledNames.includes("charterfold_bot_remove"));
  const removeTool = (list?.result as { tools?: Array<{ name: string; inputSchema: { properties?: Record<string, unknown>; required?: string[] } }> }).tools?.find(
    (tool) => tool.name === "charterfold_bot_remove_preview",
  );
  assert.ok(removeTool);
  assert.deepEqual(removeTool.inputSchema.required, ["bot"]);

  const unknown = await handleMcpMessage(
    { jsonrpc: "2.0", id: 4, method: "not/a/method" },
    context,
  );
  assert.equal((unknown?.error as Record<string, unknown>).code, -32601);
});

test("read-only tools inspect fixture metadata without leaking secret values", async () => {
  const fixture = makeFixture();
  const seen: RewriteBotInput[] = [];
  const context = localContext(fixture, {
    rewriteProvider: fakeRewriteProvider(seen),
  });
  try {
    const validate = await callTool(context, 1, "charterfold_validate");
    assert.equal(validate.isError, false);
    assert.equal((validate.data as Record<string, unknown>).ok, true);
    assert.equal(validate.text.includes(SECRET_VALUE), false);

    const fold = await callTool(context, 2, "charterfold_fold");
    assert.equal(fold.text.includes(SECRET_VALUE), false);
    const foldData = fold.data as Record<string, unknown>;
    const bots = foldData.bots as Array<Record<string, unknown>>;
    assert.equal(bots[0].name, "examplebot");
    assert.equal(bots[0].effectiveModel, "provider/example-model");
    assert.equal(bots[0].effectiveEffort, "high");
    assert.deepEqual(bots[0].secrets, ["provider-key"]);

    const list = await callTool(context, 3, "charterfold_list");
    const listBots = (list.data as Record<string, unknown>).bots as Array<Record<string, unknown>>;
    assert.deepEqual(listBots[0].jobs, ["daily-review"]);
    assert.equal(list.text.includes(SECRET_VALUE), false);

    const effective = await callTool(context, 4, "charterfold_effective", { bot: "examplebot" });
    assert.equal(((effective.data as Record<string, unknown>).summary as Record<string, unknown>).bots, 1);

    const plan = await callTool(context, 5, "charterfold_plan");
    assert.equal(plan.isError, false);
    assert.ok(((plan.data as Record<string, unknown>).actions as unknown[]).length > 0);

    const models = await callTool(context, 6, "charterfold_models");
    assert.equal((models.data as Record<string, unknown>).ok, true);

    const prompt = await callTool(context, 7, "charterfold_prompt_read", {
      bot: "examplebot",
      target: "charter",
    });
    assert.equal((prompt.data as Record<string, unknown>).content, "# Charter\nbe helpful\n");

    const diff = await callTool(context, 8, "charterfold_prompt_diff");
    const diffs = (diff.data as Record<string, unknown>).diffs as Array<Record<string, unknown>>;
    assert.equal(diffs.length, 2);
    assert.equal(diffs[0].status, "missing-live");

    const rewrite = await callTool(context, 9, "charterfold_prompt_rewrite_preview", {
      instruction: "Tighten the prompts",
      mode: "rewrite",
      target: "both",
      bots: ["examplebot"],
    });
    assert.equal(rewrite.isError, false);
    assert.equal((rewrite.data as Record<string, unknown>).preview, true);
    assert.equal(seen.length, 1);
    assert.equal(
      readFileSync(path.join(fixture.foldRoot, "prompts/SOUL.md"), "utf8"),
      "# Charter\nbe helpful\n",
    );

    const jobs = await callTool(context, 10, "charterfold_jobs_list");
    assert.equal(((jobs.data as Record<string, unknown>).summary as Record<string, unknown>).total, 1);
    const job = await callTool(context, 11, "charterfold_job_get", {
      bot: "examplebot",
      job: "daily-review",
    });
    assert.equal((job.data as Record<string, unknown>).ok, true);

    const preview = await callTool(context, 12, "charterfold_job_preview", {
      action: "create",
      bot: "examplebot",
      job: "nightly",
      schedule: "0 23 * * *",
      prompt: "prompts/nightly.md",
      promptContent: "# Nightly\n",
    });
    assert.equal(preview.isError, false);
    assert.equal((preview.data as Record<string, unknown>).changed, true);

    const history = await callTool(context, 13, "charterfold_history");
    assert.deepEqual((history.data as Record<string, unknown>).history, []);

    const secrets = await callTool(context, 14, "charterfold_secrets");
    assert.equal(secrets.text.includes(SECRET_VALUE), false);
    assert.equal((secrets.data as Record<string, unknown>).ok, true);

    const status = await callTool(context, 15, "charterfold_status");
    assert.equal(status.isError, false);
    assert.ok(Array.isArray((status.data as Record<string, unknown>).findings));

    const watch = await callTool(context, 16, "charterfold_watch");
    assert.equal(watch.isError, false);
    assert.ok(Array.isArray((watch.data as Record<string, unknown>).alerts));

    const adopt = await callTool(context, 17, "charterfold_adopt_preview");
    assert.equal(adopt.isError, false);
    assert.equal((adopt.data as Record<string, unknown>).preview, true);
    assert.equal(adopt.text.includes(SECRET_VALUE), false);

    const unknown = await callTool(context, 18, "charterfold_nope");
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /Unknown tool/);
  } finally {
    fixture.cleanup();
  }
});

test("bot restart tool is opt-in, confirm-gated, and reports unsupported adapters clearly", async () => {
  const fixture = makeFixture();
  const disabled = localContext(fixture);
  const enabled = localContext(fixture, { enableMutations: true });
  try {
    const disabledCall = await callTool(disabled, 1, "charterfold_bot_restart", {
      bot: "examplebot",
      confirm: true,
    });
    assert.equal(disabledCall.isError, true);
    assert.match(disabledCall.text, /disabled by default/);
    const unconfirmed = await callTool(enabled, 2, "charterfold_bot_restart", {
      bot: "examplebot",
    });
    assert.equal(unconfirmed.isError, true);
    assert.match(unconfirmed.text, /requires explicit confirmation/);
    const unsupported = await callTool(enabled, 3, "charterfold_bot_restart", {
      bot: "examplebot",
      confirm: true,
    });
    assert.equal(unsupported.isError, true);
    assert.match(unsupported.text, /Restart is unavailable for the local adapter/);
    assert.equal(unsupported.text.includes(SECRET_VALUE), false);
    const missing = await callTool(enabled, 4, "charterfold_bot_restart", {
      bot: "missingbot",
      confirm: true,
    });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /not found in fold/);
  } finally {
    fixture.cleanup();
  }
});

test("bot remove tools preview read-only, confirm-gate, back up and clean fold state", async () => {
  const fixture = makeFixture();
  const disabled = localContext(fixture);
  const enabled = localContext(fixture, { enableMutations: true });
  try {
    const preview = await callTool(disabled, 1, "charterfold_bot_remove_preview", {
      bot: "examplebot",
    });
    assert.equal(preview.isError, false);
    const previewData = preview.data as Record<string, unknown>;
    assert.equal(previewData.preview, true);
    assert.deepEqual(
      (previewData.files as Array<{ path: string }>).map((file) => file.path),
      ["bots/examplebot.yaml", "prompts/SOUL.md", "prompts/daily-review.md"],
    );
    const secretsPreview = previewData.secrets as Record<string, unknown>;
    assert.equal(secretsPreview.remove, true);
    assert.equal(secretsPreview.configured, true);
    assert.equal(secretsPreview.count, 1);
    assert.deepEqual(secretsPreview.files, [
      {
        name: "provider-key",
        source: "bots/examplebot/provider-key",
        declared: true,
        exists: true,
      },
    ]);
    const runtimePreview = previewData.runtime as Record<string, unknown>;
    assert.equal(runtimePreview.remove, true);
    assert.equal(runtimePreview.adapter, "local");
    assert.equal(runtimePreview.exists, false);
    assert.equal(runtimePreview.action, "none");
    assert.equal(preview.text.includes(SECRET_VALUE), false);
    assert.equal(readFileSync(path.join(fixture.foldRoot, "bots/examplebot.yaml"), "utf8").includes("examplebot"), true);

    const keepPreview = await callTool(disabled, 1, "charterfold_bot_remove_preview", {
      bot: "examplebot",
      removeRuntime: false,
      removeSecrets: false,
    });
    assert.equal(keepPreview.isError, false);
    const keepData = keepPreview.data as Record<string, unknown>;
    assert.equal((keepData.secrets as Record<string, unknown>).remove, false);
    assert.match(String((keepData.secrets as Record<string, unknown>).message), /kept/);
    assert.equal((keepData.runtime as Record<string, unknown>).remove, false);

    const disabledCall = await callTool(disabled, 2, "charterfold_bot_remove", {
      bot: "examplebot",
      confirm: true,
    });
    assert.equal(disabledCall.isError, true);
    assert.match(disabledCall.text, /disabled by default/);

    const unconfirmed = await callTool(enabled, 3, "charterfold_bot_remove", {
      bot: "examplebot",
    });
    assert.equal(unconfirmed.isError, true);
    assert.match(unconfirmed.text, /requires explicit confirmation/);
    assert.equal(readFileSync(path.join(fixture.foldRoot, "bots/examplebot.yaml"), "utf8").includes("examplebot"), true);

    const missing = await callTool(enabled, 4, "charterfold_bot_remove_preview", {
      bot: "missingbot",
    });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /not found in fold/);

    const removed = await callTool(enabled, 5, "charterfold_bot_remove", {
      bot: "examplebot",
      confirm: true,
    });
    assert.equal(removed.isError, false);
    const removedData = removed.data as Record<string, unknown>;
    assert.equal(removedData.preview, false);
    assert.equal(removed.text.includes(SECRET_VALUE), false);
    assert.equal(existsSync(path.join(fixture.foldRoot, "bots/examplebot.yaml")), false);
    assert.equal(existsSync(path.join(fixture.foldRoot, "prompts/SOUL.md")), false);
    assert.equal(existsSync(path.join(fixture.foldRoot, "prompts/daily-review.md")), false);
    assert.equal((removedData.secrets as Record<string, unknown>).deleted, true);
    assert.equal(existsSync(path.join(fixture.secretsDir, "bots/examplebot/provider-key")), false);
    assert.equal((removedData.runtime as Record<string, unknown>).removed, false);
    const backups = removedData.backups as string[];
    assert.equal(backups.length, 3);
    for (const backup of backups) {
      assert.equal(existsSync(path.join(fixture.stateRoot, backup)), true);
    }
    assert.equal(removed.text.includes(SECRET_VALUE), false);
    const history = await callTool(enabled, 6, "charterfold_history");
    const entries = (history.data as { history: Array<Record<string, unknown>> }).history;
    assert.equal(entries[0].action, "remove-bot");
    assert.equal(history.text.includes(SECRET_VALUE), false);
  } finally {
    fixture.cleanup();
  }
});

test("mutations are opt-in, confirm-gated, backed up and secret-free", async () => {
  const fixture = makeFixture();
  const disabled = localContext(fixture);
  const enabled = localContext(fixture, { enableMutations: true });
  try {
    const policyBefore = readFileSync(path.join(fixture.foldRoot, "model-policy.yaml"), "utf8");

    const disabledApply = await callTool(disabled, 1, "charterfold_apply", { confirm: true });
    assert.equal(disabledApply.isError, true);
    assert.match(disabledApply.text, /disabled by default/);
    assert.equal(readFileSync(path.join(fixture.foldRoot, "model-policy.yaml"), "utf8"), policyBefore);

    const disabledPolicy = await callTool(disabled, 2, "charterfold_policy_edit", {
      model: "provider/other-model",
      confirm: true,
    });
    assert.equal(disabledPolicy.isError, true);
    assert.match(disabledPolicy.text, /disabled by default/);

    const unconfirmed = await callTool(enabled, 3, "charterfold_policy_edit", {
      model: "provider/other-model",
    });
    assert.equal(unconfirmed.isError, true);
    assert.match(unconfirmed.text, /requires explicit confirmation/);
    assert.equal(readFileSync(path.join(fixture.foldRoot, "model-policy.yaml"), "utf8"), policyBefore);

    const policyEdit = await callTool(enabled, 4, "charterfold_policy_edit", {
      model: "provider/other-model",
      effort: "low",
      confirm: true,
    });
    assert.equal(policyEdit.isError, false);
    assert.equal((policyEdit.data as Record<string, unknown>).changed, true);
    assert.equal(policyEdit.text.includes(SECRET_VALUE), false);
    const policyText = readFileSync(path.join(fixture.foldRoot, "model-policy.yaml"), "utf8");
    assert.match(policyText, /model: provider\/other-model/);
    assert.match(policyText, /effort: low/);

    const promptEdit = await callTool(enabled, 5, "charterfold_prompt_edit", {
      bot: "examplebot",
      target: "charter",
      content: "# Updated Charter\n",
      confirm: true,
    });
    assert.equal(promptEdit.isError, false);
    assert.equal(
      readFileSync(path.join(fixture.foldRoot, "prompts/SOUL.md"), "utf8"),
      "# Updated Charter\n",
    );

    const badPath = await callTool(enabled, 6, "charterfold_prompt_edit", {
      bot: "../outside",
      target: "charter",
      content: "escape",
      confirm: true,
    });
    assert.equal(badPath.isError, true);
    assert.match(badPath.text, /not found/);

    const jobPreview = await callTool(enabled, 7, "charterfold_job_preview", {
      action: "create",
      bot: "examplebot",
      job: "nightly",
      schedule: "0 23 * * *",
      prompt: "prompts/nightly.md",
      promptContent: "# Nightly\n",
    });
    assert.equal(jobPreview.isError, false);
    assert.equal(jobPreview.text.includes(SECRET_VALUE), false);

    const jobUnconfirmed = await callTool(enabled, 8, "charterfold_job_create", {
      bot: "examplebot",
      job: "nightly",
      schedule: "0 23 * * *",
      prompt: "prompts/nightly.md",
      promptContent: "# Nightly\n",
    });
    assert.equal(jobUnconfirmed.isError, true);

    const jobCreate = await callTool(enabled, 9, "charterfold_job_create", {
      bot: "examplebot",
      job: "nightly",
      schedule: "0 23 * * *",
      prompt: "prompts/nightly.md",
      promptContent: "# Nightly\n",
      confirm: true,
    });
    assert.equal(jobCreate.isError, false);
    assert.equal(
      readFileSync(path.join(fixture.foldRoot, "prompts/nightly.md"), "utf8"),
      "# Nightly\n",
    );
    const specAfterCreate = readFileSync(
      path.join(fixture.foldRoot, "bots/examplebot.yaml"),
      "utf8",
    );
    assert.match(specAfterCreate, /nightly/);

    const jobUpdate = await callTool(enabled, 10, "charterfold_job_update", {
      bot: "examplebot",
      job: "nightly",
      schedule: "0 22 * * *",
      confirm: true,
    });
    assert.equal(jobUpdate.isError, false);
    assert.match(
      readFileSync(path.join(fixture.foldRoot, "bots/examplebot.yaml"), "utf8"),
      /0 22 \* \* \*/,
    );

    const jobDelete = await callTool(enabled, 11, "charterfold_job_delete", {
      bot: "examplebot",
      job: "nightly",
      confirm: true,
    });
    assert.equal(jobDelete.isError, false);
    assert.doesNotMatch(
      readFileSync(path.join(fixture.foldRoot, "bots/examplebot.yaml"), "utf8"),
      /nightly/,
    );

    const apply = await callTool(enabled, 12, "charterfold_apply", { confirm: true });
    assert.equal(apply.isError, false);
    assert.equal(apply.text.includes(SECRET_VALUE), false);
    assert.equal(
      readFileSync(path.join(fixture.stateRoot, "bots/examplebot/secrets/provider-key"), "utf8"),
      SECRET_VALUE,
    );

    const promptEditAgain = await callTool(enabled, 13, "charterfold_prompt_edit", {
      bot: "examplebot",
      target: "charter",
      content: "# Second Charter\n",
      confirm: true,
    });
    assert.equal(promptEditAgain.isError, false);
    const applyAgain = await callTool(enabled, 14, "charterfold_apply", { confirm: true });
    assert.equal(applyAgain.isError, false);

    const restoreUnconfirmed = await callTool(enabled, 15, "charterfold_prompt_restore", {
      bot: "examplebot",
    });
    assert.equal(restoreUnconfirmed.isError, true);

    const restore = await callTool(enabled, 16, "charterfold_prompt_restore", {
      bot: "examplebot",
      confirm: true,
    });
    assert.equal(restore.isError, false);
    assert.equal(
      readFileSync(
        path.join(fixture.stateRoot, "bots/examplebot/files/prompts/SOUL.md"),
        "utf8",
      ),
      "# Updated Charter\n",
    );

    const history = await callTool(enabled, 17, "charterfold_history");
    const historyData = history.data as {
      history: Array<Record<string, unknown>>;
    };
    const actions = historyData.history.map((entry) => entry.action);
    assert.ok(actions.includes("edit-model"));
    assert.ok(actions.includes("edit-prompt"));
    assert.ok(actions.includes("edit-job"));
    assert.ok(actions.includes("apply"));
    assert.ok(actions.includes("restore"));
    assert.equal(history.text.includes(SECRET_VALUE), false);
    assert.equal(history.text.includes("Updated Charter"), false);
  } finally {
    fixture.cleanup();
  }
});

test("stdio transport handles newline-delimited JSON-RPC requests", async () => {
  const fixture = makeFixture();
  const binPath = fileURLToPath(new URL("../src/bin.ts", import.meta.url));
  const child = spawn(
    process.execPath,
    [
      binPath,
      "--fold",
      fixture.foldRoot,
      "--state",
      fixture.stateRoot,
      "--secrets-dir",
      fixture.secretsDir,
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const waitForResponse = async (id: number): Promise<Record<string, unknown>> => {
    const deadline = Date.now() + 5000;
    for (;;) {
      const lines = stdout.split("\n").filter((line) => line.trim().length > 0);
      for (const line of lines) {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        if (parsed.id === id) return parsed;
      }
      if (Date.now() > deadline) throw new Error(`timed out waiting for response ${id}: ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  try {
    const send = (message: unknown): void => {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    };
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "stdio-test", version: "1" },
      },
    });
    const init = await waitForResponse(1);
    assert.equal((init.result as Record<string, unknown>).protocolVersion, "2025-03-26");
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const list = await waitForResponse(2);
    const names = (
      ((list.result as Record<string, unknown>).tools ?? []) as Array<{ name: string }>
    ).map((tool) => tool.name);
    assert.ok(names.includes("charterfold_validate"));
    assert.equal(names.includes("charterfold_apply"), false);
    send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "charterfold_validate", arguments: {} },
    });
    const validate = await waitForResponse(3);
    const content = (validate.result as Record<string, unknown>).content as Array<{
      text: string;
    }>;
    assert.equal(content[0].text.includes(SECRET_VALUE), false);
    assert.equal(JSON.parse(content[0].text).ok, true);
  } finally {
    child.kill();
    fixture.cleanup();
  }
});

test("optional HTTP transport enforces bearer auth and path", async () => {
  const fixture = makeFixture();
  const server = createMcpHttpServer(localContext(fixture), {
    host: "127.0.0.1",
    port: 0,
    path: "/mcp",
    token: HTTP_TOKEN,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {} },
  });
  try {
    const unauthorized = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    assert.equal(unauthorized.status, 401);
    assert.equal((await unauthorized.text()).includes(HTTP_TOKEN), false);

    const wrong = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer wrong" },
      body,
    });
    assert.equal(wrong.status, 401);

    const authorized = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${HTTP_TOKEN}`,
      },
      body,
    });
    assert.equal(authorized.status, 200);
    const authorizedBody = (await authorized.json()) as Record<string, unknown>;
    assert.equal(
      ((authorizedBody.result as Record<string, unknown>).serverInfo as Record<string, unknown>)
        .name,
      "charterfold",
    );

    const notification = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${HTTP_TOKEN}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    assert.equal(notification.status, 202);

    const wrongPath = await fetch(`${base}/other`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${HTTP_TOKEN}`,
      },
      body,
    });
    assert.equal(wrongPath.status, 404);

    const wrongMethod = await fetch(`${base}/mcp`, {
      method: "GET",
      headers: { authorization: `Bearer ${HTTP_TOKEN}` },
    });
    assert.equal(wrongMethod.status, 405);

    const badJson = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${HTTP_TOKEN}`,
      },
      body: "{",
    });
    assert.equal(badJson.status, 400);
    const badJsonBody = (await badJson.json()) as Record<string, unknown>;
    assert.equal((badJsonBody.error as Record<string, unknown>).code, -32700);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fixture.cleanup();
  }
});

test("remote API mode proxies tools with bearer auth and redacts secrets", async () => {
  const fixture = makeFixture();
  const apiServer = createCharterfoldServer({
    foldRoot: fixture.foldRoot,
    stateRoot: fixture.stateRoot,
    secretsDir: fixture.secretsDir,
    token: API_TOKEN,
  });
  await new Promise<void>((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
  const address = apiServer.address();
  assert.ok(address !== null && typeof address === "object");
  const base = `http://127.0.0.1:${address.port}`;
  const authorized: McpContext = {
    backend: new HttpApiBackend({ apiUrl: base, token: API_TOKEN }),
    enableMutations: true,
  };
  const unauthorized: McpContext = {
    backend: new HttpApiBackend({ apiUrl: base }),
    enableMutations: false,
  };
  try {
    const denied = await callTool(unauthorized, 1, "charterfold_fold");
    assert.equal(denied.isError, true);
    assert.match(denied.text, /Unauthorized/);
    assert.equal(denied.text.includes(API_TOKEN), false);

    const fold = await callTool(authorized, 2, "charterfold_fold");
    assert.equal(fold.isError, false);
    assert.equal(fold.text.includes(API_TOKEN), false);
    assert.equal(fold.text.includes(SECRET_VALUE), false);
    assert.equal(
      ((fold.data as Record<string, unknown>).summary as Record<string, unknown>).bots,
      1,
    );

    const validate = await callTool(authorized, 3, "charterfold_validate");
    assert.equal((validate.data as Record<string, unknown>).ok, true);

    const list = await callTool(authorized, 4, "charterfold_list");
    assert.equal(
      ((list.data as Record<string, unknown>).bots as Array<Record<string, unknown>>)[0].name,
      "examplebot",
    );

    const effective = await callTool(authorized, 5, "charterfold_effective");
    assert.equal(
      ((effective.data as Record<string, unknown>).summary as Record<string, unknown>).bots,
      1,
    );

    const plan = await callTool(authorized, 6, "charterfold_plan");
    assert.equal(plan.isError, false);

    const prompt = await callTool(authorized, 7, "charterfold_prompt_read", {
      bot: "examplebot",
      target: "job",
      job: "daily-review",
    });
    assert.equal((prompt.data as Record<string, unknown>).content, "# Job\nreview\n");

    const diff = await callTool(authorized, 8, "charterfold_prompt_diff", { bot: "examplebot" });
    assert.equal(
      ((diff.data as Record<string, unknown>).summary as Record<string, unknown>).total,
      2,
    );

    const jobs = await callTool(authorized, 9, "charterfold_jobs_list", { bot: "examplebot" });
    assert.equal(((jobs.data as Record<string, unknown>).jobs as unknown[]).length, 1);

    const job = await callTool(authorized, 10, "charterfold_job_get", {
      bot: "examplebot",
      job: "daily-review",
    });
    assert.equal(job.isError, false);

    const unsubscribe = await callTool(authorized, 11, "charterfold_policy_edit", {
      model: "provider/remote-model",
      confirm: true,
    });
    assert.equal(unsubscribe.isError, false);
    assert.match(
      readFileSync(path.join(fixture.foldRoot, "model-policy.yaml"), "utf8"),
      /provider\/remote-model/,
    );

    const history = await callTool(authorized, 12, "charterfold_history");
    const historyData = history.data as { history: Array<Record<string, unknown>> };
    assert.equal(historyData.history[0].action, "edit-model");
    assert.equal(history.text.includes(SECRET_VALUE), false);

    const secrets = await callTool(authorized, 13, "charterfold_secrets");
    assert.equal(secrets.text.includes(SECRET_VALUE), false);
    assert.equal((secrets.data as Record<string, unknown>).ok, true);

    const status = await callTool(authorized, 14, "charterfold_status");
    assert.equal(status.isError, false);

    const preview = await callTool(authorized, 15, "charterfold_job_preview", {
      action: "create",
      bot: "examplebot",
      job: "remote-job",
      schedule: "0 12 * * *",
      prompt: "prompts/remote.md",
      promptContent: "# Remote\n",
    });
    assert.equal(preview.isError, false);
    assert.equal((preview.data as Record<string, unknown>).changed, true);

    const apply = await callTool(authorized, 16, "charterfold_apply", { confirm: true });
    assert.equal(apply.isError, false);
    assert.equal(apply.text.includes(SECRET_VALUE), false);

    const promptEdit = await callTool(authorized, 17, "charterfold_prompt_edit", {
      bot: "examplebot",
      target: "charter",
      content: "# Remote Updated\n",
      confirm: true,
    });
    assert.equal(promptEdit.isError, false);
    const applySecond = await callTool(authorized, 18, "charterfold_apply", { confirm: true });
    assert.equal(applySecond.isError, false);
    const restore = await callTool(authorized, 19, "charterfold_prompt_restore", {
      bot: "examplebot",
      confirm: true,
    });
    assert.equal(restore.isError, false);
    assert.equal(
      readFileSync(
        path.join(fixture.stateRoot, "bots/examplebot/files/prompts/SOUL.md"),
        "utf8",
      ),
      "# Charter\nbe helpful\n",
    );
    const historyAfterRestore = await callTool(authorized, 20, "charterfold_history");
    const historyActions = (
      (historyAfterRestore.data as { history: Array<Record<string, unknown>> }).history
    ).map((entry) => entry.action);
    assert.ok(historyActions.includes("restore"));
    const remoteRestart = await callTool(authorized, 21, "charterfold_bot_restart", {
      bot: "examplebot",
      confirm: true,
    });
    assert.equal(remoteRestart.isError, true);
    assert.match(remoteRestart.text, /Restart is unavailable for the local adapter/);
    const remoteRemovePreview = await callTool(authorized, 22, "charterfold_bot_remove_preview", {
      bot: "examplebot",
    });
    assert.equal(remoteRemovePreview.isError, false);
    assert.equal((remoteRemovePreview.data as Record<string, unknown>).preview, true);
    assert.equal(
      ((remoteRemovePreview.data as Record<string, unknown>).runtime as Record<string, unknown>).exists,
      true,
    );
    const remoteRemove = await callTool(authorized, 23, "charterfold_bot_remove", {
      bot: "examplebot",
      confirm: true,
    });
    assert.equal(remoteRemove.isError, false);
    assert.equal(existsSync(path.join(fixture.foldRoot, "bots/examplebot.yaml")), false);
    assert.equal(existsSync(path.join(fixture.stateRoot, "bots/examplebot")), false);
    assert.equal(existsSync(path.join(fixture.secretsDir, "bots/examplebot/provider-key")), false);
    assert.equal(remoteRemove.text.includes(SECRET_VALUE), false);
  } finally {
    await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    fixture.cleanup();
  }
});

test("JSON-RPC batching and malformed payload handling", async () => {
  const fixture = makeFixture();
  const context = localContext(fixture);
  try {
    const batch = await handleMcpPayload(
      [
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ],
      context,
    );
    assert.ok(Array.isArray(batch));
    assert.equal(batch.length, 2);
    const invalid = await handleMcpMessage({ jsonrpc: "1.0", id: 1, method: "ping" }, context);
    assert.equal((invalid?.error as Record<string, unknown>).code, -32600);
    const emptyBatch = await handleMcpPayload([], context);
    assert.equal((emptyBatch as Record<string, unknown>).error !== undefined, true);
    const missingName = await handleMcpMessage(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { arguments: {} } },
      context,
    );
    assert.equal((missingName?.error as Record<string, unknown>).code, -32602);
  } finally {
    fixture.cleanup();
  }
});
