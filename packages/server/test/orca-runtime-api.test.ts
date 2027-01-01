import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type {
  CommandResult,
  CommandRunner,
  OrcaRuntimeFetch,
  OrcaRuntimeFetchResponse,
} from "@charterfold/core";
import { createCharterfoldServer } from "../src/server.ts";

const OLD_VERSION = "1.4.293";
const NEW_VERSION = "1.4.329";
const OLD_TARBALL = Buffer.from("old-runtime-tarball");
const NEW_TARBALL = Buffer.from("new-runtime-tarball");

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function bytesResponse(bytes: Buffer): OrcaRuntimeFetchResponse {
  return {
    ok: true,
    status: 200,
    text: async () => bytes.toString("utf8"),
    arrayBuffer: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  };
}

function jsonResponse(body: unknown): OrcaRuntimeFetchResponse {
  const text = JSON.stringify(body);
  return {
    ok: true,
    status: 200,
    text: async () => text,
    json: async () => body,
    arrayBuffer: async () => new TextEncoder().encode(text).buffer,
  };
}

class RuntimeRunner implements CommandRunner {
  calls: string[][] = [];
  version = OLD_VERSION;
  image = `example/orca-server-examplebot:${OLD_VERSION}`;

  async run(
    command: string,
    args: string[],
    options?: { stdin?: string | Buffer; timeoutMs?: number; cwd?: string; env?: Record<string, string> },
  ): Promise<CommandResult> {
    assert.equal(command, "docker");
    this.calls.push([...args]);
    const ok = (stdout = ""): CommandResult => ({ exitCode: 0, stdout, stderr: "" });
    if (args[0] === "inspect") {
      return ok(
        JSON.stringify([
          {
            Name: "/examplebot-orca",
            State: { Running: true },
            Config: { Image: this.image, User: "node" },
          },
        ]),
      );
    }
    if (args[0] === "exec" && args[5] === "--version") {
      return ok(`${this.version}\n`);
    }
    if (args[0] === "exec" && args[5] === "agent" && args[6] === "models") {
      return ok(
        JSON.stringify({
          ok: true,
          result: { models: [{ id: "provider/example-model" }] },
        }),
      );
    }
    if (args[0] === "build") return ok("built\n");
    if (args[0] === "compose") {
      this.version = options?.env?.ORCA_VERSION ?? this.version;
      this.image = options?.env?.ORCA_IMAGE ?? this.image;
      return ok("started\n");
    }
    return { exitCode: 1, stdout: "", stderr: "unexpected docker command" };
  }
}

interface Fixture {
  foldRoot: string;
  stateRoot: string;
  runtimeRoot: string;
  runner: RuntimeRunner;
  fetchCalls: string[];
  fetchImpl: OrcaRuntimeFetch;
  badChecksum: boolean;
}

