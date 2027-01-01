import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { LocalBackend } from "../src/backend.ts";
import { handleMcpMessage } from "../src/protocol.ts";
import type { McpContext } from "../src/protocol.ts";
import { FakeOrcaProvisionRunner } from "../../server/test/fake-orca-provision.ts";

const CANARY = "mcp-orca-provision-canary-never-seen";

function write(root: string, relative: string, content: string): void {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function setup() {
  const base = mkdtempSync(path.join(os.tmpdir(), "charterfold-mcp-orca-provision-"));
  const foldRoot = path.join(base, "fold");
  const stateRoot = path.join(base, "state");
  const secretsDir = path.join(base, "secrets");
  const dataDir = path.join(base, "data");
  write(
    foldRoot,
    "model-policy.yaml",
    "apiVersion: policy/v1alpha1\nkind: ModelPolicy\nshared:\n  model: provider/example-model\n",
  );
  write(foldRoot, "prompts/SOUL.md", "# Charter\n");
  write(secretsDir, "bots/examplebot/provider-key", CANARY);
  write(
    foldRoot,
    "bots/examplebot.yaml",
    `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
runtime:
  adapter: orca
  placement: host:worker-1
  image:
    recipe: example-runtime
    override:
      base: example/runtime-base:1.2.3
  container:
    name: examplebot-orca
    hostname: examplebot-orca
    user: node
    restart: unless-stopped
    shmSize: 1gb
  ports:
    - publish: 6700
      target: 6700
  volumes:
    - source: ${dataDir}
      target: /home/node/.orca
  secrets:
    - provider-key
  secretBindings:
    - secret: provider-key
      targetDir: /run/secrets
      fileName: provider_api_key
      consumer: env-at-startup
      envName: PROVIDER_API_KEY
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
`,
  );
  return {
    base,
    foldRoot,
    stateRoot,
    secretsDir,
    dataDir,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

async function callTool(
  context: McpContext,
  id: number,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ isError: boolean; text: string; data: Record<string, unknown> }> {
  const response = await handleMcpMessage(
    {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    },
    context,
  );
  assert.ok(response !== null);
  const result = response.result as Record<string, unknown>;
  const content = result.content as Array<{ type: string; text: string }>;
  const text = content[0]?.text ?? "";
  const isError = result.isError === true;
  return {
    isError,
    text,
    data: isError ? {} : (JSON.parse(text) as Record<string, unknown>),
  };
}

test("MCP plan/apply runs the same Orca container provisioning without leaking secrets", async () => {
  const fixture = setup();
  try {
    const runner = new FakeOrcaProvisionRunner();
    const context: McpContext = {
      backend: new LocalBackend({
        foldRoot: fixture.foldRoot,
        stateRoot: fixture.stateRoot,
        secretsDir: fixture.secretsDir,
        adapter: "orca",
        runner,
      }),
      enableMutations: true,
    };
    const plan = await callTool(context, 1, "charterfold_plan");
    assert.equal(plan.isError, false, plan.text);
    assert.equal(plan.text.includes(CANARY), false);
    const actions = plan.data.actions as Array<{ kind: string; action?: string; mode?: string }>;
    const kinds = actions.map((action) => action.kind);
    assert.equal(kinds.includes("create-bot"), true);
    assert.equal(kinds.includes("update-container"), true);
    const container = actions.find((action) => action.kind === "update-container");
    assert.equal(container?.mode, "create");
    const ownerActions = actions
      .filter((action) => action.kind === "owner-action")
      .map((action) => action.action);
    for (const expected of ["create-bot", "pair-environment", "init-home-chat", "set-avatar"]) {
      assert.equal(ownerActions.includes(expected), true, expected);
    }

    const apply = await callTool(context, 2, "charterfold_apply", { confirm: true });
    assert.equal(apply.isError, false, apply.text);
    assert.equal(apply.text.includes(CANARY), false);
    assert.equal(apply.data.applied, 2);
    assert.deepEqual(apply.data.changedBots, ["examplebot"]);
    const returnedOwner = (
      apply.data.ownerActions as Array<{ action: string }>
    ).map((entry) => entry.action);
    for (const expected of ["create-bot", "pair-environment", "init-home-chat", "set-avatar"]) {
      assert.equal(returnedOwner.includes(expected), true, expected);
    }
    assert.equal(JSON.stringify(runner.calls).includes(CANARY), false);

    const history = await callTool(context, 3, "charterfold_history");
    assert.equal(history.isError, false);
    assert.equal(history.text.includes(CANARY), false);

    const planAfter = await callTool(context, 4, "charterfold_plan");
    assert.equal(planAfter.isError, false, planAfter.text);
    const afterKinds = (planAfter.data.actions as Array<{ kind: string }>).map(
      (action) => action.kind,
    );
    assert.equal(afterKinds.includes("update-container"), false);
    assert.equal(afterKinds.includes("create-bot"), false);
    assert.equal(afterKinds.every((kind) => kind === "owner-action"), true);
  } finally {
    fixture.cleanup();
  }
});
