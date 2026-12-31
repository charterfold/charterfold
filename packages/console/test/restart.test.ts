import assert from "node:assert/strict";
import { test } from "node:test";
import { formatRestartTime } from "../src/restart.ts";

test("formats restart timestamps as UTC HH:MM and preserves invalid input", () => {
  assert.equal(formatRestartTime("2026-12-30T19:42:10.000Z"), "19:42 UTC");
  assert.equal(formatRestartTime("not-a-date"), "not-a-date");
});
