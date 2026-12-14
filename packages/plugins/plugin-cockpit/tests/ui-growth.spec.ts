import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchGrowthPartners, fetchProjectOpenIssues } from "../src/ui/api.js";
import { GrowthBody, GrowthView, growthAllowed } from "../src/ui/growth.js";
import {
  agentLoadTable,
  capBadge,
  capStateOf,
  isStale,
  partnerLoads,
  reportChip,
  spendFlag,
  stageColumns,
  type AgentInfo,
  type GrowthPartnerRow,
  type GrowthPartnersResponse,
  type LoadIssue,
} from "../src/ui/growth-model.js";

const NOW = new Date("2026-12-14T12:00:00.000Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString();
const report = { period: "2026-11", status: "on_time" as const, dueAt: "2026-12-05T00:00:00.000Z", readyAt: "2026-12-03T08:00:00.000Z", readySource: "approval" as const, sentAt: "2026-12-04T09:00:00.000Z", workingDaysLate: null };
const partner = (name: string, stage: GrowthPartnerRow["stage"], projectIds: string[] = [], over: Partial<GrowthPartnerRow> = {}): GrowthPartnerRow => ({
  clientKind: "company", clientRef: name, name, level: "A", stage, stageName: `S${stage}`, stageSince: daysAgo(3), deliverySince: null, exitedAt: null, projectIds, report, ...over,
});
const stages = Array.from({ length: 10 }, (_, stage) => ({ stage, name: `S${stage}` }));
const response = (partners: GrowthPartnerRow[], over: Partial<GrowthPartnersResponse> = {}): GrowthPartnersResponse => ({
  generatedAt: NOW.toISOString(), cap: 3, onboardingCount: partners.filter((p) => p.stage === 6).length, queuedCount: partners.filter((p) => p.stage === 5).length, capState: "green", stages, partners, ...over,
});
const issue = (agent: string | null, ageDays: number, user: string | null = null): LoadIssue => ({ assigneeAgentId: agent, assigneeUserId: user, createdAt: daysAgo(ageDays) });
const agents: AgentInfo[] = [
  { id: "a1", name: "Ada", budgetMonthlyCents: 10_000, spentMonthlyCents: 8_000 },
  { id: "a2", name: "Bo", budgetMonthlyCents: 0, spentMonthlyCents: 99_999 },
];

describe("cap badge", () => {
  it("is green below 3, amber at 3 and red above 3", () => {
    expect(capStateOf(2)).toBe("green");
    expect(capStateOf(3)).toBe("amber");
    expect(capStateOf(4)).toBe("red");
    expect(capBadge({ onboardingCount: 3, queuedCount: 2 })).toMatchObject({ label: "3 / 3", tone: "warn", queued: "queued: 2" });
    expect(capBadge({ onboardingCount: 4, queuedCount: 0 }).tone).toBe("bad");
    expect(capBadge({ onboardingCount: 1, queuedCount: 0 }).tone).toBe("ok");
  });
  it("does not count queued partners against the cap", () => {
    const html = renderToStaticMarkup(createElement(GrowthBody, { data: response([partner("A", 6), partner("B", 5), partner("C", 5)]), loads: {}, agents, now: NOW }));
    expect(html).toContain("Onboarding 1 / 3");
    expect(html).toContain("queued: 2");
  });
  it("lays out stages 0 to 9 and leaves exited partners out", () => {
    const cols = stageColumns(response([partner("A", 6), partner("Gone", 6, [], { exitedAt: daysAgo(1) })]));
    expect(cols.map((c) => c.stage)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(cols[6].partners.map((p) => p.name)).toEqual(["A"]);
  });
});

describe("busy and spend flags", () => {
  const table = (issues: LoadIssue[]) => agentLoadTable([partner("A", 7, ["p1"])], { p1: issues }, agents, NOW).rows.find((r) => r.agentId === "a1")!;
  it("is busy at 6 stale issues, not at 5", () => {
    expect(table(Array.from({ length: 5 }, () => issue("a1", 20))).busy).toBe(false);
    expect(table(Array.from({ length: 6 }, () => issue("a1", 20))).busy).toBe(true);
  });
  it("does not count fresh issues towards busy, and shows total open without a flag", () => {
    const row = table([...Array.from({ length: 5 }, () => issue("a1", 20)), ...Array.from({ length: 10 }, () => issue("a1", 1))]);
    expect(row).toMatchObject({ open: 15, stale: 5, busy: false });
  });
  it("treats exactly 14 days as not stale and just over as stale", () => {
    expect(isStale(daysAgo(14), NOW)).toBe(false);
    expect(isStale(new Date(NOW.getTime() - 14 * 86_400_000 - 1).toISOString(), NOW)).toBe(true);
    expect(isStale(null, NOW)).toBe(false);
  });
  it("flags spend at 80% of budget and never with a budget of 0", () => {
    expect(spendFlag(8_000, 10_000)).toBe(true);
    expect(spendFlag(7_999, 10_000)).toBe(false);
    expect(spendFlag(99_999, 0)).toBe(false);
    const rows = agentLoadTable([partner("A", 7, ["p1"])], { p1: [issue("a1", 1), issue("a2", 1)] }, agents, NOW).rows;
    expect(rows.find((r) => r.agentId === "a1")?.spendFlag).toBe(true);
    expect(rows.find((r) => r.agentId === "a2")?.spendFlag).toBe(false);
  });
  it("counts a project shared by two partners once", () => {
    const rows = agentLoadTable([partner("A", 7, ["p1"]), partner("B", 7, ["p1"])], { p1: [issue("a1", 1)] }, agents, NOW).rows;
    expect(rows[0].open).toBe(1);
  });
});

describe("per partner load", () => {
  it("has agent, People and Unassigned rows", () => {
    const [load] = partnerLoads([partner("A", 7, ["p1"])], { p1: [issue("a1", 1), issue("a1", 1), issue(null, 1, "u1"), issue(null, 1)] }, agents, NOW);
    expect(load.rows.map((r) => [r.label, r.open])).toEqual([["Ada", 2], ["People", 1], ["Unassigned", 1]]);
  });
  it("reads no project as 'no project linked' and a failed project as unknown, never zero", () => {
    const loads = partnerLoads([partner("A", 7, []), partner("B", 7, ["p1"]), partner("C", 7, ["p2", "p3"])], { p1: null, p2: [], p3: null }, agents, NOW);
    expect(loads[0]).toMatchObject({ noProject: true, unknown: false });
    expect(loads[1]).toMatchObject({ noProject: false, unknown: true, rows: [] });
    expect(loads[2].unknown).toBe(true);
    const html = renderToStaticMarkup(createElement(GrowthBody, { data: response([partner("A", 7, []), partner("B", 7, ["p1"])]), loads: { p1: null }, agents, now: NOW }));
    expect(html).toContain("no project linked");
    expect(html).toContain("load unknown");
  });
  it("lists unknown projects in the agent table", () => {
    const t = agentLoadTable([partner("B", 7, ["p1", "p2"])], { p1: null, p2: [issue("a1", 1)] }, agents, NOW);
    expect(t.unknownProjects).toEqual(["p1"]);
    expect(t.rows[0].open).toBe(1);
  });
});

describe("report chip", () => {
  it("shows period, dates and a note when the ready date is not an approval", () => {
    expect(reportChip(report)).toMatchObject({ tone: "ok", period: "2026-11", due: "2026-12-05", ready: "2026-12-03", sent: "2026-12-04", note: null });
    expect(reportChip({ ...report, readySource: "sent" }).note).toMatch(/sent/);
    expect(reportChip({ ...report, readySource: "created" }).note).toMatch(/created/);
    expect(reportChip({ ...report, status: "overdue", workingDaysLate: 2 })).toMatchObject({ tone: "bad", label: "Overdue (2 working days)" });
    expect(reportChip({ period: "2026-11", status: "not_applicable", dueAt: null, readyAt: null, readySource: null, sentAt: null, workingDaysLate: null }).note).toBeNull();
  });
});

describe("api", () => {
  afterEach(() => vi.unstubAllGlobals());
  const stub = (handler: (url: string) => { ok?: boolean; body: unknown }) =>
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const r = handler(String(url));
      return { ok: r.ok ?? true, status: r.ok === false ? 500 : 200, json: async () => r.body };
    }));
  const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `i${i}`, assigneeAgentId: "a1", createdAt: daysAgo(1) }));

  it("pages 500 at a time until a short page", async () => {
    const urls: string[] = [];
    stub((url) => {
      urls.push(url);
      return { body: url.includes("offset=0") ? rows(500) : rows(20) };
    });
    const out = await fetchProjectOpenIssues("c1", "p1");
    expect(out).toHaveLength(520);
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain("limit=500&offset=0");
    expect(urls[1]).toContain("limit=500&offset=500");
    expect(out?.[0]).toEqual({ assigneeAgentId: "a1", assigneeUserId: null, createdAt: expect.any(String) });
  });
  it("returns null (load unknown), not [], when a page fails", async () => {
    stub((url) => (url.includes("offset=0") ? { body: rows(500) } : { ok: false, body: { error: "boom" } }));
    expect(await fetchProjectOpenIssues("c1", "p1")).toBeNull();
    stub(() => ({ body: { nope: true } }));
    expect(await fetchProjectOpenIssues("c1", "p1")).toBeNull();
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    expect(await fetchProjectOpenIssues("c1", "p1")).toBeNull();
  });
  it("returns an empty list for a project with no open issues", async () => {
    stub(() => ({ body: [] }));
    expect(await fetchProjectOpenIssues("c1", "p1")).toEqual([]);
  });
  it("hides the tab (null) when the route is absent, refused or malformed", async () => {
    stub(() => ({ ok: false, body: { error: "not found" } }));
    expect(await fetchGrowthPartners("c1")).toBeNull();
    stub(() => ({ body: { hello: 1 } }));
    expect(await fetchGrowthPartners("c1")).toBeNull();
    const data = response([partner("A", 6)]);
    stub((url) => {
      expect(url).toBe("/api/plugins/partnersinbiz.crm/api/growth-partners?companyId=c1");
      return { body: data };
    });
    expect(await fetchGrowthPartners("c1")).toEqual(data);
  });
});

