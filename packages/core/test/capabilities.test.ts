import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  BUILTIN_CAPABILITIES,
  listCapabilities,
  loadFold,
  parseCapabilityCatalog,
  saveCapabilityCatalog,
  type CustomCapability,
} from "../src/index.ts";

function fixture(): { root: string; state: string } {
  const base = mkdtempSync(path.join(os.tmpdir(), "charterfold-capabilities-"));
  const root = path.join(base, "fold");
  const state = path.join(base, "state");
  mkdirSync(path.join(root, "bots"), { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(
    path.join(root, "model-policy.yaml"),
    "apiVersion: policy/v1alpha1\nkind: ModelPolicy\nshared:\n  model: provider/example-model\n",
  );
  return { root, state };
}

test("capabilities catalog lists built-ins by default and validates custom entries", () => {
  const { root } = fixture();
  const listed = listCapabilities(root);
  assert.equal(listed.findings.length, 0);
  assert.deepEqual(
    listed.capabilities.map((entry) => entry.name).sort(),
    BUILTIN_CAPABILITIES.map((entry) => entry.name).sort(),
  );
  assert.equal(listed.capabilities.every((entry) => entry.builtin), true);
  const builtinNames = listed.capabilities.map((entry) => entry.name);
  assert.ok(builtinNames.includes("git"));
  assert.ok(builtinNames.includes("node"));
  assert.ok(builtinNames.includes("curl"));
  assert.ok(builtinNames.includes("playwright-cli"));
  assert.equal(builtinNames.includes("scraping"), false);
  const node = listed.capabilities.find((entry) => entry.name === "node");
  assert.equal(node?.versioned, true);
  assert.equal(node?.defaultVersion, "26");

  const parsed = parseCapabilityCatalog({
    apiVersion: "capabilities/v1alpha1",
    kind: "CapabilityCatalog",
    capabilities: [
      {
        name: "ffmpeg",
        description: "Video/audio tools",
        install: { apt: ["ffmpeg"] },
      },
      {
        name: "github-cli",
        install: { apt: ["ffmpeg"] },
      },
      {
        name: "ffmpeg",
      },
      {
        name: "badname",
        install: { apt: ["ffmpeg; rm -rf /"] },
      },
    ],
  });
  const codes = parsed.findings.map((finding) => finding.code);
  assert.ok(codes.includes("capabilities.builtin-name"));
  assert.ok(codes.includes("capabilities.duplicate-name"));
  assert.ok(codes.includes("capabilities.install"));
});

test("saveCapabilityCatalog writes capabilities.yaml, backs up, records history, and enables tools", () => {
  const { root, state } = fixture();
  const custom: CustomCapability[] = [
    { name: "ffmpeg", description: "Video/audio tools", install: { apt: ["ffmpeg"] } },
    { name: "custom-pip", description: "Python package", install: { pip: ["pandas==2.0.0"] } },
  ];
  const saved = saveCapabilityCatalog(root, custom, {
    stateRoot: state,
    actor: "tester",
    now: new Date("2026-12-30T12:00:00Z"),
  });
  assert.equal(saved.changed, true);
  assert.equal(existsSync(path.join(root, "capabilities.yaml")), true);
  assert.match(readFileSync(path.join(root, "capabilities.yaml"), "utf8"), /name: ffmpeg/);
  const history = readFileSync(path.join(state, "history.jsonl"), "utf8");
  assert.match(history, /"action":"edit-capabilities"/);
  assert.match(history, /"files":\["capabilities\.yaml"\]/);

  const listed = listCapabilities(root);
  assert.equal(listed.capabilities.some((entry) => entry.name === "ffmpeg" && !entry.builtin), true);

  const botSpec = `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
runtime:
  adapter: docker
  image:
    recipe: example-runtime
    override:
      tools: [ffmpeg, github-cli, node@20]
modelPolicy: shared
prompts:
  charter: prompts/examplebot/SOUL.md
`;
  mkdirSync(path.join(root, "prompts/examplebot"), { recursive: true });
  writeFileSync(path.join(root, "prompts/examplebot/SOUL.md"), "# examplebot\n");
  writeFileSync(path.join(root, "bots/examplebot.yaml"), botSpec);
  assert.equal(loadFold(root).ok, true);

  writeFileSync(
    path.join(root, "bots/examplebot.yaml"),
    botSpec.replace("[ffmpeg, github-cli, node@20]", "[git@20]"),
  );
  const versioned = loadFold(root);
  assert.equal(versioned.ok, false);
  assert.equal(
    versioned.findings.some((finding) => finding.code === "runtime.image.tool-version"),
    true,
  );
  writeFileSync(
    path.join(root, "bots/examplebot.yaml"),
    botSpec.replace("[ffmpeg, github-cli, node@20]", "[unknown-tool]"),
  );
  const invalid = loadFold(root);
  assert.equal(invalid.ok, false);
  assert.equal(
    invalid.findings.some((finding) => finding.code === "runtime.image.unknown-tool"),
    true,
  );

  const second = saveCapabilityCatalog(root, [custom[0]], {
    stateRoot: state,
    actor: "tester",
    now: new Date("2026-12-30T13:00:00Z"),
  });
  assert.equal(second.changed, true);
  assert.ok(second.backup?.includes("fold-backups"));
  assert.equal(readFileSync(path.join(state, second.backup as string), "utf8").includes("custom-pip"), true);
  rmSync(path.join(state, ".."), { recursive: true, force: true });
});
