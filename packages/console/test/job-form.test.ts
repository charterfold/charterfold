import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildJobCreateRequest,
  defaultPromptPath,
  emptyJobDraft,
  isValidCron,
  parsePrecheckArgs,
  validateJobCreateDraft,
} from "../src/jobForm.ts";
import type { JobCreateDraft } from "../src/jobForm.ts";

function validDraft(overrides: Partial<JobCreateDraft> = {}): JobCreateDraft {
  const draft = emptyJobDraft();
  draft.job = "nightly-audit";
  draft.schedule = "0 3 * * *";
  draft.prompt = "prompts/nightly-audit.md";
  draft.promptContent = "# Audit\n";
  return { ...draft, ...overrides };
}

test("defaultPromptPath derives a confined prompt file from the job name", () => {
  assert.equal(defaultPromptPath("Nightly Audit"), "prompts/nightly-audit.md");
  assert.equal(defaultPromptPath("weekly-digest (Mon)"), "prompts/weekly-digest-mon.md");
  assert.equal(defaultPromptPath(""), "");
  assert.equal(defaultPromptPath("!!!"), "");
});

test("isValidCron mirrors the 5-field cron contract", () => {
  assert.equal(isValidCron("0 9 * * *"), true);
  assert.equal(isValidCron("*/15 0-23 1,15 * 1-5"), true);
  assert.equal(isValidCron("0 9 * *"), false);
  assert.equal(isValidCron("60 9 * * *"), false);
  assert.equal(isValidCron("nope * * * *"), false);
});

test("validateJobCreateDraft accepts a complete draft and reports field errors", () => {
  assert.deepEqual(validateJobCreateDraft(validDraft(), []), []);

  const errors = validateJobCreateDraft(
    {
      ...emptyJobDraft(),
      job: "existing",
      prompt: "../outside.md",
      promptContent: "",
      precheckCommand: "",
      precheckArgs: "--version",
      precheckTimeoutSeconds: "0",
      timezone: "Not/AZone",
      agent: "Bad Agent",
      model: "bad model",
      effort: "HIGH!",
    },
    [{ name: "existing", prompt: "prompts/existing.md" }],
  );
  assert.ok(errors.some((message) => message.includes("already exists")));
  assert.ok(errors.some((message) => message.includes("Schedule is required")));
  assert.ok(errors.some((message) => message.includes("Prompt path must be a relative path")));
  assert.ok(errors.some((message) => message.includes("Prompt content is required")));
  assert.ok(errors.some((message) => message.includes("timezone")));
  assert.ok(errors.some((message) => message.includes("Agent must be a lowercase identifier")));
  assert.ok(errors.some((message) => message.includes("Model must be a safe")));
  assert.ok(errors.some((message) => message.includes("Effort must be a lowercase identifier")));
  assert.ok(errors.some((message) => message.includes("Precheck command is required")));
  assert.ok(errors.some((message) => message.includes("Precheck timeout")));
});

test("validateJobCreateDraft rejects duplicate job names, prompt collisions, and shell prechecks", () => {
  const errors = validateJobCreateDraft(
    validDraft({
      job: "daily-review",
      schedule: "0 4 * *",
      prompt: "./prompts/shared.md",
      precheckCommand: "bash",
    }),
    [
      { name: "daily-review", prompt: "prompts/daily-review.md" },
      { name: "weekly", prompt: "prompts/shared.md" },
    ],
  );
  assert.ok(errors.some((message) => message.includes('Job "daily-review" already exists')));
  assert.ok(errors.some((message) => message.includes("Invalid 5-field cron")));
  assert.ok(errors.some((message) => message.includes('already used by job "weekly"')));
  assert.ok(errors.some((message) => message.includes("shell-free executable")));
});

test("buildJobCreateRequest trims fields and omits defaults and empty optionals", () => {
  const payload = buildJobCreateRequest("examplebot", validDraft());
  assert.deepEqual(payload, {
    action: "create",
    bot: "examplebot",
    job: "nightly-audit",
    schedule: "0 3 * * *",
    prompt: "prompts/nightly-audit.md",
    promptContent: "# Audit\n",
  });
});

test("buildJobCreateRequest includes overrides, precheck args, and explicit disabled state", () => {
  const payload = buildJobCreateRequest(
    "examplebot",
    validDraft({
      timezone: "Etc/UTC",
      agent: "opencode",
      model: "provider/job-model",
      effort: "high",
      runsIn: "existing",
      enabled: false,
      precheckCommand: "npx",
      precheckArgs: "--version\n  --json  \n\n",
      precheckTimeoutSeconds: "30",
    }),
  );
  assert.deepEqual(payload, {
    action: "create",
    bot: "examplebot",
    job: "nightly-audit",
    schedule: "0 3 * * *",
    prompt: "prompts/nightly-audit.md",
    promptContent: "# Audit\n",
    timezone: "Etc/UTC",
    agent: "opencode",
    model: "provider/job-model",
    effort: "high",
    runsIn: "existing",
    enabled: false,
    precheck: { command: "npx", args: ["--version", "--json"], timeoutSeconds: 30 },
  });
  assert.deepEqual(parsePrecheckArgs("--flag value\n--other"), ["--flag value", "--other"]);
});
