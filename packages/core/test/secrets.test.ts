import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadFold, secretScopeFor } from "../src/index.ts";

const MODEL_POLICY = `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/example-model
`;

function botSpec(name: string, secretsLine: string): string {
  return `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: ${name}
runtime:
  adapter: local
${secretsLine}modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
`;
}

function withFold(files: Record<string, string>, callback: (root: string) => void): void {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-secrets-"));
  try {
    const allFiles: Record<string, string> = {
      "model-policy.yaml": MODEL_POLICY,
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

test("accepts unique lowercase secret names", () => {
  withFold(
    {
      "bots/examplebot.yaml": botSpec("examplebot", "  secrets:\n    - provider-key\n    - github.token\n"),
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, true);
      assert.deepEqual(fold.bots[0].spec.runtime.secrets, ["provider-key", "github.token"]);
    },
  );
});

test("rejects duplicate and malformed secret names", () => {
  withFold(
    { "bots/examplebot.yaml": botSpec("examplebot", "  secrets:\n    - dup\n    - dup\n") },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, false);
      assert.equal(
        fold.findings.some(
          (finding) => finding.code === "runtime.secrets" && finding.message.includes("Duplicate"),
        ),
        true,
      );
    },
  );
  withFold(
    { "bots/examplebot.yaml": botSpec("examplebot", "  secrets:\n    - Bad Name\n") },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, false);
      assert.equal(
        fold.findings.some((finding) => finding.code === "runtime.secrets"),
        true,
      );
    },
  );
  withFold(
    { "bots/examplebot.yaml": botSpec("examplebot", "  secrets: provider-key\n") },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, false);
      assert.equal(
        fold.findings.some((finding) => finding.code === "runtime.secrets"),
        true,
      );
    },
  );
});

test("resolves explicitly shared secrets within the allow list", () => {
  const policy = `apiVersion: secrets/v1alpha1
kind: SecretsPolicy
shared:
  - name: org-token
    allowBots: [alpha, beta]
`;
  withFold(
    {
      "secrets.yaml": policy,
      "bots/alpha.yaml": botSpec("alpha", "  secrets:\n    - org-token\n"),
      "bots/beta.yaml": botSpec("beta", "  secrets:\n    - org-token\n"),
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, true);
      assert.deepEqual(fold.sharedSecrets, [
        { name: "org-token", allowBots: ["alpha", "beta"] },
      ]);
      assert.equal(secretScopeFor(fold, "alpha", "org-token"), "shared");
      assert.equal(secretScopeFor(fold, "alpha", "private-key"), "bot");
    },
  );
});

test("rejects sharing outside the allow list, name conflicts, and unknown allow-list bots", () => {
  const policy = `apiVersion: secrets/v1alpha1
kind: SecretsPolicy
shared:
  - name: org-token
    allowBots: [alpha, ghost]
`;
  withFold(
    {
      "secrets.yaml": policy,
      "bots/alpha.yaml": botSpec("alpha", "  secrets:\n    - org-token\n"),
      "bots/beta.yaml": botSpec(
        "beta",
        "  secrets:\n    - org-token\n    - private-key\n",
      ),
      "bots/gamma.yaml": botSpec("gamma", "  secrets:\n    - private-key\n"),
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, false);
      const codes = fold.findings.map((finding) => finding.code);
      assert.equal(codes.includes("secret.not-allowed"), true);
      assert.equal(codes.includes("secret.unknown-bot"), true);
      assert.equal(codes.includes("secret.name-conflict"), true);
    },
  );
});

test("rejects invalid secrets policy file shapes", () => {
  withFold(
    {
      "secrets.yaml": "apiVersion: secrets/v2\nkind: Wrong\nshared:\n  - name: Bad Name\n    allowBots: []\n  - name: dup\n    allowBots: [alpha]\n  - name: dup\n    allowBots: [alpha]\n",
      "bots/alpha.yaml": botSpec("alpha", "  secrets:\n    - dup\n"),
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, false);
      const codes = new Set(fold.findings.map((finding) => finding.code));
      for (const code of [
        "secrets.api-version",
        "secrets.kind",
        "secrets.shared.name",
        "secrets.shared.allow-bots",
        "secrets.shared.duplicate-name",
      ]) {
        assert.equal(codes.has(code), true, code);
      }
    },
  );
  withFold(
    {
      "secrets.yaml": "- list\n",
      "bots/alpha.yaml": botSpec("alpha", "  secrets:\n    - provider-key\n"),
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, false);
      assert.equal(fold.findings.some((finding) => finding.code === "secrets.not-object"), true);
    },
  );
});
