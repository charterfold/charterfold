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
import test from "node:test";
import {
  defaultCharterTemplate,
  loadFold,
  loadSkillsLibrary,
  previewProvision,
  provisionBot,
  ProvisionError,
  saveSkillsLibrary,
  type ProvisionBotInput,
} from "../src/index.ts";

function tempFold(withSharedPolicy = true): { root: string; state: string; secrets: string } {
  const base = mkdtempSync(path.join(os.tmpdir(), "charterfold-provision-"));
  const root = path.join(base, "fold");
  const state = path.join(base, "state");
  const secrets = path.join(base, "secrets");
  mkdirSync(path.join(root, "bots"), { recursive: true });
  mkdirSync(state, { recursive: true });
  mkdirSync(secrets, { recursive: true });
  if (withSharedPolicy) {
    writeFileSync(
      path.join(root, "model-policy.yaml"),
      "apiVersion: policy/v1alpha1\nkind: ModelPolicy\nshared:\n  model: provider/example-model\n",
    );
  }
  return { root, state, secrets };
}

function input(overrides: Partial<ProvisionBotInput> = {}): ProvisionBotInput {
  return {
    name: "newbot",
    repo: "example/newbot",
    githubIdentity: "newbot",
    modelPolicy: "shared",
    charter: { content: "# newbot\n\nBe a courteous maintainer.\n" },
    runtime: {
      adapter: "docker",
      placement: "host:worker-1",
      image: { recipe: "example-runtime" },
      container: {
        name: "newbot-orca",
        hostname: "newbot-orca",
        user: "node",
        restart: "unless-stopped",
        shmSize: "1gb",
      },
      ports: [{ bind: "127.0.0.1", publish: 6769, target: 6769, protocol: "tcp" }],
      volumes: [{ type: "bind", source: "/srv/charterfold/newbot/orca-home", target: "/home/node/.orca" }],
    },
    secrets: [
      {
        name: "newbot-model-key",
        value: "canary-model-key-value",
        binding: { consumer: "env-at-startup", envName: "OPENROUTER_API_KEY" },
      },
      {
        name: "newbot-github-token",
        value: "canary-github-token-value",
        binding: { consumer: "wrapper", wrapperKind: "gh-git" },
      },
    ],
    ...overrides,
  };
}

test("previewProvision validates and renders files without writing or leaking values", () => {
  const { root, state, secrets } = tempFold();
  const preview = previewProvision(root, input(), { stateRoot: state, secretsDir: secrets });
  assert.equal(preview.preview, true);
  assert.equal(preview.bot, "newbot");
  assert.equal(preview.files.length, 2);
  assert.equal(preview.files[0].path, "bots/newbot.yaml");
  assert.equal(preview.files[1].path, "prompts/newbot/SOUL.md");
  assert.match(preview.files[0].content, /adapter: docker/);
  assert.match(preview.files[0].content, /name: newbot-orca/);
  assert.match(preview.files[0].content, /OPENROUTER_API_KEY/);
  assert.equal(preview.summary.secretsToWrite, 2);
  const serialized = JSON.stringify(preview);
  assert.equal(serialized.includes("canary-model-key-value"), false);
  assert.equal(serialized.includes("canary-github-token-value"), false);
  assert.equal(existsSync(path.join(root, "bots/newbot.yaml")), false);
  assert.equal(existsSync(path.join(root, "prompts/newbot/SOUL.md")), false);
  assert.equal(existsSync(path.join(secrets, "bots/newbot/newbot-model-key")), false);
});

test("provisionBot writes isolated bot spec, charter, 0600 secrets and hash-only history", () => {
  const { root, state, secrets } = tempFold();
  const when = new Date("2026-12-29T12:00:00.000Z");
  const result = provisionBot(root, input(), {
    stateRoot: state,
    secretsDir: secrets,
    actor: "tester",
    now: when,
  });
  assert.equal(result.created, true);
  assert.equal(result.summary.secretsWritten, 2);
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes("canary-model-key-value"), false);
  assert.equal(serialized.includes("canary-github-token-value"), false);

  const modelKey = path.join(secrets, "bots/newbot/newbot-model-key");
  assert.equal(readFileSync(modelKey, "utf8"), "canary-model-key-value");
  assert.equal(statSync(modelKey).mode & 0o777, 0o600);
  assert.equal(statSync(path.dirname(modelKey)).mode & 0o777, 0o700);

  const fold = loadFold(root);
  assert.equal(fold.ok, true);
  const bot = fold.bots.find((entry) => entry.name === "newbot");
  assert.ok(bot);
  assert.equal(bot.spec.runtime.container?.name, "newbot-orca");
  assert.deepEqual(bot.spec.runtime.secrets, ["newbot-model-key", "newbot-github-token"]);
  assert.equal(bot.spec.runtime.secretBindings?.length, 2);

  const historyText = readFileSync(path.join(state, "history.jsonl"), "utf8");
  const entry = JSON.parse(historyText.trim()) as Record<string, unknown>;
  assert.equal(entry.action, "provision");
  assert.deepEqual(entry.changedBots, ["newbot"]);
  assert.deepEqual(entry.files, ["bots/newbot.yaml", "prompts/newbot/SOUL.md"]);
  assert.equal(historyText.includes("canary-model-key-value"), false);
  assert.equal(historyText.includes("canary-github-token-value"), false);

  assert.throws(
    () => provisionBot(root, input(), { stateRoot: state, secretsDir: secrets }),
    /already exists/,
  );
});

