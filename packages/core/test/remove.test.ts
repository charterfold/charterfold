import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  BotNotFoundError,
  loadFold,
  loadSkillsLibrary,
  LocalAdapter,
  previewProvision,
  previewRemoveBot,
  provisionBot,
  removeBot,
} from "../src/index.ts";

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

interface Fixture {
  base: string;
  root: string;
  state: string;
  secrets: string;
}

function writeFoldFile(root: string, relative: string, content: string): void {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

async function applyLocal(root: string, state: string, secrets: string) {
  const adapter = new LocalAdapter({ root: state, secretsDir: secrets });
  const fold = loadFold(root);
  assert.equal(fold.ok, true);
  const actions = adapter.plan(fold, await adapter.inspect());
  await adapter.apply(fold, actions);
  return adapter;
}

function fixture(): Fixture {
  const base = mkdtempSync(path.join(os.tmpdir(), "charterfold-remove-"));
  const root = path.join(base, "fold");
  const state = path.join(base, "state");
  const secrets = path.join(base, "secrets");
  mkdirSync(path.join(root, "bots"), { recursive: true });
  mkdirSync(state, { recursive: true });
  mkdirSync(secrets, { recursive: true });
  writeFileSync(
    path.join(root, "model-policy.yaml"),
    "apiVersion: policy/v1alpha1\nkind: ModelPolicy\nshared:\n  model: provider/example-model\n",
  );
  writeFileSync(
    path.join(root, "skills.yaml"),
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
  - name: daily-digest
    grants:
      - bot: examplebot
        access: read-only
  - name: unrelated-skill
    grants: []
`,
  );
  for (const name of ["book-summarizer", "daily-digest", "unrelated-skill"]) {
    writeFoldFile(root, `skills/${name}/SKILL.md`, `# ${name}\n`);
  }
  writeFoldFile(
    root,
    "bots/examplebot.yaml",
    `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
  repo: example/examplebot
runtime:
  adapter: local
  secrets:
    - examplebot-model-key
    - examplebot-github-token
modelPolicy: shared
prompts:
  charter: prompts/examplebot/SOUL.md
  jobs:
    - name: triage
      schedule: "0 9 * * *"
      prompt: prompts/examplebot/triage.md
    - name: report
      schedule: "0 17 * * *"
      prompt: prompts/examplebot/report.md
`,
  );
  writeFoldFile(root, "prompts/examplebot/SOUL.md", "# examplebot\n");
  writeFoldFile(root, "prompts/examplebot/triage.md", "Triage the queue.\n");
  writeFoldFile(root, "prompts/examplebot/report.md", "Write the report.\n");
  writeFoldFile(
    root,
    "bots/otherbot.yaml",
    `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: otherbot
runtime:
  adapter: local
  secrets:
    - otherbot-key
modelPolicy: shared
prompts:
  charter: prompts/otherbot/SOUL.md
  jobs:
    - name: keep
      schedule: "0 8 * * *"
      prompt: prompts/otherbot/keep.md
`,
  );
  writeFoldFile(root, "prompts/otherbot/SOUL.md", "# otherbot\n");
  writeFoldFile(root, "prompts/otherbot/keep.md", "Keep going.\n");
  mkdirSync(path.join(secrets, "bots/examplebot"), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(secrets, "bots/examplebot/examplebot-model-key"), "canary-model-key\n", {
    mode: 0o600,
  });
  writeFileSync(
    path.join(secrets, "bots/examplebot/examplebot-github-token"),
    "canary-github-token\n",
    { mode: 0o600 },
  );
  writeFileSync(path.join(secrets, "bots/examplebot/leftover-secret"), "canary-leftover\n", {
    mode: 0o600,
  });
  mkdirSync(path.join(secrets, "bots/otherbot"), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(secrets, "bots/otherbot/otherbot-key"), "canary-otherbot\n", {
    mode: 0o600,
  });
  mkdirSync(path.join(secrets, "shared"), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(secrets, "shared/org-token"), "canary-shared\n", { mode: 0o600 });
  return { base, root, state, secrets };
}

function historyEntries(state: string): Array<Record<string, unknown>> {
  const file = path.join(state, "history.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("previewRemoveBot lists fold files, backups, grants, live runtime and secret sources without writing", async () => {
  const { root, state, secrets } = fixture();
  const adapter = await applyLocal(root, state, secrets);
  const preview = await previewRemoveBot(root, "examplebot", {
    secretsDir: secrets,
    adapter,
  });
  assert.equal(preview.preview, true);
  assert.equal(preview.bot, "examplebot");
  assert.deepEqual(
    preview.files.map((file) => `${file.path}:${file.kind}:${file.action}`),
    [
      "bots/examplebot.yaml:spec:remove",
      "prompts/examplebot/SOUL.md:charter:remove",
      "prompts/examplebot/triage.md:job-prompt:remove",
      "prompts/examplebot/report.md:job-prompt:remove",
      "skills.yaml:skills:update",
    ],
  );
  assert.equal(preview.files[0].backup, true);
  assert.equal(
    preview.files[0].sha256,
    sha256(readFileSync(path.join(root, "bots/examplebot.yaml"), "utf8")),
  );
  assert.equal(preview.files[2].job, "triage");
  assert.ok(preview.files[4].newSha256);
  assert.notEqual(preview.files[4].newSha256, preview.files[4].sha256);
  assert.deepEqual(preview.removed, [
    "bots/examplebot.yaml",
    "prompts/examplebot/SOUL.md",
    "prompts/examplebot/triage.md",
    "prompts/examplebot/report.md",
  ]);
  assert.deepEqual(preview.backupFiles, [...preview.removed, "skills.yaml"]);
  assert.deepEqual(preview.skillGrants, [
    { skill: "book-summarizer", access: "read-write" },
    { skill: "daily-digest", access: "read-only" },
  ]);
  assert.deepEqual(preview.promptDir, { path: "prompts/examplebot", exists: true, willPrune: true });
  assert.equal(preview.runtime.remove, true);
  assert.equal(preview.runtime.adapter, "local");
  assert.equal(preview.runtime.exists, true);
  assert.equal(preview.runtime.action, "remove");
  assert.match(String(preview.runtime.message), /Live runtime state will be removed/);
  assert.equal(preview.secrets.remove, true);
  assert.equal(preview.secrets.configured, true);
  assert.equal(preview.secrets.dir, "bots/examplebot");
  assert.equal(preview.secrets.count, 3);
  assert.deepEqual(
    preview.secrets.files.map((source) => ({
      name: source.name,
      source: source.source,
      declared: source.declared,
      exists: source.exists,
    })),
    [
      { name: "examplebot-github-token", source: "bots/examplebot/examplebot-github-token", declared: true, exists: true },
      { name: "examplebot-model-key", source: "bots/examplebot/examplebot-model-key", declared: true, exists: true },
      { name: "leftover-secret", source: "bots/examplebot/leftover-secret", declared: false, exists: true },
    ],
  );
  assert.deepEqual(preview.summary, {
    files: 5,
    removed: 4,
    backups: 5,
    skillGrants: 2,
    secretFiles: 3,
    runtime: "remove",
  });
  const serialized = JSON.stringify(preview);
  assert.equal(serialized.includes("canary-"), false);
  // Preview is read-only.
  assert.equal(existsSync(path.join(root, "bots/examplebot.yaml")), true);
  assert.equal(existsSync(path.join(state, "bots/examplebot")), true);
  assert.equal(existsSync(path.join(secrets, "bots/examplebot/examplebot-model-key")), true);
  assert.equal(existsSync(path.join(state, "fold-backups")), false);
  assert.equal(historyEntries(state).filter((entry) => entry.action === "remove-bot").length, 0);
});

test("previewRemoveBot reflects removeRuntime/removeSecrets opt-outs", async () => {
  const { root, state, secrets } = fixture();
  const adapter = await applyLocal(root, state, secrets);
  const keepBoth = await previewRemoveBot(root, "examplebot", {
    secretsDir: secrets,
    adapter,
    removeRuntime: false,
    removeSecrets: false,
  });
  assert.equal(keepBoth.runtime.remove, false);
  assert.equal(keepBoth.runtime.exists, true);
  assert.equal(keepBoth.runtime.action, "keep");
  assert.equal(keepBoth.secrets.remove, false);
  assert.equal(keepBoth.secrets.count, 3);
  assert.match(String(keepBoth.secrets.message), /kept/);
  assert.equal(keepBoth.summary.runtime, "keep");
  const keepRuntime = await previewRemoveBot(root, "examplebot", {
    secretsDir: secrets,
    adapter,
    removeRuntime: false,
  });
  assert.equal(keepRuntime.runtime.action, "keep");
  assert.equal(keepRuntime.secrets.remove, true);
});

test("removeBot removes fold state, live runtime and secret sources, backs up and records hash-only history", async () => {
  const { root, state, secrets } = fixture();
  const adapter = await applyLocal(root, state, secrets);
  assert.equal(existsSync(path.join(state, "bots/examplebot")), true);
  assert.equal(existsSync(path.join(state, "bots/otherbot")), true);
  const when = new Date("2026-12-31T18:00:00.000Z");
  const beforeSpec = readFileSync(path.join(root, "bots/examplebot.yaml"), "utf8");
  const beforeCharter = readFileSync(path.join(root, "prompts/examplebot/SOUL.md"), "utf8");
  const beforeSkills = readFileSync(path.join(root, "skills.yaml"), "utf8");
  const result = await removeBot(root, "examplebot", {
    stateRoot: state,
    secretsDir: secrets,
    adapter,
    actor: "tester",
    now: when,
  });
  assert.equal(result.preview, false);
  assert.equal(result.bot, "examplebot");
  assert.equal(result.timestamp, when.toISOString());
  assert.deepEqual(result.removed, [
    "bots/examplebot.yaml",
    "prompts/examplebot/SOUL.md",
    "prompts/examplebot/triage.md",
    "prompts/examplebot/report.md",
  ]);
  // Fold state removed.
  assert.equal(existsSync(path.join(root, "bots/examplebot.yaml")), false);
  assert.equal(existsSync(path.join(root, "prompts/examplebot")), false);
  assert.equal(result.promptDir.willPrune, true);
  // Live runtime removed; other bot runtime stays.
  assert.equal(result.runtime.action, "remove");
  assert.equal(result.runtime.removed, true);
  assert.equal(existsSync(path.join(state, "bots/examplebot")), false);
  assert.equal(existsSync(path.join(state, "bots/otherbot")), true);
  // Per-bot secret sources removed; other bot + shared secrets stay.
  assert.equal(result.secrets.deleted, true);
  assert.deepEqual(result.secrets.deletedFiles, [
    "bots/examplebot/examplebot-github-token",
    "bots/examplebot/examplebot-model-key",
    "bots/examplebot/leftover-secret",
  ]);
  assert.equal(existsSync(path.join(secrets, "bots/examplebot")), false);
  assert.equal(readFileSync(path.join(secrets, "bots/otherbot/otherbot-key"), "utf8"), "canary-otherbot\n");
  assert.equal(readFileSync(path.join(secrets, "shared/org-token"), "utf8"), "canary-shared\n");
  // Unrelated bots and files stay intact.
  assert.equal(existsSync(path.join(root, "bots/otherbot.yaml")), true);
  assert.equal(existsSync(path.join(root, "prompts/otherbot/SOUL.md")), true);
  assert.equal(existsSync(path.join(root, "skills/unrelated-skill/SKILL.md")), true);
  // Skill grants for the removed bot are gone; other bot grants remain.
  const library = loadSkillsLibrary(root);
  assert.deepEqual(library.skills[0].grants, [{ bot: "otherbot", access: "read-only" }]);
  assert.deepEqual(library.skills[1].grants, []);
  const fold = loadFold(root);
  assert.equal(fold.ok, true);
  assert.deepEqual(fold.bots.map((bot) => bot.name), ["otherbot"]);

  // Every affected fold file is backed up with its original content; runtime state is backed up too.
  const stamp = when.toISOString().replace(/[:.]/g, "-");
  const foldBackups = [
    `fold-backups/${stamp}/bots/examplebot.yaml`,
    `fold-backups/${stamp}/prompts/examplebot/SOUL.md`,
    `fold-backups/${stamp}/prompts/examplebot/triage.md`,
    `fold-backups/${stamp}/prompts/examplebot/report.md`,
    `fold-backups/${stamp}/skills.yaml`,
  ];
  for (const backup of foldBackups) {
    assert.equal(result.backups.includes(backup), true, `missing backup ${backup}`);
    const absolute = path.join(state, backup);
    assert.equal(existsSync(absolute), true);
    assert.equal(statSync(absolute).mode & 0o777, 0o600);
  }
  assert.equal(readFileSync(path.join(state, foldBackups[0]), "utf8"), beforeSpec);
  assert.equal(readFileSync(path.join(state, foldBackups[1]), "utf8"), beforeCharter);
  assert.equal(readFileSync(path.join(state, foldBackups[4]), "utf8"), beforeSkills);
  const runtimeBackups = result.backups.filter((backup) => backup.startsWith("backups/"));
  assert.equal(runtimeBackups.length, 1);
  assert.equal(existsSync(path.join(state, runtimeBackups[0])), true);
  // Runtime backups never include secret files.
  assert.equal(existsSync(path.join(state, runtimeBackups[0], "secrets")), false);

  // History is a single hash-only remove-bot entry with no secret values.
  const entries = historyEntries(state);
  const removeEntries = entries.filter((entry) => entry.action === "remove-bot");
  assert.equal(removeEntries.length, 1);
  const entry = removeEntries[0];
  assert.equal(entry.actor, "tester");
  assert.deepEqual(entry.changedBots, ["examplebot"]);
  assert.deepEqual(entry.backups, result.backups);
  assert.deepEqual(entry.files, [...result.removed, "skills.yaml"]);
  assert.deepEqual(entry.skillGrants, [
    { skill: "book-summarizer", access: "read-write" },
    { skill: "daily-digest", access: "read-only" },
  ]);
  assert.deepEqual(entry.removedSecrets, result.secrets.deletedFiles);
  assert.deepEqual(entry.runtimeRemoved, { adapter: "local" });
  const hashes = entry.fileHashes as Array<{ path: string; sha256: string }>;
  assert.deepEqual(hashes, [
    { path: "bots/examplebot.yaml", sha256: sha256(beforeSpec) },
    { path: "prompts/examplebot/SOUL.md", sha256: sha256(beforeCharter) },
    { path: "prompts/examplebot/triage.md", sha256: sha256("Triage the queue.\n") },
    { path: "prompts/examplebot/report.md", sha256: sha256("Write the report.\n") },
    { path: "skills.yaml", sha256: sha256(beforeSkills) },
  ]);
  const serializedHistory = JSON.stringify(entries);
  assert.equal(serializedHistory.includes("canary-"), false);

  // Re-provisioning the same name previews and succeeds (secret source was deleted).
  const provisionInput = {
    name: "examplebot",
    modelPolicy: "shared" as const,
    charter: { content: "# examplebot again\n" },
    runtime: { adapter: "local" },
    secrets: [{ name: "examplebot-model-key", value: "new-canary-key" }],
  };
  const provisionPreview = previewProvision(root, provisionInput, {
    stateRoot: state,
    secretsDir: secrets,
  });
  assert.equal(provisionPreview.ok, true);
  const created = provisionBot(root, provisionInput, { stateRoot: state, secretsDir: secrets });
  assert.equal(created.created, true);
  assert.equal(existsSync(path.join(root, "bots/examplebot.yaml")), true);
  assert.equal(readFileSync(path.join(secrets, "bots/examplebot/examplebot-model-key"), "utf8"), "new-canary-key");
  assert.equal(loadFold(root).ok, true);
});

test("removeBot can keep the live runtime or the secret sources", async () => {
  const { root, state, secrets } = fixture();
  const adapter = await applyLocal(root, state, secrets);
  const keptRuntime = await removeBot(root, "examplebot", {
    stateRoot: state,
    secretsDir: secrets,
    adapter,
    removeRuntime: false,
  });
  assert.equal(keptRuntime.runtime.action, "keep");
  assert.equal(keptRuntime.runtime.removed, false);
  assert.equal(existsSync(path.join(state, "bots/examplebot")), true);
  assert.equal(existsSync(path.join(secrets, "bots/examplebot")), false);
  assert.equal(existsSync(path.join(root, "bots/examplebot.yaml")), false);
  // The kept live runtime now shows up as remove-bot drift and in the plan.
  const fold = loadFold(root);
  assert.equal(fold.ok, true);
  const plan = adapter.plan(fold, await adapter.inspect());
  assert.deepEqual(
    plan.filter((action) => action.kind !== "no-op"),
    [{ kind: "remove-bot", bot: "examplebot" }],
  );

  // Second fixture: remove runtime but keep secret sources.
  const second = fixture();
  const secondAdapter = await applyLocal(second.root, second.state, second.secrets);
  const keptSecrets = await removeBot(second.root, "examplebot", {
    stateRoot: second.state,
    secretsDir: second.secrets,
    adapter: secondAdapter,
    removeSecrets: false,
  });
  assert.equal(keptSecrets.secrets.remove, false);
  assert.equal(keptSecrets.secrets.deleted, false);
  assert.equal(existsSync(path.join(second.secrets, "bots/examplebot/examplebot-model-key")), true);
  assert.equal(existsSync(path.join(second.state, "bots/examplebot")), false);
  assert.equal(keptSecrets.runtime.removed, true);
  const history = historyEntries(second.state).filter((entry) => entry.action === "remove-bot");
  assert.equal(history.length, 1);
  assert.equal(history[0].removedSecrets, undefined);
});

test("removeBot keeps unrelated files in prompts/<bot> and cleans up partial bots", async () => {
  const { root, state, secrets } = fixture();
  writeFoldFile(root, "prompts/examplebot/notes.md", "Operator notes.\n");
  const adapter = new LocalAdapter({ root: state, secretsDir: secrets });
  const preview = await previewRemoveBot(root, "examplebot", { secretsDir: secrets, adapter });
  assert.deepEqual(preview.promptDir, { path: "prompts/examplebot", exists: true, willPrune: false });
  assert.equal(preview.runtime.action, "none");
  assert.match(String(preview.runtime.message), /No live runtime found/);
  await removeBot(root, "examplebot", { stateRoot: state, secretsDir: secrets, adapter });
  assert.equal(existsSync(path.join(root, "prompts/examplebot/notes.md")), true);
  assert.equal(existsSync(path.join(root, "prompts/examplebot/SOUL.md")), false);
  assert.equal(existsSync(path.join(secrets, "bots/examplebot")), false);

  // Partial bot: spec + charter, a job whose prompt file is missing, one missing charter.
  writeFoldFile(
    root,
    "bots/partialbot.yaml",
    `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: partialbot
runtime:
  adapter: local
modelPolicy: shared
prompts:
  charter: prompts/partialbot/SOUL.md
  jobs:
    - name: ghost
      schedule: "0 6 * * *"
      prompt: prompts/partialbot/ghost.md
`,
  );
  writeFoldFile(root, "prompts/partialbot/SOUL.md", "# partialbot\n");
  writeFoldFile(
    root,
    "bots/nospecbot.yaml",
    `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: nospecbot
runtime:
  adapter: local
modelPolicy: shared
prompts:
  charter: prompts/nospecbot/SOUL.md
`,
  );
  assert.equal(loadFold(root).ok, false);

  const partialPreview = await previewRemoveBot(root, "partialbot", { secretsDir: secrets, adapter });
  assert.deepEqual(
    partialPreview.files.map((file) => `${file.path}:${file.exists}:${file.backup}`),
    [
      "bots/partialbot.yaml:true:true",
      "prompts/partialbot/SOUL.md:true:true",
      "prompts/partialbot/ghost.md:false:false",
    ],
  );
  assert.deepEqual(partialPreview.removed, ["bots/partialbot.yaml", "prompts/partialbot/SOUL.md"]);
  assert.equal(partialPreview.runtime.action, "none");
  assert.equal(partialPreview.secrets.count, 0);
  const partialResult = await removeBot(root, "partialbot", {
    stateRoot: state,
    secretsDir: secrets,
    adapter,
  });
  assert.equal(partialResult.promptDir.willPrune, true);
  assert.equal(existsSync(path.join(root, "prompts/partialbot")), false);

  const noCharter = await removeBot(root, "nospecbot", {
    stateRoot: state,
    secretsDir: secrets,
    adapter,
  });
  assert.deepEqual(noCharter.removed, ["bots/nospecbot.yaml"]);
  assert.equal(existsSync(path.join(root, "bots/nospecbot.yaml")), false);
  assert.equal(loadFold(root).ok, true);
  assert.deepEqual(loadFold(root).bots.map((bot) => bot.name), ["otherbot"]);
  assert.equal(historyEntries(state).filter((entry) => entry.action === "remove-bot").length, 3);
});

test("removeBot refuses path traversal and symlink escapes without deleting anything", async () => {
  const { base, root, state, secrets } = fixture();
  const adapter = new LocalAdapter({ root: state, secretsDir: secrets });
  const outsideFile = path.join(base, "outside-secret.md");
  writeFileSync(outsideFile, "do not delete\n");
  writeFoldFile(
    root,
    "bots/escapebot.yaml",
    `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: escapebot
runtime:
  adapter: local
modelPolicy: shared
prompts:
  charter: ../outside-secret.md
`,
  );
  await assert.rejects(
    () => previewRemoveBot(root, "escapebot", { secretsDir: secrets, adapter }),
    /escapes the fold root/,
  );
  await assert.rejects(
    () => removeBot(root, "escapebot", { stateRoot: state, secretsDir: secrets, adapter }),
    /escapes the fold root/,
  );
  assert.equal(existsSync(path.join(root, "bots/escapebot.yaml")), true);
  assert.equal(readFileSync(outsideFile, "utf8"), "do not delete\n");

  // A declared prompt that is a symlink to a file outside the fold.
  writeFoldFile(
    root,
    "bots/symlinkbot.yaml",
    `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: symlinkbot
runtime:
  adapter: local
modelPolicy: shared
prompts:
  charter: prompts/symlinkbot/SOUL.md
  jobs:
    - name: linked
      schedule: "0 7 * * *"
      prompt: prompts/symlinkbot/linked.md
`,
  );
  writeFoldFile(root, "prompts/symlinkbot/SOUL.md", "# symlinkbot\n");
  symlinkSync(outsideFile, path.join(root, "prompts/symlinkbot/linked.md"));
  assert.equal(lstatSync(path.join(root, "prompts/symlinkbot/linked.md")).isSymbolicLink(), true);
  await assert.rejects(
    () => removeBot(root, "symlinkbot", { stateRoot: state, secretsDir: secrets, adapter }),
    /symlink/,
  );
  assert.equal(existsSync(path.join(root, "bots/symlinkbot.yaml")), true);
  assert.equal(existsSync(path.join(root, "prompts/symlinkbot/SOUL.md")), true);
  assert.equal(readFileSync(outsideFile, "utf8"), "do not delete\n");

  // A prompt directory that is a symlink to a directory outside the fold.
  const outsideDir = path.join(base, "outside-dir");
  mkdirSync(outsideDir);
  writeFileSync(path.join(outsideDir, "SOUL.md"), "outside\n");
  writeFoldFile(
    root,
    "bots/dirlinkbot.yaml",
    `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: dirlinkbot
runtime:
  adapter: local
modelPolicy: shared
prompts:
  charter: prompts/dirlinkbot/SOUL.md
`,
  );
  mkdirSync(path.join(root, "prompts"), { recursive: true });
  symlinkSync(outsideDir, path.join(root, "prompts/dirlinkbot"));
  await assert.rejects(
    () => removeBot(root, "dirlinkbot", { stateRoot: state, secretsDir: secrets, adapter }),
    /symlink outside the fold root/,
  );
  assert.equal(readFileSync(path.join(outsideDir, "SOUL.md"), "utf8"), "outside\n");
  assert.equal(existsSync(path.join(root, "bots/dirlinkbot.yaml")), true);
  assert.equal(historyEntries(state).filter((entry) => entry.action === "remove-bot").length, 0);
});

test("removeBot blocks shared containers and leaves everything intact", async () => {
  const { root, state, secrets } = fixture();
  const sharedAdapter = {
    id: "fake-shared",
    inspect: async () => ({ adapter: "fake-shared", bots: [] }),
    runtimeRemovalInfo: async (bot: string) => ({
      bot,
      adapter: "fake-shared",
      exists: true,
      container: "shared-container",
      sharedWith: ["otherbot"],
      reason:
        'Container "shared-container" is shared with other bots (otherbot); refusing to remove it. Remove the other bots first.',
    }),
    removeBotRuntime: async () => {
      throw new Error("must not be called");
    },
  } as unknown as Parameters<typeof removeBot>[2]["adapter"];
  const preview = await previewRemoveBot(root, "examplebot", {
    secretsDir: secrets,
    adapter: sharedAdapter,
  });
  assert.equal(preview.runtime.action, "blocked");
  assert.equal(preview.runtime.exists, true);
  assert.deepEqual(preview.runtime.sharedWith, ["otherbot"]);
  assert.match(String(preview.runtime.message), /shared with other bots/);
  await assert.rejects(
    () => removeBot(root, "examplebot", { stateRoot: state, secretsDir: secrets, adapter: sharedAdapter }),
    /shared with other bots/,
  );
  assert.equal(existsSync(path.join(root, "bots/examplebot.yaml")), true);
  assert.equal(existsSync(path.join(secrets, "bots/examplebot/examplebot-model-key")), true);
  // Keeping the runtime lets fold + secrets removal proceed even when runtime is blocked.
  const kept = await previewRemoveBot(root, "examplebot", {
    secretsDir: secrets,
    adapter: sharedAdapter,
    removeRuntime: false,
  });
  assert.equal(kept.runtime.action, "keep");
});

test("removeBot rejects unknown bots and unwritable fold/secret paths without removing anything", async (t) => {
  const { root, state, secrets } = fixture();
  const adapter = await applyLocal(root, state, secrets);
  await assert.rejects(() => previewRemoveBot(root, "unknownbot", { adapter }), BotNotFoundError);
  await assert.rejects(
    () => removeBot(root, "unknownbot", { stateRoot: state, adapter }),
    /not found in fold/,
  );
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    t.skip("permission checks do not apply to root");
    return;
  }
  const fresh = fixture();
  const freshAdapter = await applyLocal(fresh.root, fresh.state, fresh.secrets);
  const promptsDir = path.join(fresh.root, "prompts/examplebot");
  chmodSync(promptsDir, 0o500);
  try {
    await assert.rejects(
      () =>
        removeBot(fresh.root, "examplebot", {
          stateRoot: fresh.state,
          secretsDir: fresh.secrets,
          adapter: freshAdapter,
        }),
      /not writable.*Nothing was removed/s,
    );
    // Preflight fails before runtime or secrets are touched.
    assert.equal(existsSync(path.join(fresh.root, "bots/examplebot.yaml")), true);
    assert.equal(existsSync(path.join(fresh.root, "prompts/examplebot/SOUL.md")), true);
    assert.equal(existsSync(path.join(fresh.state, "bots/examplebot")), true);
    assert.equal(existsSync(path.join(fresh.secrets, "bots/examplebot/examplebot-model-key")), true);
    assert.equal(existsSync(path.join(fresh.state, "fold-backups")), false);
    assert.equal(historyEntries(fresh.state).filter((entry) => entry.action === "remove-bot").length, 0);
  } finally {
    chmodSync(promptsDir, 0o700);
  }

  // Unwritable secrets directory also blocks before runtime removal.
  const secretBase = path.join(fresh.secrets, "bots");
  chmodSync(secretBase, 0o500);
  try {
    await assert.rejects(
      () =>
        removeBot(fresh.root, "examplebot", {
          stateRoot: fresh.state,
          secretsDir: fresh.secrets,
          adapter: freshAdapter,
        }),
      /not writable.*Nothing was removed/s,
    );
    assert.equal(existsSync(path.join(fresh.state, "bots/examplebot")), true);
    assert.equal(existsSync(path.join(fresh.root, "bots/examplebot.yaml")), true);
  } finally {
    chmodSync(secretBase, 0o700);
  }

  const retried = await removeBot(fresh.root, "examplebot", {
    stateRoot: fresh.state,
    secretsDir: fresh.secrets,
    adapter: freshAdapter,
  });
  assert.equal(retried.preview, false);
  assert.equal(retried.runtime.removed, true);
  assert.equal(retried.secrets.deleted, true);
  assert.equal(existsSync(path.join(fresh.root, "bots/examplebot.yaml")), false);
  assert.equal(readdirSync(path.join(fresh.root, "prompts")).includes("examplebot"), false);
  assert.equal(existsSync(path.join(fresh.state, "bots/examplebot")), false);
  assert.equal(existsSync(path.join(fresh.secrets, "bots/examplebot")), false);
});
