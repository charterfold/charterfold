import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createCharterfoldServer } from "../src/server.ts";
import type { CommandResult, CommandRunner } from "@charterfold/core";

const CONTAINER = "examplebot-orca";
const ORCA_HOME = "/home/node/.orca";
const AGENT_CONFIG_PATH = "/home/node/.config/opencode/opencode.json";
const SOUL_PATH = `${ORCA_HOME}/bots/examplebot/SOUL.md`;
const BOT_JSON_PATH = `${ORCA_HOME}/bots/examplebot/bot.json`;

interface FakeAutomation {
  id: string;
  name: string;
  prompt: string;
  bot: {
    botId: string;
    runsIn: string;
    agentSetup: { agent: string; launch: { model: string; options: { effort?: string } } };
    resultsTo: string;
  };
  timezone: string;
  rrule: string;
  enabled: boolean;
}

class FakeOrcaRunner implements CommandRunner {
  calls: string[][] = [];
  files: Record<string, string> = {};
  automations: FakeAutomation[];
  hostConfigPath: string;
  hostOrcaHome: string;
  catalogError: string | null = null;
  modelCatalog = ["provider/example-model", "provider/example-model-v2"];

  constructor(base: string) {
    const hostRoot = path.join(base, "host");
    this.hostConfigPath = path.join(hostRoot, "opencode.json");
    this.hostOrcaHome = path.join(hostRoot, "orca-home");
    mkdirSync(path.join(this.hostOrcaHome, "bots", "examplebot"), { recursive: true });
    writeFileSync(
      path.join(this.hostOrcaHome, "bots", "examplebot", "bot.json"),
      JSON.stringify({ name: "examplebot", avatar: "robot.png" }),
    );
    writeFileSync(
      this.hostConfigPath,
      `${JSON.stringify(
        {
          $schema: "https://opencode.ai/config.json",
          model: "provider/example-model",
          permission: { external_directory: "allow" },
        },
        null,
        2,
      )}\n`,
    );
    this.files[SOUL_PATH] = "# Old Charter\n";
    this.files[BOT_JSON_PATH] = JSON.stringify({ name: "examplebot", avatar: "robot.png" });
    this.automations = [
      {
        id: "auto-1",
        name: "daily-review",
        prompt: "# Old Daily\n",
        bot: {
          botId: "bot-uuid-1",
          runsIn: "new",
          agentSetup: {
            agent: "opencode",
            launch: { model: "provider/example-model", options: { effort: "high" } },
          },
          resultsTo: "chat",
        },
        timezone: "America/New_York",
        rrule: "0 9 * * *",
        enabled: true,
      },
    ];
  }

  private ok(stdout = ""): CommandResult {
    return { exitCode: 0, stdout, stderr: "" };
  }

  private fail(stderr = "missing"): CommandResult {
    return { exitCode: 1, stdout: "", stderr };
  }