test("provisionBot supports forge-neutral metadata without requiring GitHub", () => {
  const { root, state, secrets } = tempFold();
  const result = provisionBot(
    root,
    input({
      name: "forgebot",
      repo: "example/forgebot",
      githubIdentity: undefined,
      forge: "forgejo",
      gitHost: "git.example.invalid",
      identity: "forgebot",
      charter: { content: "# forgebot\n" },
      secrets: [],
    }),
    { stateRoot: state, secretsDir: secrets },
  );
  assert.equal(result.created, true);
  const specText = readFileSync(path.join(root, "bots/forgebot.yaml"), "utf8");
  assert.match(specText, /forge: forgejo/);
  assert.match(specText, /gitHost: git\.example\.invalid/);
  assert.match(specText, /identity: forgebot/);
  assert.equal(specText.includes("githubIdentity"), false);

  const noForge = provisionBot(
    root,
    input({
      name: "noforgebot",
      repo: undefined,
      githubIdentity: undefined,
      charter: { content: "# noforgebot\n" },
      secrets: [],
    }),
    { stateRoot: state, secretsDir: secrets },
  );
  assert.equal(noForge.created, true);
  const fold = loadFold(root);
  assert.equal(fold.ok, true);
  const bot = fold.bots.find((entry) => entry.name === "forgebot");
  assert.equal(bot?.spec.metadata.identity, "forgebot");
  assert.equal(bot?.spec.metadata.githubIdentity, undefined);
});

test("provisionBot supports per-bot MCP selection and a neutral default charter", () => {
  const { root, state, secrets } = tempFold();
  const result = provisionBot(
    root,
    input({
      name: "mcpbot",
      repo: undefined,
      githubIdentity: undefined,
      charter: { content: "# mcpbot\n" },
      secrets: [{ name: "mcpbot-model-key", value: "canary-mcp-key" }],
      mcp: {
        servers: [
          {
            name: "docs",
            enabled: true,
            command: "npx",
            args: ["-y", "docs-mcp"],
            env: [
              { key: "LOG_LEVEL", value: "info" },
              { key: "DOCS_TOKEN", secret: "mcpbot-model-key" },
            ],
          },
        ],
      },
    }),
    { stateRoot: state, secretsDir: secrets },
  );
  assert.equal(result.created, true);
  const specText = readFileSync(path.join(root, "bots/mcpbot.yaml"), "utf8");
  assert.match(specText, /mcp:/);
  assert.match(specText, /docs:/);
  assert.match(specText, /DOCS_TOKEN/);
  const fold = loadFold(root);
  assert.equal(fold.ok, true);
  const bot = fold.bots.find((entry) => entry.name === "mcpbot");
  assert.equal(bot?.spec.mcp?.servers[0].name, "docs");

  assert.throws(
    () =>
      previewProvision(
        root,
        input({
          name: "badmcpbot",
          mcp: {
            servers: [
              {
                name: "docs",
                enabled: true,
                command: "npx",
                args: [],
                env: [{ key: "TOKEN", secret: "unknown-secret" }],
              },
            ],
          },
        }),
        { stateRoot: state, secretsDir: secrets },
      ),
    /undeclared secret/,
  );

  const neutral = defaultCharterTemplate({ name: "digestbot", purpose: "Send a daily digest." });
  assert.equal(neutral.includes("GitHub"), false);
  assert.match(neutral, /Send a daily digest/);
});

