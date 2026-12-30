import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  loadFold,
  loadSkillsLibrary,
  saveSkillsLibrary,
  type SkillDefinition,
} from "../src/index.ts";

function fixture(): { root: string; state: string } {
  const base = mkdtempSync(path.join(os.tmpdir(), "charterfold-skills-"));
  const root = path.join(base, "fold");
  const state = path.join(base, "state");
  mkdirSync(path.join(root, "bots"), { recursive: true });
  mkdirSync(path.join(root, "prompts/examplebot"), { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(
    path.join(root, "model-policy.yaml"),
    "apiVersion: policy/v1alpha1\nkind: ModelPolicy\nshared:\n  model: provider/example-model\n",
  );
  writeFileSync(path.join(root, "prompts/examplebot/SOUL.md"), "# examplebot\n");
  writeFileSync(
    path.join(root, "bots/examplebot.yaml"),
    `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
runtime:
  adapter: docker
modelPolicy: shared
prompts:
  charter: prompts/examplebot/SOUL.md
`,
  );
  return { root, state };
}

test("saveSkillsLibrary scaffolds skill directories, grants, backups, and history", () => {
  const { root, state } = fixture();
  const skills: SkillDefinition[] = [
    {
      name: "book-summarizer",
      description: "Summarize books",
      path: "skills/book-summarizer",
      grants: [{ bot: "examplebot", access: "read-only" }],
    },
  ];
  const saved = saveSkillsLibrary(root, skills, {
    stateRoot: state,
    actor: "tester",
    now: new Date("2026-12-30T12:00:00Z"),
  });
  assert.equal(saved.changed, true);
  assert.equal(existsSync(path.join(root, "skills/book-summarizer/SKILL.md")), true);
  const text = readFileSync(path.join(root, "skills.yaml"), "utf8");
  assert.match(text, /apiVersion: skills\/v1alpha1/);
  assert.match(text, /access: read-only/);
  assert.match(readFileSync(path.join(state, "history.jsonl"), "utf8"), /"action":"edit-skills"/);

  const withContent = saveSkillsLibrary(
    root,
    [
      {
        ...skills[0],
        content: "# book-summarizer\n\nShared skill body.\n",
      },
    ],
    { stateRoot: state, actor: "tester", now: new Date("2026-12-30T12:30:00Z") },
  );
  assert.equal(withContent.changed, true);
  assert.equal(
    readFileSync(path.join(root, "skills/book-summarizer/SKILL.md"), "utf8"),
    "# book-summarizer\n\nShared skill body.\n",
  );
  const updatedContent = saveSkillsLibrary(
    root,
    [{ ...skills[0], content: "# book-summarizer\n\nUpdated skill body.\n" }],
    { stateRoot: state, actor: "tester", now: new Date("2026-12-30T12:45:00Z") },
  );
  assert.equal(updatedContent.changed, true);
  assert.ok(updatedContent.backup?.includes("skills/book-summarizer/SKILL.md"));

  const loaded = loadSkillsLibrary(root);
  assert.equal(loaded.findings.length, 0);
  assert.equal(loaded.skills.length, 1);
  assert.equal(loaded.skills[0].grants[0].bot, "examplebot");
  assert.match(loaded.skills[0].content ?? "", /Updated skill body/);
  const fold = loadFold(root);
  assert.equal(fold.ok, true);
  assert.equal(fold.skills?.[0].name, "book-summarizer");

  const updated = saveSkillsLibrary(
    root,
    [{ ...skills[0], grants: [{ bot: "examplebot", access: "read-write" }] }],
    { stateRoot: state, actor: "tester", now: new Date("2026-12-30T13:00:00Z") },
  );
  assert.equal(updated.changed, true);
  assert.ok(updated.backup?.includes("fold-backups"));
  assert.match(loadSkillsLibrary(root).skills[0].grants[0].access, /read-write/);
});

test("skills library rejects path escapes, unknown grants, and malformed names", () => {
  const { root, state } = fixture();
  assert.throws(
    () =>
      saveSkillsLibrary(
        root,
        [
          {
            name: "escape",
            path: "../outside",
            grants: [],
          },
        ],
        { stateRoot: state },
      ),
    /escapes the fold root/,
  );
  saveSkillsLibrary(
    root,
    [{ name: "good", path: "skills/good", grants: [{ bot: "missingbot", access: "read-only" }] }],
    { stateRoot: state },
  );
  const fold = loadFold(root);
  assert.equal(fold.ok, false);
  assert.equal(
    fold.findings.some((finding) => finding.code === "skills.unknown-bot"),
    true,
  );
  assert.throws(
    () =>
      saveSkillsLibrary(
        root,
        [{ name: "Bad Name", path: "skills/bad", grants: [] }],
        { stateRoot: state },
      ),
    /Skill name/,
  );
  const bad = loadSkillsLibrary(root);
  assert.equal(bad.findings.length, 0);
  rmSync(path.join(root, ".."), { recursive: true, force: true });
});
