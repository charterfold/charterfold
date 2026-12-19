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
import { OrcaAdapter, loadFold, PlanError } from "../src/index.ts";
import type { CommandResult, CommandRunner } from "../src/index.ts";

const POLICY = `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/example-model
`;

const MCP = `apiVersion: mcp/v1alpha1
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
`;

function foldSpec(): string {
  return `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
  repo: example/examplebot
runtime:
  adapter: orca
  placement: host:worker-1
  botName: examplebot-folder
  secrets:
    - provider-key
  image:
    recipe: example-runtime
  container:
    name: examplebot-runtime
    hostname: examplebot-runtime
    user: node
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
  jobs:
    - name: daily-review
      schedule: "0 11 * * *"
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
    - name: nightly-audit
      schedule: "0 3 * * *"
      prompt: prompts/nightly-audit.md
      timezone: Etc/UTC
      agent: opencode
      model: provider/job-model
      effort: low
      runsIn: new
      precheck:
        command: /usr/local/bin/precheck
        args: ["--quiet"]
        timeoutSeconds: 60
`;
}

interface FakeFileState {
  content: string;
  inode: number;
}

interface FakeAutomation {
  id: string;
  name: string;
  schedule: string;
  prompt: string;
  timezone?: string;
  agent?: string;
  model?: string;
  effort?: string;
  runsIn?: "new" | "existing";
  precheck?: { command: string; args?: string[]; timeoutSeconds?: number };
  enabled?: boolean;
  ownerOverride?: boolean;
}

interface FakeCall {
  args: string[];
  stdin?: string;
}

const PROMPT_ROOT = "/home/node/.charterfold/files";
const AGENT_CONFIG_PATH = "/home/node/.config/opencode/opencode.json";

class FakeOrcaRunner implements CommandRunner {
  calls: FakeCall[] = [];
  files: Record<string, FakeFileState> = {};
  automations: FakeAutomation[] = [];
  modelCatalog: string[] = [
    "provider/example-model",
    "provider/example-model-v2",
    "provider/job-model",
  ];
  bots: string[] = ["examplebot"];
  containerName = "examplebot-runtime";
  alias = "examplebot-folder";
  homeChat = true;
  avatar = true;
  running = true;
  nextId = 10;
  canary = "orca-secret-value-never-seen";

  constructor(options: { withContainer?: boolean } = {}) {
    const withContainer = options.withContainer ?? true;
    if (!withContainer) this.bots = [];
    if (withContainer) {
      this.files[AGENT_CONFIG_PATH] = { content: '{"model":"provider/old-model"}\n', inode: 101 };
      this.files[`${PROMPT_ROOT}/prompts/SOUL.md`] = { content: "# Old Charter\n", inode: 102 };
      this.files[`${PROMPT_ROOT}/prompts/daily-review.md`] = { content: "# Old Job\n", inode: 103 };
      this.files[`${PROMPT_ROOT}/MEMORY.md`] = {
        content: "bot-owned memory - do not overwrite\n",
        inode: 104,
      };
      this.files["/run/secrets/provider-key"] = { content: this.canary, inode: 105 };
      this.automations = [
        {
          id: "auto-1",
          name: "daily-review",
          schedule: "0 10 * * *",
          prompt: "prompts/daily-review.md",
          model: "provider/example-model",
          enabled: true,
        },
        {
          id: "auto-2",
          name: "extra-job",
          schedule: "0 1 * * *",
          prompt: "prompts/daily-review.md",
          model: "provider/example-model",
          enabled: true,
        },
      ];
    }
  }

  private ok(stdout = ""): CommandResult {
    return { exitCode: 0, stdout, stderr: "" };
  }

  private fail(stderr = "missing"): CommandResult {
    return { exitCode: 1, stdout: "", stderr };
  }

