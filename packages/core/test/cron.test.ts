import assert from "node:assert/strict";
import { test } from "node:test";
import { isValidCron } from "../src/index.ts";

test("isValidCron accepts valid 5-field schedules", () => {
  const valid = [
    "0 10 * * *",
    "*/15 * * * *",
    "0 0 1,15 * 1-5",
    "5/10 0-23/2 * * *",
    "0 0 * * 7",
    "0,30 8-18/2 1-10 1-12 0",
  ];
  for (const expression of valid) {
    assert.equal(isValidCron(expression), true, expression);
  }
});

test("isValidCron rejects malformed or out-of-range schedules", () => {
  const invalid = [
    "",
    "* * * *",
    "* * * * * *",
    "60 * * * *",
    "* 24 * * *",
    "* * 0 * *",
    "* * 32 * *",
    "* * * 0 *",
    "* * * 13 *",
    "* * * * 8",
    "*/0 * * * *",
    "5-2 * * * *",
    "a * * * *",
    "1,,2 * * * *",
    "1/2/3 * * * *",
  ];
  for (const expression of invalid) {
    assert.equal(isValidCron(expression), false, expression);
  }
});
