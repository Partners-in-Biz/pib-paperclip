import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { describe, expect, it } from "vitest";
import { STUDIO_ACCESS_TABLE } from "../src/access-table.js";
import manifest from "../src/manifest.js";
import { apportion, buildMembers, chunk, isUuid, periodCells, periodChoices, personId, previousPeriod, resolveMember, runIdsToLookUp, type LedgerGroup } from "../src/member-usage.js";
import plugin from "../src/worker.js";

const COMPANY = "a1600000-0000-4000-8000-000000000001";
const ids = { owner: "u-owner", admin: "u-admin", member: "u-member", viewer: "u-viewer", stranger: "u-stranger" };

describe("member usage maths (PAR-16280)", () => {
  it("previous period rolls January back to December of the year before", () => {
    expect(previousPeriod("2026-12")).toBe("2026-11");
    expect(previousPeriod("2026-02")).toBe("2026-01");
    expect(previousPeriod("2026-01")).toBe("2025-12");
  });

  it("apportion adds up to exactly the total, also with fractions, negatives and refunds", () => {
    const values = [0.33335, 0.33335, 0.33335, -0.00005];
    const total = 1;
    const out = apportion(values, total);
    expect(Math.round(out.reduce((a, b) => a + b, 0) * 1e4)).toBe(1e4);
    expect(apportion([0.00004, 0.00004, 0.00004], 0.0001).reduce((a, b) => a + b, 0)).toBeCloseTo(0.0001, 10);
    expect(apportion([-1.5, 2.25], 0.75)).toEqual([-1.5, 2.25]);
    expect(apportion([], 0)).toEqual([]);
  });

  it("a member is the row's person, else the run's responsible person; blank and local-board are Unattributed", () => {
    const owners = new Map<string, string | null>([["r1", "u1"], ["r2", null], ["r3", "local-board"], ["r4", ""]]);
    const g = (userId: string | null, runId: string | null): LedgerGroup => ({ provider: "higgsfield", userId, runId, credits: "1" });
    expect(resolveMember(g("u9", "r1"), owners)).toBe("u9");
    expect(resolveMember(g(null, "r1"), owners)).toBe("u1");
    expect(resolveMember(g(null, "r2"), owners)).toBeNull();
    expect(resolveMember(g(null, "r3"), owners)).toBeNull();
    expect(resolveMember(g(null, "r4"), owners)).toBeNull();
    expect(resolveMember(g(null, "missing"), owners)).toBeNull();
    expect(resolveMember(g(null, null), owners)).toBeNull();
    expect(resolveMember(g("local-board", null), owners)).toBeNull();
    expect(personId("  ")).toBeNull();
  });

  it("only uuid run ids with no person on the row are looked up, once each, in batches of 500", () => {
    const run = "b0a7d000-0000-4000-8000-000000000001";
    const groups: LedgerGroup[] = [
      { provider: "x", userId: null, runId: run, credits: 1 },
      { provider: "y", userId: null, runId: run, credits: 1 },
      { provider: "x", userId: null, runId: "not-a-uuid", credits: 1 },
      { provider: "x", userId: "u1", runId: run, credits: 1 },
    ];
    expect(runIdsToLookUp(groups)).toEqual([run]);
    expect(isUuid("not-a-uuid")).toBe(false);
    expect(chunk(Array.from({ length: 1001 }, (_, i) => i)).map((c) => c.length)).toEqual([500, 500, 1]);
  });

  it("cells and members add up to the period total; the previous period joins by person", () => {
    const owners = new Map<string, string | null>();
    const groups: LedgerGroup[] = [
      { provider: "higgsfield", userId: "u1", runId: null, credits: "1.00005" },
      { provider: "gemini", userId: "u1", runId: null, credits: "0.33333" },
      { provider: "gemini", userId: "u2", runId: null, credits: "0.33333" },
      { provider: "gemini", userId: null, runId: null, credits: "-0.1" },
    ];
    const total = 1.56641;
    const cur = periodCells(groups, owners, total);
    expect(Math.round(cur.reduce((a, c) => a + c.credits, 0) * 1e4)).toBe(Math.round(total * 1e4));
    const members = buildMembers(cur, [{ member: "u3", provider: "gemini", credits: 2 }, { member: "u1", provider: "gemini", credits: 1 }]);
    expect(members.map((m) => m.userId)).toEqual(["u1", "u2", "u3", null]);
    expect(members.find((m) => m.userId === "u3")).toMatchObject({ credits: 0, previousCredits: 2, providers: [] });
    expect(members.find((m) => m.userId === "u1")?.providers[0]?.provider).toBe("higgsfield");
  });

  it("the month picker holds at most 24 months, the current one always, and the chosen one", () => {
    const many = Array.from({ length: 24 }, (_, i) => `2024-${String((i % 12) + 1).padStart(2, "0")}`.replace("2024", i < 12 ? "2025" : "2024"));
    const picked = periodChoices(many, "2026-12");
    expect(picked.length).toBeLessThanOrEqual(24);
    expect(picked[0]).toBe("2026-12");
    expect(periodChoices(["2026-11"], "2026-12", "2026-05")).toEqual(["2026-12", "2026-11", "2026-05"]);
  });
});

