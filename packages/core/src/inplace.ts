import {
  chmodSync,
  closeSync,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { PlanError } from "./plan.ts";
import { isOutside } from "./util.ts";

export interface InPlaceWriteOptions {
  /** Backup destination for the previous file contents (written mode 0600). */
  backupPath: string;
  /** Optional mode to set after writing; defaults to preserving the existing mode. */
  mode?: number;
}

export interface InPlaceWriteResult {
  path: string;
  inode: number;
  bytes: number;
  mode: number;
  backupPath: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Update an existing file in place by truncating and writing through the same
 * inode, so single-file bind mounts keep the container's open file handle.
 * The previous content is backed up first and the original mode is preserved.
 * Missing files, directories and symlinks are refused without mutation.
 */
export function writeFileInPlace(
  file: string,
  data: string | Buffer,
  options: InPlaceWriteOptions,
): InPlaceWriteResult {
  const target = path.resolve(file);
  const backup = path.resolve(options.backupPath);
  if (target === backup) {
    throw new PlanError("In-place write backup path must differ from the target file");
  }

  let stats;
  try {
    stats = lstatSync(target);
  } catch (error) {
    throw new PlanError(
      `Cannot update missing file in place: ${path.basename(target)} (${errorMessage(error)})`,
    );
  }
  if (stats.isSymbolicLink()) {
    throw new PlanError(`Refusing to update a symlink in place: ${path.basename(target)}`);
  }
  if (!stats.isFile()) {
    throw new PlanError(`Refusing to update a non-regular file in place: ${path.basename(target)}`);
  }

  const buffer = Buffer.isBuffer(data) ? Buffer.from(data) : Buffer.from(data, "utf8");
  const oldContent = readFileSync(target);
  const mode = options.mode ?? stats.mode & 0o777;

  const backupDir = path.dirname(backup);
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  if (!isOutside(backupDir, backup)) {
    chmodSync(backupDir, 0o700);
  }
  writeFileSync(backup, oldContent, { mode: 0o600 });
  chmodSync(backup, 0o600);

  let fd: number;
  try {
    // r+ opens without O_CREAT and keeps the existing inode.
    fd = openSync(target, "r+");
  } catch (error) {
    throw new PlanError(
      `Cannot open file for in-place update: ${path.basename(target)} (${errorMessage(error)})`,
    );
  }

  try {
    ftruncateSync(fd, 0);
    let offset = 0;
    while (offset < buffer.length) {
      const written = writeSync(fd, buffer, offset, buffer.length - offset, offset);
      if (written <= 0) throw new Error("short write");
      offset += written;
    }
    fchmodSync(fd, mode);
    fsyncSync(fd);
    const after = fstatSync(fd);
    if (after.ino !== stats.ino) {
      throw new Error("inode changed during in-place write");
    }
  } catch (error) {
    // Best-effort restoration of the previous bytes before surfacing the error.
    try {
      ftruncateSync(fd, 0);
      if (oldContent.length > 0) writeSync(fd, oldContent, 0, oldContent.length, 0);
      fsyncSync(fd);
    } catch {
      // The original failure is more useful than a restore failure.
    }
    closeSync(fd);
    throw new PlanError(
      `Cannot write file in place: ${path.basename(target)} (${errorMessage(error)})`,
    );
  }
  closeSync(fd);

  return {
    path: target,
    inode: stats.ino,
    bytes: buffer.length,
    mode,
    backupPath: backup,
  };
}
