import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Bound at load so later spies on `fs` cannot break exit-time cleanup.
const { openSync, fchmodSync, closeSync, readdirSync, rmSync, constants } = fs;

/**
 * Remove a temp tree that may hold read-only files or 0555 directories.
 * chmods directories u+rwx first (fd-based, never following symlinks), then
 * removes the tree. A missing path is fine.
 */
export function removeTempTreeWritable(root: string) {
  const makeWritable = (directory: string) => {
    let fd: number;
    try { fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return;
      throw error;
    }
    try { fchmodSync(fd, 0o700); }
    finally { closeSync(fd); }
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) makeWritable(path.join(directory, entry.name));
    }
  };
  makeWritable(root);
  rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
}

export function createIsolatedTestHome(parent: string = os.tmpdir()) {
  const { mkdtempSync, lstatSync } = fs;
  const home = mkdtempSync(path.join(parent, "paperclip-vitest-home-"));
  const identity = lstatSync(home);
  const cleanup = () => {
    let current;
    try { current = lstatSync(home); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) {
      throw new Error("Refusing to clean a replaced isolated test home");
    }
    removeTempTreeWritable(home);
  };
  return { home, cleanup };
}
