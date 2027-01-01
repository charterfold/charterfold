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
  OrcaAdapter,
  adoptFromAdapter,
  diffPrompts,
  hashSecret,
  loadFold,
  PlanError,
  previewAdoptionFromAdapter,
  runWatchChecks,
} from "../src/index.ts";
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
      LOG_LEVEL:
        value: info
`;

function foldSpec(extra = ""): string {
  return `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
  repo: example/examplebot
runtime:
  adapter: orca
  placement: host:worker-1
  botName: examplebot
  secrets:
    - provider-key
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
  jobs:
    - name: daily-review
      schedule: "0 10 * * *"
      prompt: prompts/daily-review.md
      timezone: America/New_York
      agent: opencode
      effort: high
      runsIn: new
      enabled: true
    - name: nightly-audit
      schedule: "0 3 * * *"
      prompt: prompts/nightly-audit.md
      timezone: America/New_York
      agent: opencode
      model: provider/job-model
      effort: low
      runsIn: new
      precheck:
        command: /usr/local/bin/precheck
        timeoutSeconds: 60
      enabled: false
${extra}`;
}

interface FakeFileState {
  content: string;
  inode: number;
}

interface FakeAutomation {
  id: string;
  name: string;
  prompt: string;
  precheck: string | { command: string; timeoutSeconds?: number } | null;
  agentId: string;
  bot: {
    botId: string;
    runsIn: string;
    agentSetup: {
      agent: string;
      launch: { model: string; options: { effort?: string } };
    };
    resultsTo: string;
  };
  timezone: string;
  rrule: string;
  enabled: boolean;
  ownerOverride?: boolean;
}

interface FakeCall {
  args: string[];
  stdin?: string;
}

const CONTAINER = "examplebot-orca";
const ORCA_HOME = "/home/node/.orca";
const AGENT_CONFIG_PATH = "/home/node/.config/opencode/opencode.json";
const SOUL_PATH = `${ORCA_HOME}/bots/examplebot/SOUL.md`;
const BOT_JSON_PATH = `${ORCA_HOME}/bots/examplebot/bot.json`;

function automation(
  id: string,
  name: string,
  prompt: string,
  overrides: Partial<FakeAutomation> = {},
): FakeAutomation {
  return {
    id,
    name,
    prompt,
    precheck: null,
    agentId: "opencode",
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
    rrule: "0 10 * * *",
    enabled: true,
    ...overrides,
  };
}

class FakeOrcaRunner implements CommandRunner {
  calls: FakeCall[] = [];
  files: Record<string, FakeFileState> = {};
  automations: FakeAutomation[] = [];
  bots: Array<{ id: string; name: string; agent: string; chatsHome: boolean }> = [
    { id: "bot-uuid-1", name: "examplebot", agent: "opencode", chatsHome: true },
  ];
  modelCatalog: string[] = [
    "provider/example-model",
    "provider/example-model-v2",
    "provider/job-model",
  ];
  containerName = CONTAINER;
  running = true;
  nextId = 10;
  catalogError: string | null = null;
  canary = "orca-secret-value-never-seen";
  toolProbeOutput = [
    "gh=1",
    "git=1",
    "node=v26.14.0",
    "curl=1",
    "playwright-cli=0",
    "pandoc=0",
    "pdftotext=0",
    "charterfold-python=0",
    "skills=0",
  ].join("\n");
  hostConfigPath: string;
  hostOrcaHome: string;
  hostSecretsDir: string;
  restartError: string | null = null;
  removeError: string | null = null;
  secretMountTarget = "/run/secrets";
  extraMounts: Array<{ source: string; destination: string; rw?: boolean }> = [];

  constructor(base: string, options: { withContainer?: boolean } = {}) {
    const hostRoot = path.join(base, "host");
    mkdirSync(hostRoot, { recursive: true });
    this.hostConfigPath = path.join(hostRoot, "opencode.json");
    this.hostOrcaHome = path.join(hostRoot, "orca-home");
    this.hostSecretsDir = path.join(hostRoot, "secrets");
    mkdirSync(path.join(this.hostOrcaHome, "bots", "examplebot"), { recursive: true });
    mkdirSync(this.hostSecretsDir, { recursive: true });
    writeFileSync(path.join(this.hostSecretsDir, "provider-key"), this.canary);
    writeFileSync(path.join(this.hostSecretsDir, "Invalid Secret"), "ignored");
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
          mcp: {
            servers: {
              scraper: {
                type: "local",
                command: ["/opt/tools/scrapling-mcp", "--stdio"],
                environment: { LOG_LEVEL: "info" },
              },
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    if (options.withContainer === false) this.bots = [];
    this.files[BOT_JSON_PATH] = {
      content: JSON.stringify({ name: "examplebot", avatar: "robot.png" }),
      inode: 100,
    };
    this.files[SOUL_PATH] = { content: "# Charter\n", inode: 101 };
    this.files["/run/secrets/provider-key"] = { content: this.canary, inode: 102 };
    this.automations = [
      automation("auto-1", "daily-review", "# Daily review\n"),
      automation("auto-2", "extra-job", "# Extra\n", { rrule: "0 1 * * *" }),
    ];
  }

  private ok(stdout = ""): CommandResult {
    return { exitCode: 0, stdout, stderr: "" };
  }

  private fail(stderr = "missing"): CommandResult {
    return { exitCode: 1, stdout: "", stderr };
  }

  private parseFlags(args: string[]): Record<string, string | string[] | boolean> {
    const flags: Record<string, string | string[] | boolean> = {};
    let index = 0;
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
      if (arg === "--json") {
        index++;
        continue;
      }
      if (arg.startsWith("--")) {
        const key = arg.slice(2);
        flags[key] = args[index + 1] ?? "";
        index += 2;
        continue;
      }
      index++;
    }
    return flags;
  }

  private updateAutomation(entry: FakeAutomation, flags: Record<string, string | string[] | boolean>): void {
    if (typeof flags.prompt === "string") entry.prompt = flags.prompt;
    if (typeof flags.trigger === "string") entry.rrule = flags.trigger;
    if (typeof flags.timezone === "string") entry.timezone = flags.timezone;
    if (typeof flags["runs-in"] === "string") entry.bot.runsIn = flags["runs-in"];
    if (typeof flags.agent === "string") entry.bot.agentSetup.agent = flags.agent;
    if (typeof flags.model === "string") entry.bot.agentSetup.launch.model = flags.model;
    if (typeof flags.effort === "string") entry.bot.agentSetup.launch.options.effort = flags.effort;
    if (typeof flags.enabled === "boolean") entry.enabled = flags.enabled;
    if (typeof flags.precheck === "string") {
      if (flags.precheck.length === 0) entry.precheck = null;
      else {
        const existing =
          entry.precheck !== null && typeof entry.precheck === "object" ? entry.precheck : undefined;
        entry.precheck = {
          command: flags.precheck,
          ...(typeof flags["precheck-timeout"] === "string"
            ? { timeoutSeconds: Number(flags["precheck-timeout"]) }
            : existing?.timeoutSeconds !== undefined
              ? { timeoutSeconds: existing.timeoutSeconds }
              : {}),
        };
      }
    }
  }

  async run(command: string, args: string[], options?: { stdin?: string | Buffer }): Promise<CommandResult> {
    assert.equal(command, "docker");
    const stdin = options?.stdin === undefined ? undefined : String(options.stdin);
    this.calls.push({ args: [...args], ...(stdin !== undefined ? { stdin } : {}) });

    if (args[0] === "ps") {
      if (this.bots.length === 0) return this.ok("");
      return this.ok(
        `${JSON.stringify({
          Names: this.containerName,
          Labels: "com.docker.compose.service=orca",
        })}\n`,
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
              Labels: { "com.docker.compose.service": "orca" },
            },
            Mounts: [
              { Source: this.hostOrcaHome, Destination: ORCA_HOME, RW: true },
              { Source: this.hostConfigPath, Destination: AGENT_CONFIG_PATH, RW: false },
              { Source: this.hostSecretsDir, Destination: this.secretMountTarget, RW: false },
              ...this.extraMounts.map((mount) => ({
                Source: mount.source,
                Destination: mount.destination,
                RW: mount.rw ?? false,
              })),
            ],
          },
        ]),
      );
    }
    if (args[0] === "restart") {
      if (this.restartError !== null) return this.fail(this.restartError);
      return this.ok(`${args[1] ?? ""}\n`);
    }
    if (args[0] === "rm") {
      if (this.removeError !== null) return this.fail(this.removeError);
      if (args[1] !== "-f" || args[2] !== this.containerName) {
        return this.fail(`unexpected rm args: ${args.join(" ")}`);
      }
      this.bots = [];
      return this.ok(`${args[2]}\n`);
    }
    if (args[0] !== "exec") return this.fail(`unexpected command: ${args.join(" ")}`);
    let i = 1;
    if (args[i] === "-i") i++;
    if (args[i] === "-u") i += 2;
    const container = args[i++];
    if (container !== this.containerName) return this.fail("unknown container");
    const tool = args[i++];
    if (tool === "tee") {
      const target = args[i];
      const existing = this.files[target];
      const inode = existing?.inode ?? 900 + Object.keys(this.files).length;
      this.files[target] = { content: stdin ?? "", inode };
      return this.ok(stdin ?? "");
    }
    if (tool === "cat") {
      const target = args[i];
      if (target === AGENT_CONFIG_PATH) return this.ok(readFileSync(this.hostConfigPath, "utf8"));
      const file = this.files[target];
      if (file === undefined) return this.fail("No such file");
      return this.ok(file.content);
    }
    if (tool === "ls") {
      return this.ok("examplebot\n");
    }
    if (tool === "sh") {
      if (args[i] !== "-c") return this.fail("expected sh -c");
      return this.ok(this.toolProbeOutput);
    }
    if (tool !== "orca-ide") return this.fail(`unexpected tool: ${tool}`);
    const rest = args.slice(i);
    if (rest[0] === "bot" && rest[1] === "list" && rest[2] === "--json") {
      return this.ok(
        JSON.stringify({
          ok: true,
          result: {
            bots: this.bots.map((bot) => ({
              id: bot.id,
              name: bot.name,
              agent: bot.agent,
              paused: false,
              chats: { count: 1, home: bot.chatsHome },
            })),
          },
        }),
      );
    }
    if (rest[0] === "automations" && rest[1] === "list" && rest[2] === "--json") {
      return this.ok(JSON.stringify({ ok: true, result: { automations: this.automations } }));
    }
    if (rest[0] === "agent" && rest[1] === "models" && rest[2] === "--agent") {
      if (this.catalogError !== null) return this.fail(this.catalogError);
      return this.ok(
        JSON.stringify({
          ok: true,
          result: {
            fetchedAt: 1766332800000,
            models: this.modelCatalog.map((id) => ({
              id,
              label: id,
              isDefault: false,
              efforts: [
                { value: "low", label: "Low" },
                { value: "medium", label: "Medium" },
                { value: "high", label: "High" },
              ],
              declaredDefaultEffort: "low",
            })),
          },
        }),
      );
    }
    if (rest[0] === "automations" && rest[1] === "edit") {
      const id = rest[2];
      const flags = this.parseFlags(rest.slice(3));
      const entry = this.automations.find((item) => item.id === id);
      if (entry === undefined) return this.fail("unknown automation");
      this.updateAutomation(entry, flags);
      return this.ok(JSON.stringify({ ok: true, result: { automation: entry } }));
    }
    if (rest[0] === "automations" && rest[1] === "create") {
      const flags = this.parseFlags(rest.slice(2));
      const id = `auto-${this.nextId++}`;
      const agent = typeof flags.agent === "string" ? flags.agent : "opencode";
      const created = automation(id, String(flags.name ?? ""), String(flags.prompt ?? ""), {
        agentId: agent,
        bot: {
          botId: this.bots[0]?.id ?? "bot-uuid-1",
          runsIn: typeof flags["runs-in"] === "string" ? flags["runs-in"] : "new",
          agentSetup: {
            agent,
            launch: {
              model: String(flags.model ?? ""),
              options: { effort: typeof flags.effort === "string" ? flags.effort : undefined },
            },
          },
          resultsTo: "chat",
        },
        timezone: typeof flags.timezone === "string" ? flags.timezone : "UTC",
        rrule: String(flags.trigger ?? ""),
        enabled: flags.enabled !== false,
      });
      this.updateAutomation(created, flags);
      this.automations.push(created);
      return this.ok(JSON.stringify({ ok: true, result: { automation: created } }));
    }
    if (rest[0] === "automations" && rest[1] === "remove") {
      const id = rest[2];
      const index = this.automations.findIndex((entry) => entry.id === id);
      if (index < 0) return this.fail("unknown automation");
      this.automations.splice(index, 1);
      return this.ok(JSON.stringify({ ok: true, result: { removed: id } }));
    }
    return this.fail(`unexpected orca command: ${rest.join(" ")}`);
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

test("inspects real orca-ide shapes and converges to a no-op plan after apply", async () => {
  const fixture = setup();
  try {
    const runner = new FakeOrcaRunner(fixture.base);
    runner.automations = [runner.automations[0]];
    const adapter = new OrcaAdapter({
      root: fixture.stateRoot,
      runner,
      actor: "tester",
    });
    const fold = loadFold(fixture.foldRoot);
    assert.equal(fold.ok, true);
    const snapshot = await adapter.inspect();
    assert.equal(snapshot.adapter, "orca");
    assert.equal(snapshot.bots.length, 1);
    const live = snapshot.bots[0];
    assert.equal(live.name, "examplebot");
    assert.equal(live.alias, "examplebot");
    assert.equal(live.container?.name, CONTAINER);
    assert.equal(live.container?.user, "node");
    assert.equal(live.container?.isolation, "ok");
    assert.deepEqual(live.owner, { avatar: true, homeChat: true });
    assert.equal(live.prompts.charter.sha256 !== null, true);
    assert.equal(live.agentConfig?.model, "provider/example-model");
    assert.equal(live.mcp?.servers[0]?.name, "scraper");
    assert.deepEqual(snapshot.modelCatalog, [
      "provider/example-model",
      "provider/example-model-v2",
      "provider/job-model",
    ]);
    assert.equal(snapshot.modelCatalogInfo?.source, "orca");
    assert.equal(snapshot.modelCatalogInfo?.error, null);
    assert.equal(snapshot.modelCatalogInfo?.fetchedAt, "2025-12-21T16:00:00.000Z");
    assert.deepEqual(
      snapshot.modelCatalogInfo?.models.find((model) => model.id === "provider/example-model"),
      {
        id: "provider/example-model",
        label: "provider/example-model",
        efforts: [
          { value: "low", label: "Low" },
          { value: "medium", label: "Medium" },
          { value: "high", label: "High" },
        ],
        defaultEffort: "low",
        isDefault: false,
      },
    );
    assert.deepEqual(
      live.prompts.jobs.map((job) => [
        job.name,
        job.automationId,
        job.schedule,
        job.model,
        job.effort,
        job.runsIn,
        job.enabled,
        job.ownerOverride,
      ]),
      [["daily-review", "auto-1", "0 10 * * *", "provider/example-model", "high", "new", true, undefined]],
    );
    assert.deepEqual(live.secrets, [
      { name: "provider-key", sha256: hashSecret(Buffer.from(runner.canary)) },
    ]);
    assert.deepEqual(live.provisioning?.image, {
      recipe: "orca-runtime",
      override: { tools: ["curl", "git", "github-cli", "node@26"] },
    });
    assert.equal(JSON.stringify(snapshot).includes(runner.canary), false);
    assert.equal(
      runner.calls.some((call) => call.args.includes("/run/secrets/provider-key")),
      false,
    );

    const charter = await adapter.readPrompt("examplebot", "prompts/SOUL.md", {
      target: "charter",
    });
    assert.equal(charter, "# Charter\n");
    const jobPrompt = await adapter.readPrompt("examplebot", "prompts/daily-review.md", {
      target: "job",
      job: "daily-review",
    });
    assert.equal(jobPrompt, "# Daily review\n");

    const plan = adapter.plan(fold, snapshot);
    assert.equal(plan.some((action) => action.kind === "update-agent-config"), false);
    assert.deepEqual(plan.find((action) => action.kind === "update-bot"), {
      kind: "update-bot",
      bot: "examplebot",
      changes: ["placement"],
    });
    assert.equal(
      plan.some((action) => action.kind === "create-job" && action.job === "nightly-audit"),
      true,
    );
    const result = await adapter.apply(fold, plan);
    assert.equal(result.changedBots[0], "examplebot");
    assert.equal(JSON.stringify(result).includes(runner.canary), false);
    assert.deepEqual(await adapter.verify(fold), []);
    assert.deepEqual(adapter.plan(fold, await adapter.inspect()), [
      { kind: "no-op", bot: "examplebot" },
    ]);
  } finally {
    fixture.cleanup();
  }
});

test("applies live automation edits and host-side config merges preserving existing keys", async () => {
  const fixture = setup();
  try {
    const runner = new FakeOrcaRunner(fixture.base);
    runner.automations[0].rrule = "0 9 * * *";
    runner.automations[0].bot.agentSetup.launch.options.effort = "low";
    runner.automations[0].enabled = false;
    runner.files[SOUL_PATH].content = "# Old Charter\n";
    runner.automations[0].prompt = "# Old Daily\n";
    writeFileSync(
      runner.hostConfigPath,
      `${JSON.stringify(
        {
          $schema: "https://opencode.ai/config.json",
          model: "provider/old-model",
          permission: { external_directory: "allow" },
          customFlag: true,
          mcp: {
            servers: {
              scraper: {
                type: "local",
                command: ["/opt/tools/scrapling-mcp", "--stdio"],
                environment: { LOG_LEVEL: "info" },
              },
              docs: {
                type: "remote",
                url: "https://example.invalid/mcp",
              },
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    const adapter = new OrcaAdapter({
      root: fixture.stateRoot,
      runner,
      actor: "tester",
      clock: () => new Date("2026-12-21T12:00:00Z"),
    });
    const fold = loadFold(fixture.foldRoot);
    assert.equal(fold.ok, true);
    const initial = await adapter.inspect();
    const plan = adapter.plan(fold, initial);
    const kinds = plan.map((action) => action.kind);
    for (const kind of [
      "update-bot",
      "update-agent-config",
      "write-charter",
      "write-job-prompt",
      "update-job",
      "create-job",
      "remove-job",
    ]) {
      assert.equal(kinds.includes(kind as never), true, `expected ${kind} in ${kinds.join(",")}`);
    }
    const updateDaily = plan.find(
      (action) => action.kind === "update-job" && action.job === "daily-review",
    );
    assert.ok(updateDaily);
    if (updateDaily.kind === "update-job") {
      assert.equal(updateDaily.automationId, "auto-1");
      assert.deepEqual(updateDaily.changes, ["effort", "enabled", "schedule"]);
    }
    const promptDaily = plan.find(
      (action) => action.kind === "write-job-prompt" && action.job === "daily-review",
    );
    assert.ok(promptDaily);
    if (promptDaily.kind === "write-job-prompt") {
      assert.equal(promptDaily.automationId, "auto-1");
    }

    const configInodeBefore = statSync(runner.hostConfigPath).ino;
    const memoryBefore = "# memory\n";
    runner.files[`${ORCA_HOME}/bots/examplebot/MEMORY.md`] = { content: memoryBefore, inode: 777 };
    const result = await adapter.apply(fold, plan);
    assert.equal(result.changedBots[0], "examplebot");
    assert.equal(result.backups.length > 0, true);
    assert.equal(JSON.stringify(result).includes(runner.canary), false);

    // Host-side config write preserves inode, unknown keys and nested MCP layout.
    assert.equal(statSync(runner.hostConfigPath).ino, configInodeBefore);
    const config = JSON.parse(readFileSync(runner.hostConfigPath, "utf8")) as Record<string, unknown>;
    assert.equal(config.model, "provider/example-model");
    assert.deepEqual(config.permission, { external_directory: "allow" });
    assert.equal(config.customFlag, true);
    assert.equal(
      (
        (config.mcp as { servers?: { scraper?: { command?: string[]; environment?: Record<string, string> } } })
          .servers?.scraper?.command ?? []
      )[0],
      "/opt/tools/scrapling-mcp",
    );
    assert.deepEqual(
      (config.mcp as { servers?: { scraper?: { environment?: Record<string, string> } } }).servers
        ?.scraper?.environment,
      { LOG_LEVEL: "info" },
    );
    assert.deepEqual(
      (config.mcp as { servers?: { docs?: { type?: string; url?: string } } }).servers?.docs,
      { type: "remote", url: "https://example.invalid/mcp" },
    );
    const backupDir = path.join(fixture.stateRoot, result.backups[0]);
    assert.equal(existsSync(path.join(backupDir, "agent-config.json")), true);
    assert.equal(
      statSync(path.join(backupDir, "agent-config.json")).mode & 0o777,
      0o600,
    );
    assert.equal(
      readFileSync(path.join(backupDir, "agent-config.json"), "utf8").includes("provider/old-model"),
      true,
    );
    assert.equal(
      readFileSync(path.join(backupDir, "automations", "daily-review.md"), "utf8"),
      "# Old Daily\n",
    );
    assert.equal(runner.files[`${ORCA_HOME}/bots/examplebot/MEMORY.md`].content, memoryBefore);

    // In-container prompt writes and inline automation edits use the real CLI.
    assert.equal(runner.files[SOUL_PATH].content, "# Charter\n");
    const editPromptCall = runner.calls.find(
      (call) =>
        call.args.includes("orca-ide") &&
        call.args.includes("edit") &&
        call.args.includes("auto-1") &&
        call.args.includes("--prompt") &&
        call.args[call.args.indexOf("--prompt") + 1] === "# Daily review\n",
    );
    assert.ok(editPromptCall);
    const editFieldsCall = runner.calls.find(
      (call) =>
        call.args.includes("edit") &&
        call.args.includes("auto-1") &&
        call.args.includes("--trigger") &&
        call.args.includes("--effort"),
    );
    assert.ok(editFieldsCall);
    assert.equal(editFieldsCall.args[editFieldsCall.args.indexOf("--trigger") + 1], "0 10 * * *");
    assert.equal(editFieldsCall.args.includes("--timezone"), false);
    assert.equal(editFieldsCall.args[editFieldsCall.args.indexOf("--effort") + 1], "high");
    assert.equal(editFieldsCall.args.includes("--enabled"), true);
    const createCall = runner.calls.find(
      (call) => call.args.includes("create") && call.args.includes("nightly-audit"),
    );
    assert.ok(createCall);
    assert.equal(createCall.args[createCall.args.indexOf("--model") + 1], "provider/job-model");
    assert.equal(createCall.args[createCall.args.indexOf("--effort") + 1], "low");
    assert.equal(createCall.args.includes("--disabled"), true);
    assert.equal(createCall.args[createCall.args.indexOf("--precheck") + 1], "/usr/local/bin/precheck");
    assert.equal(createCall.args[createCall.args.indexOf("--precheck-timeout") + 1], "60");
    assert.equal(createCall.args.includes("--prompt-file"), false);
    const removeCall = runner.calls.find(
      (call) => call.args.includes("remove") && call.args.includes("auto-2"),
    );
    assert.ok(removeCall);
    assert.equal(runner.automations.some((entry) => entry.name === "extra-job"), false);
    const daily = runner.automations.find((entry) => entry.name === "daily-review");
    assert.equal(daily?.rrule, "0 10 * * *");
    assert.equal(daily?.bot.agentSetup.launch.model, "provider/example-model");
    assert.equal(daily?.bot.agentSetup.launch.options.effort, "high");
    assert.equal(daily?.enabled, true);
    assert.equal(daily?.prompt, "# Daily review\n");
    const nightly = runner.automations.find((entry) => entry.name === "nightly-audit");
    assert.equal(nightly?.bot.agentSetup.launch.model, "provider/job-model");
    assert.equal(nightly?.enabled, false);
    assert.deepEqual(nightly?.precheck, {
      command: "/usr/local/bin/precheck",
      timeoutSeconds: 60,
    });

    assert.equal(existsSync(path.join(fixture.stateRoot, "history.jsonl")), true);
    const historyText = readFileSync(path.join(fixture.stateRoot, "history.jsonl"), "utf8");
    assert.equal(historyText.includes(runner.canary), false);
    assert.equal(historyText.includes("# Charter"), false);
    assert.equal(historyText.includes("# Daily review"), false);
    assert.equal(JSON.parse(historyText.trim()).action, "apply");
    assert.deepEqual(await adapter.verify(fold), []);
    assert.deepEqual(adapter.plan(fold, await adapter.inspect()), [
      { kind: "no-op", bot: "examplebot" },
    ]);
  } finally {
    fixture.cleanup();
  }
});

test("handles RRULE schedules, prompt diffs and shared model changes", async () => {
  const fixture = setup();
  try {
    const runner = new FakeOrcaRunner(fixture.base);
    runner.automations = [
      automation("auto-1", "daily-review", "# Daily review\n", {
        rrule: "FREQ=DAILY;BYHOUR=10;BYMINUTE=0",
      }),
    ];
    runner.files[BOT_JSON_PATH].content = JSON.stringify({ name: "examplebot", avatar: true });
    const adapter = new OrcaAdapter({ root: fixture.stateRoot, runner, actor: "tester" });
    const fold = loadFold(fixture.foldRoot);
    assert.equal(fold.ok, true);
    const snapshot = await adapter.inspect();
    assert.equal(snapshot.bots[0].prompts.jobs[0].schedule, "0 10 * * *");
    const diffs = await diffPrompts(fold, adapter);
    assert.equal(diffs.find((diff) => diff.target === "charter")?.status, "same");
    assert.equal(diffs.find((diff) => diff.job === "daily-review")?.status, "same");
    assert.equal(diffs.find((diff) => diff.job === "nightly-audit")?.status, "missing-live");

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
    assert.equal(modelPlan.some((action) => action.kind === "update-agent-config"), true);
    const dailyUpdate = modelPlan.find(
      (action) => action.kind === "update-job" && action.job === "daily-review",
    );
    assert.ok(dailyUpdate);
    if (dailyUpdate.kind === "update-job") assert.equal(dailyUpdate.changes.includes("model"), true);
    await adapter.apply(modelFold, modelPlan);
    const config = JSON.parse(readFileSync(runner.hostConfigPath, "utf8")) as { model: string };
    assert.equal(config.model, "provider/example-model-v2");
    assert.equal(
      runner.automations.find((entry) => entry.name === "daily-review")?.bot.agentSetup.launch.model,
      "provider/example-model-v2",
    );
    assert.deepEqual(await adapter.verify(modelFold), []);
  } finally {
    fixture.cleanup();
  }
});

test("shared effort changes plan job updates and surface as drift", async () => {
  const fixture = setup();
  try {
    const runner = new FakeOrcaRunner(fixture.base);
    runner.automations = [
      automation("auto-1", "daily-review", "# Daily review\n", {
        bot: {
          botId: "bot-uuid-1",
          runsIn: "new",
          agentSetup: {
            agent: "opencode",
            launch: { model: "provider/example-model", options: { effort: "high" } },
          },
          resultsTo: "chat",
        },
      }),
      automation("auto-2", "nightly-audit", "# Nightly audit\n", {
        rrule: "0 3 * * *",
        enabled: false,
        precheck: { command: "/usr/local/bin/precheck", timeoutSeconds: 60 },
        bot: {
          botId: "bot-uuid-1",
          runsIn: "new",
          agentSetup: {
            agent: "opencode",
            launch: { model: "provider/job-model", options: { effort: "low" } },
          },
          resultsTo: "chat",
        },
      }),
    ];
    fixture.write(
      "model-policy.yaml",
      `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/example-model
  effort: high
`,
    );
    // Jobs inherit shared effort, so the matching live automations are a no-op.
    fixture.write(
      "bots/examplebot.yaml",
      foldSpec().replace("      effort: high\n", ""),
    );
    const adapter = new OrcaAdapter({
      root: fixture.stateRoot,
      runner,
      actor: "tester",
      clock: () => new Date("2026-12-21T12:00:00Z"),
    });
    const fold = loadFold(fixture.foldRoot);
    assert.equal(fold.ok, true);
    const noopPlan = adapter.plan(fold, await adapter.inspect());
    assert.equal(
      noopPlan.some((action) => action.kind === "update-job"),
      false,
      JSON.stringify(noopPlan),
    );
    await adapter.apply(fold, noopPlan);

    fixture.write(
      "model-policy.yaml",
      `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/example-model
  effort: medium
`,
    );
    const changedFold = loadFold(fixture.foldRoot);
    assert.equal(changedFold.ok, true);
    const changedPlan = adapter.plan(changedFold, await adapter.inspect());
    const jobUpdates = changedPlan.filter((action) => action.kind === "update-job");
    assert.equal(jobUpdates.length, 1);
    if (jobUpdates[0].kind === "update-job") {
      assert.equal(jobUpdates[0].job, "daily-review");
      assert.deepEqual(jobUpdates[0].changes, ["effort"]);
    }
    const drift = await adapter.verify(changedFold);
    assert.equal(
      drift.some((finding) => finding.code === "drift.job-settings" && /effort/.test(finding.message)),
      true,
    );
    await adapter.apply(changedFold, changedPlan);
    assert.equal(
      runner.automations.find((entry) => entry.name === "daily-review")?.bot.agentSetup.launch.options
        .effort,
      "medium",
    );
    assert.equal(
      runner.automations.find((entry) => entry.name === "nightly-audit")?.bot.agentSetup.launch.options
        .effort,
      "low",
    );
    assert.deepEqual(await adapter.verify(changedFold), []);
  } finally {
    fixture.cleanup();
  }
});

test("validates efforts against the catalog and degrades catalog failures clearly", async () => {
  const fixture = setup();
  try {
    const runner = new FakeOrcaRunner(fixture.base);
    runner.automations = [runner.automations[0]];
    const adapter = new OrcaAdapter({ root: fixture.stateRoot, runner, actor: "tester" });
    fixture.write(
      "model-policy.yaml",
      `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/example-model
  effort: ultra
`,
    );
    fixture.write(
      "bots/examplebot.yaml",
      foldSpec().replace("      effort: medium\n", "").replace("      effort: high\n", "").replace("      effort: low\n", ""),
    );
    const invalidFold = loadFold(fixture.foldRoot);
    assert.equal(invalidFold.ok, true);
    const drift = await adapter.verify(invalidFold);
    assert.equal(
      drift.some((finding) => finding.code === "drift.effort-not-supported"),
      true,
    );
    const invalidPlan = adapter.plan(invalidFold, await adapter.inspect());
    await assert.rejects(
      () => adapter.apply(invalidFold, invalidPlan),
      (error: unknown) =>
        error instanceof PlanError &&
        /Effort "ultra" for bot "examplebot" is not supported by model "provider\/example-model"/.test(
          error.message,
        ) &&
        /supported: low, medium, high/.test(error.message),
    );

    fixture.write("model-policy.yaml", POLICY);
    runner.catalogError = "catalog unavailable";
    const snapshot = await adapter.inspect();
    assert.equal(snapshot.modelCatalog, undefined);
    assert.deepEqual(snapshot.modelCatalogInfo?.models, []);
    assert.equal(snapshot.modelCatalogInfo?.source, "orca");
    assert.equal(snapshot.modelCatalogInfo?.fetchedAt, null);
    assert.match(String(snapshot.modelCatalogInfo?.error), /catalog unavailable/);
    const signals = await adapter.signals();
    assert.match(String(signals.modelCatalogInfo?.error), /catalog unavailable/);
    const plan = adapter.plan(loadFold(fixture.foldRoot), snapshot);
    assert.equal(Array.isArray(plan), true);
  } finally {
    fixture.cleanup();
  }
});

test("adopts a live-shaped Orca snapshot into a fold that plans as no-op without mutating", async () => {
  const fixture = setup();
  try {
    const runner = new FakeOrcaRunner(fixture.base);
    const adoptFold = path.join(fixture.base, "adopted-fold");
    const adoptState = path.join(fixture.base, "adopted-state");
    const adapter = new OrcaAdapter({ root: adoptState, runner, actor: "tester" });
    const preview = await previewAdoptionFromAdapter(adoptFold, adapter);
    assert.equal(preview.ok, true);
    assert.equal(preview.adapter, "orca");
    assert.equal(preview.bots.length, 1);
    assert.equal(preview.bots[0].name, "examplebot");
    assert.equal(preview.bots[0].ownerArtifacts.avatar, "present");
    assert.equal(preview.bots[0].ownerArtifacts.homeChat, "present");
    const result = await adoptFromAdapter(adoptFold, adapter, {
      stateRoot: adoptState,
      confirm: true,
      actor: "tester",
    });
    assert.equal(result.ok, true);
    assert.equal(result.bots.length, 1);
    const policyText = readFileSync(path.join(adoptFold, "model-policy.yaml"), "utf8");
    assert.match(policyText, /model: provider\/example-model/);
    assert.match(policyText, /effort: high/);
    const fold = loadFold(adoptFold);
    assert.equal(fold.ok, true, JSON.stringify(fold.findings));
    const adopted = fold.bots[0];
    assert.equal(adopted.spec.runtime.adapter, "orca");
    assert.equal(adopted.spec.modelPolicy, "shared");
    assert.deepEqual(adopted.spec.runtime.secrets, ["provider-key"]);
    assert.deepEqual(adopted.spec.runtime.image, {
      recipe: "orca-runtime",
      override: { tools: ["curl", "git", "github-cli", "node@26"] },
    });
    assert.deepEqual(
      adopted.spec.prompts.jobs.map((job) => [job.name, job.schedule, job.model, job.effort]),
      [
        ["daily-review", "0 10 * * *", undefined, undefined],
        ["extra-job", "0 1 * * *", undefined, undefined],
      ],
    );
    assert.deepEqual(
      adopted.spec.mcp?.servers.map((server) => [server.name, server.command, server.args]),
      [["scraper", "/opt/tools/scrapling-mcp", ["--stdio"]]],
    );
    const snapshot = await adapter.inspect();
    assert.equal(snapshot.sharedModel, "provider/example-model");
    assert.equal(snapshot.sharedEffort, "high");
    const plan = adapter.plan(fold, snapshot);
    assert.deepEqual(plan, [{ kind: "no-op", bot: "examplebot" }]);
    assert.deepEqual(await adapter.verify(fold), []);
    const mutating = runner.calls.filter(
      (call) =>
        call.args.includes("tee") ||
        call.args.includes("edit") ||
        call.args.includes("create") ||
        call.args.includes("remove"),
    );
    assert.deepEqual(mutating, []);
  } finally {
    fixture.cleanup();
  }
});

test("reports restart availability and restarts the bot container with secret-free history", async () => {
  const fixture = setup();
  try {
    const runner = new FakeOrcaRunner(fixture.base);
    const adapter = new OrcaAdapter({
      root: fixture.stateRoot,
      runner,
      actor: "tester",
      clock: () => new Date("2026-12-30T20:00:00Z"),
    });
    const info = await adapter.restartInfo("examplebot");
    assert.deepEqual(info, {
      bot: "examplebot",
      adapter: "orca",
      supported: true,
      container: CONTAINER,
      running: true,
    });
    assert.equal(runner.calls.some((call) => call.args[0] === "restart"), false);

    const result = await adapter.restartBot("examplebot");
    assert.deepEqual(result, {
      bot: "examplebot",
      adapter: "orca",
      container: CONTAINER,
      restartedAt: "2026-12-30T20:00:00.000Z",
    });
    assert.equal(
      runner.calls.some((call) => call.args[0] === "restart" && call.args[1] === CONTAINER),
      true,
    );
    const history = adapter.listHistory();
    assert.equal(history.length, 1);
    assert.deepEqual(history[0], {
      timestamp: "2026-12-30T20:00:00.000Z",
      actor: "tester",
      action: "restart-container",
      changedBots: [],
      actions: [],
      backups: [],
      bot: "examplebot",
      container: CONTAINER,
      outcome: "restarted",
    });
    assert.equal(JSON.stringify({ info, result, history }).includes(runner.canary), false);

    runner.restartError = "daemon unavailable";
    await assert.rejects(() => adapter.restartBot("examplebot"), /daemon unavailable/);
    assert.equal(adapter.listHistory().length, 1);

    const missing = await adapter.restartInfo("missingbot");
    assert.equal(missing.supported, false);
    assert.match(missing.reason ?? "", /not running or could not be found/);
    await assert.rejects(() => adapter.restartBot("missingbot"), /not running or could not be found/);

    runner.running = false;
    const stopped = await adapter.restartInfo("examplebot");
    assert.equal(stopped.supported, false);
    assert.equal(stopped.running, false);
    assert.match(stopped.reason ?? "", /not running/);
  } finally {
    fixture.cleanup();
  }
});

test("refuses owner-only, churn, catalog, override and unsupported precheck cases", async () => {
  const fixture = setup();
  try {
    const runner = new FakeOrcaRunner(fixture.base);
    const adapter = new OrcaAdapter({ root: fixture.stateRoot, runner, actor: "tester" });
    const fold = loadFold(fixture.foldRoot);
    assert.equal(fold.ok, true);

    // Missing bot creation provisions the container but still reports the
    // owner-gated Orca UI steps; without --secrets-dir provisioning fails clearly.
    const emptyRunner = new FakeOrcaRunner(fixture.base, { withContainer: false });
    const emptyAdapter = new OrcaAdapter({ root: fixture.stateRoot, runner: emptyRunner });
    const missingSnapshot = await emptyAdapter.inspect();
    assert.deepEqual(missingSnapshot.bots, []);
    const missingPlan = emptyAdapter.plan(fold, missingSnapshot);
    assert.deepEqual(
      missingPlan.slice(0, 2).map((action) => action.kind),
      ["create-bot", "update-container"],
    );
    assert.equal(
      missingPlan.filter((action) => action.kind === "owner-action").length,
      4,
    );
    const missingOwnerActions: string[] = missingPlan
      .filter((action) => action.kind === "owner-action")
      .map((action) => (action.kind === "owner-action" ? action.action : ""));
    for (const expected of ["create-bot", "pair-environment", "set-avatar", "init-home-chat"]) {
      assert.equal(missingOwnerActions.includes(expected), true, expected);
    }
    await assert.rejects(
      () => emptyAdapter.apply(fold, missingPlan),
      (error: unknown) => error instanceof PlanError && /requires --secrets-dir/.test(error.message),
    );

    // Owner-reported avatar/home-chat gaps are pending owner actions.
    runner.bots[0].chatsHome = false;
    runner.files[BOT_JSON_PATH].content = JSON.stringify({ name: "examplebot", avatar: "" });
    const ownerPlan = adapter.plan(fold, await adapter.inspect());
    assert.deepEqual(
      ownerPlan
        .filter((action) => action.kind === "owner-action")
        .map((action) => (action.kind === "owner-action" ? action.action : "")),
      ["set-avatar", "init-home-chat"],
    );
    runner.bots[0].chatsHome = true;
    runner.files[BOT_JSON_PATH].content = JSON.stringify({ name: "examplebot", avatar: "robot.png" });

    // Owner-overridden automations refuse edits and show drift.
    runner.automations[0].ownerOverride = true;
    runner.automations[0].rrule = "0 9 * * *";
    const overridePlan = adapter.plan(fold, await adapter.inspect());
    await assert.rejects(
      () => adapter.apply(fold, overridePlan),
      (error: unknown) => error instanceof PlanError && /owner-overridden/.test(error.message),
    );
    assert.equal(
      (await adapter.verify(fold)).some((finding) => finding.code === "drift.owner-overridden"),
      true,
    );
    runner.automations[0].ownerOverride = false;
    runner.automations[0].rrule = "0 10 * * *";

    // Automation ID churn between plan and apply is refused before mutation.
    runner.automations[0].rrule = "0 9 * * *";
    const freshPlan = adapter.plan(fold, await adapter.inspect());
    assert.equal(
      freshPlan.some((action) => action.kind === "update-job" && action.job === "daily-review"),
      true,
    );
    const dailyLive = runner.automations.find((entry) => entry.name === "daily-review");
    assert.ok(dailyLive);
    const originalId = dailyLive.id;
    dailyLive.id = "auto-777";
    const callsBeforeChurn = runner.calls.length;
    await assert.rejects(
      () => adapter.apply(fold, freshPlan),
      (error: unknown) => error instanceof PlanError && /Automation ID churn/.test(error.message),
    );
    assert.equal(
      runner.calls
        .slice(callsBeforeChurn)
        .some((call) => call.args.includes("edit") || call.args.includes("remove") || call.args.includes("create")),
      false,
    );
    dailyLive.id = originalId;
    dailyLive.rrule = "0 10 * * *";

    // Model catalog validation.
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

    // Unsupported precheck args fail clearly instead of shell-splitting.
    fixture.write(
      "bots/examplebot.yaml",
      foldSpec().replace(
        "        command: /usr/local/bin/precheck",
        "        command: /usr/local/bin/precheck\n        args: [\"--quiet\"]",
      ),
    );
    const precheckFold = loadFold(fixture.foldRoot);
    assert.equal(precheckFold.ok, true);
    const precheckPlan = adapter.plan(precheckFold, await adapter.inspect());
    if (precheckPlan.some((action) => action.kind === "create-job" || action.kind === "update-job")) {
      await assert.rejects(
        () => adapter.apply(precheckFold, precheckPlan),
        (error: unknown) => error instanceof PlanError && /precheck args/.test(error.message),
      );
    }

    // Isolation, non-running container, and alias mismatch drift codes.
    fixture.write("bots/examplebot.yaml", foldSpec());
    runner.bots.push({ id: "bot-uuid-2", name: "otherbot", agent: "opencode", chatsHome: true });
    runner.running = false;
    const drift = await adapter.verify(loadFold(fixture.foldRoot));
    const codes = new Set(drift.map((finding) => finding.code));
    assert.equal(codes.has("drift.container-not-running"), true);
  } finally {
    fixture.cleanup();
  }
});

test("derives live watch signals from Orca inspection and merges signals.json overrides", async () => {
  const fixture = setup();
  try {
    const runner = new FakeOrcaRunner(fixture.base);
    runner.automations = [
      automation("auto-1", "daily-review", "# Daily review\n", { enabled: false }),
      automation("auto-3", "nightly-audit", "# Nightly audit\n", { enabled: false }),
    ];
    const adapter = new OrcaAdapter({ root: fixture.stateRoot, runner, actor: "tester" });
    const signals = await adapter.signals();
    assert.equal(signals.adapter, "orca");
    assert.equal(signals.bots.length, 1);
    const bot = signals.bots[0];
    assert.equal(bot.name, "examplebot");
    assert.equal(bot.alive, true);
    assert.equal(bot.model, "provider/example-model");
    assert.equal(bot.agentConfigModel, "provider/example-model");
    assert.equal(bot.container?.name, CONTAINER);
    assert.equal(bot.container?.running, true);
    assert.equal(bot.container?.isolation, "ok");
    assert.equal((bot.container?.mounts ?? []).length, 3);
    assert.deepEqual(bot.owner, { homeChat: true, avatar: true });
    assert.deepEqual(bot.automations, [
      { name: "daily-review", id: "auto-1", enabled: false },
      { name: "nightly-audit", id: "auto-3", enabled: false },
    ]);
    assert.deepEqual(bot.modelCatalog, [
      "provider/example-model",
      "provider/example-model-v2",
      "provider/job-model",
    ]);

    const fold = loadFold(fixture.foldRoot);
    const snapshot = await adapter.inspect();
    const findings = runWatchChecks({
      fold,
      snapshot,
      signals,
      drift: [],
      now: new Date("2026-12-29T12:00:00Z"),
    });
    assert.equal(findings.some((finding) => finding.code === "watch.liveness-unknown"), false);
    assert.equal(findings.some((finding) => finding.code === "watch.container-signal-missing"), false);
    assert.equal(findings.some((finding) => finding.code === "watch.automation-signal-missing"), false);
    assert.equal(
      findings.some((finding) => finding.code === "watch.automation-disabled" && finding.bot === "examplebot"),
      true,
    );

    // Explicit fixture overrides merge over the live-derived values.
    mkdirSync(fixture.stateRoot, { recursive: true });
    writeFileSync(
      path.join(fixture.stateRoot, "signals.json"),
      JSON.stringify({
        bots: [
          {
            name: "examplebot",
            alive: false,
            owner: { homeChat: false, avatar: true },
            modelCatalog: ["provider/example-model"],
          },
        ],
        modelCatalogInfo: {
          models: [{ id: "provider/example-model", efforts: [], defaultEffort: null }],
          source: "fixture",
          fetchedAt: null,
          error: null,
        },
      }),
    );
    const overridden = await adapter.signals();
    const mergedBot = overridden.bots[0];
    assert.equal(mergedBot.alive, false);
    assert.deepEqual(mergedBot.owner, { homeChat: false, avatar: true });
    assert.deepEqual(mergedBot.modelCatalog, ["provider/example-model"]);
    assert.equal(mergedBot.container?.running, true);
    assert.equal(overridden.modelCatalogInfo?.source, "fixture");

    // Stopped container and failing inspection degrade to statuses/warnings.
    runner.running = false;
    const stopped = await adapter.signals();
    assert.equal(stopped.bots[0].alive, false);
    assert.equal(stopped.bots[0].container?.running, false);

    const failingRunner: CommandRunner = {
      run: async () => {
        throw new Error("docker unavailable");
      },
    };
    const failingAdapter = new OrcaAdapter({ root: fixture.stateRoot, runner: failingRunner });
    const failing = await failingAdapter.signals();
    assert.equal(
      failing.errors?.some((entry) => entry.code === "orca-signals-inspect") ?? false,
      true,
    );
  } finally {
    fixture.cleanup();
  }
});

test("inspection reads secrets from custom /run/*-secrets mounts and ignores unrelated mounts", async () => {
  const fixture = setup();
  const extraBase = mkdtempSync(path.join(os.tmpdir(), "charterfold-orca-mounts-"));
  try {
    const runner = new FakeOrcaRunner(fixture.base);
    runner.secretMountTarget = "/run/example-secrets";
    const extraSecrets = path.join(extraBase, "more-secrets");
    const unrelated = path.join(extraBase, "other");
    mkdirSync(extraSecrets, { recursive: true });
    mkdirSync(unrelated, { recursive: true });
    writeFileSync(path.join(extraSecrets, "another-key"), "custom-canary-value");
    writeFileSync(path.join(extraSecrets, "provider-key"), "duplicate-ignored");
    writeFileSync(path.join(extraSecrets, "Invalid Secret"), "ignored");
    writeFileSync(path.join(unrelated, "unrelated-key"), "ignored");
    runner.extraMounts = [
      { source: extraSecrets, destination: "/run/other-secrets" },
      { source: unrelated, destination: "/run/example-other" },
      { source: unrelated, destination: "/run/secrets-extra" },
      { source: unrelated, destination: "/run/nested/example-secrets" },
    ];
    const adapter = new OrcaAdapter({ root: fixture.stateRoot, runner });
    const snapshot = await adapter.inspect();
    const bot = snapshot.bots.find((entry) => entry.name === "examplebot");
    assert.ok(bot);
    assert.deepEqual(bot.secrets, [
      { name: "another-key", sha256: hashSecret(Buffer.from("custom-canary-value")) },
      { name: "provider-key", sha256: hashSecret(Buffer.from(runner.canary)) },
    ]);
    const findings = runWatchChecks({
      fold: loadFold(fixture.foldRoot),
      snapshot,
      signals: await adapter.signals(),
      drift: [],
      now: new Date("2027-01-01T12:00:00.000Z"),
    });
    assert.equal(findings.some((finding) => finding.code === "watch.key-missing"), false);
    assert.equal(JSON.stringify(snapshot).includes("custom-canary-value"), false);
    assert.equal(JSON.stringify(snapshot).includes(runner.canary), false);

    // Default /run/secrets still works alongside custom secret mounts.
    runner.secretMountTarget = "/run/secrets";
    runner.extraMounts = [{ source: extraSecrets, destination: "/run/example-secrets" }];
    const mixed = await new OrcaAdapter({ root: fixture.stateRoot, runner }).inspect();
    assert.deepEqual(mixed.bots[0]?.secrets.map((secret) => secret.name), [
      "another-key",
      "provider-key",
    ]);
  } finally {
    fixture.cleanup();
    rmSync(extraBase, { recursive: true, force: true });
  }
});

test("runtimeRemovalInfo and removeBotRuntime delete a dedicated Orca container", async () => {
  const fixture = setup();
  try {
    const runner = new FakeOrcaRunner(fixture.base);
    const adapter = new OrcaAdapter({ root: fixture.stateRoot, runner, actor: "tester" });
    const info = await adapter.runtimeRemovalInfo("examplebot");
    assert.equal(info.exists, true);
    assert.equal(info.adapter, "orca");
    assert.equal(info.container, CONTAINER);
    assert.equal(info.reason, undefined);
    const missing = await adapter.runtimeRemovalInfo("missingbot");
    assert.equal(missing.exists, false);

    const removed = await adapter.removeBotRuntime("examplebot");
    assert.equal(removed.removed, true);
    assert.equal(removed.container, CONTAINER);
    assert.equal(runner.bots.length, 0);
    assert.equal(
      runner.calls.some(
        (call) =>
          call.args[0] === "rm" && call.args[1] === "-f" && call.args[2] === CONTAINER,
      ),
      true,
    );
    const again = await adapter.removeBotRuntime("examplebot");
    assert.equal(again.removed, false);
  } finally {
    fixture.cleanup();
  }
});

test("shared Orca container removal is refused and docker rm failures are actionable", async () => {
  const fixture = setup();
  const second = setup();
  try {
    const runner = new FakeOrcaRunner(fixture.base);
    runner.bots.push({
      id: "bot-uuid-2",
      name: "otherbot",
      agent: "opencode",
      chatsHome: true,
    });
    const adapter = new OrcaAdapter({ root: fixture.stateRoot, runner });
    const info = await adapter.runtimeRemovalInfo("examplebot");
    assert.equal(info.exists, true);
    assert.deepEqual(info.sharedWith, ["otherbot"]);
    assert.match(String(info.reason), /shared with other bots/);
    await assert.rejects(
      () => adapter.removeBotRuntime("examplebot"),
      (error: unknown) =>
        error instanceof PlanError && /shared with other bots/.test(error.message),
    );
    assert.equal(runner.calls.some((call) => call.args[0] === "rm"), false);

    const failingRunner = new FakeOrcaRunner(second.base);
    failingRunner.removeError = "container is in use";
    const failingAdapter = new OrcaAdapter({ root: second.stateRoot, runner: failingRunner });
    await assert.rejects(
      () => failingAdapter.removeBotRuntime("examplebot"),
      (error: unknown) =>
        error instanceof PlanError &&
        /Cannot remove container "examplebot-orca": container is in use/.test(error.message),
    );
    assert.equal(failingRunner.bots.length, 1);
  } finally {
    fixture.cleanup();
    second.cleanup();
  }
});

test("plan/apply remove-bot deletes a dedicated Orca container", async () => {
  const fixture = setup();
  try {
    const runner = new FakeOrcaRunner(fixture.base);
    const adapter = new OrcaAdapter({ root: fixture.stateRoot, runner });
    rmSync(path.join(fixture.foldRoot, "bots/examplebot.yaml"));
    const emptyFold = loadFold(fixture.foldRoot);
    assert.equal(emptyFold.ok, true);
    const actions = adapter
      .plan(emptyFold, await adapter.inspect())
      .filter((action) => action.kind !== "no-op");
    assert.deepEqual(actions, [{ kind: "remove-bot", bot: "examplebot" }]);
    const result = await adapter.apply(emptyFold, actions);
    assert.equal(result.changedBots.includes("examplebot"), true);
    assert.equal(runner.bots.length, 0);
    assert.equal(
      runner.calls.some(
        (call) =>
          call.args[0] === "rm" && call.args[1] === "-f" && call.args[2] === CONTAINER,
      ),
      true,
    );
  } finally {
    fixture.cleanup();
  }
});
