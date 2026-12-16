import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { applyPerRunTempDir } from "./run-tmpdir.js";

const SHARED = "/home/paperclip/.cache/hermes-gateway-tmp";

describe("applyPerRunTempDir", () => {
  it("overrides a configured shared TMPDIR with the run scratch dir", () => {
    const env: Record<string, string> = { TMPDIR: SHARED, TEMP: SHARED, PAPERCLIP_TMPDIR: "/tmp/run-a" };
    applyPerRunTempDir(env);
    expect(env.TMPDIR).toBe("/tmp/run-a");
    expect(env.TEMP).toBe("/tmp/run-a");
    expect(env.TMP).toBe("/tmp/run-a");
  });

  it("leaves env alone when the run has no scratch dir", () => {
    const env: Record<string, string> = { TMPDIR: SHARED };
    applyPerRunTempDir(env);
    expect(env.TMPDIR).toBe(SHARED);
  });

  it("two runs get different TMPDIRs and files are not visible across them", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "par-20124-"));
    try {
      const a = path.join(root, "run-a");
      const b = path.join(root, "run-b");
      fs.mkdirSync(a);
      fs.mkdirSync(b);
      const envA: Record<string, string> = { TMPDIR: SHARED, PAPERCLIP_TMPDIR: a };
      const envB: Record<string, string> = { TMPDIR: SHARED, PAPERCLIP_TMPDIR: b };
      applyPerRunTempDir(envA);
      applyPerRunTempDir(envB);
      expect(envA.TMPDIR).not.toBe(envB.TMPDIR);
      fs.writeFileSync(path.join(envA.TMPDIR, "gt"), "token-a");
      expect(fs.existsSync(path.join(envB.TMPDIR, "gt"))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