function fixture(): Fixture {
  const base = mkdtempSync(path.join(os.tmpdir(), "charterfold-runtime-api-"));
  const foldRoot = path.join(base, "fold");
  const stateRoot = path.join(base, "state");
  const runtimeRoot = path.join(base, "runtime");
  mkdirSync(path.join(foldRoot, "bots"), { recursive: true });
  mkdirSync(path.join(foldRoot, "prompts/examplebot"), { recursive: true });
  mkdirSync(stateRoot, { recursive: true });
  mkdirSync(path.join(runtimeRoot, "base"), { recursive: true });
  mkdirSync(path.join(runtimeRoot, "bots/examplebot/image"), { recursive: true });
  writeFileSync(
    path.join(foldRoot, "model-policy.yaml"),
    "apiVersion: policy/v1alpha1\nkind: ModelPolicy\nshared:\n  model: provider/example-model\n",
  );
  writeFileSync(
    path.join(foldRoot, "bots/examplebot.yaml"),
    `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
runtime:
  adapter: orca
modelPolicy: shared
prompts:
  charter: prompts/examplebot/SOUL.md
`,
  );
  writeFileSync(path.join(foldRoot, "prompts/examplebot/SOUL.md"), "# examplebot\n");
  writeFileSync(path.join(runtimeRoot, "base/Dockerfile"), "FROM node:26-bookworm-slim\n");
  writeFileSync(
    path.join(runtimeRoot, "base/orca-server-linux-x64.tar.gz"),
    OLD_TARBALL,
  );
  writeFileSync(
    path.join(runtimeRoot, "bots/examplebot/image/examplebot-Dockerfile"),
    "ARG BASE_IMAGE\nFROM ${BASE_IMAGE}\n",
  );
  writeFileSync(
    path.join(runtimeRoot, "bots/examplebot/docker-compose.yaml"),
    "services:\n  orca:\n    image: ${ORCA_IMAGE}\n",
  );
  writeFileSync(
    path.join(runtimeRoot, "manifest.json"),
    `${JSON.stringify(
      {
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
        ],
        verify: { timeoutMs: 50, pollIntervalMs: 5 },
      },
      null,
      2,
    )}\n`,
  );
  const runner = new RuntimeRunner();
  const fetchCalls: string[] = [];
  const fixtureObj: Fixture = {
    foldRoot,
    stateRoot,
    runtimeRoot,
    runner,
    fetchCalls,
    badChecksum: false,
    fetchImpl: async (url) => {
      fetchCalls.push(url);
      if (url.endsWith("/releases/latest")) {
        return jsonResponse({ tag_name: `v${NEW_VERSION}` });
      }
      if (url.endsWith("/orca-server-sha256sums.txt")) {
        const hash = fixtureObj.badChecksum ? "0".repeat(64) : sha256(NEW_TARBALL);
        return bytesResponse(Buffer.from(`${hash}  orca-server-linux-x64.tar.gz\n`));
      }
      if (url.endsWith("/orca-server-linux-x64.tar.gz")) {
        return bytesResponse(NEW_TARBALL);
      }
      return { ok: false, status: 404, text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) };
    },
  };
  return fixtureObj;
}