describe("member-usage action (PAR-16280)", () => {
  it("is in the access table as a settings edit", () => {
    expect(STUDIO_ACCESS_TABLE["member-usage"]).toEqual({ resource: "studio.settings", action: "edit" });
  });

  async function studio() {
    const harness = createTestHarness({ manifest });
    const at = new Date().toISOString();
    const member = (userId: string, role: string, status = "active") => ({ id: `m-${userId}`, companyId: COMPANY, principalType: "user" as const, principalId: userId, status: status as "active", membershipRole: role, grants: [], createdAt: at, updatedAt: at });
    harness.seed({ accessMembers: [member(ids.owner, "owner"), member(ids.admin, "admin"), member(ids.member, "member"), member(ids.viewer, "viewer")] });
    await plugin.definition.setup(harness.ctx);
    // The harness's stub db has no namespace; the real name shape is all `table()` needs.
    (harness.ctx.db as { namespace: string }).namespace = "plugin_studio_test";
    return harness;
  }
  const user = (userId: string, restriction?: "restricted" | "unrestricted" | "none") => ({
    companyId: COMPANY,
    actor: {
      type: "user" as const,
      userId,
      companyId: COMPANY,
      ...(restriction === "none" ? {} : { onBehalfOfUserId: userId, onBehalfOfRestricted: restriction === "restricted" }),
    },
  });

  it("an unrestricted owner is answered; everyone else is refused before any SQL", async () => {
    const refused = [
      ["admin", user(ids.admin, "unrestricted")],
      ["member", user(ids.member, "unrestricted")],
      ["viewer", user(ids.viewer, "unrestricted")],
      ["outsider", user(ids.stranger, "unrestricted")],
      ["restricted member", user(ids.member, "restricted")],
      ["restricted owner", user(ids.owner, "restricted")],
      ["owner with no restriction answer", user(ids.owner, "none")],
      ["agent", { companyId: COMPANY, actor: { type: "agent" as const, agentId: "agent-1", companyId: COMPANY } }],
    ] as const;
    for (const [label, caller] of refused) {
      const harness = await studio();
      const answer = await harness.performAction("member-usage", { period: "2026-11" }, caller as never);
      expect(answer, label).toMatchObject({ ok: false, refused: true });
      expect(["forbidden", "PERMISSION_DENIED"], label).toContain((answer as { code: string }).code);
      expect(harness.dbQueries, `${label}: no query`).toHaveLength(0);
      expect(harness.dbExecutes, `${label}: no write`).toHaveLength(0);
    }
    const harness = await studio();
    const out = (await harness.performAction("member-usage", { period: "2026-01" }, user(ids.owner, "unrestricted") as never)) as { period: string; previousPeriod: string; members: unknown[] };
    expect(out).toMatchObject({ period: "2026-01", previousPeriod: "2025-12", members: [] });
    expect(harness.dbQueries.length).toBeGreaterThan(0);
    expect(harness.dbExecutes).toHaveLength(0);
  });

  it("a bad period is refused after the owner check, with no SQL; overview never carries member spend", async () => {
    const harness = await studio();
    expect(await harness.performAction("member-usage", { period: "2026-1" }, user(ids.owner, "unrestricted") as never)).toMatchObject({ ok: false, code: "bad_period" });
    for (const bad of ["2026-13", "2026-00"]) expect(await harness.performAction("member-usage", { period: bad }, user(ids.owner, "unrestricted") as never)).toMatchObject({ ok: false, code: "bad_period" });
    expect(harness.dbQueries).toHaveLength(0);
  });
});
