import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  DockerAdapter,
  dispatchAlerts,
  hashPrompt,
  loadFold,
  LocalAdapter,
  runWatchChecks,
  runHistoryCheck,
} from "../src/index.ts";
import type { RuntimeSnapshot, WatchFinding, WatchSignals } from "../src/index.ts";

const SOUL = "# Charter\n";
const JOB = "# Job\n";
const POLICY = `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/example-model
`;
const SPEC = `apiVersion: bots/v1alpha1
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
monitoring:
  staleRunMinutes: 60
  alerts: [webhook:ops]
`;

function withFold(
  files: Record<string, string>,
  callback: (root: string) => void | Promise<void>,
): void | Promise<void> {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-watch-"));
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  try {
    for (const [relative, content] of Object.entries(files)) {
      const target = path.join(root, relative);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
  } catch (error) {
    cleanup();
    throw error;
  }
  const result = callback(root);
  if (result instanceof Promise) {
    return result.then(
      () => cleanup(),
      (error) => {
        cleanup();
        throw error;
      },
    );
  }
  cleanup();
}

function healthySnapshot(): RuntimeSnapshot {
  return {
    adapter: "local",
    bots: [
      {
        name: "examplebot",
        adapter: "local",
        placement: "host:worker-1",
        modelPolicy: "shared",
        secrets: [{ name: "provider-key", sha256: "live-secret-hash" }],
        prompts: {
          charter: { sha256: hashPrompt(SOUL) },
          jobs: [
            {
              name: "daily-review",
              schedule: "0 10 * * *",
              prompt: { sha256: hashPrompt(JOB) },
            },
          ],
        },
      },
    ],
  };
}

function healthySignals(): WatchSignals {
  return {
    adapter: "local",
    bots: [
      {
        name: "examplebot",
        alive: true,
        model: "provider/example-model",
        keys: [{ name: "provider-key", present: true }],
        runs: [
          {
            id: "run-1",
            job: "daily-review",
            startedAt: "2026-12-18T15:00:00Z",
            finishedAt: "2026-12-18T15:01:00Z",
            status: "success",
          },
        ],
        container: {
          name: "examplebot-runtime",
          running: true,
          bots: ["examplebot"],
          isolation: "ok",
          ports: [],
          mounts: [],
          secretModes: [
            {
              dir: "/run/secrets",
              dirMode: "700",
              files: [{ name: "provider-key", mode: "600" }],
            },
          ],
        },
        automations: [{ name: "daily-review", id: "auto-1", enabled: true }],
        modelCatalog: ["provider/example-model"],
        agentConfigModel: "provider/example-model",
        owner: { homeChat: true, avatar: true },
      },
    ],
  };
}

test("reports no findings for healthy liveness, model, keys, runs, and no drift", () => {
  withFold(
    {
      "model-policy.yaml": POLICY,
      "bots/examplebot.yaml": SPEC,
      "prompts/SOUL.md": SOUL,
      "prompts/daily-review.md": JOB,
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, true);
      const findings = runWatchChecks({
        fold,
        snapshot: healthySnapshot(),
        signals: healthySignals(),
        drift: [],
        now: new Date("2026-12-18T16:00:00Z"),
      });
      assert.deepEqual(findings, []);
    },
  );
});

