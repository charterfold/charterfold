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
import { test } from "node:test";
import type {
  CommandResult,
  CommandRunner,
  OrcaRuntimeFetch,
  OrcaRuntimeFetchResponse,
} from "@charterfold/core";
import { createCharterfoldServer } from "../../server/src/server.ts";
import { HttpApiBackend, LocalBackend } from "../src/backend.ts";
import { handleMcpMessage } from "../src/protocol.ts";
import type { McpContext } from "../src/protocol.ts";
import { listTools } from "../src/tools.ts";

const OLD_VERSION = "1.4.293";
const NEW_VERSION = "1.4.329";
const OLD_TARBALL = Buffer.from("old-runtime-tarball");
const NEW_TARBALL = Buffer.from("new-runtime-tarball");

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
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

class McpRuntimeRunner implements CommandRunner {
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
  root: string;
  foldRoot: string;
  stateRoot: string;
  runtimeRoot: string;
  runner: McpRuntimeRunner;
  fetchImpl: OrcaRuntimeFetch;
  badChecksum: boolean;
  cleanup: () => void;
}

function fixture(): Fixture {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-mcp-runtime-"));
  const foldRoot = path.join(root, "fold");
  const stateRoot = path.join(root, "state");
  const runtimeRoot = path.join(root, "runtime");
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
  writeFileSync(path.join(runtimeRoot, "base/orca-server-linux-x64.tar.gz"), OLD_TARBALL);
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
  const runner = new McpRuntimeRunner();
  const f: Fixture = {
    root,
    foldRoot,
    stateRoot,
    runtimeRoot,
    runner,
    badChecksum: false,
    fetchImpl: async (url) => {
      if (url.endsWith("/releases/latest")) return responseJson({ tag_name: `v${NEW_VERSION}` });
      if (url.endsWith("/orca-server-sha256sums.txt")) {
        const hash = f.badChecksum ? "0".repeat(64) : sha256(NEW_TARBALL);
        return responseBytes(Buffer.from(`${hash}  orca-server-linux-x64.tar.gz\n`));
      }
      if (url.endsWith("/orca-server-linux-x64.tar.gz")) return responseBytes(NEW_TARBALL);
      return { ok: false, status: 404, text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) };
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
  return f;
}

function localContext(f: Fixture, enableMutations: boolean): McpContext {
  return {
    backend: new LocalBackend({
      foldRoot: f.foldRoot,
      stateRoot: f.stateRoot,
      runtimeRoot: f.runtimeRoot,
      runner: f.runner,
      orcaRuntimeFetch: f.fetchImpl,
      orcaRuntimeVerifyTimeoutMs: 50,
      orcaRuntimePollIntervalMs: 5,
      orcaRuntimeSleep: async () => {},
    }),
    enableMutations,
  };
}

async function callTool(
  context: McpContext,
  id: number,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ isError: boolean; text: string; data: unknown }> {
  const response = await handleMcpMessage(
    { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } },
    context,
  );
  assert.ok(response !== null);
  const result = response.result as Record<string, unknown>;
  const content = result.content as Array<{ type: string; text: string }>;
  const text = content[0]?.text ?? "";
  let data: unknown = null;
  if (result.isError !== true) data = JSON.parse(text) as unknown;
  return { isError: result.isError === true, text, data };
}

