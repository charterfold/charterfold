import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { PlanError, writeFileInPlace } from "../src/index.ts";

test("updates an existing file in place, preserves inode and mode, and backs up old content", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-inplace-"));
  try {
    const target = path.join(root, "opencode.json");
    writeFileSync(target, '{"model":"old"}\n', { mode: 0o640 });
    const inodeBefore = statSync(target).ino;
    const backup = path.join(root, "backups", "stamp", "opencode.json");

    const result = writeFileInPlace(target, '{"model":"new","extra":"longer"}\n', {
      backupPath: backup,
    });
    assert.equal(result.inode, inodeBefore);
    assert.equal(statSync(target).ino, inodeBefore);
    assert.equal(statSync(target).mode & 0o777, 0o640);
    assert.equal(result.mode, 0o640);
    assert.equal(readFileSync(target, "utf8"), '{"model":"new","extra":"longer"}\n');
    assert.equal(readFileSync(backup, "utf8"), '{"model":"old"}\n');
    assert.equal(statSync(backup).mode & 0o777, 0o600);
    assert.equal(statSync(path.dirname(backup)).mode & 0o777, 0o700);

    const secondBackup = path.join(root, "backups", "stamp2", "opencode.json");
    writeFileInPlace(target, "short\n", { backupPath: secondBackup });
    assert.equal(statSync(target).ino, inodeBefore);
    assert.equal(readFileSync(target, "utf8"), "short\n");
    assert.equal(readFileSync(secondBackup, "utf8"), '{"model":"new","extra":"longer"}\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("refuses missing files, symlinks, and directories without mutating", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "charterfold-inplace-safe-"));
  try {
    const missing = path.join(root, "missing.json");
    const backup = path.join(root, "backups", "missing.json");
    assert.throws(
      () => writeFileInPlace(missing, "data", { backupPath: backup }),
      PlanError,
    );
    assert.equal(existsSync(missing), false);
    assert.equal(existsSync(backup), false);

    const real = path.join(root, "real.json");
    writeFileSync(real, "real");
    const link = path.join(root, "link.json");
    symlinkSync(real, link);
    assert.throws(
      () => writeFileInPlace(link, "changed", { backupPath: path.join(root, "backups", "link.json") }),
      PlanError,
    );
    assert.equal(readFileSync(real, "utf8"), "real");

    const directory = path.join(root, "dir");
    mkdirSync(directory);
    assert.throws(
      () =>
        writeFileInPlace(directory, "changed", {
          backupPath: path.join(root, "backups", "dir.json"),
        }),
      PlanError,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
