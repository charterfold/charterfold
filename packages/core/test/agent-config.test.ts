import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  agentConfigMetadataForBot,
  AgentConfigError,
  loadFold,
  LocalAdapter,
  renderAgentConfig,
  resolveAgentConfigForBot,
} from "../src/index.ts";

const SHARED_MODEL = `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/shared-model
`;

function write(root: string, relative: string, content: string): void {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function withFold(files: Record<string, string>, callback: (root: string) => void): void {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-agent-config-"));
  try {
    write(root, "model-policy.yaml", SHARED_MODEL);
    write(root, "prompts/SOUL.md", "# Charter\n");
    for (const [relative, content] of Object.entries(files)) write(root, relative, content);
    callback(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function spec(name: string, options: { modelPolicy?: string; mcp?: string } = {}): string {
  return `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: ${name}
runtime:
  adapter: local
  secrets:
    - provider-key
modelPolicy: ${options.modelPolicy ?? "shared"}
prompts:
  charter: prompts/SOUL.md
${options.mcp ?? ""}`;
}

test("renders deterministic opencode and generic agent config documents with secret placeholders", () => {
  const input = {
    model: "provider/example-model",
    mcp: {
      servers: [
        {
          name: "zeta",
          command: "/opt/tools/scrapling-mcp",
          args: ["--stdio"],
          env: [
            { key: "Z_TOKEN", secret: "provider-key" },
            { key: "LOG_LEVEL", value: "info" },
          ],
        },
        {
          name: "alpha",
          command: "npx",
          args: ["-y", "docs-mcp"],
          env: [{ key: "A_TOKEN", secret: "api-token" }],
        },
      ],
    },
  };
  const opencode = renderAgentConfig("opencode", input);
  const opencodeAgain = renderAgentConfig("opencode", {
    ...input,
    mcp: { servers: [...input.mcp.servers].reverse() },
  });
  assert.equal(opencode.content, opencodeAgain.content);
  assert.equal(opencode.sha256, opencodeAgain.sha256);
  assert.match(opencode.sha256, /^[0-9a-f]{64}$/);
  const document = JSON.parse(opencode.content) as Record<string, unknown>;
  assert.equal(document.$schema, "https://opencode.ai/config.json");
  assert.equal(document.model, "provider/example-model");
  const mcp = document.mcp as Record<string, Record<string, unknown>>;
  assert.deepEqual(Object.keys(mcp), ["alpha", "zeta"]);
  assert.deepEqual(mcp.alpha.command, ["npx", "-y", "docs-mcp"]);
  assert.deepEqual(mcp.alpha.environment, { A_TOKEN: "{secret:api-token}" });
  assert.deepEqual(mcp.zeta.command, ["/opt/tools/scrapling-mcp", "--stdio"]);
  assert.deepEqual(mcp.zeta.environment, {
    LOG_LEVEL: "info",
    Z_TOKEN: "{secret:provider-key}",
  });
  assert.equal(opencode.content.includes("canary-secret-value"), false);

  const generic = renderAgentConfig("generic", input);
  const genericDoc = JSON.parse(generic.content) as Record<string, unknown>;
  assert.equal(genericDoc.model, "provider/example-model");
  const servers = genericDoc.mcpServers as Record<string, Record<string, unknown>>;
  assert.deepEqual(Object.keys(servers), ["alpha", "zeta"]);
  assert.equal(servers.zeta.command, "/opt/tools/scrapling-mcp");
  assert.deepEqual(servers.zeta.args, ["--stdio"]);
  assert.deepEqual(servers.zeta.env, {
    LOG_LEVEL: "info",
    Z_TOKEN: "{secret:provider-key}",
  });
  assert.equal(generic.content.includes("{secret:api-token}"), true);

  assert.throws(
    () => renderAgentConfig("not-a-profile" as "opencode", input),
    AgentConfigError,
  );
  assert.throws(
    () => renderAgentConfig("opencode", { ...input, model: "  " }),
    AgentConfigError,
  );
});

test("resolves effective model policy precedence and redacted metadata for each bot", () => {
  withFold(
    {
      "secrets.yaml": `apiVersion: secrets/v1alpha1
kind: SecretsPolicy
shared:
  - name: provider-key
    allowBots: [alpha, beta]
`,
      "mcp.yaml": `apiVersion: mcp/v1alpha1
kind: McpConfig
servers:
  docs:
    command: /opt/tools/docs-mcp
    args: ["--stdio"]
    env:
      DOCS_TOKEN:
        secret: provider-key
      LOG_LEVEL:
        value: info
  disabled:
    enabled: false
`,
      "bots/alpha.yaml": spec("alpha"),
      "bots/beta.yaml": spec("beta", {
        modelPolicy: "\n  model: provider/bot-exception",
        mcp: `mcp:
  servers:
    disabled:
      enabled: false
`,
      }),
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, true);
      const alpha = resolveAgentConfigForBot(fold, "alpha");
      assert.equal(alpha.model, "provider/shared-model");
      assert.equal(alpha.modelSource, "shared");
      const beta = resolveAgentConfigForBot(fold, "beta");
      assert.equal(beta.model, "provider/bot-exception");
      assert.equal(beta.modelSource, "bot-exception");
      assert.equal((beta.document as { model: string }).model, "provider/bot-exception");
      assert.deepEqual(alpha.servers, ["docs"]);
      assert.deepEqual(alpha.disabled, ["disabled"]);
      assert.deepEqual(alpha.secretEnv, [
        { server: "docs", key: "DOCS_TOKEN", secret: "provider-key" },
      ]);
      assert.equal(alpha.content.includes("provider-key"), true);
      assert.equal(alpha.content.includes("{secret:provider-key}"), true);

      const metadata = agentConfigMetadataForBot(fold, "alpha");
      assert.equal(metadata.profile, "opencode");
      assert.equal(metadata.sha256, alpha.sha256);
      assert.equal(metadata.model, "provider/shared-model");
      assert.equal(metadata.modelSource, "shared");
      assert.deepEqual(metadata.secretEnv, [
        { server: "docs", key: "DOCS_TOKEN", secret: "provider-key" },
      ]);
      assert.equal(JSON.stringify(metadata).includes("canary-secret-value"), false);
    },
  );
});

test("accepts safe absolute/relative executable paths in MCP commands and rejects shell shapes", () => {
  withFold(
    {
      "mcp.yaml": `apiVersion: mcp/v1alpha1
kind: McpConfig
servers:
  absolute:
    command: /opt/scrapling-venv/bin/scrapling-mcp
    args: ["--stdio"]
  relative:
    command: ./bin/local-mcp
    args: []
  nested:
    command: tools/mcp-server
    args: []
  bare:
    command: npx
    args: ["-y", "docs-mcp"]
  shell:
    command: /bin/bash
  shell-name:
    command: sh
  whitespace:
    command: "npx -y docs"
  metachar:
    command: "npx;rm"
  substitution:
    command: "$(id)"
  traversal:
    command: "../bin/mcp"
  dot-segment:
    command: "/opt/./bin/mcp"
  option:
    command: "-x"
`,
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, false);
      const commandFindings = fold.findings.filter((finding) => finding.code === "mcp.command");
      assert.deepEqual(
        commandFindings.map((finding) => finding.field).sort(),
        [
          "servers.dot-segment.command",
          "servers.metachar.command",
          "servers.option.command",
          "servers.shell-name.command",
          "servers.shell.command",
          "servers.substitution.command",
          "servers.traversal.command",
          "servers.whitespace.command",
        ],
      );
    },
  );

  withFold(
    {
      "mcp.yaml": `apiVersion: mcp/v1alpha1
kind: McpConfig
servers:
  absolute:
    command: /opt/scrapling-venv/bin/scrapling-mcp
    args: ["--stdio"]
  relative:
    command: ./bin/local-mcp
    args: []
  nested:
    command: tools/mcp-server
    args: []
  bare:
    command: npx
    args: ["-y", "docs-mcp"]
`,
      "bots/alpha.yaml": spec("alpha", {
        modelPolicy: "\n  model: provider/example-model",
      }),
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, true);
      assert.deepEqual(fold.findings, []);
      const config = resolveAgentConfigForBot(fold, "alpha");
      assert.deepEqual(config.servers, ["absolute", "bare", "nested", "relative"]);
      assert.equal(config.content.includes("/opt/scrapling-venv/bin/scrapling-mcp"), true);
    },
  );
});

test("local adapter plans, applies, drifts, and backs up agent config in place without leaking secrets", async () => {
  const base = mkdtempSync(path.join(os.tmpdir(), "charterfold-agent-flow-"));
  const foldRoot = path.join(base, "fold");
  const stateRoot = path.join(base, "state");
  const secretsDir = path.join(base, "secrets");
  const CANARY = "agent-config-secret-canary-9876";
  try {
    write(
      foldRoot,
      "model-policy.yaml",
      `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/shared-model-v1
`,
    );
    write(
      foldRoot,
      "mcp.yaml",
      `apiVersion: mcp/v1alpha1
kind: McpConfig
servers:
  scraper:
    command: /opt/tools/scrapling-mcp
    args: ["--stdio"]
    env:
      SCRAPER_TOKEN:
        secret: provider-key
      LOG_LEVEL:
        value: info
  disabled:
    command: npx
    args: ["-y", "disabled-mcp"]
`,
    );
    write(
      foldRoot,
      "bots/alpha.yaml",
      `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: alpha
runtime:
  adapter: local
  secrets:
    - provider-key
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
mcp:
  servers:
    disabled:
      enabled: false
`,
    );
    write(foldRoot, "prompts/SOUL.md", "# Charter\n");
    write(secretsDir, "bots/alpha/provider-key", CANARY);

    const adapter = new LocalAdapter({
      root: stateRoot,
      secretsDir,
      actor: "tester",
      clock: () => new Date("2026-12-18T18:00:00Z"),
    });
    const fold = loadFold(foldRoot);
    assert.equal(fold.ok, true);

    const initialPlan = adapter.plan(fold, await adapter.inspect());
    assert.equal(JSON.stringify(initialPlan).includes(CANARY), false);
    const agentAction = initialPlan.find((action) => action.kind === "update-agent-config");
    assert.ok(agentAction);
    if (agentAction.kind === "update-agent-config") {
      assert.equal(agentAction.mode, "create");
      assert.equal(agentAction.profile, "opencode");
      assert.equal(agentAction.model, "provider/shared-model-v1");
      assert.deepEqual(agentAction.servers, ["scraper"]);
      assert.deepEqual(agentAction.disabled, ["disabled"]);
    }

    const applyResult = await adapter.apply(fold, initialPlan);
    assert.equal(JSON.stringify(applyResult).includes(CANARY), false);
    const configFile = path.join(stateRoot, "bots", "alpha", "agent-config.json");
    assert.equal(statSync(configFile).mode & 0o777, 0o600);
    const content = readFileSync(configFile, "utf8");
    assert.equal(content.includes(CANARY), false);
    assert.equal(content.includes("{secret:provider-key}"), true);
    const parsed = JSON.parse(content) as {
      model: string;
      mcp: Record<string, { command: string[]; environment: Record<string, string> }>;
    };
    assert.equal(parsed.model, "provider/shared-model-v1");
    assert.deepEqual(parsed.mcp.scraper.command, ["/opt/tools/scrapling-mcp", "--stdio"]);
    assert.deepEqual(parsed.mcp.scraper.environment, {
      LOG_LEVEL: "info",
      SCRAPER_TOKEN: "{secret:provider-key}",
    });
    assert.equal(JSON.stringify(await adapter.inspect()).includes(CANARY), false);
    assert.deepEqual(await adapter.verify(fold), []);
    assert.deepEqual(adapter.plan(fold, await adapter.inspect()), [
      { kind: "no-op", bot: "alpha" },
    ]);
    const stateText = readFileSync(path.join(stateRoot, "bots", "alpha", "state.json"), "utf8");
    assert.equal(stateText.includes(CANARY), false);
    assert.equal(stateText.includes('"agentConfig"'), true);
    const metadata = agentConfigMetadataForBot(fold, "alpha");
    assert.equal(metadata.sha256, resolveAgentConfigForBot(fold, "alpha").sha256);
    assert.deepEqual(metadata.secretEnv, [
      { server: "scraper", key: "SCRAPER_TOKEN", secret: "provider-key" },
    ]);
    assert.equal(JSON.stringify(metadata).includes(CANARY), false);

    // Model change updates agent config in place, preserving the bind-mount inode.
    const inodeBefore = statSync(configFile).ino;
    write(
      foldRoot,
      "model-policy.yaml",
      `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/shared-model-v2
`,
    );
    const modelFold = loadFold(foldRoot);
    assert.equal(modelFold.ok, true);
    const modelPlan = adapter.plan(modelFold, await adapter.inspect());
    const modelActions = modelPlan.filter((action) => action.kind !== "no-op");
    assert.equal(modelActions.length, 1);
    assert.equal(modelActions[0].kind, "update-agent-config");
    const modelDrift = await adapter.verify(modelFold);
    assert.equal(
      modelDrift.some((finding) => finding.code === "drift.agent-config"),
      true,
    );
    const modelApply = await adapter.apply(modelFold, modelPlan);
    assert.equal(modelApply.applied, 1);
    assert.equal(JSON.stringify(modelApply).includes(CANARY), false);
    assert.equal(statSync(configFile).ino, inodeBefore);
    assert.equal(
      (JSON.parse(readFileSync(configFile, "utf8")) as { model: string }).model,
      "provider/shared-model-v2",
    );
    const backupDir = path.join(stateRoot, modelApply.backups[0]);
    const backupConfig = readFileSync(path.join(backupDir, "agent-config.json"), "utf8");
    assert.equal(backupConfig.includes("provider/shared-model-v1"), true);
    assert.equal(backupConfig.includes(CANARY), false);
    assert.equal(JSON.stringify(adapter.listHistory()).includes(CANARY), false);
    assert.deepEqual(await adapter.verify(modelFold), []);

    // MCP config change updates both the stored MCP config and agent config.
    write(
      foldRoot,
      "mcp.yaml",
      `apiVersion: mcp/v1alpha1
kind: McpConfig
servers:
  scraper:
    command: /opt/tools/scrapling-mcp
    args: ["--stdio", "--verbose"]
    env:
      SCRAPER_TOKEN:
        secret: provider-key
  docs:
    command: npx
    args: ["-y", "docs-mcp"]
`,
    );
    const mcpFold = loadFold(foldRoot);
    assert.equal(mcpFold.ok, true);
    const mcpPlan = adapter.plan(mcpFold, await adapter.inspect());
    const mcpKinds = mcpPlan.map((action) => action.kind);
    assert.equal(mcpKinds.includes("update-mcp"), true);
    assert.equal(mcpKinds.includes("update-agent-config"), true);
    const mcpApply = await adapter.apply(mcpFold, mcpPlan);
    assert.equal(JSON.stringify(mcpApply).includes(CANARY), false);
    assert.equal(statSync(configFile).ino, inodeBefore);
    const updatedDoc = JSON.parse(readFileSync(configFile, "utf8")) as {
      mcp: Record<string, { command: string[] }>;
    };
    assert.deepEqual(updatedDoc.mcp.scraper.command, [
      "/opt/tools/scrapling-mcp",
      "--stdio",
      "--verbose",
    ]);
    assert.deepEqual(Object.keys(updatedDoc.mcp), ["docs", "scraper"]);
    assert.equal(readFileSync(configFile, "utf8").includes(CANARY), false);

    // External tampering shows up as agent-config drift and converges back in place.
    writeFileSync(configFile, '{"model":"tampered"}\n');
    const tamperedDrift = await adapter.verify(mcpFold);
    assert.equal(
      tamperedDrift.some((finding) => finding.code === "drift.agent-config"),
      true,
    );
    const repairPlan = adapter.plan(mcpFold, await adapter.inspect());
    assert.equal(repairPlan[0].kind, "update-agent-config");
    const inodeTampered = statSync(configFile).ino;
    await adapter.apply(mcpFold, repairPlan);
    assert.equal(statSync(configFile).ino, inodeTampered);
    assert.deepEqual(await adapter.verify(mcpFold), []);

    // Bot exception model precedence is rendered into the config.
    write(
      foldRoot,
      "bots/alpha.yaml",
      `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: alpha
runtime:
  adapter: local
  secrets:
    - provider-key
modelPolicy:
  model: provider/bot-exception-model
prompts:
  charter: prompts/SOUL.md
mcp:
  servers:
    disabled:
      enabled: false
`,
    );
    const exceptionFold = loadFold(foldRoot);
    assert.equal(exceptionFold.ok, true);
    const exceptionResolved = resolveAgentConfigForBot(exceptionFold, "alpha");
    assert.equal(exceptionResolved.model, "provider/bot-exception-model");
    assert.equal(exceptionResolved.modelSource, "bot-exception");
    const exceptionPlan = adapter.plan(exceptionFold, await adapter.inspect());
    await adapter.apply(exceptionFold, exceptionPlan);
    assert.equal(
      (JSON.parse(readFileSync(configFile, "utf8")) as { model: string }).model,
      "provider/bot-exception-model",
    );
    assert.equal(readFileSync(configFile, "utf8").includes(CANARY), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
