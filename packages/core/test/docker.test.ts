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
import { parse } from "yaml";
import {
  DockerAdapter,
  hashPrompt,
  loadFold,
  PlanError,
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
      SCRAPER_TOKEN:
        secret: provider-key
      LOG_LEVEL:
        value: info
`;

function dockerSpec(extraRuntime = "", extra = ""): string {
  return `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
  repo: example/examplebot
runtime:
  adapter: docker
  placement: host:worker-1
  image:
    recipe: example-runtime
    override:
      base: example/runtime-base:1.2.3
      tools: [document-tools, python-tools]
  container:
    name: examplebot-runtime
    hostname: examplebot-runtime
    instanceId: examplebot-runtime
    user: node
    restart: unless-stopped
    shmSize: 1gb
    memoryMax: 16g
    memorySwapMax: "0"
    command: /usr/local/bin/runtime-serve
    args: ["--supervise", "--no-pairing", "--port", "6700"]
  ports:
    - bind: 192.0.2.10
      publish: 6700
      target: 6700
  volumes:
    - source: /srv/examplebot/data/orca-home
      target: /home/node/.orca
${extraRuntime}  env:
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

function write(root: string, relative: string, content: string): void {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

class FakeRunner implements CommandRunner {
  calls: Array<{ command: string; args: string[] }> = [];
  failOn?: string;
  async run(command: string, args: string[]): Promise<CommandResult> {
    this.calls.push({ command, args: [...args] });
    if (this.failOn !== undefined && command === this.failOn) {
      return { exitCode: 1, stdout: "", stderr: "remote denied" };
    }
    return { exitCode: 0, stdout: "", stderr: "" };
  }
}

function setup() {
  const base = mkdtempSync(path.join(os.tmpdir(), "charterfold-docker-"));
  const foldRoot = path.join(base, "fold");
  const stateRoot = path.join(base, "state");
  const secretsDir = path.join(base, "secrets");
  write(foldRoot, "model-policy.yaml", POLICY);
  write(foldRoot, "mcp.yaml", MCP);
  write(foldRoot, "bots/examplebot.yaml", dockerSpec());
  write(foldRoot, "prompts/SOUL.md", "# Charter\n");
  write(foldRoot, "prompts/daily-review.md", "# Job\n");
  const canary = "docker-secret-canary-xyz";
  write(secretsDir, "bots/examplebot/provider-key", `${canary}-provider`);
  write(secretsDir, "bots/examplebot/github-token", `${canary}-github`);
  write(secretsDir, "bots/examplebot/org-deploy-key", `${canary}-deploy`);
  write(secretsDir, "bots/examplebot/org-known-hosts", "worker-1 ssh-ed25519 AAAAEXAMPLE");
  return {
    base,
    foldRoot,
    stateRoot,
    secretsDir,
    canary,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

test("generates per-bot runtime dirs/Compose over SSH with secret-safe files and idempotent plan/apply", async () => {
  const fixture = setup();
  try {
    const runner = new FakeRunner();
    let now = new Date("2026-12-18T21:00:00Z");
    const adapter = new DockerAdapter({
      id: "docker",
      root: fixture.stateRoot,
      secretsDir: fixture.secretsDir,
      runner,
      clock: () => now,
      actor: "tester",
    });
    const fold = loadFold(fixture.foldRoot);
    assert.equal(fold.ok, true);
    assert.deepEqual(await adapter.inspect(), { adapter: "docker", bots: [] });

    const plan = adapter.plan(fold, await adapter.inspect());
    assert.equal(plan[0].kind, "create-bot");
    assert.equal(plan[1].kind, "update-container");
    if (plan[1].kind === "update-container") {
      assert.equal(plan[1].mode, "create");
      assert.equal(plan[1].changes.length, 7);
    }
    assert.equal(JSON.stringify(plan).includes(fixture.canary), false);
    assert.deepEqual(adapter.plan(fold, await adapter.inspect()), plan);

    const result = await adapter.apply(fold, plan);
    assert.deepEqual(result.changedBots, ["examplebot"]);
    assert.deepEqual(result.backups, []);
    assert.equal(JSON.stringify(result).includes(fixture.canary), false);

    const botDir = path.join(fixture.stateRoot, "bots", "examplebot");
    const stateFile = path.join(botDir, "state.json");
    assert.equal(statSync(stateFile).mode & 0o777, 0o600);
    const composeText = readFileSync(path.join(botDir, "compose.yaml"), "utf8");
    assert.equal(composeText.includes(fixture.canary), false);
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
        }
      >;
    };
    const service = compose.services.examplebot;
    assert.equal(service.image, "example/runtime-base:1.2.3");
    assert.equal(service.container_name, "examplebot-runtime");
    assert.equal(service.hostname, "examplebot-runtime");
    assert.equal(service.user, "node");
    assert.equal(service.restart, "unless-stopped");
    assert.equal(service.shm_size, "1gb");
    assert.equal(service.mem_limit, "16g");
    assert.equal(service.memswap_limit, "0");
    assert.deepEqual(service.command, [
      "/usr/local/bin/runtime-serve",
      "--supervise",
      "--no-pairing",
      "--port",
      "6700",
    ]);
    assert.deepEqual(service.ports, ["192.0.2.10:6700:6700/tcp"]);
    assert.equal(
      service.volumes.includes("/srv/examplebot/data/orca-home:/home/node/.orca"),
      true,
    );
    assert.equal(
      service.volumes.includes(
        "./agent-config.json:/home/node/.config/opencode/opencode.json:ro",
      ),
      true,
    );
    assert.equal(
      service.volumes.includes("./secrets/provider-key:/run/secrets/provider_api_key:ro"),
      true,
    );
    assert.equal(
      service.volumes.includes("./secrets/github-token:/run/secrets/github_token:ro"),
      true,
    );
    assert.equal(
      service.volumes.includes("./secrets/org-deploy-key:/run/deploy-secrets/id_ed25519:ro"),
      true,
    );
    assert.equal(
      service.volumes.includes("./secrets/org-known-hosts:/run/deploy-secrets/known_hosts:ro"),
      true,
    );
    assert.equal(service.environment.TZ, "Etc/UTC");
    assert.equal(service.environment.INSTANCE_ID, "examplebot-runtime");
    assert.equal(service.environment.CHARTERFOLD_GH_TOKEN_FILE, "/run/secrets/github_token");
    assert.equal(service.environment.CHARTERFOLD_GIT_TOKEN_FILE, "/run/secrets/github_token");
    assert.equal(
      service.environment.CHARTERFOLD_SSH_KEY_FILE,
      "/run/deploy-secrets/id_ed25519",
    );
    assert.equal(
      service.environment.CHARTERFOLD_SSH_KNOWN_HOSTS_FILE,
      "/run/deploy-secrets/known_hosts",
    );
    assert.equal(
      service.environment.CHARTERFOLD_SECRET_ENV_MANIFEST,
      "/run/charterfold/env-at-startup.list",
    );
    assert.equal(JSON.stringify(service).includes(fixture.canary), false);

    const manifest = readFileSync(path.join(botDir, "env-at-startup.list"), "utf8");
    assert.match(manifest, /PROVIDER_API_KEY=\/run\/secrets\/provider_api_key/);
    assert.match(manifest, /KNOWN_HOSTS_VALUE=\/run\/deploy-secrets\/known_hosts/);
    assert.equal(manifest.includes(fixture.canary), false);

    const agentConfigText = readFileSync(path.join(botDir, "agent-config.json"), "utf8");
    assert.equal(agentConfigText.includes(fixture.canary), false);
    assert.equal(agentConfigText.includes("{secret:provider-key}"), true);
    assert.equal(agentConfigText.includes("/opt/tools/scrapling-mcp"), true);
    const agentDoc = JSON.parse(agentConfigText) as {
      model: string;
      mcp: Record<string, { command: string[] }>;
    };
    assert.equal(agentDoc.model, "provider/example-model");
    assert.deepEqual(agentDoc.mcp.scraper.command, ["/opt/tools/scrapling-mcp", "--stdio"]);
    assert.equal(statSync(path.join(botDir, "agent-config.json")).mode & 0o777, 0o600);

    for (const [name, expected] of [
      ["provider-key", `${fixture.canary}-provider`],
      ["github-token", `${fixture.canary}-github`],
      ["org-deploy-key", `${fixture.canary}-deploy`],
    ] as const) {
      const secretFile = path.join(botDir, "secrets", name);
      assert.equal(readFileSync(secretFile, "utf8"), expected);
      assert.equal(statSync(secretFile).mode & 0o777, 0o600);
      assert.equal(statSync(path.dirname(secretFile)).mode & 0o777, 0o700);
    }
    assert.equal(
      readFileSync(path.join(botDir, "files", "prompts", "SOUL.md"), "utf8"),
      "# Charter\n",
    );
    assert.equal(
      statSync(path.join(botDir, "files", "prompts", "SOUL.md")).mode & 0o777,
      0o600,
    );

    assert.deepEqual(
      runner.calls.map((call) => call.command),
      ["rsync", "ssh"],
    );
    const rsyncArgs = runner.calls[0].args;
    assert.equal(rsyncArgs.includes("--inplace"), true);
    assert.equal(rsyncArgs.includes(`${botDir}/`), true);
    assert.equal(rsyncArgs.includes("worker-1:/var/lib/charterfold/bots/examplebot/"), true);
    assert.deepEqual(runner.calls[1].args, [
      "worker-1",
      "docker",
      "compose",
      "-f",
      "/var/lib/charterfold/bots/examplebot/compose.yaml",
      "up",
      "-d",
      "--remove-orphans",
    ]);
    assert.equal(JSON.stringify(runner.calls).includes(fixture.canary), false);

    const snapshot = await adapter.inspect();
    assert.equal(snapshot.adapter, "docker");
    assert.equal(snapshot.bots.length, 1);
    assert.equal(snapshot.bots[0].runtimeSpecSha256, hashPrompt(composeText));
    assert.equal(snapshot.bots[0].agentConfig?.sha256, hashPrompt(agentConfigText));
    assert.equal(JSON.stringify(snapshot).includes(fixture.canary), false);
    assert.deepEqual(await adapter.verify(fold), []);
    assert.deepEqual(adapter.plan(fold, snapshot), [{ kind: "no-op", bot: "examplebot" }]);
    assert.deepEqual(await adapter.apply(fold, [{ kind: "no-op", bot: "examplebot" }]), {
      applied: 0,
      backups: [],
      changedBots: [],
    });

    // Model drift updates agent config in place and backs up old config.
    now = new Date("2026-12-18T21:05:00Z");
    const oldInode = statSync(path.join(botDir, "agent-config.json")).ino;
    write(
      fixture.foldRoot,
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
    assert.deepEqual(
      modelPlan.filter((action) => action.kind !== "no-op").map((action) => action.kind),
      ["update-agent-config"],
    );
    const modelDrift = await adapter.verify(modelFold);
    assert.equal(modelDrift.some((finding) => finding.code === "drift.agent-config"), true);
    const modelResult = await adapter.apply(modelFold, modelPlan);
    assert.equal(modelResult.applied, 1);
    assert.equal(statSync(path.join(botDir, "agent-config.json")).ino, oldInode);
    assert.equal(
      (JSON.parse(readFileSync(path.join(botDir, "agent-config.json"), "utf8")) as {
        model: string;
      }).model,
      "provider/example-model-v2",
    );
    const agentBackup = path.join(
      fixture.stateRoot,
      modelResult.backups[0],
      "agent-config.json",
    );
    assert.equal(readFileSync(agentBackup, "utf8").includes("provider/example-model\""), true);
    assert.equal(readFileSync(agentBackup, "utf8").includes(fixture.canary), false);
    assert.deepEqual(await adapter.verify(modelFold), []);

    // Container/runtime spec drift updates compose and backs up the old compose file.
    now = new Date("2026-12-18T21:10:00Z");
    write(
      fixture.foldRoot,
      "bots/examplebot.yaml",
      dockerSpec().replace(
        "  ports:\n    - bind: 192.0.2.10\n      publish: 6700\n      target: 6700\n",
        "  ports:\n    - bind: 192.0.2.10\n      publish: 6700\n      target: 6700\n      protocol: tcp\n    - publish: 8080\n      target: 8080\n",
      ),
    );
    const containerFold = loadFold(fixture.foldRoot);
    assert.equal(containerFold.ok, true);
    const containerPlan = adapter.plan(containerFold, await adapter.inspect());
    const containerAction = containerPlan.find((action) => action.kind === "update-container");
    assert.ok(containerAction);
    if (containerAction.kind === "update-container") {
      assert.equal(containerAction.mode, "update");
      assert.deepEqual(containerAction.changes, ["ports"]);
    }
    assert.equal(
      (await adapter.verify(containerFold)).some(
        (finding) => finding.code === "drift.container-config",
      ),
      true,
    );
    const containerResult = await adapter.apply(containerFold, containerPlan);
    assert.equal(containerResult.applied, 1);
    const containerCompose = readFileSync(path.join(botDir, "compose.yaml"), "utf8");
    assert.match(containerCompose, /8080:8080\/tcp/);
    const composeBackup = path.join(
      fixture.stateRoot,
      containerResult.backups[0],
      "compose.yaml",
    );
    assert.match(readFileSync(composeBackup, "utf8"), /192\.0\.2\.10:6700:6700\/tcp/);
    assert.equal(readFileSync(composeBackup, "utf8").includes(fixture.canary), false);
    assert.deepEqual(await adapter.verify(containerFold), []);

    // Tampered compose is detected as compose drift and repaired.
    writeFileSync(path.join(botDir, "compose.yaml"), "services: {}\n");
    const tamperedDrift = await adapter.verify(containerFold);
    assert.equal(
      tamperedDrift.some((finding) => finding.code === "drift.container-config"),
      true,
    );
    const repairPlan = adapter.plan(containerFold, await adapter.inspect());
    assert.equal(repairPlan[0].kind, "update-container");
    if (repairPlan[0].kind === "update-container") {
      assert.deepEqual(repairPlan[0].changes, ["compose"]);
    }
    await adapter.apply(containerFold, repairPlan);
    assert.deepEqual(await adapter.verify(containerFold), []);

    // Remote command failures surface safely without secret values.
    const failingRunner = new FakeRunner();
    failingRunner.failOn = "ssh";
    const failingAdapter = new DockerAdapter({
      root: fixture.stateRoot,
      secretsDir: fixture.secretsDir,
      runner: failingRunner,
    });
    writeFileSync(path.join(botDir, "compose.yaml"), "services: {}\n");
    const failPlan = failingAdapter.plan(containerFold, await failingAdapter.inspect());
    await assert.rejects(
      () => failingAdapter.apply(containerFold, failPlan),
      (error: unknown) =>
        error instanceof PlanError &&
        /Remote command failed/.test(error.message) &&
        !error.message.includes(fixture.canary),
    );

    // Signals fixture is sanitized to known fields only.
    writeFileSync(
      path.join(fixture.stateRoot, "signals.json"),
      JSON.stringify({
        bots: [
          {
            name: "examplebot",
            alive: true,
            model: "provider/example-model-v2",
            keys: [{ name: "provider-key", present: true, value: fixture.canary }],
            runs: [
              {
                id: "run-1",
                job: "daily-review",
                startedAt: "2026-12-18T20:00:00Z",
                finishedAt: "2026-12-18T20:01:00Z",
                status: "success",
              },
            ],
            secret: fixture.canary,
          },
        ],
      }),
    );
    const signals = await adapter.signals();
    assert.equal(signals.adapter, "docker");
    assert.equal(signals.bots.length, 1);
    assert.equal(signals.bots[0].name, "examplebot");
    assert.equal(signals.bots[0].alive, true);
    assert.equal(JSON.stringify(signals).includes(fixture.canary), false);

    // Removing the bot tears down compose and only managed remote files.
    runner.calls = [];
    const emptyRoot = mkdtempSync(path.join(os.tmpdir(), "charterfold-docker-empty-"));
    try {
      mkdirSync(path.join(emptyRoot, "bots"), { recursive: true });
      const emptyFold = loadFold(emptyRoot);
      assert.equal(emptyFold.ok, true);
      const removePlan = adapter.plan(emptyFold, await adapter.inspect());
      assert.deepEqual(removePlan, [{ kind: "remove-bot", bot: "examplebot" }]);
      await adapter.apply(emptyFold, removePlan);
      assert.equal(existsSync(botDir), false);
      assert.equal(runner.calls[0].command, "ssh");
      assert.equal(runner.calls[0].args.includes("down"), true);
      assert.equal(runner.calls[1].command, "ssh");
      assert.equal(runner.calls[1].args.includes("rm"), true);
      assert.equal(JSON.stringify(runner.calls).includes(fixture.canary), false);
    } finally {
      rmSync(emptyRoot, { recursive: true, force: true });
    }
  } finally {
    fixture.cleanup();
  }
});

test("restarts a deployed container and records secret-free restart history", async () => {
  const fixture = setup();
  try {
    const runner = new FakeRunner();
    const now = new Date("2026-12-30T20:00:00Z");
    const adapter = new DockerAdapter({
      id: "docker",
      root: fixture.stateRoot,
      secretsDir: fixture.secretsDir,
      runner,
      clock: () => now,
      actor: "tester",
    });
    const undeployed = await adapter.restartInfo("examplebot");
    assert.equal(undeployed.supported, false);
    assert.match(undeployed.reason ?? "", /not deployed/);

    const fold = loadFold(fixture.foldRoot);
    assert.equal(fold.ok, true);
    await adapter.apply(fold, adapter.plan(fold, await adapter.inspect()));
    runner.calls = [];

    const info = await adapter.restartInfo("examplebot");
    assert.deepEqual(info, {
      bot: "examplebot",
      adapter: "docker",
      supported: true,
      container: "examplebot-runtime",
      running: true,
    });
    const result = await adapter.restartBot("examplebot");
    assert.deepEqual(result, {
      bot: "examplebot",
      adapter: "docker",
      container: "examplebot-runtime",
      restartedAt: "2026-12-30T20:00:00.000Z",
    });
    assert.deepEqual(runner.calls.map((call) => call.command), ["ssh"]);
    assert.deepEqual(runner.calls[0].args, [
      "worker-1",
      "docker",
      "restart",
      "examplebot-runtime",
    ]);
    const history = adapter.listHistory();
    assert.equal(history.length, 2);
    const restartEntry = history[history.length - 1];
    assert.equal(restartEntry.action, "restart-container");
    assert.equal(restartEntry.container, "examplebot-runtime");
    assert.equal(restartEntry.outcome, "restarted");
    assert.equal(restartEntry.actor, "tester");
    assert.equal(JSON.stringify({ info, result, history }).includes(fixture.canary), false);

    const failing = new FakeRunner();
    failing.failOn = "ssh";
    const failingAdapter = new DockerAdapter({
      root: fixture.stateRoot,
      secretsDir: fixture.secretsDir,
      runner: failing,
    });
    await assert.rejects(
      () => failingAdapter.restartBot("examplebot"),
      (error: unknown) =>
        error instanceof PlanError &&
        /Remote command failed/.test(error.message) &&
        !error.message.includes(fixture.canary),
    );
    assert.equal(adapter.listHistory().length, 2);
  } finally {
    fixture.cleanup();
  }
});