  private parseFlags(args: string[], start: number): Record<string, string | string[] | boolean> {
    const flags: Record<string, string | string[] | boolean> = {};
    let index = start;
    while (index < args.length) {
      const arg = args[index];
      if (arg === "--enabled") {
        flags.enabled = true;
        index++;
        continue;
      }
      if (arg === "--disabled") {
        flags.enabled = false;
        index++;
        continue;
      }
      if (arg.startsWith("--")) {
        const key = arg.slice(2);
        const value = args[index + 1] ?? "";
        if (key === "precheck-arg") {
          const existing = (flags[key] as string[] | undefined) ?? [];
          existing.push(value);
          flags[key] = existing;
        } else {
          flags[key] = value;
        }
        index += 2;
        continue;
      }
      index++;
    }
    return flags;
  }

  private promptPathToDeclared(value: string | string[] | boolean | undefined): string | undefined {
    if (typeof value !== "string") return undefined;
    return value.startsWith(`${PROMPT_ROOT}/`) ? value.slice(PROMPT_ROOT.length + 1) : value;
  }

  private automationFromFlags(
    flags: Record<string, string | string[] | boolean>,
    id: string,
    existing?: FakeAutomation,
  ): FakeAutomation {
    const precheckCommand = flags["precheck-command"];
    const precheck: FakeAutomation["precheck"] =
      typeof precheckCommand === "string"
        ? {
            command: precheckCommand,
            ...(Array.isArray(flags["precheck-arg"]) && flags["precheck-arg"].length > 0
              ? { args: [...(flags["precheck-arg"] as string[])] }
              : {}),
            ...(typeof flags["precheck-timeout"] === "string"
              ? { timeoutSeconds: Number(flags["precheck-timeout"]) }
              : {}),
          }
        : undefined;
    const automation: FakeAutomation = {
      id,
      name: existing?.name ?? String(flags.name ?? ""),
      schedule: String(flags.schedule ?? ""),
      prompt: this.promptPathToDeclared(flags["prompt-file"]) ?? existing?.prompt ?? "",
      model: typeof flags.model === "string" ? flags.model : existing?.model,
      runsIn:
        flags["runs-in"] === "existing"
          ? "existing"
          : flags["runs-in"] === "new"
            ? "new"
            : existing?.runsIn,
      enabled: typeof flags.enabled === "boolean" ? flags.enabled : existing?.enabled,
    };
    if (typeof flags.timezone === "string") automation.timezone = flags.timezone;
    if (typeof flags.agent === "string") automation.agent = flags.agent;
    if (typeof flags.effort === "string") automation.effort = flags.effort;
    if (precheck !== undefined) automation.precheck = precheck;
    if (existing?.ownerOverride !== undefined) automation.ownerOverride = existing.ownerOverride;
    return automation;
  }

