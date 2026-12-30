import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  getBotConfig,
  loadFold,
  loadSkillsLibrary,
  previewBotConfigUpdate,
  saveSkillsLibrary,
  updateBotConfig,
  type BotConfigUpdateRequest,
} from "../src/index.ts";

function fixture(): { root: string; state: string; secrets: string; botSpec: string } {
  const base = mkdtempSync(path.join(os.tmpdir(), "charterfold-bot-config-"));
  const root = path.join(base, "fold");
  const state = path.join(base, "state");
  const secrets = path.join(base, "secrets");
  mkdirSync(path.join(root, "bots"), { recursive: true });
  mkdirSync(path.join(root, "prompts/examplebot"), { recursive: true });
  mkdirSync(state, { recursive: true });
  mkdirSync(secrets, { recursive: true });
  writeFileSync(
    path.join(root, "model-policy.yaml"),
    "apiVersion: policy/v1alpha1\nkind: ModelPolicy\nshared:\n  model: provider/example-model\n",
  );
  writeFileSync(path.join(root, "prompts/examplebot/SOUL.md"), "# examplebot\n");
  const botSpec = `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
  repo: example/examplebot
  forge: github
  identity: examplebot
runtime:
  adapter: docker
  placement: host:worker-1
  image:
    recipe: example-runtime
    override:
      tools: [github-cli]
  secrets: [examplebot-model-key]
  secretBindings:
    - secret: examplebot-model-key
      targetDir: /run/secrets
      fileName: examplebot-model-key
      readOnly: true
      consumer: env-at-startup
      envName: OPENROUTER_API_KEY
modelPolicy: shared
prompts:
  charter: prompts/examplebot/SOUL.md
`;
  writeFileSync(path.join(root, "bots/examplebot.yaml"), botSpec);
  saveSkillsLibrary(
    root,
    [{ name: "book-summarizer", path: "skills/book-summarizer", grants: [] }],
    { stateRoot: state, scaffold: true },
  );
  return { root, state, secrets, botSpec };
}

test("get/preview/update bot config with diffs, backups, history, skills and write-only secrets", () => {
  const { root, state, secrets } = fixture();
  const config = getBotConfig(root, "examplebot");
  assert.equal(config.metadata.forge, "github");
  assert.deepEqual(config.runtime.image?.override?.tools, ["github-cli"]);
  assert.equal(config.skills.length, 0);

  const request: BotConfigUpdateRequest = {
    metadata: config.metadata,
    runtime: {
      ...config.runtime,
      image: {
        recipe: "example-runtime",
        override: { tools: ["github-cli", "git", "node@20"] },
      },
      secrets: ["examplebot-model-key", "examplebot-github-token"],
      secretBindings: [
        ...(config.runtime.secretBindings ?? []),
        {
          secret: "examplebot-github-token",
          targetDir: "/run/secrets",
          fileName: "examplebot-github-token",
          readOnly: true,
          consumer: "wrapper",
          wrapperKind: "gh-git",
        },
      ],
    },
    modelPolicy: { model: "provider/example-model", effort: "high" },
    mcpServers: [
      {
        name: "docs",
        enabled: true,
        command: "npx",
        args: ["-y", "docs-mcp"],
        env: [{ key: "DOCS_TOKEN", secret: "examplebot-github-token" }],
      },
    ],
    skills: [{ name: "book-summarizer", access: "read-write" }],
    secretValues: [{ name: "examplebot-github-token", value: "canary-bot-config-secret" }],
    expectedSpecSha256: config.specSha256,
  };

  const preview = previewBotConfigUpdate(root, "examplebot", request, {
    stateRoot: state,
    secretsDir: secrets,
  });
  assert.equal(preview.preview, true);
  assert.equal(preview.changed, true);
  assert.equal(preview.files.length, 2);
  assert.match(preview.files[0].patch ?? "", /node@20/);
  assert.equal(JSON.stringify(preview).includes("canary-bot-config-secret"), false);
  assert.equal(existsSync(path.join(secrets, "bots/examplebot/examplebot-github-token")), false);

  const saved = updateBotConfig(root, "examplebot", request, {
    stateRoot: state,
    secretsDir: secrets,
    actor: "tester",
    now: new Date("2026-12-30T12:00:00Z"),
  });
  assert.equal(saved.changed, true);
  assert.ok(saved.backup?.includes("fold-backups"));
  assert.equal(JSON.stringify(saved).includes("canary-bot-config-secret"), false);
  const secretPath = path.join(secrets, "bots/examplebot/examplebot-github-token");
  assert.equal(readFileSync(secretPath, "utf8"), "canary-bot-config-secret");
  assert.equal(statSync(secretPath).mode & 0o777, 0o600);
  assert.equal(readFileSync(path.join(state, "history.jsonl"), "utf8").includes("canary-bot-config-secret"), false);
  assert.match(readFileSync(path.join(state, "history.jsonl"), "utf8"), /"action":"edit-config"/);

  const fold = loadFold(root);
  assert.equal(fold.ok, true, JSON.stringify(fold.findings));
  const bot = fold.bots[0];
  assert.deepEqual(bot.spec.runtime.image?.override?.tools, ["github-cli", "git", "node@20"]);
  assert.equal(bot.spec.mcp?.servers[0].name, "docs");
  assert.deepEqual(loadSkillsLibrary(root).skills[0].grants, [
    { bot: "examplebot", access: "read-write" },
  ]);

  assert.throws(
    () =>
      previewBotConfigUpdate(root, "examplebot", request, {
        stateRoot: state,
        secretsDir: secrets,
      }),
    /changed since it was loaded/,
  );
  rmSync(path.join(root, ".."), { recursive: true, force: true });
});

