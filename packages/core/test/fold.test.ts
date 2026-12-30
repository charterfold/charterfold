import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { compareFindings, FoldInputError, loadFold } from "../src/index.ts";

const SOUL = "# Charter\n";
const JOB_PROMPT = "# Job\n";
const MODEL_POLICY = `apiVersion: policy/v1alpha1
kind: ModelPolicy
shared:
  model: provider/example-model
`;

function validSpec(name: string): string {
  return `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: ${name}
  repo: example/examplebot
  githubIdentity: examplebot
runtime:
  adapter: orca
  placement: host:worker-1
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
  jobs:
    - name: daily-review
      schedule: "0 10 * * *"
      prompt: prompts/daily-review.md
monitoring:
  staleRunMinutes: 360
  alerts: [webhook:ops]
`;
}

function withFold(files: Record<string, string>, callback: (root: string) => void): void {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-core-"));
  try {
    const allFiles = { "model-policy.yaml": MODEL_POLICY, ...files };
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

test("loads a valid fold and resolves prompts", () => {
  withFold(
    {
      "bots/examplebot.yaml": validSpec("examplebot"),
      "prompts/SOUL.md": SOUL,
      "prompts/daily-review.md": JOB_PROMPT,
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, true);
      assert.deepEqual(fold.findings, []);
      assert.deepEqual(fold.botFiles, ["bots/examplebot.yaml"]);
      assert.equal(fold.bots.length, 1);

      const bot = fold.bots[0];
      const rootReal = realpathSync.native(root);
      assert.equal(bot.name, "examplebot");
      assert.equal(bot.spec.metadata.repo, "example/examplebot");
      assert.equal(bot.spec.runtime.adapter, "orca");
      assert.equal(bot.spec.modelPolicy, "shared");
      assert.equal(bot.spec.prompts.jobs[0].schedule, "0 10 * * *");
      assert.equal(bot.prompts.charter.declared, "prompts/SOUL.md");
      assert.equal(bot.prompts.charter.path, path.join(rootReal, "prompts/SOUL.md"));
      assert.equal(bot.prompts.jobs[0].prompt.path, path.join(rootReal, "prompts/daily-review.md"));
    },
  );
});

test("accepts a model policy exception", () => {
  const spec = validSpec("examplebot").replace(
    "modelPolicy: shared",
    "modelPolicy:\n  model: provider/example-model",
  );
  withFold(
    {
      "bots/examplebot.yaml": spec,
      "prompts/SOUL.md": SOUL,
      "prompts/daily-review.md": JOB_PROMPT,
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, true);
      assert.deepEqual(fold.bots[0].spec.modelPolicy, { model: "provider/example-model" });
    },
  );
});

test("accepts minimal specs with optional fields omitted", () => {
  const minimal = `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
runtime:
  adapter: docker
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
`;
  withFold({"bots/examplebot.yaml": minimal, "prompts/SOUL.md": SOUL}, (root) => {
    const fold = loadFold(root);
    assert.equal(fold.ok, true);
    const bot = fold.bots[0];
    assert.equal(bot.spec.runtime.placement, undefined);
    assert.deepEqual(bot.spec.prompts.jobs, []);
    assert.equal(bot.spec.monitoring, undefined);
    assert.equal(bot.prompts.charter.path, path.join(realpathSync.native(root), "prompts/SOUL.md"));
  });
});

test("discovers bot files in sorted order", () => {
  withFold(
    {
      "bots/zeta.yaml": validSpec("zeta"),
      "bots/alpha.yaml": validSpec("alpha"),
      "prompts/SOUL.md": SOUL,
      "prompts/daily-review.md": JOB_PROMPT,
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, true);
      assert.deepEqual(fold.botFiles, ["bots/alpha.yaml", "bots/zeta.yaml"]);
      assert.deepEqual(
        fold.bots.map((bot) => bot.name),
        ["alpha", "zeta"],
      );
    },
  );
});

