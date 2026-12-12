import { afterEach, describe, expect, it, vi } from "vitest";
import {
  __resetEmbeddedPostgresTemplateStateForTests,
  getEmbeddedPostgresTestSupport,
} from "./test-embedded-postgres.js";

describe("getEmbeddedPostgresTestSupport as root", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    __resetEmbeddedPostgresTemplateStateForTests();
  });

  it("reports unsupported instead of starting initdb when running as uid 0", async () => {
    vi.stubEnv("PAPERCLIP_TEST_POSTGRES_ADMIN_URL", "");
    const original = process.getuid;
    process.getuid = () => 0;
    try {
      const support = await getEmbeddedPostgresTestSupport();
      expect(support.supported).toBe(false);
      expect(support.reason).toMatch(/root/);
    } finally {
      process.getuid = original;
      vi.unstubAllEnvs();
    }
  });
});
