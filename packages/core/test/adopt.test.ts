import assert from "node:assert/strict";
import {
  existsSync,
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
  adoptFromAdapter,
  adoptSnapshot,
  hashPrompt,
  loadFold,
  LocalAdapter,
  PlanError,
  previewAdoption,
  previewAdoptionFromAdapter,
} from "../src/index.ts";
import type { RuntimeSnapshot } from "../src/index.ts";

const POLICY = `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/example-model
`;
const MCP = `apiVersion: mcp/v1alpha1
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
`;
const CANARY = "adopt-secret-canary-never-copied";

function write(root: string, relative: string, content: string): void {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

test("previews and adopts a local adapter deployment into a new fold with no-op plan and override backup/history", async () => {
  const base = mkdtempSync(path.join(os.tmpdir(), "charterfold-adopt-local-"));
  const sourceFold = path.join(base, "source");
  const adoptedFold = path.join(base, "adopted");
  const stateRoot = path.join(base, "state");
  const secretsDir = path.join(base, "secrets");
  try {
    write(sourceFold, "model-policy.yaml", POLICY);
    write(sourceFold, "mcp.yaml", MCP);
    write(
      sourceFold,
      "bots/examplebot.yaml",
      `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
runtime:
  adapter: local
  placement: host:worker-1
  secrets:
    - provider-key
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
  jobs:
    - name: daily-review
      schedule: "0 10 * * *"
      prompt: prompts/daily-review.md
      timezone: Etc/UTC
      agent: opencode
      effort: high
      runsIn: existing
      precheck:
        command: npx
        args: ["--version"]
        timeoutSeconds: 30
      enabled: false
`,
    );
    write(sourceFold, "prompts/SOUL.md", "# Charter\n");
    write(sourceFold, "prompts/daily-review.md", "# Daily review\n");
    write(secretsDir, "bots/examplebot/provider-key", CANARY);

    const adapter = new LocalAdapter({
      root: stateRoot,
      secretsDir,
      actor: "tester",
    });
    const source = loadFold(sourceFold);
    assert.equal(source.ok, true);
    await adapter.apply(source, adapter.plan(source, await adapter.inspect()));
    const historyBefore = adapter.listHistory().length;

    const preview = await previewAdoptionFromAdapter(adoptedFold, adapter);
    assert.equal(preview.ok, true);
    assert.equal(preview.adapter, "local");
    assert.equal(preview.summary.bots, 1);
    assert.equal(preview.requiresOverride, false);
    assert.deepEqual(
      preview.files.map((file) => file.path),
      ["bots/examplebot.yaml", "model-policy.yaml", "prompts/SOUL.md", "prompts/daily-review.md"],
    );
    assert.equal(preview.files.every((file) => file.changed), true);
    assert.equal(existsSync(adoptedFold), false);
    assert.equal(adapter.listHistory().length, historyBefore);
    assert.equal(JSON.stringify(preview).includes(CANARY), false);
    assert.equal(preview.bots[0].secrets[0].name, "provider-key");
    assert.equal(preview.bots[0].secrets[0].present, true);
    assert.equal(preview.bots[0].jobs[0].name, "daily-review");
    assert.equal(preview.bots[0].ownerArtifacts.botIdentity, "present");
    assert.equal(
      preview.findings.some((finding) => finding.code === "adopt.prompt-path-inferred"),
      false,
    );

    await assert.rejects(
      () =>
        adoptFromAdapter(adoptedFold, adapter, {
          stateRoot,
          confirm: false,
        }),
      (error: unknown) =>
        error instanceof PlanError && /explicit confirmation/.test(error.message),
    );
    assert.equal(existsSync(adoptedFold), false);
    assert.equal(adapter.listHistory().length, historyBefore);

    const adopted = await adoptFromAdapter(adoptedFold, adapter, {
      stateRoot,
      confirm: true,
      actor: "tester",
      now: new Date("2026-12-18T23:00:00Z"),
    });
    assert.equal(adopted.ok, true);
    assert.deepEqual(adopted.backups, []);
    assert.deepEqual(adopted.written, [
      "bots/examplebot.yaml",
      "model-policy.yaml",
      "prompts/SOUL.md",
      "prompts/daily-review.md",
    ]);
    assert.equal(JSON.stringify(adopted).includes(CANARY), false);
    const history = adapter.listHistory();
    assert.equal(history.length, historyBefore + 1);
    const adoptEntry = history[history.length - 1];
    assert.equal(adoptEntry.action, "adopt");
    assert.deepEqual(adoptEntry.changedBots, ["examplebot"]);
    assert.deepEqual(adoptEntry.files, adopted.written);
    assert.equal(JSON.stringify(adoptEntry).includes(CANARY), false);
    assert.equal(JSON.stringify(adoptEntry).includes("# Daily review"), false);
    assert.equal(statSync(path.join(adoptedFold, "bots", "examplebot.yaml")).isFile(), true);

    const adoptedFoldLoaded = loadFold(adoptedFold);
    assert.equal(adoptedFoldLoaded.ok, true);
    assert.deepEqual(adoptedFoldLoaded.findings, []);
    assert.equal(adoptedFoldLoaded.bots[0].spec.runtime.secrets?.[0], "provider-key");
    assert.equal(adoptedFoldLoaded.bots[0].spec.runtime.placement, "host:worker-1");
    assert.equal(
      readFileSync(path.join(adoptedFold, "prompts", "daily-review.md"), "utf8"),
      "# Daily review\n",
    );
    const snapshot = await adapter.inspect();
    assert.deepEqual(adapter.plan(adoptedFoldLoaded, snapshot), [
      { kind: "no-op", bot: "examplebot" },
    ]);
    assert.deepEqual(await adapter.verify(adoptedFoldLoaded), []);

    // Re-adopting an unchanged snapshot is idempotent: no writes, backups or history.
    const again = await adoptFromAdapter(adoptedFold, adapter, {
      stateRoot,
      confirm: true,
      actor: "tester",
      now: new Date("2026-12-18T23:05:00Z"),
    });
    assert.deepEqual(again.written, []);
    assert.deepEqual(again.backups, []);
    assert.equal(again.files.every((file) => file.changed === false), true);
    assert.equal(adapter.listHistory().length, historyBefore + 1);

    // Overwriting a differing fold file requires override and backs up old content.
    const botFile = path.join(adoptedFold, "bots", "examplebot.yaml");
    const modified = `${readFileSync(botFile, "utf8")}# owner local edit\n`;
    writeFileSync(botFile, modified);
    const conflictPreview = await previewAdoptionFromAdapter(adoptedFold, adapter);
    assert.equal(conflictPreview.requiresOverride, true);
    assert.equal(
      conflictPreview.conflicts.some((conflict) => conflict.code === "adopt.existing-file-differs"),
      true,
    );
    await assert.rejects(
      () => adoptFromAdapter(adoptedFold, adapter, { stateRoot, confirm: true }),
      (error: unknown) => error instanceof PlanError && /override/.test(error.message),
    );
    assert.equal(readFileSync(botFile, "utf8"), modified);
    const overridden = await adoptFromAdapter(adoptedFold, adapter, {
      stateRoot,
      confirm: true,
      override: true,
      actor: "tester",
      now: new Date("2026-12-18T23:10:00Z"),
    });
    assert.equal(overridden.backups.length, 1);
    assert.match(overridden.backups[0], /fold-backups\/.+\/bots\/examplebot\.yaml$/);
    assert.equal(
      readFileSync(path.join(stateRoot, overridden.backups[0]), "utf8"),
      modified,
    );
    assert.equal(statSync(path.join(stateRoot, overridden.backups[0])).mode & 0o777, 0o600);
    assert.equal(readFileSync(botFile, "utf8").includes("# owner local edit"), false);
    const overrideHistory = adapter.listHistory().at(-1);
    assert.equal(overrideHistory?.action, "adopt");
    assert.deepEqual(overrideHistory?.backups, overridden.backups);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("reports provisioning, secrets, owner artifacts, automation ID churn, and mapping conflicts from snapshots", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-adopt-snapshot-"));
  const foldRoot = path.join(root, "fold");
  const stateRoot = path.join(root, "state");
  try {
    const charterContent = "# Charter\n";
    const dailyContent = "# Daily\n";
    const nightlyContent = "# Nightly\n";
    const snapshot: RuntimeSnapshot = {
      adapter: "orca",
      sharedModel: "provider/example-model",
      bots: [
        {
          name: "examplebot",
          adapter: "orca",
          alias: "examplebot-folder",
          placement: "host:worker-1",
          modelPolicy: "shared",
          secrets: [{ name: "provider-key", sha256: "abc" }],
          owner: { avatar: false, homeChat: true },
          mcp: {
            servers: [
              {
                name: "docs",
                command: "/opt/tools/docs-mcp",
                args: ["--stdio"],
                env: [
                  { key: "DOCS_TOKEN", secret: "provider-key" },
                  { key: "LOG_LEVEL", value: "info" },
                ],
              },
            ],
            disabled: [],
          },
          provisioning: {
            image: { recipe: "example-runtime", override: { base: "example/runtime-base:1.2.3" } },
            container: {
              name: "examplebot-runtime",
              hostname: "examplebot-runtime",
              user: "node",
              restart: "unless-stopped",
              shmSize: "1gb",
              command: "/usr/local/bin/runtime-serve",
              args: ["--supervise", "--port", "6700"],
            },
            ports: [{ bind: "192.0.2.10", publish: 6700, target: 6700, protocol: "tcp" }],
            volumes: [
              { type: "bind", source: "/srv/examplebot/data/orca-home", target: "/home/node/.orca" },
            ],
            env: { TZ: "Etc/UTC" },
            secretBindings: [
              {
                secret: "provider-key",
                targetDir: "/run/secrets",
                fileName: "provider_api_key",
                readOnly: true,
                consumer: "env-at-startup",
                envName: "PROVIDER_API_KEY",
              },
            ],
          },
          prompts: {
            charter: { declared: "prompts/SOUL.md", sha256: hashPrompt(charterContent) },
            jobs: [
              {
                name: "daily-review",
                schedule: "0 10 * * *",
                prompt: { declared: "prompts/daily-review.md", sha256: hashPrompt(dailyContent) },
                timezone: "Etc/UTC",
                model: "provider/example-model",
                automationId: "auto-1",
                enabled: true,
              },
              {
                name: "nightly-audit",
                schedule: "0 3 * * *",
                prompt: { declared: "prompts/nightly-audit.md", sha256: hashPrompt(nightlyContent) },
                automationId: "auto-2",
                ownerOverride: true,
                enabled: false,
              },
            ],
          },
        },
      ],
    };
    const promptContents = {
      examplebot: {
        "prompts/SOUL.md": charterContent,
        "prompts/daily-review.md": dailyContent,
        "prompts/nightly-audit.md": nightlyContent,
      },
    };
    const otherBotSpec = `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: otherbot
runtime:
  adapter: local
modelPolicy:
  model: provider/other-model
prompts:
  charter: prompts/other.md
`;
    write(foldRoot, "bots/otherbot.yaml", otherBotSpec);
    write(foldRoot, "prompts/other.md", "# Other\n");
    const report = previewAdoption(foldRoot, snapshot, { promptContents });
    assert.equal(report.ok, true);
    assert.equal(report.requiresOverride, true);
    assert.equal(report.summary.bots, 1);
    assert.equal(report.bots[0].alias, "examplebot-folder");
    assert.deepEqual(report.bots[0].ownerArtifacts, {
      botIdentity: "present",
      avatar: "pending",
      homeChat: "present",
    });
    assert.deepEqual(report.bots[0].automationIds, {
      "daily-review": "auto-1",
      "nightly-audit": "auto-2",
    });
    assert.equal(report.bots[0].secrets[0].bindings.length, 1);
    assert.equal(report.bots[0].secrets[0].bindings[0].fileName, "provider_api_key");
    assert.deepEqual(report.unmappable, [
      {
        field: "metadata.repo",
        reason: "Repository and GitHub identity are not present in a runtime snapshot; set manually",
      },
    ]);
    const codes = new Set(report.findings.map((finding) => finding.code));
    for (const code of [
      "adopt.owner-action",
      "adopt.automation-id",
      "adopt.owner-overridden",
      "adopt.unmappable.metadata",
      "adopt.preserved-existing-bot",
    ]) {
      assert.equal(codes.has(code), true, code);
    }
    assert.equal(JSON.stringify(report).includes("provider_api_key: "), false);

    // Owner-overridden automation claims management, so write requires override.
    assert.throws(
      () => adoptSnapshot(foldRoot, snapshot, { stateRoot, confirm: true, promptContents }),
      (error: unknown) => error instanceof PlanError && /override/.test(error.message),
    );
    assert.equal(readFileSync(path.join(foldRoot, "bots", "otherbot.yaml"), "utf8"), otherBotSpec);
    const written = adoptSnapshot(foldRoot, snapshot, {
      stateRoot,
      confirm: true,
      override: true,
      promptContents,
      actor: "tester",
      now: new Date("2026-12-18T23:15:00Z"),
    });
    assert.equal(written.written.includes("bots/examplebot.yaml"), true);
    assert.equal(written.written.includes("bots/otherbot.yaml"), false);
    assert.equal(readFileSync(path.join(foldRoot, "bots", "otherbot.yaml"), "utf8"), otherBotSpec);
    const loaded = loadFold(foldRoot);
    assert.equal(loaded.ok, true);
    assert.equal(loaded.bots.length, 2);
    const adoptedBot = loaded.bots.find((bot) => bot.name === "examplebot");
    assert.equal(adoptedBot?.spec.runtime.botName, "examplebot-folder");
    assert.equal(adoptedBot?.spec.runtime.container?.shmSize, "1gb");
    assert.equal(adoptedBot?.spec.runtime.ports?.[0].publish, 6700);
    assert.equal(adoptedBot?.spec.runtime.volumes?.[0].source, "/srv/examplebot/data/orca-home");
    assert.equal(adoptedBot?.spec.runtime.env?.TZ, "Etc/UTC");
    assert.equal(adoptedBot?.spec.runtime.secretBindings?.[0].consumer, "env-at-startup");
    assert.equal(adoptedBot?.spec.mcp?.servers[0].name, "docs");
    assert.equal(adoptedBot?.spec.prompts.jobs[1].name, "nightly-audit");
    assert.equal(adoptedBot?.spec.prompts.jobs[1].enabled, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejects path escapes, bot-owned memory adoption, and unknown shared models before writing", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-adopt-safety-"));
  const foldRoot = path.join(root, "fold");
  const stateRoot = path.join(root, "state");
  const outside = path.join(root, "outside.md");
  try {
    mkdirSync(foldRoot, { recursive: true });
    const snapshot: RuntimeSnapshot = {
      adapter: "local",
      bots: [
        {
          name: "examplebot",
          adapter: "local",
          modelPolicy: "shared",
          secrets: [],
          prompts: {
            charter: { declared: "../outside.md", sha256: hashPrompt("# Escape\n") },
            jobs: [
              {
                name: "memory-job",
                schedule: "0 1 * * *",
                prompt: { declared: "MEMORY.md", sha256: hashPrompt("do not overwrite\n") },
              },
            ],
          },
        },
      ],
    };
    const report = previewAdoption(foldRoot, snapshot, {
      promptContents: {
        examplebot: {
          "../outside.md": "# Escape\n",
          "MEMORY.md": "do not overwrite\n",
        },
      },
    });
    assert.equal(report.ok, false);
    const codes = new Set(report.findings.map((finding) => finding.code));
    assert.equal(codes.has("adopt.prompt-path-invalid"), true);
    assert.equal(codes.has("adopt.bot-owned-memory"), true);
    assert.equal(codes.has("adopt.shared-model-unknown"), true);
    assert.throws(
      () =>
        adoptSnapshot(foldRoot, snapshot, {
          stateRoot,
          confirm: true,
          promptContents: {
            examplebot: {
              "../outside.md": "# Escape\n",
              "MEMORY.md": "do not overwrite\n",
            },
          },
        }),
      PlanError,
    );
    assert.equal(existsSync(outside), false);
    assert.equal(existsSync(path.join(foldRoot, "MEMORY.md")), false);
    assert.equal(existsSync(path.join(foldRoot, "outside.md")), false);
    assert.equal(existsSync(path.join(foldRoot, "bots")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