  async run(command: string, args: string[], options?: { stdin?: string | Buffer }): Promise<CommandResult> {
    assert.equal(command, "docker");
    this.calls.push([...args]);
    if (args[0] === "ps") {
      return this.ok(
        `${JSON.stringify({
          Names: CONTAINER,
          Labels: "com.docker.compose.service=orca",
        })}\n`,
      );
    }
    if (args[0] === "inspect") {
      return this.ok(
        JSON.stringify([
          {
            Name: `/${CONTAINER}`,
            State: { Running: true },
            Config: {
              Hostname: CONTAINER,
              User: "node",
              Labels: { "com.docker.compose.service": "orca" },
            },
            Mounts: [
              { Source: this.hostOrcaHome, Destination: ORCA_HOME, RW: true },
              { Source: this.hostConfigPath, Destination: AGENT_CONFIG_PATH, RW: false },
            ],
          },
        ]),
      );
    }
    if (args[0] === "restart") return this.ok(`${args[1] ?? ""}\n`);
    if (args[0] !== "exec") return this.fail(`unexpected command: ${args.join(" ")}`);
    let i = 1;
    if (args[i] === "-i") i++;
    if (args[i] === "-u") i += 2;
    const container = args[i++];
    if (container !== CONTAINER) return this.fail("unknown container");
    const tool = args[i++];
    if (tool === "tee") {
      const target = args[i];
      this.files[target] = String(options?.stdin ?? "");
      return this.ok(this.files[target]);
    }
    if (tool === "cat") {
      const target = args[i];
      if (target === AGENT_CONFIG_PATH) return this.ok(readFileSync(this.hostConfigPath, "utf8"));
      if (this.files[target] === undefined) return this.fail("No such file");
      return this.ok(this.files[target]);
    }
    if (tool !== "orca-ide") return this.fail(`unexpected tool: ${tool}`);
    const rest = args.slice(i);
    if (rest[0] === "bot" && rest[1] === "list") {
      return this.ok(
        JSON.stringify({
          ok: true,
          result: {
            bots: [
              {
                id: "bot-uuid-1",
                name: "examplebot",
                agent: "opencode",
                paused: false,
                chats: { count: 1, home: true },
              },
            ],
          },
        }),
      );
    }
    if (rest[0] === "automations" && rest[1] === "list") {
      return this.ok(JSON.stringify({ ok: true, result: { automations: this.automations } }));
    }
    if (rest[0] === "agent" && rest[1] === "models") {
      if (this.catalogError !== null) return this.fail(this.catalogError);
      return this.ok(
        JSON.stringify({
          ok: true,
          result: {
            fetchedAt: 1766332800000,
            models: this.modelCatalog.map((id) => ({
              id,
              label: id,
              isDefault: id === "provider/example-model",
              efforts: [
                { value: "low", label: "Low" },
                { value: "high", label: "High" },
              ],
              declaredDefaultEffort: "high",
            })),
          },
        }),
      );
    }
    if (rest[0] === "automations" && rest[1] === "edit") {
      const id = rest[2];
      const entry = this.automations.find((candidate) => candidate.id === id);
      if (entry === undefined) return this.fail("unknown automation");
      let index = 3;
      while (index < rest.length) {
        const flag = rest[index];
        if (flag === "--json" || flag === "--enabled" || flag === "--disabled") {
          if (flag === "--enabled") entry.enabled = true;
          if (flag === "--disabled") entry.enabled = false;
          index++;
          continue;
        }
        const value = rest[index + 1] ?? "";
        if (flag === "--prompt") entry.prompt = value;
        if (flag === "--trigger") entry.rrule = value;
        if (flag === "--timezone") entry.timezone = value;
        if (flag === "--model") entry.bot.agentSetup.launch.model = value;
        if (flag === "--effort") entry.bot.agentSetup.launch.options.effort = value;
        index += 2;
      }
      return this.ok(JSON.stringify({ ok: true, result: { automation: entry } }));
    }
    return this.fail(`unexpected orca command: ${rest.join(" ")}`);
  }
}

