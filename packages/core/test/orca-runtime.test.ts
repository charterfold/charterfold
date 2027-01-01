import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  getOrcaRuntimeStatus,
  loadFold,
  ORCA_RUNTIME_MANIFEST,
  OrcaRuntimeUpdateError,
  PlanError,
  previewOrcaRuntimeUpdate,
  updateOrcaRuntime,
} from "../src/index.ts";
import type {
  CommandResult,
  CommandRunner,
  OrcaRuntimeFetch,
  OrcaRuntimeFetchResponse,
} from "../src/index.ts";

const OLD_TARBALL = Buffer.from("old-orca-server-tarball");
const NEW_TARBALL = Buffer.from("new-orca-server-tarball");
const NEW_VERSION = "1.4.329";
const OLD_VERSION = "1.4.293";

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function responseJson(body: unknown): OrcaRuntimeFetchResponse {
  const text = JSON.stringify(body);
  return {
    ok: true,
    status: 200,
    text: async () => text,
    json: async () => body,
    arrayBuffer: async () => new TextEncoder().encode(text).buffer,
  };
}

function responseBytes(bytes: Buffer): OrcaRuntimeFetchResponse {
  return {
    ok: true,
    status: 200,
    text: async () => bytes.toString("utf8"),
    arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  };
}

function write(root: string, relative: string, content: string): void {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
}

class FakeRunner implements CommandRunner {
  calls: Array<{
    command: string;
    args: string[];
    options?: {
      stdin?: string | Buffer;
      timeoutMs?: number;
      cwd?: string;
      env?: Record<string, string>;
    };
  }> = [];
  versions = new Map<string, string>();
  images = new Map<string, string>();
  containers: Record<string, { container: string; image: string }> = {
    examplebot: { container: "examplebot-orca", image: "example/orca-server-examplebot" },
    otherbot: { container: "otherbot-orca", image: "example/orca-server-otherbot" },
  };
  running = true;
  failBaseBuild = false;
  failBotBuild: string | null = null;
  failComposeBot: string | null = null;
  failComposeVersion: string | null = null;
  missingModelsForVersion: Record<string, string[]> = {};

  constructor() {
    for (const entry of Object.values(this.containers)) {
      this.versions.set(entry.container, OLD_VERSION);
      this.images.set(entry.container, `${entry.image}:${OLD_VERSION}`);
    }
  }