test("reports liveness, model, key, stale-run, and drift findings deterministically", () => {
  withFold(
    {
      "model-policy.yaml": POLICY,
      "bots/examplebot.yaml": SPEC,
      "prompts/SOUL.md": SOUL,
      "prompts/daily-review.md": JOB,
    },
    (root) => {
      const fold = loadFold(root);
      const signals: WatchSignals = {
        adapter: "local",
        bots: [
          {
            name: "examplebot",
            alive: false,
            model: "provider/other-model",
            keys: [{ name: "provider-key", present: false }],
            runs: [
              {
                id: "run-1",
                job: "daily-review",
                startedAt: "2026-12-18T13:00:00Z",
                finishedAt: "2026-12-18T13:01:00Z",
                status: "failed",
              },
            ],
            container: {
              name: "examplebot-runtime",
              running: false,
              bots: ["examplebot"],
              isolation: "ok",
              ports: [],
              mounts: [],
              secretModes: [
                {
                  dir: "/run/secrets",
                  dirMode: "700",
                  files: [{ name: "provider-key", mode: "600" }],
                },
              ],
            },
            automations: [{ name: "daily-review", id: "auto-1", enabled: true }],
            modelCatalog: ["provider/example-model"],
            agentConfigModel: "provider/other-model",
            owner: { homeChat: true, avatar: true },
          },
        ],
      };
      const drift = [
        {
          bot: "examplebot",
          code: "drift.charter-prompt",
          message: "Charter prompt differs from declared prompt",
        },
      ];
      const findings = runWatchChecks({
        fold,
        snapshot: healthySnapshot(),
        signals,
        drift,
        now: new Date("2026-12-18T16:00:00Z"),
      });
      const codes = findings.map((finding) => finding.code);
      for (const expected of [
        "watch.unhealthy",
        "watch.model-mismatch",
        "watch.key-missing",
        "watch.last-run-failed",
        "watch.stale-run",
        "drift.charter-prompt",
      ]) {
        assert.equal(codes.includes(expected), true, expected);
      }
      assert.equal(
        findings.every((finding) => finding.severity === "error"),
        true,
      );
      assert.deepEqual(runWatchChecks({ fold, snapshot: healthySnapshot(), signals, drift, now: new Date("2026-12-18T16:00:00Z") }), findings);

      const warning = runWatchChecks(
        {
          fold,
          snapshot: healthySnapshot(),
          signals: { adapter: "local", bots: [{ name: "examplebot", alive: true, model: "provider/example-model", keys: [{ name: "provider-key", present: true }] }] },
          drift: [],
          now: new Date("2026-12-18T16:00:00Z"),
        },
        [runHistoryCheck],
      );
      assert.deepEqual(warning.map((finding) => finding.code), ["watch.no-run-history"]);
      assert.equal(warning[0].severity, "warning");
    },
  );
});

test("reports warnings for unknown liveness and missing run history before errors", () => {
  withFold(
    {
      "model-policy.yaml": POLICY,
      "bots/examplebot.yaml": SPEC,
      "prompts/SOUL.md": SOUL,
      "prompts/daily-review.md": JOB,
    },
    (root) => {
      const fold = loadFold(root);
      const findings = runWatchChecks({
        fold,
        snapshot: healthySnapshot(),
        signals: { adapter: "local", bots: [] },
        drift: [
          { bot: "examplebot", code: "drift.extra-job", message: "Extra job" },
        ],
        now: new Date("2026-12-18T16:00:00Z"),
      });
      assert.equal(findings[0].severity, "error");
      assert.equal(findings[0].code, "drift.extra-job");
      assert.deepEqual(
        findings.filter((finding) => finding.severity === "warning").map((finding) => finding.code),
        ["watch.liveness-unknown", "watch.no-run-history"],
      );
    },
  );
});

test("dispatches webhook alerts in dry-run and safely handles failing or hanging sinks", async () => {
  await withFold(
    {
      "model-policy.yaml": POLICY,
      "bots/examplebot.yaml": SPEC,
      "prompts/SOUL.md": SOUL,
      "prompts/daily-review.md": JOB,
    },
    async (root) => {
      const fold = loadFold(root);
      const findings: WatchFinding[] = [
        {
          code: "watch.unhealthy",
          severity: "error",
          bot: "examplebot",
          message: "Bot runtime is not alive",
        },
        {
          code: "watch.no-run-history",
          severity: "warning",
          bot: "examplebot",
          message: "No run history available for bot",
        },
      ];

      const dryLogs: string[] = [];
      const dryResults = await dispatchAlerts(findings, fold, {
        dryRun: true,
        log: (line) => dryLogs.push(line),
      });
      assert.deepEqual(dryResults, [
        { alert: "webhook:ops", bot: "examplebot", code: "watch.unhealthy", status: "dry-run" },
      ]);
      assert.equal(dryLogs.length, 1);
      assert.match(dryLogs[0], /^ALERT dry-run webhook:ops bot=examplebot code=watch\.unhealthy/);

      const sentBodies: string[] = [];
      const sentResults = await dispatchAlerts(findings, fold, {
        dryRun: false,
        webhooks: { ops: "https://alerts.example.invalid/hook" },
        fetchImpl: async (_url, init) => {
          sentBodies.push(init.body);
          return { ok: true, status: 202 };
        },
        timeoutMs: 50,
      });
      assert.deepEqual(sentResults, [
        { alert: "webhook:ops", bot: "examplebot", code: "watch.unhealthy", status: "sent" },
      ]);
      assert.equal(sentBodies.length, 1);
      const body = JSON.parse(sentBodies[0]);
      assert.equal(body.event, "charterfold.watch");
      assert.equal(body.bot, "examplebot");
      assert.equal(body.code, "watch.unhealthy");
      assert.equal(body.severity, "error");

      const failedLogs: string[] = [];
      const failedResults = await dispatchAlerts(findings, fold, {
        dryRun: false,
        webhooks: { ops: "https://alerts.example.invalid/hook" },
        fetchImpl: async () => {
          throw new Error("boom");
        },
        log: (line) => failedLogs.push(line),
        timeoutMs: 50,
      });
      assert.equal(failedResults.length, 1);
      assert.equal(failedResults[0].status, "failed");
      assert.equal(failedResults[0].detail, "request failed");
      assert.match(failedLogs[0], /ALERT failed webhook:ops .* detail=request_failed/);

      const started = Date.now();
      const timeoutResults = await dispatchAlerts(findings, fold, {
        dryRun: false,
        webhooks: { ops: "https://alerts.example.invalid/hook" },
        fetchImpl: () => new Promise(() => {}),
        timeoutMs: 20,
      });
      assert.equal(timeoutResults[0].status, "failed");
      assert.equal(timeoutResults[0].detail, "timeout");
      assert.equal(Date.now() - started < 1000, true);

      const skipped = await dispatchAlerts(
        [
          {
            code: "watch.unhealthy",
            severity: "error",
            bot: "examplebot",
            message: "Bot runtime is not alive",
          },
        ],
        {
          ...fold,
          bots: [
            {
              ...fold.bots[0],
              spec: {
                ...fold.bots[0].spec,
                monitoring: { staleRunMinutes: 60, alerts: ["log:ops"] },
              },
            },
          ],
        },
        { dryRun: true },
      );
      assert.equal(skipped[0].status, "skipped");
    },
  );
});

