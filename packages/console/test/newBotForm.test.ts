import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyTemplateToDraft,
  draftToPayload,
  emptyNewBotDraft,
  modelCredentialDisplayName,
  modelCredentialDraft,
  otherSecretEntries,
  setModelCredentialValue,
  syncDefaultsForName,
  toggleCapability,
  validateNewBotDraft,
  type WorkloadTemplateView,
} from "../src/newBotForm.ts";
import { modelCredentialBinding, modelCredentialSecretName } from "../src/aiProvider.ts";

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

test("model credential maps to the top-level AI provider without duplicating generic keys", () => {
  const blank = emptyNewBotDraft({
    adapter: "docker",
    hasSharedModel: true,
    sharedModel: "provider/example-model",
  });
  const named = syncDefaultsForName({ ...blank, name: "newbot" }, "");
  assert.equal(modelCredentialDraft(named)?.name, "newbot-model-key");
  assert.equal(modelCredentialDisplayName(named), "newbot-model-key");
  assert.equal(otherSecretEntries(named).length, 0);

  const withValue = setModelCredentialValue(named, "canary-value");
  assert.equal(withValue.secrets.length, 1);
  assert.equal(modelCredentialDraft(withValue)?.value, "canary-value");
  const payload = draftToPayload(withValue);
  assert.deepEqual(payload.secrets, [
    {
      name: "newbot-model-key",
      value: "canary-value",
      binding: {
        consumer: "env-at-startup",
        envName: "OPENROUTER_API_KEY",
        targetDir: "/run/secrets",
        fileName: "newbot-model-key",
      },
    },
  ]);

  const seeded = applyTemplateToDraft(blank, TEMPLATE);
  assert.equal(modelCredentialDraft(seeded)?.name, "forgebot-model-key");
  assert.deepEqual(
    otherSecretEntries(seeded).map(({ secret }) => secret.name),
    ["forgebot-forge-token"],
  );
});

test("setModelCredentialValue adds a model credential when a draft has none", () => {
  const blank = emptyNewBotDraft({
    adapter: "docker",
    hasSharedModel: false,
    sharedModel: null,
  });
  const noCredential = { ...blank, name: "newbot", secrets: [] };
  const withCredential = setModelCredentialValue(noCredential, "canary");
  assert.equal(withCredential.secrets.length, 1);
  assert.equal(withCredential.secrets[0].name, "newbot-model-key");
  assert.equal(withCredential.secrets[0].usage, "env");
  assert.equal(withCredential.secrets[0].envName, "OPENROUTER_API_KEY");
});

test("edit config model credential helpers find only env-at-startup OPENROUTER_API_KEY bindings", () => {
  const binding = modelCredentialBinding("patterncastbot-model-key");
  assert.equal(binding.consumer, "env-at-startup");
  assert.equal(binding.envName, "OPENROUTER_API_KEY");
  assert.equal(
    modelCredentialSecretName({
      secrets: ["patterncastbot-model-key"],
      secretBindings: [binding],
    }),
    "patterncastbot-model-key",
  );
  assert.equal(
    modelCredentialSecretName({
      secrets: ["gh-token"],
      secretBindings: [{ secret: "gh-token", consumer: "wrapper", wrapperKind: "gh-git" }],
    }),
    null,
  );
  assert.equal(
    modelCredentialSecretName({
      secrets: ["other"],
      secretBindings: [{ ...binding, secret: "other", consumer: "wrapper" }],
    }),
    null,
  );
  assert.equal(
    modelCredentialSecretName({ secrets: [], secretBindings: [binding] }),
    null,
  );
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