test("reports all structural errors, sorted deterministically", () => {
  const bad = `apiVersion: bots/v2
kind: Thing
metadata:
  name: otherbot
  repo: ""
runtime:
  adapter: "Bad Adapter"
modelPolicy: nope
prompts:
  charter: ""
  jobs:
    - name: Bad/Name
      schedule: "61 * * * *"
      prompt: ""
    - name: dup
      schedule: "0 0 * * *"
      prompt: prompts/daily-review.md
    - name: dup
      schedule: "0 0 * * *"
      prompt: prompts/daily-review.md
monitoring:
  staleRunMinutes: 0
  alerts: [""]
`;
  withFold(
    {
      "bots/examplebot.yaml": bad,
      "prompts/daily-review.md": JOB_PROMPT,
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, false);
      assert.equal(fold.bots.length, 0);

      const codes = new Set(fold.findings.map((finding) => finding.code));
      for (const expected of [
        "spec.api-version",
        "spec.kind",
        "spec.metadata.name-mismatch",
        "spec.metadata.repo",
        "runtime.adapter",
        "spec.model-policy",
        "spec.prompts.charter",
        "job.name",
        "job.schedule",
        "job.prompt",
        "job.duplicate-name",
        "spec.monitoring.staleRunMinutes",
        "spec.monitoring.alerts",
      ]) {
        assert.equal(codes.has(expected), true, `expected finding ${expected}`);
      }

      assert.deepEqual(fold.findings, [...fold.findings].sort(compareFindings));
      assert.deepEqual(loadFold(root).findings, fold.findings);
      assert.equal(
        fold.findings.every((finding) => finding.severity === "error"),
        true,
      );
    },
  );
});

test("rejects duplicate bot names across spec files", () => {
  withFold(
    {
      "bots/same.yaml": validSpec("same"),
      "bots/same.yml": validSpec("same"),
      "prompts/SOUL.md": SOUL,
      "prompts/daily-review.md": JOB_PROMPT,
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, false);
      assert.equal(fold.bots.length, 1);
      assert.deepEqual(fold.botFiles, ["bots/same.yaml", "bots/same.yml"]);
      assert.equal(
        fold.findings.some((finding) => finding.code === "spec.metadata.duplicate-name"),
        true,
      );
    },
  );
});

test("reports missing prompts on a structurally valid bot", () => {
  withFold({"bots/examplebot.yaml": validSpec("examplebot")}, (root) => {
    const fold = loadFold(root);
    assert.equal(fold.ok, false);
    assert.equal(fold.bots.length, 1);
    assert.equal(fold.bots[0].prompts.charter.path, null);
    assert.equal(fold.bots[0].prompts.jobs[0].prompt.path, null);
    const missing = fold.findings.filter((finding) => finding.code === "prompt.missing");
    assert.equal(missing.length, 2);
    assert.deepEqual(
      missing.map((finding) => finding.field),
      ["prompts.charter", "prompts.jobs[0].prompt"],
    );
  });
});

test("rejects absolute and escaping prompt paths", () => {
  const absolute = validSpec("examplebot").replace("prompts/SOUL.md", "/etc/hosts");
  const escaping = validSpec("examplebot").replace("prompts/SOUL.md", "../outside.md");
  withFold(
    {
      "bots/examplebot.yaml": absolute,
      "prompts/daily-review.md": JOB_PROMPT,
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, false);
      assert.equal(fold.bots[0].prompts.charter.path, null);
      assert.equal(
        fold.findings.some(
          (finding) =>
            finding.code === "prompt.absolute" && finding.field === "prompts.charter",
        ),
        true,
      );
    },
  );
  withFold(
    {
      "bots/examplebot.yaml": escaping,
      "prompts/daily-review.md": JOB_PROMPT,
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, false);
      assert.equal(fold.bots[0].prompts.charter.path, null);
      assert.equal(
        fold.findings.some(
          (finding) =>
            finding.code === "prompt.outside-root" && finding.field === "prompts.charter",
        ),
        true,
      );
    },
  );
});

