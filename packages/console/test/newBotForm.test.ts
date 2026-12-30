import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyTemplateToDraft,
  draftToPayload,
  emptyNewBotDraft,
  toggleCapability,
  validateNewBotDraft,
  type WorkloadTemplateView,
} from "../src/newBotForm.ts";

const TEMPLATE: WorkloadTemplateView = {
  name: "forgejo-contributor",
  description: "Forgejo contributor",
  botName: "forgebot",
  repo: "example/forgebot",
  forge: "forgejo",
  gitHost: "git.example.invalid",
  identity: "forgebot",
  capabilities: [],
  mcpServers: [
    {
      name: "docs",
      command: "npx",
      args: ["-y", "docs-mcp"],
      env: [{ key: "DOCS_TOKEN", secret: "forgebot-model-key" }],
      enabled: true,
    },
  ],
  secrets: [
    { suffix: "model-key", usage: "env", envName: "OPENROUTER_API_KEY" },
    { suffix: "forge-token", usage: "wrapper", wrapperKind: "git" },
  ],
  charter: "# forgebot\n",
};

test("template selection seeds neutral identity, capabilities, keys, and MCP servers", () => {
  const blank = emptyNewBotDraft({
    adapter: "docker",
    hasSharedModel: true,
    sharedModel: "provider/example-model",
  });
  assert.equal(blank.secrets.length, 1);
  assert.equal(blank.secrets.some((secret) => secret.wrapperKind === "gh-git" && secret.name === ""), false);
  assert.equal(blank.charterContent.includes("GitHub"), false);

  const seeded = applyTemplateToDraft(blank, TEMPLATE);
  assert.equal(seeded.name, "forgebot");
  assert.equal(seeded.forge, "forgejo");
  assert.equal(seeded.identity, "forgebot");
  assert.equal(seeded.toolProfiles, "");
  assert.equal(seeded.secrets.length, 2);
  assert.equal(seeded.secrets[1].wrapperKind, "git");
  assert.equal(seeded.mcpServers.length, 1);
  assert.deepEqual(validateNewBotDraft(seeded), []);

  const payload = draftToPayload(seeded);
  assert.equal(payload.forge, "forgejo");
  assert.equal(payload.identity, "forgebot");
  assert.equal("githubIdentity" in payload, false);
  assert.equal(payload.mcp?.servers[0].name, "docs");
  assert.deepEqual(payload.mcp?.servers[0].env, [
    { key: "DOCS_TOKEN", secret: "forgebot-model-key" },
  ]);
  assert.equal(payload.runtime.image?.override, undefined);
});

test("runtime capability toggle builds the tool profile override", () => {
  const blank = emptyNewBotDraft({
    adapter: "docker",
    hasSharedModel: true,
    sharedModel: "provider/example-model",
  });
  const withDocs = { ...blank, toolProfiles: toggleCapability(blank.toolProfiles, "document-tools") };
  assert.equal(withDocs.toolProfiles, "document-tools");
  const payload = draftToPayload(withDocs);
  assert.deepEqual(payload.runtime.image?.override?.tools, ["document-tools"]);
});
