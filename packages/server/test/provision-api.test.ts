import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createCharterfoldServer } from "../src/server.ts";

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

function fixture() {
  const base = mkdtempSync(path.join(os.tmpdir(), "charterfold-provision-api-"));
  const foldRoot = path.join(base, "fold");
  const stateRoot = path.join(base, "state");
  const secretsDir = path.join(base, "secrets");
  mkdirSync(path.join(foldRoot, "bots"), { recursive: true });
  mkdirSync(stateRoot, { recursive: true });
  mkdirSync(secretsDir, { recursive: true });
  writeFileSync(
    path.join(foldRoot, "model-policy.yaml"),
    "apiVersion: policy/v1alpha1\nkind: ModelPolicy\nshared:\n  model: provider/example-model\n",
  );
  return { base, foldRoot, stateRoot, secretsDir };
}

test("provision API previews without writing, requires confirm, and never returns secret values", async () => {
  const { foldRoot, stateRoot, secretsDir } = fixture();
  const server = await startServer({ foldRoot, stateRoot, secretsDir, adapter: "docker" });
  try {
    const payload = {
      name: "newbot",
      repo: "example/newbot",
      githubIdentity: "newbot",
      modelPolicy: { model: "provider/example-model" },
      charter: { content: "# newbot\n\nCharter.\n" },
      runtime: {
        adapter: "docker",
        container: { name: "newbot-orca", hostname: "newbot-orca", user: "node" },
      },
      secrets: [
        {
          name: "newbot-model-key",
          value: "api-canary-model-key",
          binding: { consumer: "env-at-startup", envName: "OPENROUTER_API_KEY" },
        },
      ],
    };
    const templates = await fetch(`${server.base}/api/templates`);
    assert.equal(templates.status, 200);
    const templatesBody = (await templates.json()) as {
      ok: boolean;
      templates: Array<{ name: string }>;
    };
    assert.equal(templatesBody.ok, true);
    assert.deepEqual(
      templatesBody.templates.map((template) => template.name).sort(),
      [
        "daily-digest-emailer",
        "forgejo-contributor",
        "generic-scheduled-bot",
        "open-source-contributor",
      ],
    );

    const capabilities = await fetch(`${server.base}/api/capabilities`);
    assert.equal(capabilities.status, 200);
    const capabilitiesBody = (await capabilities.json()) as {
      ok: boolean;
      capabilities: Array<{ name: string; builtin: boolean }>;
    };
    assert.equal(capabilitiesBody.ok, true);
    assert.equal(capabilitiesBody.capabilities.some((entry) => entry.name === "github-cli"), true);
    const capabilitySave = await post(server.base, "/api/capabilities", {
      confirm: true,
      capabilities: [{ name: "ffmpeg", description: "media", install: { apt: ["ffmpeg"] } }],
    });
    assert.equal(capabilitySave.status, 200);
    assert.equal(existsSync(path.join(foldRoot, "capabilities.yaml")), true);

    const skillSave = await post(server.base, "/api/skills", {
      confirm: true,
      skills: [
        {
          name: "book-summarizer",
          description: "Summarize books",
          path: "skills/book-summarizer",
          grants: [],
        },
      ],
    });
    assert.equal(skillSave.status, 200);
    const skillsGet = await fetch(`${server.base}/api/skills`);
    assert.equal(skillsGet.status, 200);
    const skillsBody = (await skillsGet.json()) as {
      ok: boolean;
      skills: Array<{ name: string }>;
    };
    assert.equal(skillsBody.skills[0].name, "book-summarizer");

    const presetSave = await post(server.base, "/api/mcp-presets", {
      confirm: true,
      servers: [
        {
          name: "docs",
          enabled: true,
          command: "npx",
          args: ["-y", "docs-mcp"],
          env: [{ key: "DOCS_TOKEN", secret: "docs-token" }],
        },
      ],
    });
    assert.equal(presetSave.status, 200);
    assert.equal(existsSync(path.join(foldRoot, "mcp.yaml")), true);
    const presets = await fetch(`${server.base}/api/mcp-presets`);
    const presetsBody = (await presets.json()) as {
      ok: boolean;
      presets: Array<{ name: string; usedBy: number }>;
    };
    assert.equal(presetsBody.ok, true);
    assert.equal(presetsBody.presets[0].name, "docs");

    const preview = await post(server.base, "/api/provision/preview", payload);
    assert.equal(preview.status, 200);
    assert.equal(preview.body.preview, true);
    assert.equal(preview.text.includes("api-canary-model-key"), false);
    assert.equal(existsSync(path.join(foldRoot, "bots/newbot.yaml")), false);

    const unconfirmed = await post(server.base, "/api/provision", payload);
    assert.equal(unconfirmed.status, 400);
    assert.match(String(unconfirmed.body.error), /confirm/);
    assert.equal(existsSync(path.join(foldRoot, "bots/newbot.yaml")), false);

    const confirmed = await post(server.base, "/api/provision", { confirm: true, ...payload });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.created, true);
    assert.equal(confirmed.text.includes("api-canary-model-key"), false);
    assert.equal(existsSync(path.join(foldRoot, "bots/newbot.yaml")), true);
    const keyPath = path.join(secretsDir, "bots/newbot/newbot-model-key");
    assert.equal(readFileSync(keyPath, "utf8"), "api-canary-model-key");
    assert.equal(statSync(keyPath).mode & 0o777, 0o600);
    const history = readFileSync(path.join(stateRoot, "history.jsonl"), "utf8");
    assert.equal(history.includes("api-canary-model-key"), false);
    assert.match(history, /"action":"provision"/);
  } finally {
    await server.close();
  }
});

