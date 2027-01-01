import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createCharterfoldServer } from "../src/server.ts";

const SECRET_VALUE = "remove-api-canary-secret-value";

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

async function post(base: string, pathname: string, body: unknown) {
  const response = await fetch(`${base}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) as Record<string, unknown> };
}

function writeFile(root: string, relative: string, content: string): void {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function fixture() {
  const base = mkdtempSync(path.join(os.tmpdir(), "charterfold-remove-api-"));
  const foldRoot = path.join(base, "fold");
  const stateRoot = path.join(base, "state");
  const secretsDir = path.join(base, "secrets");
  mkdirSync(path.join(foldRoot, "bots"), { recursive: true });
  mkdirSync(stateRoot, { recursive: true });
  mkdirSync(secretsDir, { recursive: true });
  writeFile(
    foldRoot,
    "model-policy.yaml",
    "apiVersion: policy/v1alpha1\nkind: ModelPolicy\nshared:\n  model: provider/example-model\n",
  );
  writeFile(
    foldRoot,
    "skills.yaml",
    `apiVersion: skills/v1alpha1
kind: SkillsLibrary
skills:
  - name: book-summarizer
    description: Summarize books
    grants:
      - bot: examplebot
        access: read-write
      - bot: otherbot
        access: read-only
`,
  );
  writeFile(foldRoot, "skills/book-summarizer/SKILL.md", "# book-summarizer\n");
  writeFile(
    foldRoot,
    "bots/examplebot.yaml",
    `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
runtime:
  adapter: local
  secrets:
    - examplebot-model-key
modelPolicy: shared
prompts:
  charter: prompts/examplebot/SOUL.md
  jobs:
    - name: triage
      schedule: "0 9 * * *"
      prompt: prompts/examplebot/triage.md
`,
  );
  writeFile(foldRoot, "prompts/examplebot/SOUL.md", "# examplebot\n");
  writeFile(foldRoot, "prompts/examplebot/triage.md", "Triage the queue.\n");
  writeFile(
    foldRoot,
    "bots/otherbot.yaml",
    `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: otherbot
runtime:
  adapter: local
modelPolicy: shared
prompts:
  charter: prompts/otherbot/SOUL.md
`,
  );
  writeFile(foldRoot, "prompts/otherbot/SOUL.md", "# otherbot\n");
  mkdirSync(path.join(secretsDir, "bots/examplebot"), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(secretsDir, "bots/examplebot/examplebot-model-key"), SECRET_VALUE, {
    mode: 0o600,
  });
  return { base, foldRoot, stateRoot, secretsDir };
}

test("remove bot API previews read-only, requires confirm, returns 404 for unknown bots, and removes fold + runtime + secrets", async () => {
  const { foldRoot, stateRoot, secretsDir } = fixture();
  const server = await startServer({ foldRoot, stateRoot, secretsDir, adapter: "local" });
  try {
    // Create the live local runtime for both bots first.
    const applied = await post(server.base, "/api/apply", { confirm: true });
    assert.equal(applied.status, 200);
    assert.equal(existsSync(path.join(stateRoot, "bots/examplebot")), true);
    assert.equal(existsSync(path.join(stateRoot, "bots/otherbot")), true);

    const preview = await post(server.base, "/api/bot/remove/preview", { bot: "examplebot" });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.ok, true);
    assert.equal(preview.body.preview, true);
    assert.equal(preview.body.bot, "examplebot");
    assert.deepEqual(
      (preview.body.files as Array<{ path: string }>).map((file) => file.path),
      [
        "bots/examplebot.yaml",
        "prompts/examplebot/SOUL.md",
        "prompts/examplebot/triage.md",
        "skills.yaml",
      ],
    );
    assert.deepEqual(preview.body.skillGrants, [
      { skill: "book-summarizer", access: "read-write" },
    ]);
    const runtime = preview.body.runtime as Record<string, unknown>;
    assert.equal(runtime.remove, true);
    assert.equal(runtime.adapter, "local");
    assert.equal(runtime.exists, true);
    assert.equal(runtime.action, "remove");
    const secrets = preview.body.secrets as Record<string, unknown>;
    assert.equal(secrets.remove, true);
    assert.equal(secrets.configured, true);
    assert.equal(secrets.dir, "bots/examplebot");
    assert.equal(secrets.count, 1);
    assert.deepEqual(secrets.files, [
      {
        name: "examplebot-model-key",
        source: "bots/examplebot/examplebot-model-key",
        declared: true,
        exists: true,
      },
    ]);
    assert.deepEqual(preview.body.promptDir, {
      path: "prompts/examplebot",
      exists: true,
      willPrune: true,
    });
    assert.equal(preview.text.includes(SECRET_VALUE), false);
    // Preview never writes.
    assert.equal(existsSync(path.join(foldRoot, "bots/examplebot.yaml")), true);
    assert.equal(existsSync(path.join(stateRoot, "bots/examplebot")), true);
    assert.equal(existsSync(path.join(secretsDir, "bots/examplebot/examplebot-model-key")), true);
    assert.equal(
      readFileSync(path.join(stateRoot, "history.jsonl"), "utf8").includes('"action":"remove-bot"'),
      false,
    );

    const kept = await post(server.base, "/api/bot/remove/preview", {
      bot: "examplebot",
      removeRuntime: false,
      removeSecrets: false,
    });
    assert.equal(kept.status, 200);
    assert.equal((kept.body.runtime as Record<string, unknown>).action, "keep");
    assert.equal((kept.body.secrets as Record<string, unknown>).remove, false);
    assert.equal((kept.body.secrets as Record<string, unknown>).count, 1);

    const badFlag = await post(server.base, "/api/bot/remove/preview", {
      bot: "examplebot",
      removeRuntime: "yes",
    });
    assert.equal(badFlag.status, 400);
    assert.match(String(badFlag.body.error), /removeRuntime must be a boolean/);

    const invalid = await post(server.base, "/api/bot/remove/preview", {});
    assert.equal(invalid.status, 400);
    assert.match(String(invalid.body.error), /bot is required/);

    const unconfirmed = await post(server.base, "/api/bot/remove", { bot: "examplebot" });
    assert.equal(unconfirmed.status, 400);
    assert.match(String(unconfirmed.body.error), /confirm/);
    assert.equal(existsSync(path.join(foldRoot, "bots/examplebot.yaml")), true);

    const unknown = await post(server.base, "/api/bot/remove", {
      confirm: true,
      bot: "missingbot",
    });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.ok, false);
    assert.match(String(unknown.body.error), /Bot "missingbot" not found in fold/);
    const unknownPreview = await post(server.base, "/api/bot/remove/preview", {
      bot: "missingbot",
    });
    assert.equal(unknownPreview.status, 404);

    const removed = await post(server.base, "/api/bot/remove", {
      confirm: true,
      bot: "examplebot",
    });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.ok, true);
    assert.equal(removed.body.preview, false);
    assert.equal(removed.text.includes(SECRET_VALUE), false);
    assert.equal(existsSync(path.join(foldRoot, "bots/examplebot.yaml")), false);
    assert.equal(existsSync(path.join(foldRoot, "prompts/examplebot")), false);
    assert.equal(existsSync(path.join(foldRoot, "bots/otherbot.yaml")), true);
    assert.equal(existsSync(path.join(stateRoot, "bots/examplebot")), false);
    assert.equal(existsSync(path.join(stateRoot, "bots/otherbot")), true);
    assert.equal(existsSync(path.join(secretsDir, "bots/examplebot")), false);
    assert.equal((removed.body.runtime as Record<string, unknown>).removed, true);
    assert.equal((removed.body.secrets as Record<string, unknown>).deleted, true);
    const backups = removed.body.backups as string[];
    assert.equal(backups.filter((backup) => backup.startsWith("fold-backups/")).length, 4);
    assert.equal(backups.some((backup) => backup.startsWith("backups/examplebot/")), true);
    for (const backup of backups) {
      assert.equal(existsSync(path.join(stateRoot, backup)), true);
    }
    const skills = readFileSync(path.join(foldRoot, "skills.yaml"), "utf8");
    assert.match(skills, /otherbot/);
    assert.doesNotMatch(skills, /examplebot/);
    const history = readFileSync(path.join(stateRoot, "history.jsonl"), "utf8");
    assert.match(history, /"action":"remove-bot"/);
    assert.equal(history.includes(SECRET_VALUE), false);

    const fold = (await (await fetch(`${server.base}/api/fold`)).json()) as {
      ok: boolean;
      bots: Array<{ name: string }>;
    };
    assert.equal(fold.ok, true);
    assert.deepEqual(fold.bots.map((bot) => bot.name), ["otherbot"]);

    // Re-provision a new bot with the same name; the deleted secret source is created fresh.
    const payload = {
      name: "examplebot",
      modelPolicy: "shared",
      charter: { content: "# examplebot again\n" },
      runtime: { adapter: "local" },
      secrets: [{ name: "examplebot-model-key", value: "fresh-canary-value" }],
    };
    const provisionPreview = await post(server.base, "/api/provision/preview", payload);
    assert.equal(provisionPreview.status, 200);
    assert.equal(provisionPreview.body.preview, true);
    const provisioned = await post(server.base, "/api/provision", { confirm: true, ...payload });
    assert.equal(provisioned.status, 200);
    assert.equal(provisioned.body.created, true);
    assert.equal(existsSync(path.join(foldRoot, "bots/examplebot.yaml")), true);
    assert.equal(
      readFileSync(path.join(secretsDir, "bots/examplebot/examplebot-model-key"), "utf8"),
      "fresh-canary-value",
    );
  } finally {
    await server.close();
  }
});

test("remove bot API honours removeRuntime:false and removeSecrets:false", async () => {
  const { foldRoot, stateRoot, secretsDir } = fixture();
  const server = await startServer({ foldRoot, stateRoot, secretsDir, adapter: "local" });
  try {
    const applied = await post(server.base, "/api/apply", { confirm: true });
    assert.equal(applied.status, 200);
    const removed = await post(server.base, "/api/bot/remove", {
      confirm: true,
      bot: "examplebot",
      removeRuntime: false,
      removeSecrets: false,
    });
    assert.equal(removed.status, 200);
    const runtime = removed.body.runtime as Record<string, unknown>;
    assert.equal(runtime.action, "keep");
    assert.equal(runtime.removed, false);
    const secrets = removed.body.secrets as Record<string, unknown>;
    assert.equal(secrets.remove, false);
    assert.equal(secrets.deleted, false);
    assert.equal(existsSync(path.join(foldRoot, "bots/examplebot.yaml")), false);
    assert.equal(existsSync(path.join(stateRoot, "bots/examplebot")), true);
    assert.equal(
      readFileSync(path.join(secretsDir, "bots/examplebot/examplebot-model-key"), "utf8"),
      SECRET_VALUE,
    );
    const history = readFileSync(path.join(stateRoot, "history.jsonl"), "utf8");
    assert.equal(history.includes('"action":"remove-bot"'), true);
    assert.equal(history.includes('"removedSecrets"'), false);
    assert.equal(history.includes('"runtimeRemoved"'), false);
    // Plan still sees the kept runtime and emits remove-bot for it.
    const plan = (await (await fetch(`${server.base}/api/plan`)).json()) as {
      actions: Array<{ kind: string; bot: string }>;
    };
    assert.deepEqual(
      plan.actions.filter((action) => action.kind !== "no-op"),
      [{ kind: "remove-bot", bot: "examplebot" }],
    );
  } finally {
    await server.close();
  }
});
