import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    maxWorkers: process.env.CI ? 8 : 4,
    include: ["tests/**/*.spec.{ts,tsx}"],
    environment: "node",
  },
});
