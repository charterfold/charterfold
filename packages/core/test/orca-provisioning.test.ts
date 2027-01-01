import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { loadFold, OrcaAdapter, PlanError } from "../src/index.ts";
import type { CommandResult, CommandRunner } from "../src/index.ts";

const POLICY = `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/example-model
`;

const CANARY = "orca-provision-canary-never-seen";

function bytesFromSize(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const match = /^(\d+(?:\.\d+)?)\s*(b|k|kb|m|mb|g|gb)?$/i.exec(value.trim());
  if (match === null) return undefined;
  const amount = Number(match[1]);
  const unit = (match[2] ?? "b").toLowerCase();
  const factor =
    unit === "gb" || unit === "g"
      ? 1024 ** 3
      : unit === "mb" || unit === "m"
        ? 1024 ** 2
        : unit === "kb" || unit === "k"
          ? 1024
          : 1;
  return amount * factor;
}

function specFor(dataDir: string, extra = ""): string {
  return `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
  repo: example/examplebot
runtime:
  adapter: orca
  placement: host:worker-1
  botName: examplebot
  image:
    recipe: example-runtime
    override:
      base: example/runtime-base:1.2.3
      tools: [git, github-cli]
  container:
    name: examplebot-orca
    hostname: examplebot-orca
    instanceId: examplebot-orca
    user: node
    restart: unless-stopped
    shmSize: 1gb
    memoryMax: 16g
    memorySwapMax: "0"
    command: /opt/example-runtime/bin/example-runtime
    args: ["serve", "--no-pairing"]
  ports:
    - bind: 192.0.2.10
      publish: 6700
      target: 6700
  volumes:
    - source: ${dataDir}
      target: /home/node/.orca
  env:
    TZ: Etc/UTC
  secrets:
    - provider-key
    - github-token
    - org-deploy-key
    - org-known-hosts
  secretBindings:
    - secret: provider-key
      targetDir: /run/secrets
      fileName: provider_api_key
      consumer: env-at-startup
      envName: PROVIDER_API_KEY
    - secret: github-token
      targetDir: /run/secrets
      fileName: github_token
      consumer: wrapper
      wrapperKind: gh-git
    - secret: org-deploy-key
      targetDir: /run/deploy-secrets
      fileName: id_ed25519
      consumer: ssh-deploy-key
      knownHostsSecret: org-known-hosts
    - secret: org-known-hosts
      targetDir: /run/deploy-secrets
      fileName: known_hosts
      consumer: env-at-startup
      envName: KNOWN_HOSTS_VALUE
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
      runsIn: new
${extra}`;
}

interface FakeContainer {
  name: string;
  service: Record<string, unknown>;
  running: boolean;
}

interface FakeAutomation {
  id: string;
  name: string;
  prompt: string;
  precheck: null;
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
}

class FakeProvisionRunner implements CommandRunner {
  calls: Array<{ args: string[]; stdin?: string }> = [];
  containers: Record<string, FakeContainer> = {};
  bots: Array<{ id: string; name: string; agent: string; chatsHome: boolean }> = [];
  automations: FakeAutomation[] = [];
  files: Record<string, string> = {};
  hostConfigPath?: string;
  dataDir: string;
  canary = CANARY;
  leakValue = CANARY;
  failBuild = false;
  failCompose = false;
  nextId = 10;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  private ok(stdout = ""): CommandResult {
    return { exitCode: 0, stdout, stderr: "" };
  }

  private fail(stderr: string): CommandResult {
    return { exitCode: 1, stdout: "", stderr };
  }

  private parseCompose(file: string): Record<string, unknown> {
    const doc = parse(readFileSync(file, "utf8")) as {
      services: Record<string, Record<string, unknown>>;
    };
    return Object.values(doc.services)[0];
  }

  private containerState(service: Record<string, unknown>): {
    inspect: Record<string, unknown>;
    labels: Record<string, string>;
    name: string;
  } {
    const name = String(service.container_name);
    const labels = (service.labels ?? {}) as Record<string, string>;
    const mounts = ((service.volumes ?? []) as string[]).map((volume) => {
      const readOnly = volume.endsWith(":ro");
      const body = readOnly ? volume.slice(0, -3) : volume;
      const first = body.indexOf(":");
      const last = body.lastIndexOf(":");
      const source = body.slice(0, first);
      const destination = first === last ? body.slice(first + 1) : body.slice(first + 1, last);
      return { Source: source, Destination: destination, RW: !readOnly };
    });
    const portBindings: Record<string, Array<{ HostIp: string; HostPort: string }>> = {};
    for (const port of (service.ports ?? []) as string[]) {
      const [addressAndTarget, protocolRaw] = port.split("/");
      const protocol = protocolRaw ?? "tcp";
      const parts = addressAndTarget.split(":");
      const target = parts[parts.length - 1];
      const hostPort = parts[parts.length - 2];
      const hostIp = parts.length >= 3 ? parts[0] : "";
      const key = `${target}/${protocol}`;
      portBindings[key] ??= [];
      portBindings[key].push({ HostIp: hostIp, HostPort: hostPort });
    }
    const environment = (service.environment ?? {}) as Record<string, string>;
    const inspect = {
      Name: `/${name}`,
      State: { Running: true },
      Config: {
        Image: service.image,
        Hostname: service.hostname,
        User: service.user,
        Labels: labels,
        Env: Object.entries(environment).map(([key, value]) => `${key}=${value}`),
        ...(Array.isArray(service.command) ? { Cmd: service.command } : {}),
      },
      HostConfig: {
        RestartPolicy: { Name: service.restart },
        ShmSize: bytesFromSize(service.shm_size),
        Memory: bytesFromSize(service.mem_limit),
        MemorySwap: bytesFromSize(service.memswap_limit),
        PortBindings: portBindings,
      },
      Mounts: mounts,
    };
    return { inspect, labels, name };
  }

