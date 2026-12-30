import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { LocalBackend } from "../src/backend.ts";
import { executeTool, listTools } from "../src/tools.ts";

function fixture() {
  const base = mkdtempSync(path.join(os.tmpdir(), "charterfold-mcp-provision-"));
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
  return { foldRoot, stateRoot, secretsDir };
}

test("MCP provision tools are read-only by default, confirm-gated, and redact secret values", async () => {
  const { foldRoot, stateRoot, secretsDir } = fixture();
  const backend = new LocalBackend({ foldRoot, stateRoot, secretsDir, adapter: "docker" });
  const readOnlyNames = listTools(false).map((tool) => tool.name);
  assert.ok(readOnlyNames.includes("charterfold_provision_preview"));
  assert.ok(readOnlyNames.includes("charterfold_templates_list"));
  assert.ok(readOnlyNames.includes("charterfold_capabilities_list"));
  assert.ok(readOnlyNames.includes("charterfold_mcp_presets_list"));
  assert.ok(readOnlyNames.includes("charterfold_skills_list"));
  assert.ok(readOnlyNames.includes("charterfold_bot_config_get"));
  assert.ok(readOnlyNames.includes("charterfold_bot_config_preview"));
  assert.equal(readOnlyNames.includes("charterfold_provision_bot"), false);
  const enabledNames = listTools(true).map((tool) => tool.name);
  assert.ok(enabledNames.includes("charterfold_provision_bot"));

  const input = {
    name: "newbot",
    modelPolicy: "shared",
    charter: { content: "# newbot\n" },
    runtime: { adapter: "docker", container: { name: "newbot-orca", user: "node" } },
    secrets: [
      {
        name: "newbot-model-key",
        value: "mcp-provision-canary",
        binding: { consumer: "env-at-startup", envName: "OPENROUTER_API_KEY" },
      },
    ],
  };
  const listedCapabilities = await executeTool(
    "charterfold_capabilities_list",
    {},
    backend,
    { enableMutations: false },
  );
  assert.match(JSON.stringify(listedCapabilities), /github-cli/);

  const listedTemplates = await executeTool(
    "charterfold_templates_list",
    {},
    backend,
    { enableMutations: false },
  );
  assert.match(JSON.stringify(listedTemplates), /forgejo-contributor/);

  const preview = await executeTool("charterfold_provision_preview", input, backend, {
    enableMutations: false,
  });
  assert.equal(JSON.stringify(preview).includes("mcp-provision-canary"), false);
  assert.equal(existsSync(path.join(foldRoot, "bots/newbot.yaml")), false);

  await assert.rejects(
    () =>
      executeTool("charterfold_provision_bot", input, backend, {
        enableMutations: true,
      }),
    /confirm: true/,
  );
  const created = await executeTool(
    "charterfold_provision_bot",
    { ...input, confirm: true },
    backend,
    { enableMutations: true },
  );
  assert.equal(JSON.stringify(created).includes("mcp-provision-canary"), false);
  assert.equal(existsSync(path.join(foldRoot, "bots/newbot.yaml")), true);
});
