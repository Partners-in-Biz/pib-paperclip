import { describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { accessCompanyScope, accessGrantScope } from "@partnersinbiz/pib-plugin-kit";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";

const COMPANY = "a1700000-0000-4000-8000-000000000001";
const OWNER = "a1700000-0000-4000-8000-000000000011";
const EMP = "a1700000-0000-4000-8000-000000000012";

describe("scoped employee Cockpit (Overview + personal Daily Paper)", () => {
  async function boot() {
    const harness = createTestHarness({ manifest });
    const at = new Date().toISOString();
    const member = (userId: string, role: string) => ({
      id: `m-${userId}`,
      companyId: COMPANY,
      principalType: "user" as const,
      principalId: userId,
      status: "active" as const,
      membershipRole: role,
      grants: [],
      createdAt: at,
      updatedAt: at,
    });
    harness.seed({
      companies: [{ id: COMPANY, name: "Partners in Biz", issuePrefix: "PAR", status: "active" } as never],
      accessMembers: [member(OWNER, "owner"), member(EMP, "operator")],
      issues: [
        { id: "iss-emp-1", companyId: COMPANY, identifier: "PAR-101", title: "Stean client deliverable", status: "in_progress", priority: "medium", assigneeUserId: EMP, updatedAt: new Date(at) } as never,
        { id: "iss-owner-1", companyId: COMPANY, identifier: "PAR-102", title: "Owner secret payroll review", status: "todo", priority: "high", assigneeUserId: OWNER, updatedAt: new Date(at) } as never,
      ],
    });
    await plugin.definition.setup(harness.ctx);
    await harness.ctx.state.set(accessCompanyScope(COMPANY), { mode: "enforce", rev: 1, userIds: [EMP], receivedAt: at });
    await harness.ctx.state.set(accessGrantScope(COMPANY, EMP), {
      userId: EMP,
      preset: "clientManager",
      allow: ["cockpit.dashboards:view", "cockpit.paper:view", "cockpit.paper:create", "cockpit.paper:edit"],
      deny: [],
      linkedCompanyIds: [],
      scopeOverrides: {},
      updatedBy: OWNER,
      updatedAt: at,
    });
    const as = (userId: string) => ({ companyId: COMPANY, actor: { type: "user" as const, userId } });
    return { harness, as };
  }

  it("cockpit.load returns scoped: true with no company-wide data for a linked employee", async () => {
    const { harness, as } = await boot();
    const empLoad = (await harness.performAction("cockpit.load", {}, as(EMP))) as Record<string, unknown>;
    expect(empLoad.scoped).toBe(true);
    expect(empLoad.snapshots).toEqual({});
    expect(empLoad.asks).toEqual([]);
    expect(empLoad.team).toBeNull();
    expect(empLoad.unassigned).toEqual({ count: 0, items: [] });

    const ownerLoad = (await harness.performAction("cockpit.load", { team: false }, as(OWNER))) as Record<string, unknown>;
    expect(ownerLoad.scoped).toBeUndefined();
  });

  it("Daily Paper keeps employee settings and editions isolated from the company paper and includes only their tasks", async () => {
    const { harness, as } = await boot();

    // Employee saves personal paper name and compiles an edition.
    const saved = (await harness.performAction(
      "paper.save",
      { settings: { name: "Stean's Desk" } },
      as(EMP),
    )) as { settings: { name: string } };
    expect(saved.settings.name).toBe("Stean's Desk");

    const compiled = (await harness.performAction("paper.compile-now", { edition: "morning" }, as(EMP))) as { number: number };
    expect(compiled.number).toBe(1);

    const empView = (await harness.performAction("paper.load", {}, as(EMP))) as {
      name: string;
      edition: { headline: string; sections: Array<{ body: string }> } | null;
    };
    expect(empView.name).toBe("Stean's Desk");
    expect(empView.edition).not.toBeNull();
    const allText = empView.edition!.sections.map((s) => s.body).join("\n");
    expect(allText).toContain("Stean client deliverable");
    expect(allText).not.toContain("Owner secret payroll review");

    // Owner's company paper is completely untouched.
    const ownerView = (await harness.performAction("paper.load", {}, as(OWNER))) as {
      name: string;
      edition: unknown;
    };
    expect(ownerView.name).not.toBe("Stean's Desk");
    expect(ownerView.edition).toBeNull();
  });
});
