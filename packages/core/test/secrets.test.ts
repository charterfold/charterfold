import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { loadFold } from "../src/index.ts";

function spec(secretsLine: string): string {
  return `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
runtime:
  adapter: local
${secretsLine}modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
`;
}

function loadWith(secretsLine: string) {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-secrets-"));
  try {
    mkdirSync(path.join(root, "bots"), { recursive: true });
    mkdirSync(path.join(root, "prompts"), { recursive: true });
    writeFileSync(path.join(root, "prompts", "SOUL.md"), "# Charter\n");
    writeFileSync(
      path.join(root, "model-policy.yaml"),
      "apiVersion: policy/v1alpha1\nkind: ModelPolicy\nshared:\n  model: provider/example-model\n",
    );
    writeFileSync(path.join(root, "bots", "examplebot.yaml"), spec(secretsLine));
    return loadFold(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("accepts unique lowercase secret names", () => {
  const fold = loadWith("  secrets:\n    - provider-key\n    - github.token\n");
  assert.equal(fold.ok, true);
  assert.deepEqual(fold.bots[0].spec.runtime.secrets, ["provider-key", "github.token"]);
});

test("rejects duplicate and malformed secret names", () => {
  const duplicate = loadWith("  secrets:\n    - dup\n    - dup\n");
  assert.equal(duplicate.ok, false);
  assert.equal(
    duplicate.findings.some(
      (finding) => finding.code === "runtime.secrets" && finding.message.includes("Duplicate"),
    ),
    true,
  );

  const badName = loadWith("  secrets:\n    - Bad Name\n");
  assert.equal(badName.ok, false);
  assert.equal(
    badName.findings.some((finding) => finding.code === "runtime.secrets"),
    true,
  );

  const notList = loadWith("  secrets: provider-key\n");
  assert.equal(notList.ok, false);
  assert.equal(
    notList.findings.some((finding) => finding.code === "runtime.secrets"),
    true,
  );
});
