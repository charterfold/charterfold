import assert from "node:assert/strict";
import test from "node:test";
import { fileKindLabel, shortSha, summarizeRemoval } from "../src/removeBot.ts";

test("summarizeRemoval describes fold, runtime, secret and backup outcomes", () => {
  assert.equal(
    summarizeRemoval({
      bot: "examplebot",
      removed: ["bots/examplebot.yaml", "prompts/examplebot/SOUL.md"],
      backups: ["fold-backups/a/bots/examplebot.yaml", "backups/examplebot/a"],
      runtime: { removed: true, container: "examplebot-orca" },
      secrets: { deleted: true, deletedFiles: ["bots/examplebot/key"] },
    }),
    "examplebot removed from the fold · 2 fold files removed · live container examplebot-orca removed · 1 secret source file deleted · 2 backups · history: remove-bot",
  );
  assert.equal(
    summarizeRemoval({
      bot: "examplebot",
      removed: ["bots/examplebot.yaml"],
      backups: [],
      runtime: { removed: false },
      secrets: { deleted: false, deletedFiles: [] },
    }),
    "examplebot removed from the fold · 1 fold file removed · live runtime kept · secret sources kept · 0 backups · history: remove-bot",
  );
  assert.match(
    summarizeRemoval({
      bot: "examplebot",
      removed: ["bots/examplebot.yaml"],
      backups: ["b"],
      runtime: { removed: true },
      secrets: { deleted: true, deletedFiles: ["a", "b"] },
    }),
    /live runtime removed · 2 secret source files deleted · 1 backup/,
  );
});

test("fileKindLabel and shortSha format preview rows", () => {
  assert.equal(fileKindLabel({ path: "x", kind: "job-prompt", job: "triage" }), "job triage");
  assert.equal(fileKindLabel({ path: "x", kind: "job-prompt" }), "job prompt");
  assert.equal(fileKindLabel({ path: "x", kind: "charter" }), "charter");
  assert.equal(shortSha("abcdef0123456789"), "abcdef012345");
  assert.equal(shortSha(null), "missing");
});