test("rejects symlinks that resolve outside the fold root", () => {
  const outsideDir = mkdtempSync(path.join(os.tmpdir(), "charterfold-outside-"));
  const outsideFile = path.join(outsideDir, "outside.md");
  writeFileSync(outsideFile, "outside");
  try {
    withFold(
      {
        "bots/examplebot.yaml": validSpec("examplebot").replace(
          "prompts/SOUL.md",
          "prompts/link.md",
        ),
        "prompts/daily-review.md": JOB_PROMPT,
      },
      (root) => {
        symlinkSync(outsideFile, path.join(root, "prompts", "link.md"));
        const fold = loadFold(root);
        assert.equal(fold.ok, false);
        assert.equal(fold.bots[0].prompts.charter.path, null);
        assert.equal(
          fold.findings.some(
            (finding) =>
              finding.code === "prompt.outside-root" && finding.field === "prompts.charter",
          ),
          true,
        );
      },
    );
  } finally {
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test("rejects a prompt path that is not a regular file", () => {
  withFold(
    {
      "bots/examplebot.yaml": validSpec("examplebot"),
      "prompts/SOUL.md/keep.txt": "directory placeholder",
      "prompts/daily-review.md": JOB_PROMPT,
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, false);
      assert.equal(fold.bots[0].prompts.charter.path, null);
      assert.equal(
        fold.findings.some(
          (finding) =>
            finding.code === "prompt.not-file" && finding.field === "prompts.charter",
        ),
        true,
      );
    },
  );
});

test("accepts forge-neutral metadata and legacy GitHub identity aliases", () => {
  const spec = (metadata: string) => `apiVersion: bots/v1alpha1
kind: Bot
metadata:
${metadata}
runtime:
  adapter: docker
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
`;
  withFold(
    {
      "bots/forgebot.yaml": spec(`  name: forgebot
  repo: example/forgebot
  forge: forgejo
  gitHost: git.example.invalid
  identity: forgebot`),
      "bots/noforgebot.yaml": spec(`  name: noforgebot`),
      "prompts/SOUL.md": SOUL,
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, true);
      const forgeBot = fold.bots.find((bot) => bot.name === "forgebot");
      assert.equal(forgeBot?.spec.metadata.forge, "forgejo");
      assert.equal(forgeBot?.spec.metadata.gitHost, "git.example.invalid");
      assert.equal(forgeBot?.spec.metadata.identity, "forgebot");
      assert.equal(forgeBot?.spec.metadata.githubIdentity, undefined);
      const noForge = fold.bots.find((bot) => bot.name === "noforgebot");
      assert.equal(noForge?.spec.metadata.repo, undefined);
      assert.equal(noForge?.spec.metadata.identity, undefined);
    },
  );
  withFold(
    {
      "bots/examplebot.yaml": validSpec("examplebot"),
      "prompts/SOUL.md": SOUL,
      "prompts/daily-review.md": JOB_PROMPT,
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, true);
      assert.equal(fold.bots[0].spec.metadata.githubIdentity, "examplebot");
    },
  );
});

test("rejects malformed forge-neutral metadata and conflicting identities", () => {
  const spec = (metadata: string) => `apiVersion: bots/v1alpha1
kind: Bot
metadata:
  name: examplebot
${metadata}
runtime:
  adapter: docker
modelPolicy: shared
prompts:
  charter: prompts/SOUL.md
`;
  withFold(
    {
      "bots/examplebot.yaml": spec(`  forge: "Bad Forge"
  gitHost: "bad host"
  githubIdentity: one
  identity: two`),
      "prompts/SOUL.md": SOUL,
    },
    (root) => {
      const fold = loadFold(root);
      assert.equal(fold.ok, false);
      const codes = fold.findings.map((finding) => finding.code);
      assert.ok(codes.includes("spec.metadata.forge"));
      assert.ok(codes.includes("spec.metadata.gitHost"));
      assert.ok(codes.includes("spec.metadata.identity-conflict"));
    },
  );
});

test("reports missing bots directory, empty bots directory, and bad YAML", () => {
  withFold({"prompts/SOUL.md": SOUL}, (root) => {
    const fold = loadFold(root);
    assert.equal(fold.ok, false);
    assert.equal(fold.findings[0].code, "fold.bots-missing");
  });

  withFold({"bots/.keep": ""}, (root) => {
    const fold = loadFold(root);
    assert.equal(fold.ok, true);
    assert.equal(fold.bots.length, 0);
    assert.equal(fold.findings.length, 1);
    assert.equal(fold.findings[0].code, "fold.no-bots");
    assert.equal(fold.findings[0].severity, "warning");
  });

  withFold({"bots/examplebot.yaml": "apiVersion: [unterminated\n"}, (root) => {
    const fold = loadFold(root);
    assert.equal(fold.ok, false);
    assert.equal(
      fold.findings.some((finding) => finding.code === "spec.yaml-error"),
      true,
    );
  });

  withFold({"bots/examplebot.yaml": "- just\n- a list\n"}, (root) => {
    const fold = loadFold(root);
    assert.equal(fold.ok, false);
    assert.equal(
      fold.findings.some((finding) => finding.code === "spec.not-object"),
      true,
    );
  });
});

test("throws FoldInputError for missing or non-directory roots", () => {
  const missing = path.join(os.tmpdir(), `charterfold-missing-${process.pid}`);
  assert.throws(() => loadFold(missing), FoldInputError);

  const file = path.join(os.tmpdir(), `charterfold-file-${process.pid}.txt`);
  writeFileSync(file, "not a directory");
  try {
    assert.equal(readFileSync(file, "utf8"), "not a directory");
    assert.throws(() => loadFold(file), FoldInputError);
  } finally {
    rmSync(file, { force: true });
  }
});
