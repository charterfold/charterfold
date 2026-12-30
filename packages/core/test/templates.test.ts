import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  getWorkloadTemplate,
  initFoldFromTemplate,
  listWorkloadTemplates,
  loadFold,
} from "../src/index.ts";

const EXPECTED = [
  "daily-digest-emailer",
  "forgejo-contributor",
  "generic-scheduled-bot",
  "open-source-contributor",
];

test("workload templates list, validate, and declare workload-agnostic defaults", () => {
  const templates = listWorkloadTemplates();
  assert.deepEqual(
    templates.map((template) => template.name),
    EXPECTED,
  );
  for (const template of templates) {
    const fold = loadFold(template.dir);
    assert.equal(fold.ok, true, `${template.name} should validate: ${JSON.stringify(fold.findings)}`);
    assert.equal(template.charter.trim().length > 0, true);
  }
  const contributor = getWorkloadTemplate("open-source-contributor");
  assert.deepEqual(contributor.capabilities, ["github-cli"]);
  assert.equal(contributor.mcpServers.length, 1);
  assert.equal(contributor.secrets.length, 2);

  const forgejo = getWorkloadTemplate("forgejo-contributor");
  assert.equal(forgejo.forge, "forgejo");
  assert.equal(forgejo.capabilities.includes("github-cli"), false);
  assert.equal(forgejo.secrets.some((secret) => secret.wrapperKind === "git"), true);

  const digest = getWorkloadTemplate("daily-digest-emailer");
  assert.equal(digest.repo, undefined);
  assert.equal(digest.forge, undefined);
  assert.equal(digest.identity, undefined);
  assert.equal(digest.capabilities.includes("github-cli"), false);

  const generic = getWorkloadTemplate("generic-scheduled-bot");
  assert.deepEqual(generic.capabilities, []);
  assert.equal(generic.mcpServers.length, 0);
  assert.equal(generic.secrets.length, 1);
});

test("initFoldFromTemplate scaffolds without overwriting and refuses unknown names", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "charterfold-template-init-"));
  try {
    const result = initFoldFromTemplate(dir, "generic-scheduled-bot");
    assert.equal(result.template, "generic-scheduled-bot");
    assert.equal(existsSync(path.join(dir, "bots/examplebot.yaml")), true);
    assert.equal(existsSync(path.join(dir, "prompts/examplebot/SOUL.md")), true);
    const fold = loadFold(dir);
    assert.equal(fold.ok, true);
    assert.equal(fold.bots[0].spec.metadata.repo, undefined);
    assert.equal(fold.bots[0].spec.metadata.identity, undefined);

    writeFileSync(path.join(dir, "bots/examplebot.yaml"), "# changed\n");
    assert.throws(
      () => initFoldFromTemplate(dir, "generic-scheduled-bot"),
      /Refusing to overwrite/,
    );
    assert.equal(readFileSync(path.join(dir, "bots/examplebot.yaml"), "utf8"), "# changed\n");
    assert.throws(
      () => initFoldFromTemplate(path.join(dir, "other"), "no-such-template"),
      /Unknown template/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
