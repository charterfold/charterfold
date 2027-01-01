import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createCharterfoldServer } from "../src/server.ts";
import { FakeOrcaProvisionRunner } from "./fake-orca-provision.ts";

const CANARY = "api-orca-provision-canary-never-seen";

function write(root: string, relative: string, content: string): void {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function setup() {
  const base = mkdtempSync(path.join(os.tmpdir(), "charterfold-api-orca-provision-"));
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

async function start(options: Record<string, unknown>) {
  const server = createCharterfoldServer(options as never);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function request(base: string, pathname: string, init?: RequestInit) {
  const response = await fetch(`${base}${pathname}`, init);
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = {};
  }
  return { status: response.status, text, body };
}

test("Orca API plan/apply provisions the runtime container and redacts secrets", async () => {
  const fixture = setup();
  try {
    const runner = new FakeOrcaProvisionRunner();
    const handle = await start({
      foldRoot: fixture.foldRoot,
      stateRoot: fixture.stateRoot,
      secretsDir: fixture.secretsDir,
      adapter: "orca",
      runner,
    });
    try {
      const plan = await request(handle.base, "/api/plan");
      assert.equal(plan.status, 200, plan.text);
      assert.equal(plan.text.includes(CANARY), false);
      const actions = plan.body.actions as Array<{
        kind: string;
        action?: string;
        mode?: string;
        changes?: string[];
      }>;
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
      assert.equal(existsSync(path.join(fixture.stateRoot, "history.jsonl")), false);

      const applyNoConfirm = await request(handle.base, "/api/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(applyNoConfirm.status, 400);
      const apply = await request(handle.base, "/api/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirm: true }),
      });
      assert.equal(apply.status, 200, apply.text);
      assert.equal(apply.text.includes(CANARY), false);
      assert.equal(apply.body.applied, 2);
      assert.deepEqual(apply.body.changedBots, ["examplebot"]);
      const returnedOwner = (
        apply.body.ownerActions as Array<{ action: string }>
      ).map((entry) => entry.action);
      for (const expected of ["create-bot", "pair-environment", "init-home-chat", "set-avatar"]) {
        assert.equal(returnedOwner.includes(expected), true, expected);
      }
      assert.equal(existsSync(path.join(fixture.dataDir)), true);
      const secretFile = path.join(
        fixture.stateRoot,
        "bots",
        "examplebot",
        "secrets",
        "provider-key",
      );
      assert.equal(statSync(secretFile).mode & 0o777, 0o600);
      assert.equal(statSync(path.dirname(secretFile)).mode & 0o777, 0o700);
      assert.equal(readFileSync(secretFile, "utf8"), CANARY);
      const composeText = readFileSync(
        path.join(fixture.stateRoot, "bots", "examplebot", "compose.yaml"),
        "utf8",
      );
      assert.equal(composeText.includes(CANARY), false);
      assert.equal(JSON.stringify(runner.calls).includes(CANARY), false);

      const history = await request(handle.base, "/api/history");
      assert.equal(history.status, 200);
      assert.equal(history.text.includes(CANARY), false);
      assert.equal(
        (history.body.history as Array<{ action: string }>).some(
          (entry) => entry.action === "apply",
        ),
        true,
      );

      const planAfter = await request(handle.base, "/api/plan");
      assert.equal(planAfter.status, 200);
      assert.equal(planAfter.text.includes(CANARY), false);
      const afterKinds = (planAfter.body.actions as Array<{ kind: string }>).map(
        (action) => action.kind,
      );
      assert.equal(afterKinds.includes("update-container"), false);
      assert.equal(afterKinds.includes("create-bot"), false);
      assert.equal(afterKinds.every((kind) => kind === "owner-action"), true);
    } finally {
      await handle.close();
    }
  } finally {
    fixture.cleanup();
  }
});