test("provision API returns an actionable error on secret write failure and allows retry", async (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("permission checks do not apply to root");
    return;
  }
  const { foldRoot, stateRoot, secretsDir } = fixture();
  const botsDir = path.join(secretsDir, "bots");
  mkdirSync(botsDir, { mode: 0o700 });
  chmodSync(botsDir, 0o500);
  const server = await startServer({ foldRoot, stateRoot, secretsDir, adapter: "docker" });
  try {
    const payload = {
      name: "newbot",
      modelPolicy: { model: "provider/example-model" },
      charter: { content: "# newbot\n" },
      runtime: { adapter: "docker", container: { name: "newbot-orca", user: "node" } },
      secrets: [{ name: "newbot-model-key", value: "api-canary-model-key" }],
    };
    const preview = await post(server.base, "/api/provision/preview", payload);
    assert.equal(preview.status, 200);
    assert.match(JSON.stringify(preview.body.findings), /provision\.secret-dir-unwritable/);

    const failed = await post(server.base, "/api/provision", { confirm: true, ...payload });
    assert.equal(failed.status, 400);
    assert.equal(failed.body.ok, false);
    assert.match(String(failed.body.error), /Cannot write secret source "bots\/newbot\/newbot-model-key"/);
    assert.doesNotMatch(String(failed.body.error), /Internal server error/);
    assert.equal(failed.text.includes("api-canary-model-key"), false);
    assert.equal(existsSync(path.join(foldRoot, "bots/newbot.yaml")), false);
    assert.equal(existsSync(path.join(foldRoot, "prompts/newbot")), false);
    assert.equal(existsSync(path.join(stateRoot, "history.jsonl")), false);

    chmodSync(botsDir, 0o700);
    const retried = await post(server.base, "/api/provision", { confirm: true, ...payload });
    assert.equal(retried.status, 200);
    assert.equal(retried.body.created, true);
    assert.equal(existsSync(path.join(foldRoot, "bots/newbot.yaml")), true);
    assert.equal(readFileSync(path.join(secretsDir, "bots/newbot/newbot-model-key"), "utf8"), "api-canary-model-key");
  } finally {
    chmodSync(botsDir, 0o700);
    await server.close();
  }
});