test("unchanged skill grants do not reorder skills.yaml during bot config preview", () => {
  const { root, state, secrets } = fixture();
  try {
    mkdirSync(path.join(root, "prompts/otherbot"), { recursive: true });
    writeFileSync(path.join(root, "prompts/otherbot/SOUL.md"), "# otherbot\n");
    writeFileSync(
      path.join(root, "bots/otherbot.yaml"),
      `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: otherbot
runtime:
  adapter: docker
modelPolicy: shared
prompts:
  charter: prompts/otherbot/SOUL.md
`,
    );
    saveSkillsLibrary(
      root,
      [
        {
          name: "book-summarizer",
          path: "skills/book-summarizer",
          grants: [
            { bot: "examplebot", access: "read-write" },
            { bot: "otherbot", access: "read-only" },
          ],
        },
      ],
      { stateRoot: state, scaffold: true },
    );
    const before = readFileSync(path.join(root, "skills.yaml"), "utf8");
    const config = getBotConfig(root, "examplebot");
    const baseRequest: BotConfigUpdateRequest = {
      metadata: config.metadata,
      runtime: config.runtime,
      modelPolicy: config.modelPolicy,
      mcpServers: config.mcpServers,
      skills: config.skills,
      expectedSpecSha256: config.specSha256,
    };
    const unchanged = previewBotConfigUpdate(root, "examplebot", baseRequest, {
      stateRoot: state,
      secretsDir: secrets,
    });
    assert.equal(unchanged.files.some((file) => file.kind === "skills"), false);
    assert.equal(readFileSync(path.join(root, "skills.yaml"), "utf8"), before);

    const changed = updateBotConfig(
      root,
      "examplebot",
      { ...baseRequest, skills: [{ name: "book-summarizer", access: "read-only" }] },
      { stateRoot: state, secretsDir: secrets, actor: "tester", now: new Date("2026-12-30T12:00:00Z") },
    );
    assert.equal(changed.files.some((file) => file.kind === "skills"), true);
    const after = readFileSync(path.join(root, "skills.yaml"), "utf8");
    assert.ok(after.indexOf("bot: examplebot") < after.indexOf("bot: otherbot"));
    assert.match(after, /bot: examplebot\n\s+access: read-only/);
  } finally {
    rmSync(path.join(root, ".."), { recursive: true, force: true });
  }
});