  async run(
    command: string,
    args: string[],
    options?: { stdin?: string | Buffer },
  ): Promise<CommandResult> {
    assert.equal(command, "docker");
    const stdin = options?.stdin === undefined ? undefined : String(options.stdin);
    this.calls.push({ args: [...args], ...(stdin !== undefined ? { stdin } : {}) });

    if (args[0] === "ps") {
      const lines = Object.values(this.containers).map((container) => {
        const labels = (container.service.labels ?? {}) as Record<string, string>;
        const labelText = Object.entries(labels)
          .map(([key, value]) => `${key}=${value}`)
          .join(",");
        return JSON.stringify({ Names: container.name, Labels: labelText });
      });
      return this.ok(lines.length > 0 ? `${lines.join("\n")}\n` : "");
    }
    if (args[0] === "build") {
      if (this.failBuild) {
        return this.fail(
          `build failed reading /Users/example/host/workdir and ${this.leakValue}`,
        );
      }
      return this.ok("");
    }
    if (args[0] === "rm") {
      if (args[1] === "-f") {
        delete this.containers[args[2]];
        return this.ok(`${args[2]}\n`);
      }
      return this.fail("unexpected rm args");
    }
    if (args[0] === "compose") {
      const fileIndex = args.indexOf("-f");
      const composeFile = args[fileIndex + 1];
      const service = this.parseCompose(composeFile);
      const { inspect, labels, name } = this.containerState(service);
      if (args.includes("up")) {
        this.containers[name] = { name, service, running: true };
        if (this.failCompose) {
          return this.fail(
            `compose failed at /Users/example/state/bots/examplebot/compose.yaml and ${this.leakValue}`,
          );
        }
        return this.ok("");
      }
      if (args.includes("down")) {
        delete this.containers[name];
        return this.ok("");
      }
      void inspect;
      void labels;
      return this.ok("");
    }
    if (args[0] === "inspect") {
      const container = this.containers[args[1]];
      if (container === undefined) return this.fail("No such object");
      const { inspect } = this.containerState(container.service);
      return this.ok(JSON.stringify([inspect]));
    }
    if (args[0] === "restart") {
      if (this.containers[args[1]] === undefined) return this.fail("No such container");
      return this.ok(`${args[1]}\n`);
    }
    if (args[0] !== "exec") return this.fail(`unexpected command: ${args.join(" ")}`);
    let i = 1;
    if (args[i] === "-i") i++;
    if (args[i] === "-u") i += 2;
    const containerName = args[i++];
    if (this.containers[containerName] === undefined) return this.fail("unknown container");
    const tool = args[i++];
    if (tool === "tee") {
      const target = args[i];
      this.files[target] = stdin ?? "";
      return this.ok(stdin ?? "");
    }
    if (tool === "cat") {
      const target = args[i];
      if (target === "/home/node/.config/opencode/opencode.json" && this.hostConfigPath !== undefined) {
        if (existsSync(this.hostConfigPath)) return this.ok(readFileSync(this.hostConfigPath, "utf8"));
      }
      if (this.files[target] === undefined) return this.fail("No such file");
      return this.ok(this.files[target]);
    }
    if (tool === "ls") {
      return this.ok(this.bots.map((bot) => bot.name).join("\n") + (this.bots.length > 0 ? "\n" : ""));
    }
    if (tool === "sh") {
      return this.ok(
        ["gh=1", "git=1", "node=v26.0.0", "curl=1", "playwright-cli=0", "pandoc=0", "pdftotext=0", "charterfold-python=0", "skills=0"].join("\n"),
      );
    }
    if (tool === "mkdir" || tool === "chmod" || tool === "rm" || tool === "cp") {
      return this.ok("");
    }
    if (tool !== "orca-ide") return this.fail(`unexpected tool: ${tool}`);
    const rest = args.slice(i);
    const parseFlags = (items: string[]): Record<string, string> => {
      const flags: Record<string, string> = {};
      let index = 0;
      while (index < items.length) {
        const arg = items[index];
        if (!arg.startsWith("--")) {
          index++;
          continue;
        }
        if (arg === "--json" || arg === "--enabled" || arg === "--disabled") {
          flags[arg.slice(2)] = "true";
          index++;
          continue;
        }
        flags[arg.slice(2)] = items[index + 1] ?? "";
        index += 2;
      }
      return flags;
    };
    if (rest[0] === "bot" && rest[1] === "list") {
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
    if (rest[0] === "automations" && rest[1] === "list") {
      return this.ok(JSON.stringify({ ok: true, result: { automations: this.automations } }));
    }
    if (rest[0] === "agent" && rest[1] === "models") {
      return this.ok(
        JSON.stringify({
          ok: true,
          result: {
            fetchedAt: 1766332800000,
            models: [
              {
                id: "provider/example-model",
                label: "provider/example-model",
                isDefault: true,
                efforts: [
                  { value: "low", label: "Low" },
                  { value: "medium", label: "Medium" },
                  { value: "high", label: "High" },
                ],
                declaredDefaultEffort: "high",
              },
            ],
          },
        }),
      );
    }
    if (rest[0] === "automations" && rest[1] === "create") {
      const flags = parseFlags(rest.slice(2));
      const id = `auto-${this.nextId++}`;
      const created: FakeAutomation = {
        id,
        name: flags.name ?? "",
        prompt: flags.prompt ?? "",
        precheck: null,
        agentId: flags.agent ?? "opencode",
        bot: {
          botId: this.bots[0]?.id ?? "bot-uuid-1",
          runsIn: flags["runs-in"] ?? "new",
          agentSetup: {
            agent: flags.agent ?? "opencode",
            launch: {
              model: flags.model ?? "",
              options: { effort: flags.effort },
            },
          },
          resultsTo: "chat",
        },
        timezone: flags.timezone ?? "UTC",
        rrule: flags.trigger ?? "",
        enabled: flags.disabled !== "true",
      };
      this.automations.push(created);
      return this.ok(JSON.stringify({ ok: true, result: { automation: created } }));
    }
    if (rest[0] === "automations" && rest[1] === "edit") {
      const id = rest[2];
      const entry = this.automations.find((item) => item.id === id);
      if (entry === undefined) return this.fail("unknown automation");
      const flags = parseFlags(rest.slice(3));
      if (flags.prompt !== undefined) entry.prompt = flags.prompt;
      if (flags.trigger !== undefined) entry.rrule = flags.trigger;
      if (flags.model !== undefined) entry.bot.agentSetup.launch.model = flags.model;
      if (flags.effort !== undefined) entry.bot.agentSetup.launch.options.effort = flags.effort;
      return this.ok(JSON.stringify({ ok: true, result: { automation: entry } }));
    }
    if (rest[0] === "automations" && rest[1] === "remove") {
      this.automations = this.automations.filter((entry) => entry.id !== rest[2]);
      return this.ok(JSON.stringify({ ok: true, result: { removed: rest[2] } }));
    }
    return this.fail(`unexpected orca command: ${rest.join(" ")}`);
  }
}

function write(root: string, relative: string, content: string): void {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

function setup() {
  const base = mkdtempSync(path.join(os.tmpdir(), "charterfold-orca-provision-"));
  const foldRoot = path.join(base, "fold");
  const stateRoot = path.join(base, "state");
  const secretsDir = path.join(base, "secrets");
  const dataDir = path.join(base, "data", "orca-home");
  write(foldRoot, "model-policy.yaml", POLICY);
  write(foldRoot, "bots/examplebot.yaml", specFor(dataDir));
  write(foldRoot, "prompts/SOUL.md", "# Charter\n");
  write(foldRoot, "prompts/daily-review.md", "# Daily review\n");
  write(secretsDir, "bots/examplebot/provider-key", `${CANARY}-provider`);
  write(secretsDir, "bots/examplebot/github-token", `${CANARY}-github`);
  write(secretsDir, "bots/examplebot/org-deploy-key", `${CANARY}-deploy`);
  write(secretsDir, "bots/examplebot/org-known-hosts", "worker-1 ssh-ed25519 AAAAEXAMPLE");
  return {
    base,
    foldRoot,
    stateRoot,
    secretsDir,
    dataDir,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

function allFiles(root: string, skip: string[] = []): string[] {
  const files: string[] = [];
  if (!existsSync(root)) return files;
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name);
      if (skip.some((prefix) => target === prefix || target.startsWith(`${prefix}${path.sep}`))) {
        continue;
      }
      if (entry.isDirectory()) walk(target);
      else if (entry.isFile()) files.push(target);
    }
  };
  walk(root);
  return files;
}

function containersFor(runner: FakeProvisionRunner): FakeContainer[] {
  return Object.values(runner.containers);
}

test("provisions an Orca bot container, secrets and single-file mounts from runtime spec", async () => {
  const fixture = setup();
  try {
    const runner = new FakeProvisionRunner(fixture.dataDir);
    const adapter = new OrcaAdapter({
      root: fixture.stateRoot,
      secretsDir: fixture.secretsDir,
      runner,
      actor: "tester",
      clock: () => new Date("2026-12-30T12:00:00Z"),
    });
    const fold = loadFold(fixture.foldRoot);
    assert.equal(fold.ok, true, JSON.stringify(fold.findings));

    const snapshot = await adapter.inspect();
    assert.deepEqual(snapshot.bots, []);
    const plan = adapter.plan(fold, snapshot);
    assert.equal(JSON.stringify(plan).includes(CANARY), false);
    assert.deepEqual(
      plan.map((action) => action.kind),
      ["create-bot", "update-container", "owner-action", "owner-action", "owner-action", "owner-action"],
    );
    const containerAction = plan.find((action) => action.kind === "update-container");
    assert.ok(containerAction);
    if (containerAction.kind === "update-container") {
      assert.equal(containerAction.mode, "create");
      assert.equal(containerAction.changes.includes("image"), true);
      assert.equal(containerAction.changes.includes("secretBindings"), true);
      assert.match(containerAction.composeSha256, /^[0-9a-f]{64}$/);
    }
    const ownerKinds: string[] = plan
      .filter((action) => action.kind === "owner-action")
      .map((action) => (action.kind === "owner-action" ? action.action : ""));
    for (const expected of ["create-bot", "pair-environment", "init-home-chat", "set-avatar"]) {
      assert.equal(ownerKinds.includes(expected), true, expected);
    }
    assert.deepEqual(adapter.plan(fold, snapshot), plan);
    assert.equal(existsSync(path.join(fixture.stateRoot, "history.jsonl")), false);

    const result = await adapter.apply(fold, plan);
    assert.equal(result.applied, 2);
    assert.deepEqual(result.changedBots, ["examplebot"]);
    assert.equal(JSON.stringify(result).includes(CANARY), false);
    assert.deepEqual(
      (result.ownerActions ?? []).map((entry) => entry.action).sort(),
      ["create-bot", "init-home-chat", "pair-environment", "set-avatar"],
    );
    assert.equal(JSON.stringify(result.ownerActions).includes("pairing code"), false);

    const botDir = path.join(fixture.stateRoot, "bots", "examplebot");
    const composeText = readFileSync(path.join(botDir, "compose.yaml"), "utf8");
    assert.equal(composeText.includes(CANARY), false);
    const compose = parse(composeText) as {
      services: Record<
        string,
        {
          image: string;
          container_name: string;
          hostname: string;
          user: string;
          restart: string;
          shm_size: string;
          mem_limit: string;
          memswap_limit: string;
          command: string[];
          ports: string[];
          volumes: string[];
          environment: Record<string, string>;
          labels: Record<string, string>;
        }
      >;
    };
    const service = compose.services.examplebot;
    assert.match(service.image, /^charterfold\/examplebot-runtime:[0-9a-f]{12}$/);
    assert.equal(service.container_name, "examplebot-orca");
    assert.equal(service.hostname, "examplebot-orca");
    assert.equal(service.user, "node");
    assert.equal(service.restart, "unless-stopped");
    assert.equal(service.shm_size, "1gb");
    assert.equal(service.mem_limit, "16g");
    assert.equal(service.memswap_limit, "0");
    assert.deepEqual(service.command, [
      "/opt/example-runtime/bin/example-runtime",
      "serve",
      "--no-pairing",
    ]);
    assert.deepEqual(service.ports, ["192.0.2.10:6700:6700/tcp"]);
    assert.equal(service.labels["charterfold.bot"], "examplebot");
    assert.equal(service.labels["charterfold.bots"], "examplebot");
    assert.equal(service.volumes.includes(`${fixture.dataDir}:/home/node/.orca`), true);
    assert.equal(
      service.volumes.includes(
        `${path.join(botDir, "agent-config.json")}:/home/node/.config/opencode/opencode.json:ro`,
      ),
      true,
    );
    assert.equal(
      service.volumes.includes(
        `${path.join(botDir, "secrets", "provider-key")}:/run/secrets/provider_api_key:ro`,
      ),
      true,
    );
    assert.equal(
      service.volumes.includes(
        `${path.join(botDir, "secrets", "org-known-hosts")}:/run/deploy-secrets/known_hosts:ro`,
      ),
      true,
    );
    assert.equal(service.environment.TZ, "Etc/UTC");
    assert.equal(service.environment.INSTANCE_ID, "examplebot-orca");
    assert.equal(service.environment.CHARTERFOLD_GH_TOKEN_FILE, "/run/secrets/github_token");
    assert.equal(service.environment.CHARTERFOLD_GIT_TOKEN_FILE, "/run/secrets/github_token");
    assert.equal(service.environment.CHARTERFOLD_SSH_KEY_FILE, "/run/deploy-secrets/id_ed25519");
    assert.equal(
      service.environment.CHARTERFOLD_SSH_KNOWN_HOSTS_FILE,
      "/run/deploy-secrets/known_hosts",
    );
    assert.equal(
      service.environment.CHARTERFOLD_SECRET_ENV_MANIFEST,
      "/run/charterfold/env-at-startup.list",
    );

    const manifest = readFileSync(path.join(botDir, "env-at-startup.list"), "utf8");
    assert.match(manifest, /PROVIDER_API_KEY=\/run\/secrets\/provider_api_key/);
    assert.match(manifest, /KNOWN_HOSTS_VALUE=\/run\/deploy-secrets\/known_hosts/);
    assert.equal(manifest.includes(CANARY), false);

    const dockerfile = readFileSync(path.join(botDir, "image", "Dockerfile"), "utf8");
    assert.match(dockerfile, /COPY entrypoint\.sh \/usr\/local\/bin\/charterfold-entrypoint/);
    assert.equal(dockerfile.includes(CANARY), false);
    assert.equal(dockerfile.includes("apt-get"), false);
    const baseDockerfile = readFileSync(path.join(botDir, "image", "base.Dockerfile"), "utf8");
    assert.match(baseDockerfile, /ARG TOOL_PROFILES=git,github-cli/);
    assert.match(baseDockerfile, /profiles\/install\.sh "\$\{TOOL_PROFILES\}"/);
    assert.equal(baseDockerfile.includes(CANARY), false);

    const agentConfig = readFileSync(path.join(botDir, "agent-config.json"), "utf8");
    assert.equal(statSync(path.join(botDir, "agent-config.json")).mode & 0o777, 0o600);
    assert.equal(JSON.parse(agentConfig).model, "provider/example-model");
    assert.equal(agentConfig.includes(CANARY), false);

    for (const name of ["provider-key", "github-token", "org-deploy-key", "org-known-hosts"]) {
      const file = path.join(botDir, "secrets", name);
      assert.equal(statSync(file).mode & 0o777, 0o600);
      assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
      if (name === "org-known-hosts") assert.match(readFileSync(file, "utf8"), /ssh-ed25519/);
      else assert.match(readFileSync(file, "utf8"), new RegExp(CANARY));
    }
    assert.equal(existsSync(fixture.dataDir), true);
    assert.equal(lstatSync(fixture.dataDir).isDirectory(), true);

    const buildCalls = runner.calls.filter((call) => call.args[0] === "build");
    assert.equal(buildCalls.length, 2);
    assert.equal(buildCalls[0].args.includes("BASE_IMAGE=example/runtime-base:1.2.3"), true);
    assert.equal(buildCalls[0].args.includes("TOOL_PROFILES=git,github-cli"), true);
    assert.equal(buildCalls[1].args.includes("BASE_IMAGE=charterfold/examplebot-base:") || buildCalls[1].args.some((arg) => arg.startsWith("BASE_IMAGE=charterfold/examplebot-base:")), true);
    assert.equal(JSON.stringify(runner.calls).includes(CANARY), false);
    assert.equal(containersFor(runner).length, 1);
    assert.equal(containersFor(runner)[0].service.container_name, "examplebot-orca");

    const history = adapter.listHistory();
    assert.equal(history.length, 1);
    assert.equal(JSON.stringify(history).includes(CANARY), false);
    assert.equal(
      allFiles(fixture.stateRoot, [path.join(botDir, "secrets")]).some((file) => {
        try {
          return readFileSync(file, "utf8").includes(CANARY);
        } catch {
          return false;
        }
      }),
      false,
    );

    // A second plan after apply reports only the remaining owner actions and
    // re-apply is idempotent (no container mutation or duplicate history).
    const snapshotAfter = await adapter.inspect();
    const afterBot = snapshotAfter.bots.find((bot) => bot.name === "examplebot");
    assert.equal(afterBot?.botExists, false);
    const secondPlan = adapter.plan(fold, snapshotAfter);
    assert.equal(secondPlan.some((action) => action.kind === "update-container"), false);
    assert.equal(secondPlan.some((action) => action.kind === "create-bot"), false);
    assert.equal(secondPlan.every((action) => action.kind === "owner-action"), true);
    const callsBefore = runner.calls.length;
    const secondApply = await adapter.apply(fold, secondPlan);
    assert.equal(secondApply.applied, 0);
    assert.equal(
      runner.calls
        .slice(callsBefore)
        .some((call) => call.args[0] === "build" || call.args[0] === "compose"),
      false,
    );
    assert.equal(adapter.listHistory().length, 1);
  } finally {
    fixture.cleanup();
  }
});

test("does not clobber existing agent config content or bot-owned MEMORY.md", async () => {
  const fixture = setup();
  try {
    const customConfig = `${JSON.stringify({ model: "provider/custom", permission: { edit: "allow" } }, null, 2)}\n`;
    const configSource = path.join(fixture.base, "custom-opencode.json");
    writeFileSync(configSource, customConfig);
    const memoryFile = path.join(fixture.base, "bot-data", "MEMORY.md");
    mkdirSync(path.dirname(memoryFile), { recursive: true });
    writeFileSync(memoryFile, "# Bot memory\n");
    write(
      fixture.foldRoot,
      "bots/examplebot.yaml",
      specFor(fixture.dataDir).replace(
        `  volumes:
    - source: ${fixture.dataDir}
      target: /home/node/.orca
`,
        `  volumes:
    - source: ${fixture.dataDir}
      target: /home/node/.orca
    - source: ${configSource}
      target: /home/node/.config/opencode/opencode.json
    - source: ${memoryFile}
      target: /home/node/MEMORY.md
`,
      ),
    );
    const runner = new FakeProvisionRunner(fixture.dataDir);
    const adapter = new OrcaAdapter({
      root: fixture.stateRoot,
      secretsDir: fixture.secretsDir,
      runner,
    });
    const fold = loadFold(fixture.foldRoot);
    assert.equal(fold.ok, true, JSON.stringify(fold.findings));
    const plan = adapter.plan(fold, await adapter.inspect());
    await adapter.apply(fold, plan);
    assert.equal(readFileSync(configSource, "utf8"), customConfig);
    assert.equal(readFileSync(memoryFile, "utf8"), "# Bot memory\n");
    const composeText = readFileSync(
      path.join(fixture.stateRoot, "bots", "examplebot", "compose.yaml"),
      "utf8",
    );
    assert.equal(
      composeText.includes(`${configSource}:/home/node/.config/opencode/opencode.json:ro`),
      true,
    );
    assert.equal(composeText.includes(`${memoryFile}:/home/node/MEMORY.md`), true);
  } finally {
    fixture.cleanup();
  }
});

test("reports runtime drift, updates safely with backups, refuses stale plans and unsupported renames", async () => {
  const fixture = setup();
  try {
    const runner = new FakeProvisionRunner(fixture.dataDir);
    const adapter = new OrcaAdapter({
      root: fixture.stateRoot,
      secretsDir: fixture.secretsDir,
      runner,
      actor: "tester",
      clock: () => new Date("2026-12-30T12:00:00Z"),
    });
    const fold = loadFold(fixture.foldRoot);
    assert.equal(fold.ok, true);
    await adapter.apply(fold, adapter.plan(fold, await adapter.inspect()));

    // Port drift updates the compose file and container, backing up the old compose.
    write(
      fixture.foldRoot,
      "bots/examplebot.yaml",
      specFor(fixture.dataDir).replace(
        "  ports:\n    - bind: 192.0.2.10\n      publish: 6700\n      target: 6700\n",
        "  ports:\n    - bind: 192.0.2.10\n      publish: 6700\n      target: 6700\n    - publish: 8080\n      target: 8080\n",
      ),
    );
    const portFold = loadFold(fixture.foldRoot);
    assert.equal(portFold.ok, true);
    const drift = await adapter.verify(portFold);
    assert.equal(drift.some((finding) => finding.code === "drift.container-config"), true);
    const portPlan = adapter.plan(portFold, await adapter.inspect());
    const update = portPlan.find((action) => action.kind === "update-container");
    assert.ok(update);
    if (update.kind === "update-container") {
      assert.equal(update.mode, "update");
      assert.deepEqual(update.changes, ["ports"]);
    }
    const result = await adapter.apply(portFold, portPlan);
    assert.equal(result.applied, 1);
    assert.equal(result.backups.length, 1);
    const backupCompose = readFileSync(
      path.join(fixture.stateRoot, result.backups[0], "compose.yaml"),
      "utf8",
    );
    assert.match(backupCompose, /192\.0\.2\.10:6700:6700\/tcp/);
    assert.equal(backupCompose.includes(CANARY), false);
    const updatedCompose = readFileSync(
      path.join(fixture.stateRoot, "bots", "examplebot", "compose.yaml"),
      "utf8",
    );
    assert.match(updatedCompose, /8080:8080\/tcp/);
    assert.equal(
      (await adapter.verify(portFold)).some((finding) => finding.code === "drift.container-config"),
      false,
    );
    assert.equal(
      adapter.plan(portFold, await adapter.inspect()).some((action) => action.kind === "update-container"),
      false,
    );
    assert.equal(JSON.stringify(adapter.listHistory()).includes(CANARY), false);

    // Stale plan is refused before any mutation.
    write(
      fixture.foldRoot,
      "bots/examplebot.yaml",
      specFor(fixture.dataDir).replace(
        "  ports:\n    - bind: 192.0.2.10\n      publish: 6700\n      target: 6700\n",
        "  ports:\n    - bind: 192.0.2.10\n      publish: 6700\n      target: 6700\n    - publish: 8080\n      target: 8080\n    - publish: 9090\n      target: 9090\n",
      ),
    );
    const staleFold = loadFold(fixture.foldRoot);
    const stalePlan = adapter.plan(staleFold, await adapter.inspect());
    // Change the fold again after the plan was made.
    write(
      fixture.foldRoot,
      "bots/examplebot.yaml",
      specFor(fixture.dataDir).replace("    memoryMax: 16g\n", "    memoryMax: 8g\n"),
    );
    const newerFold = loadFold(fixture.foldRoot);
    const callsBeforeStale = runner.calls.length;
    const historyBeforeStale = adapter.listHistory().length;
    await assert.rejects(
      () => adapter.apply(newerFold, stalePlan),
      (error: unknown) => error instanceof PlanError && /Stale plan/.test(error.message),
    );
    assert.equal(
      runner.calls
        .slice(callsBeforeStale)
        .some((call) => call.args[0] === "build" || call.args[0] === "compose"),
      false,
    );
    assert.equal(adapter.listHistory().length, historyBeforeStale);

    // Unsupported container rename fails actionably before mutation/backup.
    write(
      fixture.foldRoot,
      "bots/examplebot.yaml",
      specFor(fixture.dataDir).replace(
        "    name: examplebot-orca\n    hostname: examplebot-orca\n    instanceId: examplebot-orca\n",
        "    name: renamed-orca\n    hostname: renamed-orca\n    instanceId: renamed-orca\n",
      ),
    );
    const renameFold = loadFold(fixture.foldRoot);
    const renamePlan = adapter.plan(renameFold, await adapter.inspect());
    const callsBeforeRename = runner.calls.length;
    await assert.rejects(
      () => adapter.apply(renameFold, renamePlan),
      (error: unknown) =>
        error instanceof PlanError &&
        /Changing the container name/.test(error.message) &&
        /unsupported/.test(error.message),
    );
    assert.equal(
      runner.calls
        .slice(callsBeforeRename)
        .some((call) => call.args[0] === "build" || call.args[0] === "compose"),
      false,
    );
  } finally {
    fixture.cleanup();
  }
});

test("rolls back host artifacts and cleans up half-created containers on provisioning failure", async () => {
  const fixture = setup();
  try {
    const runner = new FakeProvisionRunner(fixture.dataDir);
    runner.failBuild = true;
    runner.leakValue = readFileSync(
      path.join(fixture.secretsDir, "bots", "examplebot", "provider-key"),
      "utf8",
    ).trim();
    const adapter = new OrcaAdapter({
      root: fixture.stateRoot,
      secretsDir: fixture.secretsDir,
      runner,
      actor: "tester",
    });
    const fold = loadFold(fixture.foldRoot);
    const plan = adapter.plan(fold, await adapter.inspect());
    await assert.rejects(
      () => adapter.apply(fold, plan),
      (error: unknown) =>
        error instanceof PlanError &&
        /Orca provisioning failed at base image build/.test(error.message) &&
        /image\/base\.Dockerfile/.test(error.message) &&
        error.message.includes(CANARY) === false &&
        error.message.includes(fixture.stateRoot) === false,
    );
    assert.equal(existsSync(path.join(fixture.stateRoot, "bots", "examplebot")), false);
    assert.equal(existsSync(fixture.dataDir), false);
    assert.equal(containersFor(runner).length, 0);
    assert.equal(existsSync(path.join(fixture.stateRoot, "history.jsonl")), false);

    // Retry succeeds with the same plan once the build failure clears.
    runner.failBuild = false;
    const retryPlan = adapter.plan(fold, await adapter.inspect());
    assert.deepEqual(retryPlan, plan);
    const retry = await adapter.apply(fold, retryPlan);
    assert.equal(retry.applied, 2);
    assert.equal(containersFor(runner).length, 1);

    // Compose failure leaves no half-created container and scrubs paths/secrets.
    const second = setup();
    try {
      const failing = new FakeProvisionRunner(second.dataDir);
      failing.failCompose = true;
      failing.leakValue = readFileSync(
        path.join(second.secretsDir, "bots", "examplebot", "provider-key"),
        "utf8",
      ).trim();
      const failingAdapter = new OrcaAdapter({
        root: second.stateRoot,
        secretsDir: second.secretsDir,
        runner: failing,
      });
      const secondFold = loadFold(second.foldRoot);
      const secondPlan = failingAdapter.plan(secondFold, await failingAdapter.inspect());
      await assert.rejects(
        () => failingAdapter.apply(secondFold, secondPlan),
        (error: unknown) =>
          error instanceof PlanError &&
          /Orca provisioning failed at container start/.test(error.message) &&
          /compose\.yaml/.test(error.message) &&
          error.message.includes(CANARY) === false &&
          error.message.includes(second.stateRoot) === false &&
          /\/(Users|home|private|var|srv)\//.test(error.message) === false,
      );
      assert.equal(containersFor(failing).length, 0);
      assert.equal(failing.calls.some((call) => call.args[0] === "rm" && call.args[1] === "-f"), true);
      assert.equal(existsSync(path.join(second.stateRoot, "bots", "examplebot")), false);
      assert.equal(existsSync(path.join(second.stateRoot, "history.jsonl")), false);

      failing.failCompose = false;
      const repaired = failingAdapter.plan(secondFold, await failingAdapter.inspect());
      const result = await failingAdapter.apply(secondFold, repaired);
      assert.equal(result.applied, 2);
      assert.equal(containersFor(failing).length, 1);
    } finally {
      second.cleanup();
    }
  } finally {
    fixture.cleanup();
  }
});

test("after the owner creates the bot card, existing apply reconciles SOUL and jobs", async () => {
  const fixture = setup();
  try {
    const runner = new FakeProvisionRunner(fixture.dataDir);
    const adapter = new OrcaAdapter({
      root: fixture.stateRoot,
      secretsDir: fixture.secretsDir,
      runner,
      actor: "tester",
    });
    const fold = loadFold(fixture.foldRoot);
    await adapter.apply(fold, adapter.plan(fold, await adapter.inspect()));

    // Owner accepts/creates the bot in the Orca UI (paired container).
    runner.bots = [{ id: "bot-uuid-1", name: "examplebot", agent: "opencode", chatsHome: true }];
    runner.files["/home/node/.orca/bots/examplebot/bot.json"] = JSON.stringify({
      name: "examplebot",
      avatar: "examplebot.png",
    });
    const ownerSnapshot = await adapter.inspect();
    const ownerBot = ownerSnapshot.bots.find((bot) => bot.name === "examplebot");
    assert.ok(ownerBot);
    assert.equal(ownerBot.botExists, undefined);
    assert.deepEqual(ownerBot.owner, { avatar: true, homeChat: true });

    const plan = adapter.plan(fold, ownerSnapshot);
    const kinds = plan.map((action) => action.kind);
    assert.equal(kinds.includes("write-charter"), true);
    assert.equal(kinds.includes("create-job"), true);
    assert.equal(kinds.includes("update-container"), false);
    assert.equal(kinds.includes("owner-action"), false);

    const result = await adapter.apply(fold, plan);
    assert.equal(result.changedBots.includes("examplebot"), true);
    assert.equal(
      runner.files["/home/node/.orca/bots/examplebot/SOUL.md"],
      "# Charter\n",
    );
    assert.equal(
      runner.automations.some((automation) => automation.name === "daily-review"),
      true,
    );
    assert.equal(JSON.stringify(result).includes(CANARY), false);
    assert.equal(JSON.stringify(adapter.listHistory()).includes(CANARY), false);

    const finalPlan = adapter.plan(fold, await adapter.inspect());
    assert.deepEqual(finalPlan, [{ kind: "no-op", bot: "examplebot" }]);
  } finally {
    fixture.cleanup();
  }
});

test("rejects unsafe host bind paths and secretless provisioning actionably", async () => {
  const fixture = setup();
  try {
    write(
      fixture.foldRoot,
      "bots/examplebot.yaml",
      specFor(fixture.dataDir).replace(fixture.dataDir, "/etc"),
    );
    const runner = new FakeProvisionRunner(fixture.dataDir);
    const adapter = new OrcaAdapter({
      root: fixture.stateRoot,
      secretsDir: fixture.secretsDir,
      runner,
    });
    const fold = loadFold(fixture.foldRoot);
    assert.equal(fold.ok, true, JSON.stringify(fold.findings));
    assert.throws(
      () => adapter.plan(fold, { adapter: "orca", bots: [] }),
      (error: unknown) =>
        error instanceof PlanError && /protected host directory/.test(error.message),
    );

    write(fixture.foldRoot, "bots/examplebot.yaml", specFor(fixture.dataDir));
    const safeFold = loadFold(fixture.foldRoot);
    assert.equal(safeFold.ok, true);
    const noSecretsAdapter = new OrcaAdapter({
      root: fixture.stateRoot,
      runner: new FakeProvisionRunner(fixture.dataDir),
    });
    const noSecretsPlan = noSecretsAdapter.plan(safeFold, { adapter: "orca", bots: [] });
    await assert.rejects(
      () => noSecretsAdapter.apply(safeFold, noSecretsPlan),
      (error: unknown) =>
        error instanceof PlanError && /requires --secrets-dir/.test(error.message),
    );
  } finally {
    fixture.cleanup();
  }
});