  async run(command: string, args: string[], options?: { stdin?: string | Buffer }): Promise<CommandResult> {
    assert.equal(command, "docker");
    const stdin = options?.stdin === undefined ? undefined : String(options.stdin);
    this.calls.push({ args: [...args], ...(stdin !== undefined ? { stdin } : {}) });

    if (args[0] === "ps") {
      if (this.bots.length === 0) return this.ok("");
      const label =
        this.bots.length === 1
          ? `charterfold.bot=${this.bots[0]}`
          : `charterfold.bots=${this.bots.join(",")}`;
      return this.ok(
        `${JSON.stringify({ Names: this.containerName, Labels: label })}\n`,
      );
    }
    if (args[0] === "inspect") {
      if (this.bots.length === 0) return this.fail("No such object");
      return this.ok(
        JSON.stringify([
          {
            Name: `/${this.containerName}`,
            State: { Running: this.running },
            Config: {
              Hostname: this.containerName,
              User: "node",
              Labels:
                this.bots.length === 1
                  ? { "charterfold.bot": this.bots[0] }
                  : { "charterfold.bots": this.bots.join(",") },
            },
          },
        ]),
      );
    }
    if (args[0] === "exec" && args[1] === "-i" && args[3] === "tee") {
      const target = args[4];
      const existing = this.files[target];
      const inode = existing?.inode ?? 900 + Object.keys(this.files).length;
      this.files[target] = { content: stdin ?? "", inode };
      return this.ok(stdin ?? "");
    }
    if (args[0] === "exec" && args[1] === this.containerName && args[2] === "cat") {
      const target = args[3];
      const file = this.files[target];
      if (file === undefined) return this.fail("No such file");
      return this.ok(file.content);
    }
    if (
      args[0] === "exec" &&
      args[1] === this.containerName &&
      args[2] === "orca" &&
      args[3] === "runtime" &&
      args[4] === "inspect"
    ) {
      const promptFiles = new Set<string>(["prompts/SOUL.md"]);
      for (const automation of this.automations) promptFiles.add(automation.prompt);
      for (const file of Object.keys(this.files)) {
        if (file.startsWith(`${PROMPT_ROOT}/`)) {
          promptFiles.add(file.slice(PROMPT_ROOT.length + 1));
        }
      }
      return this.ok(
        JSON.stringify({
          bot: { name: this.alias, homeChat: this.homeChat, avatar: this.avatar },
          modelCatalog: this.modelCatalog,
          automations: this.automations,
          runs: [
            {
              id: "run-1",
              job: "daily-review",
              startedAt: "2026-12-18T20:00:00Z",
              finishedAt: "2026-12-18T20:01:00Z",
              status: "success",
            },
          ],
          agentConfigPath: AGENT_CONFIG_PATH,
          promptRoot: PROMPT_ROOT,
          charterPrompt: "prompts/SOUL.md",
          promptFiles: [...promptFiles].sort(),
        }),
      );
    }
    if (
      args[0] === "exec" &&
      args[1] === this.containerName &&
      args[2] === "orca" &&
      args[3] === "automation" &&
      args[4] === "list"
    ) {
      return this.ok(JSON.stringify({ automations: this.automations }));
    }
    if (
      args[0] === "exec" &&
      args[1] === this.containerName &&
      args[2] === "orca" &&
      args[3] === "automation" &&
      (args[4] === "create" || args[4] === "update")
    ) {
      const op = args[4];
      const jsonIndex = args.indexOf("--json");
      const flags = this.parseFlags(args, jsonIndex + 1);
      if (op === "create") {
        const id = `auto-${this.nextId++}`;
        const automation = this.automationFromFlags(flags, id);
        this.automations.push(automation);
        return this.ok(JSON.stringify(automation));
      }
      const id = String(flags.id ?? "");
      const existingIndex = this.automations.findIndex((entry) => entry.id === id);
      if (existingIndex < 0) return this.fail("unknown automation");
      const existing = this.automations[existingIndex];
      const updated = this.automationFromFlags(flags, id, existing);
      this.automations[existingIndex] = updated;
      return this.ok(JSON.stringify(updated));
    }
    if (
      args[0] === "exec" &&
      args[1] === this.containerName &&
      args[2] === "orca" &&
      args[3] === "automation" &&
      args[4] === "delete"
    ) {
      const jsonIndex = args.indexOf("--json");
      const flags = this.parseFlags(args, jsonIndex + 1);
      const id = String(flags.id ?? "");
      const index = this.automations.findIndex((entry) => entry.id === id);
      if (index < 0) return this.fail("unknown automation");
      this.automations.splice(index, 1);
      return this.ok(JSON.stringify({ deleted: id }));
    }
    return this.fail(`unexpected command: ${args.join(" ")}`);
  }
}

