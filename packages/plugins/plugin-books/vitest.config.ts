import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    maxWorkers: process.env.CI ? 8 : 4,
    include: ["tests/**/*.spec.{ts,tsx}"],
    environment: "node",
    testTimeout: 30_000, // Postgres specs go over the 5 s default on a busy CI runner
  },
});