const RICH_SPEC = `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
runtime:
  adapter: local
  placement: host:worker-1
  secrets:
    - provider-key
  ports:
    - bind: 192.0.2.10
      publish: 6700
      target: 6700
      protocol: tcp
  volumes:
    - type: bind
      source: /srv/examplebot/data
      target: /home/node/.orca
  secretBindings:
    - secret: provider-key
      targetDir: /run/secrets
      fileName: provider_key
      readOnly: true
      consumer: env-at-startup
      envName: PROVIDER_API_KEY
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
  jobs:
    - name: daily-review
      schedule: "0 10 * * *"
      prompt: prompts/daily-review.md
monitoring:
  staleRunMinutes: 60
  alerts: [webhook:ops]
`;

function richSignals(): WatchSignals {
  return {
    adapter: "local",
    bots: [
      {
        name: "examplebot",
        alive: true,
        model: "provider/example-model",
        keys: [{ name: "provider-key", present: true }],
        runs: [
          {
            id: "run-1",
            job: "daily-review",
            startedAt: "2026-12-18T15:00:00Z",
            finishedAt: "2026-12-18T15:01:00Z",
            status: "success",
          },
        ],
        container: {
          name: "examplebot-runtime",
          running: true,
          bots: ["examplebot"],
          isolation: "ok",
          ports: [
            {
              bind: "192.0.2.10",
              publish: 6700,
              target: 6700,
              protocol: "tcp",
              listening: true,
            },
          ],
          mounts: [
            {
              source: "/srv/examplebot/data",
              target: "/home/node/.orca",
              readOnly: false,
            },
            {
              source: "secret:provider-key",
              target: "/run/secrets/provider_key",
              readOnly: true,
            },
          ],
          secretModes: [
            {
              dir: "/run/secrets",
              dirMode: "700",
              files: [{ name: "provider_key", mode: "600" }],
            },
          ],
        },
        automations: [{ name: "daily-review", id: "auto-1", enabled: true }],
        modelCatalog: ["provider/example-model"],
        agentConfigModel: "provider/example-model",
        owner: { homeChat: true, avatar: true },
      },
    ],
  };
}

test("reports no findings for rich healthy container, port, mount, secret, owner, and automation signals", () => {
  withFold(
    {
      "model-policy.yaml": POLICY,
      "bots/examplebot.yaml": RICH_SPEC,
      "prompts/SOUL.md": SOUL,
      "prompts/daily-review.md": JOB,
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, true);
      const findings = runWatchChecks({
        fold,
        snapshot: healthySnapshot(),
        signals: richSignals(),
        drift: [],
        now: new Date("2026-12-18T16:00:00Z"),
      });
      assert.deepEqual(findings, []);
    },
  );
});

