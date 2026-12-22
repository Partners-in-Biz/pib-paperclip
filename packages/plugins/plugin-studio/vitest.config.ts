import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// One React copy for tests that render a page (PAR-16280): the plugin does not depend on react, the UI kit does.
const kit = (pkg: string) => fileURLToPath(new URL(`../pib-plugin-ui/node_modules/${pkg}`, import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: /^react$/, replacement: kit("react") },
      { find: /^react\/(.*)$/, replacement: `${kit("react")}/$1` },
      { find: /^react-dom$/, replacement: kit("react-dom") },
      { find: /^react-dom\/(.*)$/, replacement: `${kit("react-dom")}/$1` },
      { find: /^lucide-react$/, replacement: kit("lucide-react") },
    ],
  },
  test: {
    // PAR-7244: hard cap for local/agent runs on the shared VPS; larger only on the CI runner
    maxWorkers: process.env.CI ? undefined : 4, // CI keeps pre-PR behaviour (shared Postgres); local/agent runs capped (PAR-7244)
    include: ["tests/**/*.spec.ts"],
    environment: "node",
    testTimeout: 30_000, // Postgres specs go over the 5 s default on a busy CI runner
  },
});
