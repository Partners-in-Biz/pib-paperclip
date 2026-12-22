import { describe, expect, it } from "vitest";
import manifest from "../src/manifest.js";

describe("Decisions spend rollup (PAR-21597)", () => {
  it("declares finance.events.create, the nightly job and the kill switch setting", () => {
    expect(manifest.capabilities).toContain("finance.events.create");
    expect(manifest.jobs).toContainEqual(expect.objectContaining({ jobKey: "decisions-spend-rollup", schedule: "15 1 * * *" }));
    const props = (manifest.instanceConfigSchema as { properties: Record<string, { type?: string; default?: unknown }> }).properties;
    expect(props.decisionsRollupEnabled).toMatchObject({ type: "boolean", default: true });
  });
});