function setup() {
  const base = mkdtempSync(path.join(os.tmpdir(), "charterfold-orca-"));
  const foldRoot = path.join(base, "fold");
  const stateRoot = path.join(base, "state");
  const write = (relative: string, content: string): void => {
    const target = path.join(foldRoot, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  };
  write("model-policy.yaml", POLICY);
  write("mcp.yaml", MCP);
  write("bots/examplebot.yaml", foldSpec());
  write("prompts/SOUL.md", "# Charter\n");
  write("prompts/daily-review.md", "# Daily review\n");
  write("prompts/nightly-audit.md", "# Nightly audit\n");
  return {
    base,
    foldRoot,
    stateRoot,
    write,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

test("inspects Orca containers, plans/applies live sync, and syncs shared model to config and automations", async () => {
  const fixture = setup();
  try {
    const runner = new FakeOrcaRunner();
    let now = new Date("2026-12-18T22:00:00Z");
    const adapter = new OrcaAdapter({
      root: fixture.stateRoot,
      runner,
      clock: () => now,
      actor: "tester",
    });
    const fold = loadFold(fixture.foldRoot);
    assert.equal(fold.ok, true);
    assert.equal(fold.bots[0].spec.runtime.botName, "examplebot-folder");

    const snapshot = await adapter.inspect();
    assert.equal(snapshot.adapter, "orca");
    assert.equal(snapshot.bots.length, 1);
    const live = snapshot.bots[0];
    assert.equal(live.name, "examplebot");
    assert.equal(live.alias, "examplebot-folder");
    assert.equal(live.container?.name, "examplebot-runtime");
    assert.equal(live.container?.isolation, "ok");
    assert.deepEqual(live.owner, { avatar: true, homeChat: true });
    assert.equal(live.prompts.charter.sha256 !== null, true);
    assert.deepEqual(
      live.prompts.jobs.map((job) => [job.name, job.automationId, job.ownerOverride]),
      [
        ["daily-review", "auto-1", undefined],
        ["extra-job", "auto-2", undefined],
      ],
    );
    assert.deepEqual(snapshot.modelCatalog, [
      "provider/example-model",
      "provider/example-model-v2",
      "provider/job-model",
    ]);
    assert.equal(JSON.stringify(snapshot).includes(runner.canary), false);

    const callsBeforePlan = runner.calls.length;
    const plan = adapter.plan(fold, snapshot);
    assert.equal(runner.calls.length, callsBeforePlan);
    assert.equal(JSON.stringify(plan).includes(runner.canary), false);
    assert.equal(plan.some((action) => action.kind === "write-secret"), false);
    assert.equal(plan.some((action) => action.kind === "create-bot"), false);
    const kinds = plan.map((action) => action.kind);
    for (const kind of [
      "update-bot",
      "update-mcp",
      "update-agent-config",
      "write-charter",
      "write-job-prompt",
      "update-job",
      "create-job",
      "remove-job",
    ]) {
      assert.equal((kinds as string[]).includes(kind), true, `expected ${kind} in ${kinds.join(",")}`);
    }
    const updateDaily = plan.find(
      (action) => action.kind === "update-job" && action.job === "daily-review",
    );
    assert.ok(updateDaily);
    if (updateDaily.kind === "update-job") {
      assert.equal(updateDaily.automationId, "auto-1");
      assert.deepEqual(updateDaily.changes, [
        "agent",
        "effort",
        "enabled",
        "precheck",
        "runsIn",
        "schedule",
        "timezone",
      ]);
    }
    const removeExtra = plan.find(
      (action) => action.kind === "remove-job" && action.job === "extra-job",
    );
    assert.ok(removeExtra);
    if (removeExtra.kind === "remove-job") assert.equal(removeExtra.automationId, "auto-2");

    const configInodeBefore = runner.files[AGENT_CONFIG_PATH].inode;
    const memoryBefore = runner.files[`${PROMPT_ROOT}/MEMORY.md`].content;
    const result = await adapter.apply(fold, plan);
    assert.equal(result.changedBots[0], "examplebot");
    assert.equal(result.backups.length, 1);
    assert.equal(result.applied > 0, true);
    assert.equal(JSON.stringify(result).includes(runner.canary), false);
    assert.equal(result.ownerActions, undefined);

    // Agent config is written through tee (in place) and backed up.
    assert.equal(runner.files[AGENT_CONFIG_PATH].inode, configInodeBefore);
    const configText = runner.files[AGENT_CONFIG_PATH].content;
    assert.equal(configText.includes(runner.canary), false);
    assert.equal(configText.includes("{secret:provider-key}"), true);
    const configDoc = JSON.parse(configText) as { model: string; mcp: Record<string, unknown> };
    assert.equal(configDoc.model, "provider/example-model");
    assert.equal(Object.keys(configDoc.mcp)[0], "scraper");
    const backupDir = path.join(fixture.stateRoot, result.backups[0]);
    assert.equal(
      readFileSync(path.join(backupDir, "agent-config.json"), "utf8"),
      '{"model":"provider/old-model"}\n',
    );
    assert.equal(statSync(path.join(backupDir, "agent-config.json")).mode & 0o777, 0o600);
    assert.equal(readFileSync(path.join(backupDir, "files", "prompts", "SOUL.md"), "utf8"), "# Old Charter\n");
    assert.equal(readFileSync(path.join(backupDir, "files", "prompts", "daily-review.md"), "utf8"), "# Old Job\n");

    // Prompt writes preserve untouched bot-owned memory.
    assert.equal(runner.files[`${PROMPT_ROOT}/MEMORY.md`].content, memoryBefore);
    assert.equal(runner.files[`${PROMPT_ROOT}/prompts/SOUL.md`].content, "# Charter\n");
    assert.equal(runner.files[`${PROMPT_ROOT}/prompts/daily-review.md`].content, "# Daily review\n");
    assert.equal(runner.files[`${PROMPT_ROOT}/prompts/nightly-audit.md`].content, "# Nightly audit\n");
    assert.equal(
      runner.calls.some(
        (call) => call.args.includes("tee") && call.args[4]?.endsWith("MEMORY.md"),
      ),
      false,
    );

    // Automation operations carry effective models and shell-free fields, no secrets.
    const createCall = runner.calls.find(
      (call) =>
        call.args.includes("automation") &&
        call.args.includes("create") &&
        call.args.includes("nightly-audit"),
    );
    assert.ok(createCall);
    const updateCall = runner.calls.find(
      (call) =>
        call.args.includes("automation") &&
        call.args.includes("update") &&
        call.args.includes("daily-review"),
    );
    assert.ok(updateCall);
    assert.equal(updateCall.args.includes("--model"), true);
    assert.equal(updateCall.args[updateCall.args.indexOf("--model") + 1], "provider/example-model");
    assert.equal(updateCall.args.includes("--disabled"), true);
    assert.equal(updateCall.args.includes("--precheck-command"), true);
    assert.equal(createCall.args[createCall.args.indexOf("--model") + 1], "provider/job-model");
    assert.equal(createCall.args.includes("--prompt-file"), true);
    const deleteCall = runner.calls.find(
      (call) => call.args.includes("automation") && call.args.includes("delete"),
    );
    assert.ok(deleteCall);
    assert.equal(deleteCall.args[deleteCall.args.indexOf("--id") + 1], "auto-2");
    assert.equal(JSON.stringify(runner.calls).includes(runner.canary), false);
    assert.equal(runner.automations.some((entry) => entry.name === "extra-job"), false);
    const daily = runner.automations.find((entry) => entry.name === "daily-review");
    assert.equal(daily?.schedule, "0 11 * * *");
    assert.equal(daily?.model, "provider/example-model");
    assert.equal(daily?.enabled, false);
    assert.deepEqual(daily?.precheck, {
      command: "npx",
      args: ["--version"],
      timeoutSeconds: 30,
    });
    const nightly = runner.automations.find((entry) => entry.name === "nightly-audit");
    assert.equal(nightly?.model, "provider/job-model");
    assert.equal(nightly?.effort, "low");
    assert.equal(nightly?.prompt, "prompts/nightly-audit.md");

    assert.equal(existsSync(path.join(fixture.stateRoot, "history.jsonl")), true);
    const historyText = readFileSync(path.join(fixture.stateRoot, "history.jsonl"), "utf8");
    assert.equal(historyText.includes(runner.canary), false);
    assert.equal(historyText.includes("# Charter"), false);
    assert.equal(JSON.parse(historyText.trim()).action, "apply");
    assert.equal(await adapter.readPrompt("examplebot", "prompts/SOUL.md"), "# Charter\n");

    assert.deepEqual(await adapter.verify(fold), []);
    assert.deepEqual(adapter.plan(fold, await adapter.inspect()), [
      { kind: "no-op", bot: "examplebot" },
    ]);

    // Shared model change propagates to both agent config and inherited automations only.
    now = new Date("2026-12-18T22:05:00Z");
    fixture.write(
      "model-policy.yaml",
      `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/example-model-v2
`,
    );
    const modelFold = loadFold(fixture.foldRoot);
    assert.equal(modelFold.ok, true);
    const modelPlan = adapter.plan(modelFold, await adapter.inspect());
    const modelKinds = modelPlan.map((action) => action.kind);
    assert.equal(modelKinds.includes("update-agent-config"), true);
    const modelJobActions = modelPlan.filter((action) => action.kind === "update-job");
    assert.deepEqual(
      modelJobActions.map((action) => (action.kind === "update-job" ? action.job : "")),
      ["daily-review"],
    );
    const modelResult = await adapter.apply(modelFold, modelPlan);
    assert.equal(modelResult.applied > 0, true);
    assert.equal(
      (JSON.parse(runner.files[AGENT_CONFIG_PATH].content) as { model: string }).model,
      "provider/example-model-v2",
    );
    assert.equal(
      runner.automations.find((entry) => entry.name === "daily-review")?.model,
      "provider/example-model-v2",
    );
    assert.equal(
      runner.automations.find((entry) => entry.name === "nightly-audit")?.model,
      "provider/job-model",
    );
    assert.deepEqual(await adapter.verify(modelFold), []);
  } finally {
    fixture.cleanup();
  }
});

test("refuses owner-only/bot-isolation/catalog/override/churn problems and reports pending owner actions", async () => {
  const fixture = setup();
  try {
    const runner = new FakeOrcaRunner();
    const adapter = new OrcaAdapter({ root: fixture.stateRoot, runner, actor: "tester" });
    const fold = loadFold(fixture.foldRoot);
    assert.equal(fold.ok, true);
    await adapter.apply(fold, adapter.plan(fold, await adapter.inspect()));

    // Pending owner UI actions are reported and never auto-mutated.
    runner.avatar = false;
    runner.homeChat = false;
    const ownerPlan = adapter.plan(fold, await adapter.inspect());
    assert.deepEqual(
      ownerPlan.filter((action) => action.kind === "owner-action").map((action) =>
        action.kind === "owner-action" ? action.action : "",
      ),
      ["set-avatar", "init-home-chat"],
    );
    const callsBeforeOwner = runner.calls.length;
    const ownerResult = await adapter.apply(fold, ownerPlan);
    assert.equal(ownerResult.applied, 0);
    assert.deepEqual(
      ownerResult.ownerActions?.map((action) => action.action).sort(),
      ["init-home-chat", "set-avatar"],
    );
    const ownerCalls = runner.calls.slice(callsBeforeOwner);
    assert.equal(
      ownerCalls.some(
        (call) =>
          call.args.includes("tee") ||
          (call.args.includes("automation") &&
            (call.args.includes("create") ||
              call.args.includes("update") ||
              call.args.includes("delete"))),
      ),
      false,
    );
    runner.avatar = true;
    runner.homeChat = true;

    // Missing bot creation is owner-only: plan/apply do not fake container creation.
    const emptyRunner = new FakeOrcaRunner({ withContainer: false });
    const emptyAdapter = new OrcaAdapter({ root: fixture.stateRoot, runner: emptyRunner });
    const missingSnapshot = await emptyAdapter.inspect();
    assert.deepEqual(missingSnapshot.bots, []);
    const missingPlan = emptyAdapter.plan(fold, missingSnapshot);
    assert.deepEqual(
      missingPlan.map((action) => action.kind),
      ["create-bot", "owner-action"],
    );
    const missingResult = await emptyAdapter.apply(fold, missingPlan);
    assert.equal(missingResult.applied, 0);
    assert.equal(missingResult.ownerActions?.[0].action, "create-bot");
    assert.equal(emptyRunner.automations.length, 0);

    // Owner-overridden automations refuse edits and show drift.
    const daily = runner.automations.find((entry) => entry.name === "daily-review");
    assert.ok(daily);
    daily.ownerOverride = true;
    runner.automations.forEach((entry) => {
      if (entry.name === "daily-review") entry.schedule = "0 9 * * *";
    });
    const overrideSnapshot = await adapter.inspect();
    const overridePlan = adapter.plan(fold, overrideSnapshot);
    assert.equal(overridePlan.some((action) => action.kind === "update-job"), true);
    await assert.rejects(
      () => adapter.apply(fold, overridePlan),
      (error: unknown) => error instanceof PlanError && /owner-overridden/.test(error.message),
    );
    assert.equal(
      (await adapter.verify(fold)).some((finding) => finding.code === "drift.owner-overridden"),
      true,
    );
    daily.ownerOverride = false;
    daily.schedule = "0 11 * * *";
    await adapter.apply(fold, adapter.plan(fold, await adapter.inspect()));

    // Automation ID churn between plan and apply is refused before mutation.
    fixture.write(
      "bots/examplebot.yaml",
      foldSpec().replace('schedule: "0 11 * * *"', 'schedule: "0 12 * * *"'),
    );
    const churnFold = loadFold(fixture.foldRoot);
    assert.equal(churnFold.ok, true);
    const churnPlan = adapter.plan(churnFold, await adapter.inspect());
    const dailyLive = runner.automations.find((entry) => entry.name === "daily-review");
    assert.ok(dailyLive);
    dailyLive.id = "auto-777";
    const callsBeforeChurn = runner.calls.length;
    await assert.rejects(
      () => adapter.apply(churnFold, churnPlan),
      (error: unknown) => error instanceof PlanError && /Automation ID churn/.test(error.message),
    );
    assert.equal(
      runner.calls
        .slice(callsBeforeChurn)
        .some((call) => call.args.includes("automation") && call.args.includes("update")),
      false,
    );
    dailyLive.id = "auto-1";

    // Model catalog validation inside the container.
    fixture.write(
      "model-policy.yaml",
      `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/not-in-catalog
`,
    );
    const badModelFold = loadFold(fixture.foldRoot);
    assert.equal(badModelFold.ok, true);
    assert.equal(
      (await adapter.verify(badModelFold)).some(
        (finding) => finding.code === "drift.model-not-in-catalog",
      ),
      true,
    );
    const badModelPlan = adapter.plan(badModelFold, await adapter.inspect());
    await assert.rejects(
      () => adapter.apply(badModelFold, badModelPlan),
      (error: unknown) =>
        error instanceof PlanError && /not in the container model catalog/.test(error.message),
    );
    fixture.write("model-policy.yaml", POLICY);

    // Isolation, non-running container, and alias mismatch are reported as drift.
    runner.bots = ["examplebot", "otherbot"];
    runner.running = false;
    runner.alias = "different-folder";
    const drift = await adapter.verify(loadFold(fixture.foldRoot));
    const codes = new Set(drift.map((finding) => finding.code));
    assert.equal(codes.has("drift.isolation"), true);
    assert.equal(codes.has("drift.container-not-running"), true);
    assert.equal(codes.has("drift.bot-alias"), true);
  } finally {
    fixture.cleanup();
  }
});
