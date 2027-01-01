import assert from "node:assert/strict";
import { test } from "node:test";
import {
  formatRuntimeCheckedAt,
  runtimeCardTitle,
  runtimeErrorText,
  runtimeRunningSummary,
  runtimeStepFailure,
  type OrcaRuntimeStatusView,
  type OrcaRuntimeUpdateResultView,
} from "../src/orcaRuntime.ts";

function status(overrides: Partial<OrcaRuntimeStatusView> = {}): OrcaRuntimeStatusView {
  return {
    ok: true,
    supported: true,
    warnings: [],
    latestVersion: "1.4.329",
    targetVersion: "1.4.329",
    targetSource: "latest",
    lastAppliedVersion: "1.4.293",
    releaseError: null,
    updateAvailable: true,
    upToDate: false,
    checkedAt: "2027-01-01T12:00:00.000Z",
    base: null,
    bots: [
      {
        name: "examplebot",
        container: "examplebot-orca",
        image: "example/orca-server-examplebot",
        tag: "example/orca-server-examplebot:1.4.329",
        context: "bots/examplebot/image",
        dockerfile: "examplebot-Dockerfile",
        composeFile: "bots/examplebot/docker-compose.yaml",
        composeService: "orca",
        running: true,
        runningVersion: "1.4.293",
        runningImage: "example/orca-server-examplebot:1.4.293",
        targetVersion: "1.4.329",
        updateNeeded: true,
        models: ["provider/example-model"],
        warnings: [],
      },
    ],
    ...overrides,
  };
}

test("runtime status formatting summarizes versions, checks and states", () => {
  assert.equal(formatRuntimeCheckedAt("2027-01-01T12:00:00.000Z", Date.parse("2027-01-01T12:00:05Z")), "checked just now");
  assert.equal(formatRuntimeCheckedAt("2027-01-01T12:00:00.000Z", Date.parse("2027-01-01T12:02:00Z")), "checked 2 min ago");
  assert.equal(runtimeRunningSummary(status().bots), "1.4.293");
  assert.equal(
    runtimeRunningSummary([
      ...status().bots,
      { ...status().bots[0], name: "otherbot", runningVersion: "1.4.329" },
    ]),
    "mixed (1.4.293, 1.4.329)",
  );
  assert.match(runtimeCardTitle(status(), false, null), /Update available · Orca 1\.4\.329/);
  assert.match(
    runtimeCardTitle(
      status({ updateAvailable: false, upToDate: true }),
      false,
      null,
    ),
    /All 1 bot on Orca 1\.4\.329/,
  );
  assert.equal(runtimeCardTitle(status({ supported: false, reason: "no root" }), false, null), "Runtime updates unavailable");
});

test("runtime failure helpers surface failed step, bot and rollback message", () => {
  const result: OrcaRuntimeUpdateResultView = {
    ok: false,
    preview: false,
    supported: true,
    targetVersion: "1.4.329",
    fromVersion: "1.4.293",
    base: { image: "example/orca-server", tag: "example/orca-server:1.4.329", built: true, backupPath: null },
    bots: [],
    steps: [
      { step: "verify", status: "failed", bot: "examplebot", message: "missing model" },
    ],
    error: "Orca runtime update failed at verify for bot \"examplebot\": missing model; rollback succeeded",
    rollback: {
      attempted: true,
      succeeded: true,
      restoredBots: ["examplebot"],
      failedBots: [],
      tarballRestored: true,
      manifestRestored: true,
      errors: [],
    },
  };
  const failure = runtimeStepFailure(result);
  assert.equal(failure?.step, "verify");
  assert.equal(failure?.bot, "examplebot");
  assert.match(runtimeErrorText(result), /missing model/);
});