test("provisionBot can grant existing shared skills to the new bot", () => {
  const { root, state, secrets } = tempFold();
  saveSkillsLibrary(
    root,
    [
      {
        name: "book-summarizer",
        path: "skills/book-summarizer",
        grants: [],
      },
    ],
    { stateRoot: state, scaffold: true },
  );
  const before = readFileSync(path.join(root, "skills.yaml"), "utf8");
  const result = provisionBot(
    root,
    input({
      name: "skillbot",
      charter: { content: "# skillbot\n" },
      secrets: [{ name: "skillbot-model-key", value: "x" }],
      skills: [{ name: "book-summarizer", access: "read-write" }],
    }),
    { stateRoot: state, secretsDir: secrets },
  );
  assert.equal(result.created, true);
  const library = loadSkillsLibrary(root);
  assert.deepEqual(library.skills[0].grants, [{ bot: "skillbot", access: "read-write" }]);
  const history = readFileSync(path.join(state, "history.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { action: string; backups: string[] });
  const provisionEntry = history.find((entry) => entry.action === "provision");
  assert.ok(provisionEntry);
  assert.equal(provisionEntry.backups.length, 1);
  assert.match(provisionEntry.backups[0], /^fold-backups\/.+\/skills\.yaml$/);
  const backup = readFileSync(path.join(state, provisionEntry.backups[0]!), "utf8");
  assert.equal(backup.startsWith(before.slice(0, before.indexOf("skills:"))), true);
  assert.equal(backup.includes("skillbot"), false);
});

function assertNoPartialProvision(
  root: string,
  state: string,
  secrets: string,
  bot = "newbot",
): void {
  assert.equal(existsSync(path.join(root, `bots/${bot}.yaml`)), false);
  assert.equal(existsSync(path.join(root, `prompts/${bot}`)), false);
  assert.equal(existsSync(path.join(secrets, "bots", bot)), false);
  const historyFile = path.join(state, "history.jsonl");
  if (existsSync(historyFile)) {
    const entries = readFileSync(historyFile, "utf8")
      .trim()
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { action: string; bot?: string });
    assert.equal(
      entries.some((entry) => entry.action === "provision" && entry.bot === bot),
      false,
    );
  }
}

test("provisionBot rolls back secret and fold writes when a secret write fails and allows retry", () => {
  const { root, state, secrets } = tempFold();
  let failed = false;
  assert.throws(
    () =>
      provisionBot(root, input(), {
        stateRoot: state,
        secretsDir: secrets,
        hooks: {
          beforeWrite: (event) => {
            if (event.kind === "secret" && event.path === "bots/newbot/newbot-github-token") {
              failed = true;
              throw new Error("injected secret write failure");
            }
          },
        },
      }),
    (error: unknown) => {
      assert.ok(error instanceof ProvisionError);
      assert.match(error.message, /bots\/newbot\/newbot-github-token/);
      assert.match(error.message, /rolled back/);
      assert.equal(error.message.includes("canary-github-token-value"), false);
      return true;
    },
  );
  assert.equal(failed, true);
  assertNoPartialProvision(root, state, secrets);

  // Preview still works and the same bot name can be provisioned again.
  const preview = previewProvision(root, input(), { stateRoot: state, secretsDir: secrets });
  assert.equal(preview.ok, true);
  const retried = provisionBot(root, input(), {
    stateRoot: state,
    secretsDir: secrets,
    actor: "tester",
    now: new Date("2026-12-29T12:00:00.000Z"),
  });
  assert.equal(retried.created, true);
  assert.equal(existsSync(path.join(root, "bots/newbot.yaml")), true);
  assert.equal(existsSync(path.join(root, "prompts/newbot/SOUL.md")), true);
  assert.equal(readFileSync(path.join(secrets, "bots/newbot/newbot-model-key"), "utf8"), "canary-model-key-value");
  assert.equal(readFileSync(path.join(secrets, "bots/newbot/newbot-github-token"), "utf8"), "canary-github-token-value");
  const entries = readFileSync(path.join(state, "history.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { action: string; bot?: string });
  assert.equal(entries.filter((entry) => entry.action === "provision" && entry.bot === "newbot").length, 1);
});

test("provisionBot rolls back everything when a later stage fails (charter, skills, history)", () => {
  for (const failingKind of ["charter", "skills", "history"] as const) {
    const { root, state, secrets } = tempFold();
    saveSkillsLibrary(
      root,
      [{ name: "book-summarizer", path: "skills/book-summarizer", grants: [] }],
      { stateRoot: state, scaffold: true },
    );
    const skillsBefore = readFileSync(path.join(root, "skills.yaml"), "utf8");
    const historical = readFileSync(path.join(state, "history.jsonl"), "utf8");
    assert.throws(
      () =>
        provisionBot(
          root,
          input({
            skills: [{ name: "book-summarizer", access: "read-only" }],
          }),
          {
            stateRoot: state,
            secretsDir: secrets,
            hooks: {
              beforeWrite: (event) => {
                if (event.kind === failingKind) throw new Error(`injected ${failingKind} failure`);
              },
            },
          },
        ),
      (error: unknown) => {
        assert.ok(error instanceof ProvisionError);
        assert.match(error.message, /rolled back/);
        return true;
      },
      `failing stage: ${failingKind}`,
    );
    assertNoPartialProvision(root, state, secrets);
    assert.equal(readFileSync(path.join(root, "skills.yaml"), "utf8"), skillsBefore);
    assert.equal(readFileSync(path.join(state, "history.jsonl"), "utf8"), historical);
    assert.equal(loadSkillsLibrary(root).skills[0].grants.length, 0);
    // Retry succeeds after clearing the injected failure.
    const result = provisionBot(
      root,
      input({ skills: [{ name: "book-summarizer", access: "read-only" }] }),
      { stateRoot: state, secretsDir: secrets },
    );
    assert.equal(result.created, true);
    assert.deepEqual(loadSkillsLibrary(root).skills[0].grants, [
      { bot: "newbot", access: "read-only" },
    ]);
  }
});

test("provision preflight warns and provision fails actionably when the secrets dir is unwritable", (t) => {
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("permission checks do not apply to root");
    return;
  }
  const { root, state, secrets } = tempFold();
  const botsDir = path.join(secrets, "bots");
  mkdirSync(botsDir, { mode: 0o700 });
  chmodSync(botsDir, 0o500);
  try {
    const preview = previewProvision(root, input(), { stateRoot: state, secretsDir: secrets });
    const warning = preview.findings.find(
      (finding) => finding.code === "provision.secret-dir-unwritable",
    );
    assert.ok(warning);
    assert.equal(warning.severity, "warning");
    assert.match(warning.message, /bots\/newbot\/newbot-model-key/);

    assert.throws(
      () => provisionBot(root, input(), { stateRoot: state, secretsDir: secrets }),
      (error: unknown) => {
        assert.ok(error instanceof ProvisionError);
        assert.match(error.message, /Cannot write secret source "bots\/newbot\/newbot-model-key"/);
        assert.match(error.message, /EACCES|EPERM/);
        assert.equal(error.message.includes("canary-model-key-value"), false);
        assert.equal(error.message.includes(secrets), false);
        return true;
      },
    );
    assertNoPartialProvision(root, state, secrets);
  } finally {
    chmodSync(botsDir, 0o700);
  }
  const retried = provisionBot(root, input(), { stateRoot: state, secretsDir: secrets });
  assert.equal(retried.created, true);
  assert.equal(existsSync(path.join(secrets, "bots/newbot/newbot-model-key")), true);
});

test("previewProvision rejects duplicate/conflicting keys, path escapes and missing sources", () => {
  const { root, state, secrets } = tempFold();
  provisionBot(root, input(), { stateRoot: state, secretsDir: secrets });

  assert.throws(
    () =>
      previewProvision(
        root,
        input({ name: "otherbot", secrets: [{ name: "newbot-model-key", value: "x" }] }),
        { stateRoot: state, secretsDir: secrets },
      ),
    /already declared/,
  );
  assert.throws(
    () =>
      previewProvision(root, input({ name: "badbot", charter: { content: "x", path: "../SOUL.md" } }), {
        stateRoot: state,
        secretsDir: secrets,
      }),
    /escapes its root/,
  );
  assert.throws(
    () =>
      previewProvision(
        root,
        input({
          name: "otherbot",
          secrets: [{ name: "otherbot-key", value: "x" }],
        }),
        { stateRoot: state },
      ),
    /secretsDir is required/,
  );
  const preview = previewProvision(
    root,
    input({
      name: "otherbot",
      secrets: [{ name: "otherbot-key" }],
    }),
    { stateRoot: state, secretsDir: secrets },
  );
  assert.equal(preview.secrets[0].willWrite, false);
  assert.match(
    preview.findings.map((finding) => finding.code).join(","),
    /provision\.secret-source-missing/,
  );
});

test("previewProvision enforces shared model availability and shared key reuse", () => {
  const noPolicy = tempFold(false);
  assert.throws(
    () =>
      previewProvision(noPolicy.root, input(), {
        stateRoot: noPolicy.state,
        secretsDir: noPolicy.secrets,
      }),
    /model-policy\.yaml/,
  );
  const policy = tempFold();
  writeFileSync(
    path.join(policy.root, "bots/otherbot.yaml"),
    `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: otherbot
runtime:
  adapter: docker
  secrets: [org-token]
modelPolicy: shared
prompts:
  charter: prompts/otherbot/SOUL.md
`,
  );
  mkdirSync(path.join(policy.root, "prompts/otherbot"), { recursive: true });
  writeFileSync(path.join(policy.root, "prompts/otherbot/SOUL.md"), "# otherbot\n");
  writeFileSync(
    path.join(policy.root, "secrets.yaml"),
    "apiVersion: secrets/v1alpha1\nkind: SecretsPolicy\nshared:\n  - name: org-token\n    allowBots: [otherbot]\n",
  );
  assert.throws(
    () =>
      previewProvision(
        policy.root,
        input({ secrets: [{ name: "org-token", value: "x" }] }),
        { stateRoot: policy.state, secretsDir: policy.secrets },
      ),
    /shared/,
  );
});