test("reports container, port, mount, secret-mode, owner, automation, catalog, and invalid-run findings without secrets", () => {
  withFold(
    {
      "model-policy.yaml": POLICY,
      "bots/examplebot.yaml": RICH_SPEC,
      "prompts/SOUL.md": SOUL,
      "prompts/daily-review.md": JOB,
    },
    (root) => {
      const fold = loadFold(root);
      const signals = richSignals();
      const bot = signals.bots[0];
      bot.container = {
        ...bot.container!,
        running: false,
        bots: ["examplebot", "otherbot"],
        isolation: "multi-bot",
        ports: [
          {
            bind: "192.0.2.99",
            publish: 6700,
            target: 6700,
            protocol: "tcp",
            listening: true,
          },
        ],
        mounts: [
          {
            source: "/srv/other/data",
            target: "/home/node/.orca",
            readOnly: false,
          },
          {
            source: "secret:provider-key",
            target: "/run/secrets/provider_key",
            readOnly: false,
          },
        ],
        secretModes: [
          {
            dir: "/run/secrets",
            dirMode: "755",
            files: [{ name: "provider_key", mode: "644" }],
          },
        ],
      };
      bot.modelCatalog = ["provider/other-model"];
      bot.agentConfigModel = "provider/other-model";
      bot.owner = { homeChat: false, avatar: false };
      bot.automations = [{ name: "daily-review", id: "auto-1", enabled: false }];
      const now = new Date("2026-12-18T16:00:00Z");
      const findings = runWatchChecks({
        fold,
        snapshot: healthySnapshot(),
        signals,
        drift: [],
        now,
      });
      const codes = new Set(findings.map((finding) => finding.code));
      for (const code of [
        "watch.container-not-running",
        "watch.multi-bot-container",
        "watch.port-mismatch",
        "watch.mount-mismatch",
        "watch.mount-unsafe",
        "watch.secret-mode-unsafe",
        "watch.model-not-in-catalog",
        "watch.agent-config-model-mismatch",
        "watch.home-chat-missing",
        "watch.avatar-missing",
        "watch.automation-disabled",
      ]) {
        assert.equal(codes.has(code), true, code);
      }
      assert.equal(
        findings
          .filter((finding) => finding.code === "watch.secret-mode-unsafe")
          .length,
        2,
      );
      assert.equal(
        findings.some((finding) => finding.severity === "warning"),
        true,
      );
      assert.equal(JSON.stringify(findings).includes("SECRET-VALUE"), false);

      // Path/listening/secret-file/automation-missing failure modes.
      const second = richSignals();
      const secondBot = second.bots[0];
      secondBot.container!.ports = [
        {
          bind: "192.0.2.10",
          publish: 6700,
          target: 6700,
          protocol: "tcp",
          listening: false,
        },
      ];
      secondBot.container!.mounts = secondBot.container!.mounts!.filter(
        (mount) => mount.target !== "/run/secrets/provider_key",
      );
      secondBot.container!.secretModes = [];
      secondBot.automations = [];
      secondBot.runs = [
        { id: "run-bad", job: "daily-review", startedAt: "not-a-date", status: "success" },
      ];
      secondBot.modelCatalog = ["provider/example-model", "provider/job-model"];
      const secondFindings = runWatchChecks({
        fold,
        snapshot: healthySnapshot(),
        signals: second,
        drift: [],
        now,
      });
      const secondCodes = new Set(secondFindings.map((finding) => finding.code));
      for (const code of [
        "watch.port-not-bound",
        "watch.mount-missing",
        "watch.secret-file-missing",
        "watch.automation-missing",
        "watch.invalid-run-history",
      ]) {
        assert.equal(secondCodes.has(code), true, code);
      }
      const warning = secondFindings.find((finding) => finding.code === "watch.invalid-run-history");
      assert.equal(warning?.severity, "warning");
      assert.deepEqual(
        runWatchChecks({ fold, snapshot: healthySnapshot(), signals: second, drift: [], now }),
        secondFindings,
      );
    },
  );
});

test("missing live signals and provider errors degrade to deterministic warnings", () => {
  withFold(
    {
      "model-policy.yaml": POLICY,
      "bots/examplebot.yaml": RICH_SPEC,
      "prompts/SOUL.md": SOUL,
      "prompts/daily-review.md": JOB,
    },
    (root) => {
      const fold = loadFold(root);
      const signals: WatchSignals = {
        adapter: "local",
        bots: [{ name: "examplebot", alive: true }],
        errors: [
          {
            bot: "examplebot",
            code: "runner-failed",
            message: "container inspector exited 1",
          },
        ],
      };
      const findings = runWatchChecks({
        fold,
        snapshot: healthySnapshot(),
        signals,
        drift: [],
        now: new Date("2026-12-18T16:00:00Z"),
      });
      assert.equal(findings.every((finding) => finding.severity === "warning"), true);
      const codes = new Set(findings.map((finding) => finding.code));
      for (const code of [
        "watch.container-signal-missing",
        "watch.model-catalog-signal-missing",
        "watch.agent-config-signal-missing",
        "watch.key-signal-missing",
        "watch.owner-signal-missing",
        "watch.automation-signal-missing",
        "watch.signal-error",
      ]) {
        assert.equal(codes.has(code), true, code);
      }
      assert.equal(
        findings.some((finding) => finding.message.includes("container inspector exited 1")),
        true,
      );
      assert.deepEqual(findings, [...findings].sort((a, b) => {
        if (a.severity !== b.severity) return a.severity === "error" ? -1 : 1;
        return (
          (a.bot < b.bot ? -1 : a.bot > b.bot ? 1 : 0) ||
          (a.code < b.code ? -1 : a.code > b.code ? 1 : 0) ||
          (a.message < b.message ? -1 : a.message > b.message ? 1 : 0)
        );
      }));
    },
  );
});

