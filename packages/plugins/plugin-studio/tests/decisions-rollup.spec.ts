import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import manifest from "../src/manifest.js";

// PAR-21483 T3b: Studio QA calls Gemini Decisions and its spend is counted by the nightly rollup. It must not also
// write a credit_ledger row (which `sync-finance` would send), or the same call would reach Finance twice.
describe("Decisions spend rollup (PAR-21597)", () => {
  it("declares the nightly job, the capability and the kill switch", () => {
    expect(manifest.capabilities).toContain("finance.events.create");
    expect(manifest.jobs).toContainEqual(expect.objectContaining({ jobKey: "decisions-spend-rollup", schedule: "15 1 * * *" }));
    const props = (manifest.instanceConfigSchema as { properties: Record<string, { type?: string; default?: unknown }> }).properties;
    expect(props.decisionsRollupEnabled).toMatchObject({ type: "boolean", default: true });
  });

  it("QA writes no credit ledger row, so the QA Gemini spend reaches Finance only through the rollup", () => {
    const qa = readFileSync(new URL("../src/qa.ts", import.meta.url), "utf8");
    expect(qa).not.toMatch(/credit_ledger|ledger\.js|recordCredit|insertLedger/);
  });
});