function writeFile(root: string, relative: string, content: string): void {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function setup() {
  const base = mkdtempSync(path.join(os.tmpdir(), "charterfold-api-orca-"));
  const foldRoot = path.join(base, "fold");
  const stateRoot = path.join(base, "state");
  writeFile(
    foldRoot,
    "model-policy.yaml",
    `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/example-model
  effort: high
`,
  );
  writeFile(
    foldRoot,
    "bots/examplebot.yaml",
    `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
  repo: example/examplebot
runtime:
  adapter: orca
  botName: examplebot
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
  jobs:
    - name: daily-review
      schedule: "0 10 * * *"
      prompt: prompts/daily-review.md
      timezone: America/New_York
      agent: opencode
      runsIn: new
`,
  );
  writeFile(foldRoot, "prompts/SOUL.md", "# Charter\n");
  writeFile(foldRoot, "prompts/daily-review.md", "# Daily review\n");
  return { base, foldRoot, stateRoot, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

async function start(options: Record<string, unknown>) {
  const server = createCharterfoldServer(options as never);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function request(base: string, pathname: string, init?: RequestInit) {
  const response = await fetch(`${base}${pathname}`, init);
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = {};
  }
  return { status: response.status, text, body };
}

test("serves the Orca adapter through health, plan, apply, prompts, watch and secrets API", async () => {
  const fixture = setup();
  try {
    const runner = new FakeOrcaRunner(fixture.base);
    const handle = await start({
      foldRoot: fixture.foldRoot,
      stateRoot: fixture.stateRoot,
      adapter: "orca",
      runner,
    });
    try {
      const health = await request(handle.base, "/api/health");
      assert.equal(health.status, 200);
      assert.deepEqual(health.body, { ok: true, name: "charterfold", adapter: "orca" });

      const models = await request(handle.base, "/api/models");
      assert.equal(models.status, 200);
      assert.equal(models.body.ok, true);
      assert.equal(models.body.adapter, "orca");
      assert.equal(models.body.source, "orca");
      assert.equal(models.body.error, null);
      assert.equal(models.body.fetchedAt, "2025-12-21T16:00:00.000Z");
      const catalog = models.body.models as Array<{
        id: string;
        efforts: Array<{ value: string }>;
        defaultEffort: string;
      }>;
      assert.deepEqual(
        catalog.map((model) => model.id),
        ["provider/example-model", "provider/example-model-v2"],
      );
      assert.deepEqual(
        catalog[0].efforts.map((effort) => effort.value),
        ["low", "high"],
      );
      assert.equal(catalog[0].defaultEffort, "high");

      const secrets = await request(handle.base, "/api/secrets");
      assert.equal(secrets.status, 200);
      assert.equal(secrets.body.supported, false);
      assert.deepEqual(secrets.body.secrets, []);

      const restartInfo = await request(handle.base, "/api/bot/restart?bot=examplebot");
      assert.equal(restartInfo.status, 200, restartInfo.text);
      assert.equal(restartInfo.body.ok, true);
      assert.equal(restartInfo.body.supported, true);
      assert.equal(restartInfo.body.container, CONTAINER);
      assert.equal(restartInfo.body.running, true);
      const restartUnknown = await request(
        handle.base,
        "/api/bot/restart?bot=missingbot",
      );
      assert.equal(restartUnknown.status, 400);
      assert.match(String(restartUnknown.body.error), /not found in fold/);
      const restartNoConfirm = await request(handle.base, "/api/bot/restart", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ bot: "examplebot" }),
      });
      assert.equal(restartNoConfirm.status, 400);
      assert.match(String(restartNoConfirm.body.error), /explicit confirmation/);
      const restart = await request(handle.base, "/api/bot/restart", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirm: true, bot: "examplebot" }),
      });
      assert.equal(restart.status, 200, restart.text);
      assert.equal(restart.body.ok, true);
      assert.equal(restart.body.bot, "examplebot");
      assert.equal(restart.body.adapter, "orca");
      assert.equal(restart.body.container, CONTAINER);
      assert.equal(typeof restart.body.restartedAt, "string");
      assert.equal(
        runner.calls.some((args) => args[0] === "restart" && args[1] === CONTAINER),
        true,
      );
      const historyAfterRestart = await request(handle.base, "/api/history");
      const restartEntry = (
        historyAfterRestart.body.history as Array<Record<string, unknown>>
      ).find((entry) => entry.action === "restart-container");
      assert.equal(restartEntry?.bot, "examplebot");
      assert.equal(restartEntry?.container, CONTAINER);
      assert.equal(restartEntry?.outcome, "restarted");

      const promptsBefore = await request(handle.base, "/api/prompts");
      assert.equal(promptsBefore.status, 200);
      assert.equal(
        (promptsBefore.body.diffs as Array<{ status: string }>).every(
          (diff) => diff.status === "changed",
        ),
        true,
      );

      const plan = await request(handle.base, "/api/plan");
      assert.equal(plan.status, 200);
      const kinds = (plan.body.actions as Array<{ kind: string }>).map((action) => action.kind);
      for (const kind of ["update-job", "write-job-prompt", "write-charter"]) {
        assert.equal(kinds.includes(kind), true, `${kind} in ${kinds.join(",")}`);
      }
      assert.equal(plan.text.includes("Old Charter"), false);

      const watch = await request(handle.base, "/api/watch");
      assert.equal(watch.status, 200);
      assert.equal(Array.isArray(watch.body.findings), true);

      const applyNoConfirm = await request(handle.base, "/api/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(applyNoConfirm.status, 400);
      const apply = await request(handle.base, "/api/apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirm: true }),
      });
      assert.equal(apply.status, 200, apply.text);
      assert.equal(runner.automations[0].rrule, "0 10 * * *");
      assert.equal(runner.automations[0].prompt, "# Daily review\n");
      assert.equal(runner.files[SOUL_PATH], "# Charter\n");

      const promptsAfter = await request(handle.base, "/api/prompts");
      assert.equal(
        (promptsAfter.body.diffs as Array<{ status: string }>).every((diff) => diff.status === "same"),
        true,
      );
      const planAfter = await request(handle.base, "/api/plan");
      assert.equal(planAfter.status, 200);
      assert.deepEqual(
        (planAfter.body.actions as Array<{ kind: string }>).map((action) => action.kind),
        ["no-op"],
      );
    } finally {
      await handle.close();
    }
  } finally {
    fixture.cleanup();
  }
});