async function start(f: Fixture | null, adapter = "orca") {
  const server = createCharterfoldServer({
    foldRoot: f?.foldRoot ?? path.join(os.tmpdir(), "missing-fold"),
    stateRoot: f?.stateRoot ?? path.join(os.tmpdir(), "missing-state"),
    adapter,
    ...(f !== null
      ? {
          runtimeRoot: f.runtimeRoot,
          runner: f.runner,
          orcaRuntimeFetch: f.fetchImpl,
          orcaRuntimeVerifyTimeoutMs: 50,
          orcaRuntimePollIntervalMs: 5,
          orcaRuntimeSleep: async () => {},
        }
      : {}),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no address");
  const base = `http://127.0.0.1:${address.port}`;
  return {
    base,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function getJson(base: string, pathname: string) {
  const response = await fetch(`${base}${pathname}`);
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) as Record<string, unknown> };
}

async function postJson(base: string, pathname: string, body: unknown) {
  const response = await fetch(`${base}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) as Record<string, unknown> };
}

test("runtime API degrades clearly without a runtime root and rejects non-orca adapters", async () => {
  const server = await start(null);
  try {
    const status = await getJson(server.base, "/api/orca-runtime");
    assert.equal(status.status, 200);
    assert.equal(status.body.ok, true);
    assert.equal(status.body.supported, false);
    assert.match(String(status.body.reason), /not configured/);
    const preview = await postJson(server.base, "/api/orca-runtime/preview", {});
    assert.equal(preview.status, 200);
    assert.equal(preview.body.preview, true);
    assert.equal(preview.body.supported, false);
    const update = await postJson(server.base, "/api/orca-runtime/update", { confirm: true });
    assert.equal(update.status, 400);
    assert.match(String(update.body.error), /not configured/);
  } finally {
    await server.close();
  }

  const localServer = await start(null, "local");
  try {
    const status = await getJson(localServer.base, "/api/orca-runtime");
    assert.equal(status.status, 200);
    assert.equal(status.body.supported, false);
    assert.match(String(status.body.reason), /active adapter: local/);
    const preview = await postJson(localServer.base, "/api/orca-runtime/preview", {});
    assert.equal(preview.status, 200);
    assert.equal(preview.body.supported, false);
    const update = await postJson(localServer.base, "/api/orca-runtime/update", { confirm: true });
    assert.equal(update.status, 400);
    assert.match(String(update.body.error), /orca adapter/);
  } finally {
    await localServer.close();
  }
});

test("runtime API previews read-only, requires confirm, updates and records history", async () => {
  const f = fixture();
  const server = await start(f);
  try {
    const status = await getJson(server.base, "/api/orca-runtime");
    assert.equal(status.status, 200);
    assert.equal(status.body.supported, true);
    assert.equal(status.body.latestVersion, NEW_VERSION);
    assert.equal(status.body.targetVersion, NEW_VERSION);
    assert.equal(status.body.updateAvailable, true);
    const bots = status.body.bots as Array<Record<string, unknown>>;
    assert.equal(bots[0]?.name, "examplebot");
    assert.equal(bots[0]?.runningVersion, OLD_VERSION);
    assert.deepEqual(bots[0]?.models, ["provider/example-model"]);
    assert.equal(
      f.runner.calls.some((args) => args[0] === "build" || args[0] === "compose"),
      false,
    );

    const badTarget = await getJson(server.base, "/api/orca-runtime?target=../bad");
    assert.equal(badTarget.status, 400);
    assert.match(String(badTarget.body.error), /valid Orca version/);

    const preview = await postJson(server.base, "/api/orca-runtime/preview", {
      targetVersion: NEW_VERSION,
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.preview, true);
    assert.equal(preview.body.ready, true);
    assert.equal(preview.body.targetVersion, NEW_VERSION);
    assert.equal((preview.body.base as Record<string, unknown>).tag, `example/orca-server:${NEW_VERSION}`);

    const unconfirmed = await postJson(server.base, "/api/orca-runtime/update", {
      targetVersion: NEW_VERSION,
    });
    assert.equal(unconfirmed.status, 400);
    assert.match(String(unconfirmed.body.error), /explicit confirmation/);
    assert.equal(existsSync(path.join(f.stateRoot, "history.jsonl")), false);

    const updated = await postJson(server.base, "/api/orca-runtime/update", {
      confirm: true,
      targetVersion: NEW_VERSION,
    });
    assert.equal(updated.status, 200, updated.text);
    assert.equal(updated.body.ok, true);
    assert.equal(updated.body.targetVersion, NEW_VERSION);
    assert.equal(updated.body.historyRecorded, true);
    assert.equal(
      f.runner.calls.some((args) => args[0] === "build" || args[0] === "compose"),
      true,
    );
    assert.deepEqual(
      readFileSync(path.join(f.runtimeRoot, "base/orca-server-linux-x64.tar.gz")),
      NEW_TARBALL,
    );
    const manifest = JSON.parse(
      readFileSync(path.join(f.runtimeRoot, "manifest.json"), "utf8"),
    ) as { lastAppliedVersion: string };
    assert.equal(manifest.lastAppliedVersion, NEW_VERSION);
    const history = readFileSync(path.join(f.stateRoot, "history.jsonl"), "utf8");
    assert.match(history, /"action":"update-orca-runtime"/);
    assert.match(history, /"from":"1\.4\.293"/);
    assert.match(history, /"to":"1\.4\.329"/);
  } finally {
    await server.close();
  }
});

test("runtime API returns rollback details on checksum failure without changing the host", async () => {
  const f = fixture();
  f.badChecksum = true;
  const server = await start(f);
  try {
    const updated = await postJson(server.base, "/api/orca-runtime/update", {
      confirm: true,
      targetVersion: NEW_VERSION,
    });
    assert.equal(updated.status, 400);
    assert.equal(updated.body.ok, false);
    assert.match(String(updated.body.error), /SHA-256 mismatch/);
    const rollback = updated.body.rollback as Record<string, unknown>;
    assert.equal(rollback.attempted, false);
    assert.equal(rollback.succeeded, true);
    assert.deepEqual(
      readFileSync(path.join(f.runtimeRoot, "base/orca-server-linux-x64.tar.gz")),
      OLD_TARBALL,
    );
    assert.equal(f.runner.calls.some((args) => args[0] === "build" || args[0] === "compose"), false);
    assert.equal(existsSync(path.join(f.stateRoot, "history.jsonl")), false);
  } finally {
    await server.close();
  }
});
