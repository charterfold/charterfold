import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadFold } from "../src/index.ts";

const POLICY = `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/example-model
`;

function withFold(files: Record<string, string>, callback: (root: string) => void): void {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-runtime-"));
  try {
    const allFiles: Record<string, string> = {
      "model-policy.yaml": POLICY,
      "prompts/SOUL.md": "# Charter\n",
      ...files,
    };
    for (const [relative, content] of Object.entries(allFiles)) {
      const target = path.join(root, relative);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    callback(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function botSpec(runtime: string): string {
  return `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
runtime:
${runtime}modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
`;
}

test("parses complete runtime provisioning and secret injection schema", () => {
  withFold(
    {
      "bots/examplebot.yaml": botSpec(`  adapter: docker
  placement: host:worker-1
  image:
    recipe: orca-runtime
    override:
      base: example/orca-runtime:1.2.3
      tools: [document-tools, process-tools]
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
    - publish: 8080
      target: 8080
      protocol: tcp
  volumes:
    - source: /srv/examplebot/data/orca-home
      target: /home/node/.orca
    - source: /srv/examplebot/opencode.json
      target: /home/node/.config/opencode/opencode.json
      readOnly: true
    - type: volume
      source: examplebot-state
      target: /var/lib/examplebot
  env:
    TZ: Etc/UTC
    INSTANCE_ID: examplebot-runtime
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
`),
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, true);
      assert.deepEqual(fold.findings, []);
      const runtime = fold.bots[0].spec.runtime;
      assert.deepEqual(runtime.image, {
        recipe: "orca-runtime",
        override: {
          base: "example/orca-runtime:1.2.3",
          tools: ["document-tools", "process-tools"],
        },
      });
      assert.deepEqual(runtime.container, {
        name: "examplebot-runtime",
        hostname: "examplebot-runtime",
        instanceId: "examplebot-runtime",
        user: "node",
        restart: "unless-stopped",
        shmSize: "1gb",
        memoryMax: "16g",
        memorySwapMax: "0",
        command: "/usr/local/bin/runtime-serve",
        args: ["--supervise", "--no-pairing", "--port", "6700"],
      });
      assert.deepEqual(runtime.ports, [
        { bind: "192.0.2.10", publish: 6700, target: 6700, protocol: "tcp" },
        { publish: 8080, target: 8080, protocol: "tcp" },
      ]);
      assert.deepEqual(runtime.volumes, [
        { type: "bind", source: "/srv/examplebot/data/orca-home", target: "/home/node/.orca" },
        {
          type: "bind",
          source: "/srv/examplebot/opencode.json",
          target: "/home/node/.config/opencode/opencode.json",
          readOnly: true,
        },
        { type: "volume", source: "examplebot-state", target: "/var/lib/examplebot" },
      ]);
      assert.deepEqual(runtime.env, { TZ: "Etc/UTC", INSTANCE_ID: "examplebot-runtime" });
      assert.deepEqual(runtime.secretBindings, [
        {
          secret: "provider-key",
          targetDir: "/run/secrets",
          fileName: "provider_api_key",
          readOnly: true,
          consumer: "env-at-startup",
          envName: "PROVIDER_API_KEY",
        },
        {
          secret: "github-token",
          targetDir: "/run/secrets",
          fileName: "github_token",
          readOnly: true,
          consumer: "wrapper",
          wrapperKind: "gh-git",
        },
        {
          secret: "org-deploy-key",
          targetDir: "/run/deploy-secrets",
          fileName: "id_ed25519",
          readOnly: true,
          consumer: "ssh-deploy-key",
          knownHostsSecret: "org-known-hosts",
        },
      ]);
    },
  );
});

test("warns when provisioning fields are used with the local adapter", () => {
  withFold(
    {
      "bots/examplebot.yaml": botSpec(`  adapter: local
  image: example-runtime
`),
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, true);
      assert.equal(fold.bots.length, 1);
      assert.deepEqual(fold.bots[0].spec.runtime.image, { recipe: "example-runtime" });
      assert.equal(fold.findings.length, 1);
      assert.equal(fold.findings[0].code, "runtime.local-ignored");
      assert.equal(fold.findings[0].severity, "warning");
    },
  );
});

test("validates container, image, ports, volumes, env, and Orca port parity", () => {
  withFold(
    {
      "bots/examplebot.yaml": botSpec(`  adapter: orca
  image:
    recipe: bad recipe
    override:
      base: bad image
      tools: [Bad Tool, dup, dup]
      extra: nope
  container:
    name: BAD_Name
    user: root
    restart: sometimes
    shmSize: huge
    memoryMax: -1g
    command: sh
    args: [123]
    unknown: field
  ports:
    - publish: 7000
      target: 6700
    - publish: 7000
      target: 7000
  volumes:
    - source: relative/path
      target: /srv/data
    - source: /srv/a
      target: /srv/data
    - source: /srv/b
      target: /srv/../escape
  env:
    bad-key: value
    GOOD: 42
`),
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, false);
      const codes = new Set(fold.findings.map((finding) => finding.code));
      for (const code of [
        "runtime.image.recipe",
        "runtime.image.override.base",
        "runtime.image.override.tools",
        "runtime.unknown-field",
        "runtime.container.name",
        "runtime.container.user",
        "runtime.container.restart",
        "runtime.container.size",
        "runtime.container.command",
        "runtime.container.args",
        "runtime.port.parity",
        "runtime.port.duplicate",
        "runtime.volume.source",
        "runtime.volume.duplicate",
        "runtime.volume.target",
        "runtime.env.key",
        "runtime.env.value",
      ]) {
        assert.equal(codes.has(code), true, code);
      }
    },
  );
});

test("validates secret injection bindings, consumers, destinations, and secret declarations", () => {
  withFold(
    {
      "bots/examplebot.yaml": botSpec(`  adapter: docker
  env:
    PROVIDER_API_KEY: plain-not-allowed-here
  secrets:
    - provider-key
    - github-token
    - org-deploy-key
  secretBindings:
    - secret: missing-secret
      targetDir: /run/secrets
      fileName: key
      consumer: env-at-startup
      envName: MISSING_KEY
    - secret: provider-key
      targetDir: relative
      fileName: ../escape
      readOnly: false
      consumer: env-at-startup
      envName: PROVIDER_API_KEY
    - secret: provider-key
      targetDir: /run/secrets
      fileName: provider_key
      consumer: wrapper
      wrapperKind: invalid-wrapper
    - secret: github-token
      targetDir: /run/secrets
      fileName: github_token
      consumer: env-at-startup
      envName: PROVIDER_API_KEY
    - secret: org-deploy-key
      targetDir: /run/deploy
      fileName: id_ed25519
      consumer: ssh-deploy-key
      knownHostsSecret: missing-hosts
    - secret: org-deploy-key
      targetDir: /run/deploy
      fileName: id_ed25519
      consumer: env-at-startup
      envName: DEPLOY_KEY
    - secret: provider-key
      targetDir: /run/secrets
      fileName: github_token
      consumer: wrapper
      envName: WRONG_FIELD
    - secret: unknown-extra
      targetDir: /run/x
      fileName: x
      consumer: nope
      extra: field
    - secret: github-token
      targetDir: /run/other
      fileName: token
      consumer: env-at-startup
      envName: bad-env-name
`),
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, false);
      const codes = new Set(fold.findings.map((finding) => finding.code));
      for (const code of [
        "runtime.secret-binding.unknown-secret",
        "runtime.secret-binding.target-dir",
        "runtime.secret-binding.file-name",
        "runtime.secret-binding.read-only",
        "runtime.secret-binding.duplicate",
        "runtime.secret-binding.conflict",
        "runtime.secret-binding.env-name",
        "runtime.secret-binding.env-conflict",
        "runtime.secret-binding.wrapper-kind",
        "runtime.secret-binding.known-hosts",
        "runtime.secret-binding.fields",
        "runtime.secret-binding.consumer",
        "runtime.unknown-field",
      ]) {
        assert.equal(codes.has(code), true, code);
      }
    },
  );
});