describe("growth page", () => {
  it("renders from fixtures: stages, cap, load rows, agent table and report", () => {
    const data = response([partner("Acme Growth", 6, ["p1"]), partner("Beta", 7, ["p1"], { report: { ...report, readySource: "created" } }), partner("Cold", 5)]);
    const loads = { p1: [...Array.from({ length: 6 }, () => issue("a1", 30)), issue(null, 1, "u1"), issue(null, 2)] };
    const html = renderToStaticMarkup(createElement(GrowthBody, { data, loads, agents, now: NOW }));
    for (const text of ["Acme Growth", "Onboarding 1 / 3", "queued: 1", "Ada", "People: 1", "Unassigned: 1", "busy", "spend ≥ 80% of budget", "2026-11", "not when it was approved"]) expect(html).toContain(text);
    expect(html).toContain("9 · S9");
  });
  it("renders with 0 partners", () => {
    const html = renderToStaticMarkup(createElement(GrowthBody, { data: response([]), loads: {}, agents, now: NOW }));
    expect(html).toContain("No growth partners yet.");
    expect(html).toContain("0 / 3");
  });
  it("shows the tab only once the route answered", () => {
    expect(growthAllowed({ status: "loading" })).toBe(false);
    expect(growthAllowed({ status: "absent" })).toBe(false);
    expect(growthAllowed({ status: "ready", data: response([]) })).toBe(true);
    expect(renderToStaticMarkup(createElement(GrowthView, { state: { status: "absent" }, companyId: "c1", refreshKey: 0 }))).toContain("Not available");
  });
});
