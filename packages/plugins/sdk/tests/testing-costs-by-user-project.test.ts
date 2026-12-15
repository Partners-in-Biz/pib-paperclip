import { describe, expect, it } from "vitest";

import { createHostClientHandlers } from "../src/host-client-factory.js";
import { createTestHarness } from "../src/testing.js";
import type { PaperclipPluginManifestV1, PluginCostsByUserProjectReport } from "../src/types.js";

// PAR-20142: ctx.costs.byUserProject behind costs.by-user.read, in the test harness and at the host gate.

const manifest = {
  id: "paperclip.test-costs-projects",
  apiVersion: 1,
  version: "1.0.0",
  displayName: "Test Costs Projects",
  description: "Test plugin",
  author: "Paperclip",
  categories: ["automation"],
  capabilities: ["costs.by-user.read"],
  entrypoints: { worker: "./worker.js" },
} satisfies PaperclipPluginManifestV1;

const team = { avgBilledCents: 0, medianBilledCents: 0, avgNotionalCents: 0, companyTotalBilledCents: 0, companyTotalNotionalCents: 0, notionalUnpricedRunCount: 0 };
const report: PluginCostsByUserProjectReport = {
  members: { activeUserCount: 2, rows: [], team },
  projects: [],
  projectPrior: [{ projectId: "project-1", projectName: "Alpha", costCents: 7, costCentsExact: "7.0000000" }],
};

describe("ctx.costs.byUserProject in the test harness", () => {
  it("needs the capability and answers the seeded report per company", async () => {
    const without = createTestHarness({ manifest, capabilities: ["costs.read"] });
    await expect(without.ctx.costs.byUserProject({ companyId: "company-1" })).rejects.toThrow("costs.by-user.read");

    const harness = createTestHarness({ manifest });
    harness.seed({ costsByUserProject: [{ companyId: "company-1", report }] });
    expect(await harness.ctx.costs.byUserProject({ companyId: "company-1" })).toEqual(report);
    expect(await harness.ctx.costs.byUserProject({ companyId: "company-2" })).toEqual({
      members: { activeUserCount: 0, rows: [], team }, projects: [], projectPrior: [],
    });
  });
});

describe("costs.byUserProject host gate", () => {
  const services = { costs: { byUserProject: async (params: { companyId: string }) => ({ ...report, projects: params.companyId === "company-1" ? [] : null }) } } as never;
  const scope = { invocationScope: { companyId: "company-1" } };

  it("maps to costs.by-user.read and holds the call to the invocation's company", async () => {
    const denied = createHostClientHandlers({ pluginId: "p", capabilities: ["costs.read"], services })["costs.byUserProject"];
    await expect(denied({ companyId: "company-1" }, scope)).rejects.toThrow("costs.by-user.read");

    const byUserProject = createHostClientHandlers({ pluginId: "p", capabilities: ["costs.by-user.read"], services })["costs.byUserProject"];
    await expect(byUserProject({ companyId: "company-1" }, scope)).resolves.toMatchObject({ projects: [] });
    await expect(byUserProject({ companyId: "company-2" }, scope)).rejects.toThrow(/scoped to company "company-1"/);
    await expect(byUserProject({ companyId: "company-1" }, {})).rejects.toThrow(/company context is required/);
    await expect(byUserProject({} as never, scope)).rejects.toThrow(/company context is required/);
  });
});
