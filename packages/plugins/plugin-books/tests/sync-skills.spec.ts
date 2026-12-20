import { describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";

describe("books.sync-skills", () => {
  it("answers { results: [...] } so the deploy runner accepts it", async () => {
    const harness = createTestHarness({ manifest });
    await plugin.definition.setup(harness.ctx);
    const out = await harness.performAction<{ results: unknown }>(
      "books.sync-skills",
      { companyId: "co" },
      { companyId: "co", actor: { type: "agent", agentId: "a", runId: "r" } as never },
    );
    expect(Array.isArray(out.results)).toBe(true);
  });
});
