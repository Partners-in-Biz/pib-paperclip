import { describe, expect, it } from "vitest";

import { createHostClientHandlers } from "../src/host-client-factory.js";
import { createTestHarness } from "../src/testing.js";
import type { PaperclipPluginManifestV1, PluginCostsByUserReport } from "../src/types.js";

// PAR-16298: ctx.costs.byUser behind costs.by-user.read, in the test harness and at the host gate.

const manifest = {
  id: "paperclip.test-costs",
  apiVersion: 1,
  version: "1.0.0",
  displayName: "Test Costs",
  description: "Test plugin",
  author: "Paperclip",
  categories: ["automation"],
  capabilities: ["costs.by-user.read"],
  entrypoints: { worker: "./worker.js" },
} satisfies PaperclipPluginManifestV1;

const team = { avgBilledCents: 0, medianBilledCents: 0, avgNotionalCents: 0, companyTotalBilledCents: 0, companyTotalNotionalCents: 0, notionalUnpricedRunCount: 0 };
const report: PluginCostsByUserReport = { activeUserCount: 2, rows: [], team: { ...team, companyTotalBilledCents: 500 } };

describe("ctx.costs.byUser in the test harness", () => {
  it("needs the capability and answers the seeded report per company", async () => {
    const without = createTestHarness({ manifest, capabilities: ["costs.read"] });
    await expect(without.ctx.costs.byUser({ companyId: "company-1" })).rejects.toThrow("costs.by-user.read");

    const harness = createTestHarness({ manifest });
    harness.seed({ costsByUser: [{ companyId: "company-1", report }] });
    expect(await harness.ctx.costs.byUser({ companyId: "company-1" })).toEqual(report);
    expect(await harness.ctx.costs.byUser({ companyId: "company-2" })).toEqual({ activeUserCount: 0, rows: [], team });
  });
});

describe("costs.byUser host gate", () => {
  const services = { costs: { byUser: async (params: { companyId: string }) => ({ ...report, activeUserCount: params.companyId === "company-1" ? 2 : -1 }) } } as never;
  const scope = { invocationScope: { companyId: "company-1" } };

  it("maps to costs.by-user.read and holds the call to the invocation's company", async () => {
    const denied = createHostClientHandlers({ pluginId: "p", capabilities: ["costs.read"], services })["costs.byUser"];
    await expect(denied({ companyId: "company-1" }, scope)).rejects.toThrow("costs.by-user.read");

    const byUser = createHostClientHandlers({ pluginId: "p", capabilities: ["costs.by-user.read"], services })["costs.byUser"];
    await expect(byUser({ companyId: "company-1" }, scope)).resolves.toMatchObject({ activeUserCount: 2 });
    await expect(byUser({ companyId: "company-2" }, scope)).rejects.toThrow(/scoped to company "company-1"/);
    await expect(byUser({ companyId: "company-1" }, {})).rejects.toThrow(/company context is required/);
    await expect(byUser({} as never, scope)).rejects.toThrow(/company context is required/);
  });
});