test("Docker/Orca signals fixture sanitizer keeps live contract fields and drops secret payloads", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-watch-docker-"));
  try {
    const CANARY = "SECRET-CANARY-VALUE";
    writeFileSync(
      path.join(root, "signals.json"),
      JSON.stringify({
        bots: [
          {
            name: "examplebot",
            alive: true,
            extra: CANARY,
            container: {
              name: "examplebot-runtime",
              running: true,
              bots: ["examplebot"],
              isolation: "ok",
              token: CANARY,
              ports: [
                { bind: "192.0.2.10", publish: 6700, target: 6700, protocol: "tcp", listening: true },
              ],
              mounts: [
                { source: "/srv/examplebot/data", target: "/home/node/.orca", readOnly: false },
              ],
              secretModes: [
                {
                  dir: "/run/secrets",
                  dirMode: "0700",
                  secretValue: CANARY,
                  files: [{ name: "provider_key", mode: 0o600, content: CANARY }],
                },
              ],
            },
            keys: [{ name: "provider-key", present: true, value: CANARY }],
            automations: [{ name: "daily-review", id: "auto-1", enabled: true, prompt: CANARY }],
            modelCatalog: ["provider/example-model"],
            agentConfigModel: "provider/example-model",
            owner: { homeChat: true, avatar: true, note: CANARY },
            errors: undefined,
          },
        ],
        errors: [{ code: "partial", bot: "examplebot", message: "some checks skipped", secret: CANARY }],
      }),
    );
    const adapter = new DockerAdapter({ root });
    const signals = await adapter.signals();
    assert.equal(JSON.stringify(signals).includes(CANARY), false);
    const bot = signals.bots[0];
    assert.equal(bot.container?.name, "examplebot-runtime");
    assert.equal(bot.container?.ports?.[0].listening, true);
    assert.equal(bot.container?.mounts?.[0].readOnly, false);
    assert.equal(bot.container?.secretModes?.[0].dirMode, "700");
    assert.equal(bot.container?.secretModes?.[0].files[0].mode, "600");
    assert.deepEqual(bot.automations, [{ name: "daily-review", id: "auto-1", enabled: true }]);
    assert.deepEqual(bot.owner, { homeChat: true, avatar: true });
    assert.equal(bot.modelCatalog?.[0], "provider/example-model");
    assert.equal(bot.agentConfigModel, "provider/example-model");
    assert.equal(signals.errors?.[0].code, "partial");
    assert.equal("extra" in bot, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("LocalAdapter reads sanitized watch.json signals", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-watch-state-"));
  try {
    const adapter = new LocalAdapter({ root });
    assert.deepEqual(await adapter.signals(), { adapter: "local", bots: [] });
    writeFileSync(
      path.join(root, "watch.json"),
      JSON.stringify({
        bots: [
          {
            name: "examplebot",
            alive: true,
            model: "provider/example-model",
            keys: [{ name: "provider-key", present: true, value: "SECRET-SHOULD-DROP" }],
            runs: [{ id: "run-1", startedAt: "2026-12-18T15:00:00Z", status: "success", output: "SECRET" }],
            token: "SECRET",
          },
        ],
      }),
    );
    const signals = await adapter.signals();
    assert.equal(JSON.stringify(signals).includes("SECRET"), false);
    assert.deepEqual(signals, {
      adapter: "local",
      bots: [
        {
          name: "examplebot",
          alive: true,
          model: "provider/example-model",
          keys: [{ name: "provider-key", present: true }],
          runs: [{ id: "run-1", startedAt: "2026-12-18T15:00:00Z", status: "success" }],
        },
      ],
    });
    writeFileSync(path.join(root, "watch.json"), "{not json");
    await assert.rejects(() => adapter.signals(), /Invalid watch signals file/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
