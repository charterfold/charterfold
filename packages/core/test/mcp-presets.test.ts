import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadFold, saveMcpPresets } from "../src/index.ts";

function fixture(): { root: string; state: string } {
  const base = mkdtempSync(path.join(os.tmpdir(), "charterfold-mcp-presets-"));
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

test("saveMcpPresets writes mcp.yaml with backups and hash-only history", () => {
  const { root, state } = fixture();
  const first = saveMcpPresets(
    root,
    [
      {
        name: "scrapling",
        enabled: true,
        command: "uvx",
        args: ["scrapling-mcp"],
        env: [],
      },
      {
        name: "docs",
        enabled: true,
        command: "npx",
        args: ["-y", "docs-mcp"],
        env: [{ key: "DOCS_TOKEN", secret: "docs-token" }],
      },
    ],
    { stateRoot: state, actor: "tester", now: new Date("2026-12-30T12:00:00Z") },
  );
  assert.equal(first.changed, true);
  const text = readFileSync(path.join(root, "mcp.yaml"), "utf8");
  assert.match(text, /scrapling:/);
  assert.match(text, /DOCS_TOKEN:/);
  assert.match(text, /secret: docs-token/);
  const history = readFileSync(path.join(state, "history.jsonl"), "utf8");
  assert.match(history, /"action":"edit-mcp"/);

  const second = saveMcpPresets(
    root,
    [{ name: "filesystem", enabled: true, command: "npx", args: [], env: [] }],
    { stateRoot: state, actor: "tester", now: new Date("2026-12-30T13:00:00Z") },
  );
  assert.equal(second.changed, true);
  assert.ok(second.backup?.includes("fold-backups"));
  assert.match(readFileSync(path.join(state, second.backup as string), "utf8"), /scrapling/);

  assert.throws(
    () =>
      saveMcpPresets(
        root,
        [{ name: "bad", enabled: true, command: "bash", args: [], env: [] }],
        { stateRoot: state },
      ),
    /shell interpreters/,
  );

  // Keep the fold valid for cleanup; effective defaults are exposed via loadFold.
  saveMcpPresets(
    root,
    [{ name: "filesystem", enabled: true, command: "npx", args: [], env: [] }],
    { stateRoot: state },
  );
  const fold = loadFold(root);
  assert.equal(fold.mcpDefaults?.[0].name, "filesystem");
  rmSync(path.join(root, ".."), { recursive: true, force: true });
});
