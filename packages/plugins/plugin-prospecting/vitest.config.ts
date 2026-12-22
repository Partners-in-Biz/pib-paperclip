import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // PAR-7244: hard cap for local/agent runs on the shared VPS; larger only on the CI runner
    maxWorkers: process.env.CI ? 8 : 4,
    include: ["tests/**/*.spec.ts"],
    environment: "node",
    // The Postgres specs take under 1 s alone but went over the 5 s default on a busy CI runner; a timed-out one keeps
    // writing rows and breaks the next tests.
    testTimeout: 30_000,
  },
});