test("validates shared model and effort against the live catalog and degrades clearly when unavailable", async () => {
  const fixture = setup();
  try {
    const runner = new FakeOrcaRunner(fixture.base);
    runner.automations = [];
    const handle = await start({
      foldRoot: fixture.foldRoot,
      stateRoot: fixture.stateRoot,
      adapter: "orca",
      runner,
    });
    try {
      const postPolicy = (body: Record<string, unknown>) =>
        request(handle.base, "/api/policy", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ confirm: true, ...body }),
        });
      const unknownModel = await postPolicy({ model: "provider/unknown-model" });
      assert.equal(unknownModel.status, 400);
      assert.match(String(unknownModel.body.error), /unknown model "provider\/unknown-model"/);
      const badEffort = await postPolicy({ model: "provider/example-model", effort: "ultra" });
      assert.equal(badEffort.status, 400);
      assert.match(String(badEffort.body.error), /effort "ultra" is not supported by model/);
      assert.match(String(badEffort.body.error), /supported: low, high/);
      const valid = await postPolicy({ model: "provider/example-model-v2", effort: "low" });
      assert.equal(valid.status, 200, valid.text);
      const fold = await request(handle.base, "/api/fold");
      assert.equal(fold.body.sharedModel, "provider/example-model-v2");
      assert.equal(fold.body.sharedEffort, "low");
    } finally {
      await handle.close();
    }

    runner.catalogError = "catalog unavailable";
    const degraded = await start({
      foldRoot: path.join(fixture.base, "degraded-fold"),
      stateRoot: path.join(fixture.base, "degraded-state"),
      adapter: "orca",
      runner,
    });
    try {
      const health = await request(degraded.base, "/api/health");
      assert.equal(health.body.adapter, "orca");
      const models = await request(degraded.base, "/api/models");
      assert.equal(models.status, 200);
      assert.equal(models.body.adapter, "orca");
      assert.deepEqual(models.body.models, []);
      assert.match(String(models.body.error), /catalog unavailable/);
    } finally {
      await degraded.close();
    }
  } finally {
    fixture.cleanup();
  }
});

test("Orca API keeps health open, gates other routes with bearer token, and rejects mixed adapters", async () => {
  const fixture = setup();
  try {
    const runner = new FakeOrcaRunner(fixture.base);
    const token = "orca-api-token-value";
    const handle = await start({
      foldRoot: fixture.foldRoot,
      stateRoot: fixture.stateRoot,
      token,
      runner,
      orcaContainers: [CONTAINER],
    });
    try {
      const health = await request(handle.base, "/api/health");
      assert.equal(health.status, 200);
      assert.equal(health.body.adapter, "orca");
      const noAuth = await request(handle.base, "/api/plan");
      assert.equal(noAuth.status, 401);
      const noAuthRestart = await request(handle.base, "/api/bot/restart?bot=examplebot");
      assert.equal(noAuthRestart.status, 401);
      const valid = await request(handle.base, "/api/plan", {
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(valid.status, 200);
      assert.equal(valid.text.includes(token), false);
    } finally {
      await handle.close();
    }

    const mixedFold = path.join(fixture.base, "mixed");
    const mixedRoot = path.join(fixture.base, "mixed-state");
    mkdirSync(mixedFold, { recursive: true });
    writeFile(
      mixedFold,
      "model-policy.yaml",
      `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/example-model
`,
    );
    writeFile(mixedFold, "prompts/SOUL.md", "# Charter\n");
    writeFile(
      mixedFold,
      "bots/localbot.yaml",
      `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: localbot
runtime:
  adapter: local
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
`,
    );
    writeFile(
      mixedFold,
      "bots/orcabot.yaml",
      `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: orcabot
runtime:
  adapter: orca
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
`,
    );
    const mixed = await start({
      foldRoot: mixedFold,
      stateRoot: mixedRoot,
      runner: new FakeOrcaRunner(fixture.base),
    });
    try {
      const plan = await request(mixed.base, "/api/plan");
      assert.equal(plan.status, 400);
      assert.match(String(plan.body.error), /mixes adapters/);
      const health = await request(mixed.base, "/api/health");
      assert.equal(health.status, 200);
      assert.equal(health.body.adapter, "mixed");
    } finally {
      await mixed.close();
    }
  } finally {
    fixture.cleanup();
  }
});