test("runtime MCP tools are read-only by default, opt-in, confirm-gated and roll back failures", async () => {
  const f = fixture();
  try {
    const readOnly = listTools(false).map((tool) => tool.name);
    assert.ok(readOnly.includes("charterfold_orca_runtime_status"));
    assert.ok(readOnly.includes("charterfold_orca_runtime_preview"));
    assert.equal(readOnly.includes("charterfold_orca_runtime_update"), false);
    assert.ok(listTools(true).map((tool) => tool.name).includes("charterfold_orca_runtime_update"));

    const disabled = localContext(f, false);
    const enabled = localContext(f, true);
    const status = await callTool(disabled, 1, "charterfold_orca_runtime_status");
    assert.equal(status.isError, false, status.text);
    const statusData = status.data as Record<string, unknown>;
    assert.equal(statusData.supported, true);
    assert.equal(statusData.updateAvailable, true);
    assert.equal((statusData.bots as Array<Record<string, unknown>>)[0]?.runningVersion, OLD_VERSION);

    const preview = await callTool(disabled, 2, "charterfold_orca_runtime_preview", {
      targetVersion: NEW_VERSION,
    });
    assert.equal(preview.isError, false);
    assert.equal((preview.data as Record<string, unknown>).preview, true);
    assert.equal((preview.data as Record<string, unknown>).ready, true);
    assert.equal(f.runner.calls.some((args) => args[0] === "build" || args[0] === "compose"), false);

    const disabledUpdate = await callTool(disabled, 3, "charterfold_orca_runtime_update", {
      confirm: true,
      targetVersion: NEW_VERSION,
    });
    assert.equal(disabledUpdate.isError, true);
    assert.match(disabledUpdate.text, /disabled by default/);

    const unconfirmed = await callTool(enabled, 4, "charterfold_orca_runtime_update", {
      targetVersion: NEW_VERSION,
    });
    assert.equal(unconfirmed.isError, true);
    assert.match(unconfirmed.text, /requires explicit confirmation/);

    const updated = await callTool(enabled, 5, "charterfold_orca_runtime_update", {
      confirm: true,
      targetVersion: NEW_VERSION,
    });
    assert.equal(updated.isError, false, updated.text);
    const updatedData = updated.data as Record<string, unknown>;
    assert.equal(updatedData.ok, true);
    assert.equal(updatedData.targetVersion, NEW_VERSION);
    assert.equal(updatedData.historyRecorded, true);
    const manifest = JSON.parse(
      readFileSync(path.join(f.runtimeRoot, "manifest.json"), "utf8"),
    ) as { lastAppliedVersion: string };
    assert.equal(manifest.lastAppliedVersion, NEW_VERSION);
    assert.match(
      readFileSync(path.join(f.stateRoot, "history.jsonl"), "utf8"),
      /"action":"update-orca-runtime"/,
    );

    const failureFixture = fixture();
    try {
      failureFixture.badChecksum = true;
      const failureContext = localContext(failureFixture, true);
      const failure = await callTool(failureContext, 6, "charterfold_orca_runtime_update", {
        confirm: true,
        targetVersion: NEW_VERSION,
      });
      assert.equal(failure.isError, true);
      assert.match(failure.text, /verify-checksum/);
      assert.match(failure.text, /SHA-256 mismatch/);
      assert.match(failure.text, /no changes were made/);
      assert.deepEqual(
        readFileSync(path.join(failureFixture.runtimeRoot, "base/orca-server-linux-x64.tar.gz")),
        OLD_TARBALL,
      );
      assert.equal(existsSync(path.join(failureFixture.stateRoot, "history.jsonl")), false);
    } finally {
      failureFixture.cleanup();
    }
  } finally {
    f.cleanup();
  }
});

test("runtime MCP tools work through the remote HTTP API backend", async () => {
  const f = fixture();
  const server = createCharterfoldServer({
    foldRoot: f.foldRoot,
    stateRoot: f.stateRoot,
    adapter: "orca",
    runtimeRoot: f.runtimeRoot,
    runner: f.runner,
    orcaRuntimeFetch: f.fetchImpl,
    orcaRuntimeVerifyTimeoutMs: 50,
    orcaRuntimePollIntervalMs: 5,
    orcaRuntimeSleep: async () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("server did not bind");
  try {
    const context: McpContext = {
      backend: new HttpApiBackend({ apiUrl: `http://127.0.0.1:${address.port}` }),
      enableMutations: true,
    };
    const status = await callTool(context, 1, "charterfold_orca_runtime_status");
    assert.equal(status.isError, false);
    assert.equal((status.data as Record<string, unknown>).supported, true);
    const preview = await callTool(context, 2, "charterfold_orca_runtime_preview", {
      targetVersion: NEW_VERSION,
    });
    assert.equal(preview.isError, false);
    assert.equal((preview.data as Record<string, unknown>).ready, true);
    const updated = await callTool(context, 3, "charterfold_orca_runtime_update", {
      confirm: true,
      targetVersion: NEW_VERSION,
    });
    assert.equal(updated.isError, false, updated.text);
    assert.equal((updated.data as Record<string, unknown>).ok, true);
    assert.match(
      readFileSync(path.join(f.stateRoot, "history.jsonl"), "utf8"),
      /"action":"update-orca-runtime"/,
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    f.cleanup();
  }
});