  async run(
    command: string,
    args: string[],
    options?: {
      stdin?: string | Buffer;
      timeoutMs?: number;
      cwd?: string;
      env?: Record<string, string>;
    },
  ): Promise<CommandResult> {
    this.calls.push({ command, args, ...(options !== undefined ? { options } : {}) });
    if (command !== "docker") {
      return { exitCode: 127, stdout: "", stderr: `${command} unavailable` };
    }
    const sub = args[0];
    if (sub === "inspect") {
      const container = args[1];
      const entry = Object.values(this.containers).find((item) => item.container === container);
      if (entry === undefined) {
        return { exitCode: 1, stdout: "", stderr: "No such container" };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify([
          {
            Name: `/${container}`,
            State: { Running: this.running },
            Config: {
              Image: this.images.get(container),
              User: "node",
            },
          },
        ]),
        stderr: "",
      };
    }
    if (sub === "exec") {
      const container = args[3] as string;
      const toolArgs = args.slice(5);
      if (toolArgs[0] === "--version") {
        return {
          exitCode: 0,
          stdout: `${this.versions.get(container) ?? OLD_VERSION}\n`,
          stderr: "",
        };
      }
      if (toolArgs[0] === "agent" && toolArgs[1] === "models") {
        const version = this.versions.get(container) ?? OLD_VERSION;
        const missing = this.missingModelsForVersion[version] ?? [];
        const models = ["provider/shared-model", "provider/job-model"].filter(
          (model) => !missing.includes(model),
        );
        return {
          exitCode: 0,
          stdout: JSON.stringify({ ok: true, result: { models: models.map((id) => ({ id })) } }),
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: "unsupported exec" };
    }
    if (sub === "build") {
      const tag = args[args.indexOf("-t") + 1] ?? "";
      if (this.failBaseBuild && tag === `example/orca-server:${NEW_VERSION}`) {
        return { exitCode: 1, stdout: "", stderr: "base build exploded" };
      }
      if (this.failBotBuild !== null && tag.includes(this.failBotBuild)) {
        return { exitCode: 1, stdout: "", stderr: "bot build exploded" };
      }
      return { exitCode: 0, stdout: `built ${tag}\n`, stderr: "" };
    }
    if (sub === "compose") {
      const composeFile = args[args.indexOf("-f") + 1] ?? "";
      const version = options?.env?.ORCA_VERSION ?? "";
      const image = options?.env?.ORCA_IMAGE ?? "";
      const failName = this.failComposeBot;
      if (
        failName !== null &&
        composeFile.includes(failName) &&
        (this.failComposeVersion === null || version === this.failComposeVersion)
      ) {
        return { exitCode: 1, stdout: "", stderr: "compose recreate exploded" };
      }
      for (const botName of ["examplebot", "otherbot"]) {
        if (!composeFile.includes(botName)) continue;
        const entry = this.containers[botName];
        if (entry === undefined) continue;
        this.versions.set(entry.container, version);
        if (image.length > 0) this.images.set(entry.container, image);
      }
      return { exitCode: 0, stdout: "started\n", stderr: "" };
    }
    return { exitCode: 1, stdout: "", stderr: "unsupported docker command" };
  }
}

interface Fixture {
  base: string;
  runtimeRoot: string;
  foldRoot: string;
  stateRoot: string;
  runner: FakeRunner;
  fetchCalls: string[];
  fetchImpl: OrcaRuntimeFetch;
  checksum: { value?: string };
}

function fixture(): Fixture {
  const base = mkdtempSync(path.join(os.tmpdir(), "charterfold-orca-runtime-"));
  const runtimeRoot = path.join(base, "runtime");
  const foldRoot = path.join(base, "fold");
  const stateRoot = path.join(base, "state");
  mkdirSync(path.join(runtimeRoot, "base"), { recursive: true });
  mkdirSync(path.join(foldRoot, "bots"), { recursive: true });
  mkdirSync(stateRoot, { recursive: true });
  write(runtimeRoot, "base/Dockerfile", "FROM node:26-bookworm-slim\nARG ORCA_VERSION=1\n");
  writeFileSync(path.join(runtimeRoot, "base/orca-server-linux-x64.tar.gz"), OLD_TARBALL);
  for (const name of ["examplebot", "otherbot"]) {
    write(
      runtimeRoot,
      `bots/${name}/image/${name}-Dockerfile`,
      "ARG BASE_IMAGE=example/orca-server:1.4.293\nFROM ${BASE_IMAGE}\n",
    );
    write(runtimeRoot, `bots/${name}/docker-compose.yaml`, `services:\n  orca:\n    image: \${ORCA_IMAGE}\n`);
  }
  const manifest = {
    schemaVersion: 1,
    lastAppliedVersion: OLD_VERSION,
    release: {
      repo: "stablyai/orca",
      tagPrefix: "v",
      asset: "orca-server-linux-x64.tar.gz",
      checksumsAsset: "orca-server-sha256sums.txt",
    },
    base: {
      image: "example/orca-server",
      context: "base",
      dockerfile: "Dockerfile",
      tarball: "orca-server-linux-x64.tar.gz",
      versionArg: "ORCA_VERSION",
    },
    bots: [
      {
        name: "examplebot",
        image: "example/orca-server-examplebot",
        context: "bots/examplebot/image",
        dockerfile: "examplebot-Dockerfile",
        composeFile: "bots/examplebot/docker-compose.yaml",
        composeService: "orca",
        container: "examplebot-orca",
        baseArg: "BASE_IMAGE",
        versionArg: "ORCA_VERSION",
        agent: "opencode",
      },
      {
        name: "otherbot",
        image: "example/orca-server-otherbot",
        context: "bots/otherbot/image",
        dockerfile: "otherbot-Dockerfile",
        composeFile: "bots/otherbot/docker-compose.yaml",
        composeService: "orca",
        container: "otherbot-orca",
        baseArg: "BASE_IMAGE",
        versionArg: "ORCA_VERSION",
        agent: "opencode",
      },
    ],
    verify: { timeoutMs: 100, pollIntervalMs: 10 },
  };
  writeFileSync(path.join(runtimeRoot, ORCA_RUNTIME_MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  write(
    foldRoot,
    "model-policy.yaml",
    "apiVersion: policy/v1alpha1\nkind: ModelPolicy\nshared:\n  model: provider/shared-model\n",
  );
  for (const name of ["examplebot", "otherbot"]) {
    write(
      foldRoot,
      `bots/${name}.yaml`,
      `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: ${name}
runtime:
  adapter: orca
modelPolicy: shared
prompts:
  charter: prompts/${name}/SOUL.md
${name === "examplebot" ? `  jobs:
    - name: triage
      schedule: "0 9 * * *"
      prompt: prompts/examplebot/triage.md
      model: provider/job-model
` : ""}`,
    );
    write(foldRoot, `prompts/${name}/SOUL.md`, `# ${name}\n`);
    if (name === "examplebot") write(foldRoot, "prompts/examplebot/triage.md", "Triage.\n");
  }
  const runner = new FakeRunner();
  const fetchCalls: string[] = [];
  const checksumHolder: { value?: string } = {};
  const bytesHolder: { value?: Buffer } = {};
  const latestHolder: { value?: string } = {};
  const fetchImpl: OrcaRuntimeFetch = async (url) => {
    fetchCalls.push(url);
    if (url.endsWith("/releases/latest")) {
      return responseJson({ tag_name: `v${latestHolder.value ?? NEW_VERSION}` });
    }
    if (url.endsWith("/orca-server-sha256sums.txt")) {
      const hash = checksumHolder.value ?? sha256(bytesHolder.value ?? NEW_TARBALL);
      return responseBytes(Buffer.from(`${hash}  orca-server-linux-x64.tar.gz\n`));
    }
    if (url.endsWith("/orca-server-linux-x64.tar.gz")) {
      return responseBytes(bytesHolder.value ?? NEW_TARBALL);
    }
    return { ok: false, status: 404, text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) };
  };
  return {
    base,
    runtimeRoot,
    foldRoot,
    stateRoot,
    runner,
    fetchCalls,
    fetchImpl,
    checksum: checksumHolder,
  };
}

function options(
  f: Fixture,
  overrides: Partial<Parameters<typeof updateOrcaRuntime>[0]> = {},
): Parameters<typeof getOrcaRuntimeStatus>[0] {
  return {
    runtimeRoot: f.runtimeRoot,
    fold: loadFold(f.foldRoot),
    runner: f.runner,
    fetch: f.fetchImpl,
    stateRoot: f.stateRoot,
    clock: () => new Date("2027-01-01T12:00:00.000Z"),
    actor: "test-actor",
    sleep: async () => {},
    ...overrides,
  };
}

test("runtime status degrades clearly when root is missing or manifest is absent", async () => {
  const missingRoot = await getOrcaRuntimeStatus({
    runner: new FakeRunner(),
    fetch: () => Promise.reject(new Error("no network")),
  });
  assert.equal(missingRoot.supported, false);
  assert.match(missingRoot.reason ?? "", /not configured/);

  const base = mkdtempSync(path.join(os.tmpdir(), "charterfold-orca-runtime-missing-"));
  const missingManifest = await getOrcaRuntimeStatus({
    runtimeRoot: base,
    runner: new FakeRunner(),
    fetch: () => Promise.reject(new Error("no network")),
  });
  assert.equal(missingManifest.supported, false);
  assert.match(missingManifest.reason ?? "", /manifest\.json/);
});

test("runtime status is read-only and reports running versions, drift and missing build input warnings", async () => {
  const f = fixture();
  // Remove a build input to confirm warnings are reported without throwing.
  const composePath = path.join(f.runtimeRoot, "bots/otherbot/docker-compose.yaml");
  rmSync(composePath);
  const status = await getOrcaRuntimeStatus(options(f));
  assert.equal(status.supported, true);
  assert.equal(status.latestVersion, NEW_VERSION);
  assert.equal(status.targetVersion, NEW_VERSION);
  assert.equal(status.targetSource, "latest");
  assert.equal(status.updateAvailable, true);
  assert.equal(status.upToDate, false);
  assert.equal(status.bots.length, 2);
  assert.equal(status.bots.find((bot) => bot.name === "examplebot")?.runningVersion, OLD_VERSION);
  assert.equal(status.bots.find((bot) => bot.name === "examplebot")?.updateNeeded, true);
  assert.deepEqual(
    status.bots.find((bot) => bot.name === "examplebot")?.models,
    ["provider/job-model", "provider/shared-model"],
  );
  assert.match(status.warnings.join("\n"), /compose file is missing: bots\/otherbot\/docker-compose\.yaml/);
  assert.equal(
    f.runner.calls.some((call) => call.args[0] === "build" || call.args[0] === "compose"),
    false,
  );
  assert.equal(f.fetchCalls.every((url) => url.endsWith("/releases/latest")), true);
  const manifest = JSON.parse(
    readFileSync(path.join(f.runtimeRoot, ORCA_RUNTIME_MANIFEST), "utf8"),
  ) as Record<string, unknown>;
  assert.equal(manifest.lastAppliedVersion, OLD_VERSION);
});

test("runtime preview is read-only and validates explicit target versions", async () => {
  const f = fixture();
  const preview = await previewOrcaRuntimeUpdate(options(f, { targetVersion: NEW_VERSION }));
  assert.equal(preview.preview, true);
  assert.equal(preview.supported, true);
  assert.equal(preview.ready, true);
  assert.equal(preview.targetSource, "explicit");
  assert.equal(preview.targetVersion, NEW_VERSION);
  assert.equal(preview.base?.tag, `example/orca-server:${NEW_VERSION}`);
  assert.match(preview.rollbackNote, /roll back/i);
  assert.equal(
    f.runner.calls.some((call) => call.args[0] === "build" || call.args[0] === "compose"),
    false,
  );
  await assert.rejects(
    () => updateOrcaRuntime(options(f, { targetVersion: "../1.4.329" })),
    (error: unknown) => error instanceof PlanError && /valid Orca version/.test(error.message),
  );
  await assert.rejects(
    () => previewOrcaRuntimeUpdate({ ...options(f), runtimeRoot: f.runtimeRoot, targetVersion: "bad" }),
    (error: unknown) => error instanceof PlanError && /valid Orca version/.test(error.message),
  );
});

test("runtime manifest path escapes are rejected", async () => {
  const f = fixture();
  const manifestPath = path.join(f.runtimeRoot, ORCA_RUNTIME_MANIFEST);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    bots: Array<Record<string, unknown>>;
  };
  manifest.bots[0].composeFile = "../outside.yaml";
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  await assert.rejects(
    () => updateOrcaRuntime(options(f, { targetVersion: NEW_VERSION })),
    (error: unknown) => error instanceof PlanError && /escapes the runtime root/.test(error.message),
  );
  const status = await getOrcaRuntimeStatus(options(f));
  assert.equal(status.supported, false);
  assert.match(status.reason ?? "", /escapes the runtime root/);
});

test("runtime update downloads and verifies, builds images, recreates, verifies, updates manifest and history", async () => {
  const f = fixture();
  const result = await updateOrcaRuntime(
    options(f, { targetVersion: NEW_VERSION }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.targetVersion, NEW_VERSION);
  assert.equal(result.fromVersion, OLD_VERSION);
  assert.equal(result.base.built, true);
  assert.equal(result.base.tag, `example/orca-server:${NEW_VERSION}`);
  assert.equal(result.base.backupPath, "base/orca-server-linux-x64.tar.gz.previous");
  assert.equal(result.bots.every((bot) => bot.built && bot.recreated && bot.verified), true);
  assert.equal(result.bots.every((bot) => bot.from === OLD_VERSION && bot.to === NEW_VERSION), true);
  assert.equal(result.steps.some((step) => step.step === "verify" && step.status === "done"), true);
  assert.equal(result.historyRecorded, true);
  assert.equal(result.manifestUpdated, true);

  // Fetch did not hit the latest-release endpoint because the target was explicit.
  assert.equal(f.fetchCalls.some((url) => url.endsWith("/releases/latest")), false);
  assert.deepEqual(
    f.fetchCalls.map((url) => url.split("/").pop()),
    ["orca-server-sha256sums.txt", "orca-server-linux-x64.tar.gz"],
  );

  // Tarball replaced and previous tarball backed up.
  assert.deepEqual(readFileSync(path.join(f.runtimeRoot, "base/orca-server-linux-x64.tar.gz")), NEW_TARBALL);
  assert.deepEqual(
    readFileSync(path.join(f.runtimeRoot, "base/orca-server-linux-x64.tar.gz.previous")),
    OLD_TARBALL,
  );

  // Build arguments and compose environment.
  const builds = f.runner.calls.filter((call) => call.args[0] === "build");
  assert.equal(builds.length, 3);
  const baseBuild = builds[0]?.args ?? [];
  assert.ok(baseBuild.includes("--build-arg"));
  assert.ok(baseBuild.includes(`ORCA_VERSION=${NEW_VERSION}`));
  const botBuild = builds[1]?.args ?? [];
  assert.ok(botBuild.includes(`BASE_IMAGE=example/orca-server:${NEW_VERSION}`));
  assert.ok(botBuild.includes(`ORCA_VERSION=${NEW_VERSION}`));
  const composes = f.runner.calls.filter((call) => call.args[0] === "compose");
  assert.equal(composes.length, 2);
  assert.equal(composes[0]?.options?.env?.ORCA_VERSION, NEW_VERSION);
  assert.equal(composes[0]?.options?.env?.ORCA_IMAGE, `example/orca-server-examplebot:${NEW_VERSION}`);

  const manifest = JSON.parse(
    readFileSync(path.join(f.runtimeRoot, ORCA_RUNTIME_MANIFEST), "utf8"),
  ) as { lastAppliedVersion: string };
  assert.equal(manifest.lastAppliedVersion, NEW_VERSION);
  assert.equal(
    readFileSync(path.join(f.stateRoot, "history.jsonl"), "utf8").includes('"action":"update-orca-runtime"'),
    true,
  );
  const history = JSON.parse(
    readFileSync(path.join(f.stateRoot, "history.jsonl"), "utf8").trim(),
  ) as {
    action: string;
    runtimeUpdate: { fromVersion: string; toVersion: string; bots: Array<{ from: string; to: string }> };
  };
  assert.equal(history.action, "update-orca-runtime");
  assert.equal(history.runtimeUpdate.fromVersion, OLD_VERSION);
  assert.equal(history.runtimeUpdate.toVersion, NEW_VERSION);
  assert.deepEqual(history.runtimeUpdate.bots.map((bot) => [bot.from, bot.to]), [
    [OLD_VERSION, NEW_VERSION],
    [OLD_VERSION, NEW_VERSION],
  ]);
});

test("runtime update refuses a checksum mismatch before replacing the tarball", async () => {
  const f = fixture();
  f.checksum.value = "0".repeat(64);
  await assert.rejects(
    () => updateOrcaRuntime(options(f, { targetVersion: NEW_VERSION })),
    (error: unknown) => {
      if (!(error instanceof OrcaRuntimeUpdateError)) return false;
      assert.equal(error.result.error?.step, "verify-checksum");
      assert.match(error.message, /SHA-256 mismatch/);
      assert.equal(error.result.rollback.attempted, false);
      assert.equal(error.result.rollback.succeeded, true);
      assert.equal(error.result.error?.models, undefined);
      return true;
    },
  );
  assert.deepEqual(readFileSync(path.join(f.runtimeRoot, "base/orca-server-linux-x64.tar.gz")), OLD_TARBALL);
  assert.equal(existsSync(path.join(f.runtimeRoot, "base/orca-server-linux-x64.tar.gz.previous")), false);
  assert.equal(f.runner.calls.some((call) => call.args[0] === "build" || call.args[0] === "compose"), false);
  assert.equal(existsSync(path.join(f.stateRoot, "history.jsonl")), false);
});

test("build failure restores the previous tarball and reports rollback", async () => {
  const f = fixture();
  f.runner.failBaseBuild = true;
  await assert.rejects(
    () => updateOrcaRuntime(options(f, { targetVersion: NEW_VERSION })),
    (error: unknown) => {
      if (!(error instanceof OrcaRuntimeUpdateError)) return false;
      assert.equal(error.result.error?.step, "base-build");
      assert.match(error.message, /base-build failed/);
      assert.equal(error.result.rollback.attempted, true);
      assert.equal(error.result.rollback.succeeded, true);
      assert.equal(error.result.rollback.tarballRestored, true);
      assert.match(error.message, /rollback succeeded/);
      return true;
    },
  );
  assert.deepEqual(readFileSync(path.join(f.runtimeRoot, "base/orca-server-linux-x64.tar.gz")), OLD_TARBALL);
  assert.equal(f.runner.calls.some((call) => call.args[0] === "compose"), false);
  const manifest = JSON.parse(
    readFileSync(path.join(f.runtimeRoot, ORCA_RUNTIME_MANIFEST), "utf8"),
  ) as { lastAppliedVersion: string };
  assert.equal(manifest.lastAppliedVersion, OLD_VERSION);
  assert.equal(existsSync(path.join(f.stateRoot, "history.jsonl")), false);
});

test("recreate failure rolls back already-recreated containers and restores the tarball", async () => {
  const f = fixture();
  f.runner.failComposeBot = "otherbot";
  f.runner.failComposeVersion = NEW_VERSION;
  await assert.rejects(
    () => updateOrcaRuntime(options(f, { targetVersion: NEW_VERSION })),
    (error: unknown) => {
      if (!(error instanceof OrcaRuntimeUpdateError)) return false;
      assert.equal(error.result.error?.step, "recreate");
      assert.equal(error.result.error?.bot, "otherbot");
      assert.match(error.message, /recreate failed for bot "otherbot"/);
      assert.equal(error.result.rollback.attempted, true);
      assert.equal(error.result.rollback.succeeded, true);
      assert.deepEqual(error.result.rollback.restoredBots.slice().sort(), ["examplebot", "otherbot"]);
      assert.equal(error.result.rollback.tarballRestored, true);
      return true;
    },
  );
  assert.deepEqual(readFileSync(path.join(f.runtimeRoot, "base/orca-server-linux-x64.tar.gz")), OLD_TARBALL);
  assert.equal(f.runner.versions.get("examplebot-orca"), OLD_VERSION);
  assert.equal(f.runner.versions.get("otherbot-orca"), OLD_VERSION);
  assert.equal(existsSync(path.join(f.stateRoot, "history.jsonl")), false);
});

test("model catalog readiness failure rolls back and names the missing model", async () => {
  const f = fixture();
  f.runner.missingModelsForVersion[NEW_VERSION] = ["provider/job-model"];
  await assert.rejects(
    () => updateOrcaRuntime(options(f, { targetVersion: NEW_VERSION })),
    (error: unknown) => {
      if (!(error instanceof OrcaRuntimeUpdateError)) return false;
      assert.equal(error.result.error?.step, "verify");
      assert.equal(error.result.error?.bot, "examplebot");
      assert.deepEqual(error.result.error?.models, ["provider/job-model"]);
      assert.match(error.message, /provider\/job-model/);
      assert.equal(error.result.rollback.attempted, true);
      assert.equal(error.result.rollback.succeeded, true);
      assert.equal(error.result.rollback.tarballRestored, true);
      return true;
    },
  );
  assert.equal(f.runner.versions.get("examplebot-orca"), OLD_VERSION);
  assert.equal(f.runner.versions.get("otherbot-orca"), OLD_VERSION);
  assert.deepEqual(readFileSync(path.join(f.runtimeRoot, "base/orca-server-linux-x64.tar.gz")), OLD_TARBALL);
  assert.equal(existsSync(path.join(f.stateRoot, "history.jsonl")), false);
});
