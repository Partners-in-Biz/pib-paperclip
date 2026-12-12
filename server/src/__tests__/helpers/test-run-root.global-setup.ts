import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeTempTreeWritable } from "./isolated-test-home.js";

// Vitest ends fork workers with a signal, so worker `exit` hooks never run.
// The main process owns one run root; workers create their isolated homes
// under it (see setup-supertest.ts) and this teardown removes it, chmod-first.
export const TEST_RUN_ROOT_ENV = "PAPERCLIP_VITEST_RUN_ROOT";

export default function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "paperclip-vitest-run-"));
  process.env[TEST_RUN_ROOT_ENV] = root;
  return () => {
    delete process.env[TEST_RUN_ROOT_ENV];
    removeTempTreeWritable(root);
  };
}
