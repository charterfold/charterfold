import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  LocalAdapter,
  loadFold,
  resolveAgentConfigForBot,
  resolveMcpConfig,
} from "../src/index.ts";
import type { PlanAction } from "../src/index.ts";

const MODEL_POLICY = `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/example-model
`;

const MCP_FOLD = `apiVersion: mcp/v1alpha1
kind: McpConfig
servers:
  filesystem:
    command: npx
    args: ["-y", "@modelcontextprotocol/server-filesystem", "/workspace"]
  memory:
    command: uvx
    args: ["mcp-server-memory"]
    env:
      MEMORY_TOKEN:
        secret: provider-key
`;

function botSpec(name: string, extra: string): string {
  return `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: ${name}
runtime:
  adapter: local
  placement: host:worker-1
  secrets:
    - provider-key
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
${extra}`;
}

function withFold(files: Record<string, string>, callback: (root: string) => void): void {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-mcp-"));
  try {
    const allFiles: Record<string, string> = {
      "model-policy.yaml": MODEL_POLICY,
      "prompts/SOUL.md": "# Charter\n",
      "prompts/daily-review.md": "# Job\n",
      ...files,
    };
    for (const [relative, content] of Object.entries(allFiles)) {
      const target = path.join(root, relative);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    callback(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("merges fold defaults with per-bot overrides, additions, and disables", () => {
  withFold(
    {
      "mcp.yaml": MCP_FOLD,
      "secrets.yaml": `apiVersion: secrets/v1alpha1
kind: SecretsPolicy
shared:
  - name: provider-key
    allowBots: [alpha, beta]
`,
      "bots/alpha.yaml": botSpec(
        "alpha",
        `mcp:
  servers:
    filesystem:
      enabled: false
    docs:
      command: npx
      args: ["-y", "docs-mcp"]
      env:
        DOCS_KEY:
          secret: provider-key
        LOG_LEVEL:
          value: info
`,
      ),
      "bots/beta.yaml": botSpec("beta", ""),
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, true);
      assert.equal(fold.mcpDefaults?.length, 2);
      const effective = resolveMcpConfig(fold);
      assert.deepEqual(effective.get("alpha"), {
        servers: [
          {
            name: "docs",
            command: "npx",
            args: ["-y", "docs-mcp"],
            env: [
              { key: "DOCS_KEY", secret: "provider-key" },
              { key: "LOG_LEVEL", value: "info" },
            ],
            source: "bot",
          },
          {
            name: "memory",
            command: "uvx",
            args: ["mcp-server-memory"],
            env: [{ key: "MEMORY_TOKEN", secret: "provider-key" }],
            source: "default",
          },
        ],
        disabled: ["filesystem"],
      });
      const beta = effective.get("beta");
      assert.deepEqual(beta?.servers.map((server) => [server.name, server.source]), [
        ["filesystem", "default"],
        ["memory", "default"],
      ]);
      assert.deepEqual(beta?.disabled, []);
      assert.equal(JSON.stringify(effective).includes("secret-value"), false);
    },
  );
});

test("rejects malformed MCP definitions, shell-shaped commands, and inline env values", () => {
  withFold(
    {
      "mcp.yaml": `apiVersion: mcp/v2
kind: Wrong
servers:
  BadName:
    command: "npx -y pkg"
    args: "not-a-list"
    env:
      TOKEN: plain-string
  shell:
    command: sh
    args: ["-c", "echo hi"]
`,
      "bots/alpha.yaml": botSpec(
        "alpha",
        `mcp:
  servers:
    bad:
      command: npx
      args: [123]
      env:
        BOTH:
          secret: provider-key
          value: inline
        KEY:
          secret: missing-secret
`,
      ),
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, false);
      const codes = new Set(fold.findings.map((finding) => finding.code));
      for (const code of [
        "mcp.api-version",
        "mcp.kind",
        "mcp.server-name",
        "mcp.command",
        "mcp.args",
        "mcp.env",
      ]) {
        assert.equal(codes.has(code), true, code);
      }
    },
  );
});

test("requires MCP env secret refs to be declared on the bot", () => {
  withFold(
    {
      "mcp.yaml": MCP_FOLD,
      "bots/alpha.yaml": `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: alpha
runtime:
  adapter: local
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
`,
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, false);
      const finding = fold.findings.find((entry) => entry.code === "mcp.unknown-secret");
      assert.ok(finding);
      assert.equal(finding.bot, "alpha");
      assert.match(finding.message, /provider-key/);
    },
  );
});

test("plan/apply tracks effective MCP config changes and never executes commands", async () => {
  const foldRoot = mkdtempSync(path.join(os.tmpdir(), "charterfold-mcp-flow-fold-"));
  const stateRoot = mkdtempSync(path.join(os.tmpdir(), "charterfold-mcp-flow-state-"));
  const secretsDir = mkdtempSync(path.join(os.tmpdir(), "charterfold-mcp-flow-secrets-"));
  const SECRET = "mcp-secret-canary";
  try {
    const write = (relative: string, content: string) => {
      const target = path.join(foldRoot, relative);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    };
    write("model-policy.yaml", MODEL_POLICY);
    write(
      "mcp.yaml",
      `apiVersion: mcp/v1alpha1
kind: McpConfig
servers:
  filesystem:
    command: sleep
    args: ["30"]
    env:
      TOKEN:
        secret: provider-key
`,
    );
    write(
      "bots/alpha.yaml",
      `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: alpha
runtime:
  adapter: local
  placement: host:worker-1
  secrets:
    - provider-key
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
mcp:
  servers:
    filesystem:
      enabled: false
    docs:
      command: npx
      args: ["-y", "docs-mcp"]
      env:
        DOCS_KEY:
          secret: provider-key
        LOG_LEVEL:
          value: info
`,
    );
    write("prompts/SOUL.md", "# Charter\n");
    const secretPath = path.join(secretsDir, "bots", "alpha", "provider-key");
    mkdirSync(path.dirname(secretPath), { recursive: true });
    writeFileSync(secretPath, SECRET);

    const adapter = new LocalAdapter({ root: stateRoot, secretsDir, actor: "tester" });
    const fold = loadFold(foldRoot);
    assert.equal(fold.ok, true);
    const started = Date.now();
    const plan = adapter.plan(fold, await adapter.inspect());
    const kinds = plan.map((action) => action.kind);
    assert.deepEqual(kinds.slice(0, 2), ["create-bot", "update-mcp"]);
    assert.deepEqual(plan[1], {
      kind: "update-mcp",
      bot: "alpha",
      servers: ["docs"],
      disabled: ["filesystem"],
    });
    assert.equal(Date.now() - started < 2000, true);
    assert.equal(JSON.stringify(plan).includes(SECRET), false);

    const result = await adapter.apply(fold, plan);
    assert.equal(JSON.stringify(result).includes(SECRET), false);
    assert.deepEqual(await adapter.verify(fold), []);
    const live = await adapter.inspect();
    assert.equal(live.bots[0].mcp?.servers[0].name, "docs");
    assert.deepEqual(live.bots[0].mcp?.disabled, ["filesystem"]);
    assert.deepEqual(adapter.plan(fold, live), [{ kind: "no-op", bot: "alpha" }]);
    assert.equal(
      readFileSync(path.join(stateRoot, "bots", "alpha", "state.json"), "utf8").includes(SECRET),
      false,
    );
    assert.equal(
      JSON.stringify(adapter.listHistory()).includes(SECRET),
      false,
    );

    write(
      "bots/alpha.yaml",
      `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: alpha
runtime:
  adapter: local
  placement: host:worker-1
  secrets:
    - provider-key
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
mcp:
  servers:
    docs:
      enabled: false
    filesystem:
      enabled: false
`,
    );
    const updated = loadFold(foldRoot);
    assert.equal(updated.ok, true);
    const updatePlan = adapter.plan(updated, await adapter.inspect());
    const updatedAgentConfig = resolveAgentConfigForBot(updated, "alpha");
    assert.deepEqual(updatePlan, [
      {
        kind: "update-mcp",
        bot: "alpha",
        servers: [],
        disabled: ["docs", "filesystem"],
      } as PlanAction,
      {
        kind: "update-agent-config",
        bot: "alpha",
        profile: updatedAgentConfig.profile,
        mode: "update",
        sha256: updatedAgentConfig.sha256,
        model: updatedAgentConfig.model,
        servers: updatedAgentConfig.servers,
        disabled: updatedAgentConfig.disabled,
      } as PlanAction,
    ]);
    assert.equal(
      (await adapter.verify(updated)).some((finding) => finding.code === "drift.mcp-config"),
      true,
    );
    await adapter.apply(updated, updatePlan);
    assert.deepEqual(await adapter.verify(updated), []);
  } finally {
    rmSync(foldRoot, { recursive: true, force: true });
    rmSync(stateRoot, { recursive: true, force: true });
    rmSync(secretsDir, { recursive: true, force: true });
  }
});
