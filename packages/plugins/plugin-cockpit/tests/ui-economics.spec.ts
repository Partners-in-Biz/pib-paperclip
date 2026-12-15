import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MEMBER_ECONOMICS_KEY } from "../src/member-economics.js";
import { revenueWindows, type Bucket, type UsageTotals, type WindowKey, type WindowResult, type WindowUsage } from "../src/member-economics-model.js";
import { ECONOMICS_DATA_KEY, EconomicsBody, EconomicsView, economicsAllowed, economicsState, isOwnerRefusal, pct, zar } from "../src/ui/economics.js";
import { economicsView, projectGroups, sortRows, splitView, tabAfterGates, trendOf, type EconomicsData } from "../src/ui/economics-model.js";

const NOW = new Date("2026-10-15T12:00:00.000Z");
const bucket = (key: string, zar: number, prior = 0, orig = { clients: 0, zarMinor: 0 }): Bucket => ({ key, zarMinor: zar * 100, priorZarMinor: prior * 100, otherCurrencies: [], clients: [], originated: { clients: orig.clients, zarMinor: orig.zarMinor * 100 } });
const costRow = (userId: string | null, name: string | null, billed: number, over: Record<string, unknown> = {}) => ({
  userId, userName: name, userImage: null, eventCount: 1, estimatedEventCount: 0, unpricedEventCount: 0, costCents: billed * 100, costCentsExact: String(billed * 100),
  inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, runCount: 1, notionalCents: 5000, notionalUnpricedRunCount: 0, externalCostCents: 0, externalEstimatedCents: 0,
  externalByBiller: [{ biller: "higgsfield", netCents: 250, estimated: false }], totalBilledCents: billed * 100 + 250, shareOfBilledPct: 0, shareOfTokensPct: 0, prevPeriodBilledCents: 1000, ...over,
});
function data(over: Partial<EconomicsData> = {}): EconomicsData {
  const windows = revenueWindows(NOW).map((window): WindowResult => ({
    window,
    members: [bucket("u1", 10_000, 5_000, { clients: 2, zarMinor: 3_000 }), bucket("u2", 2_000, 2_000)],
    house: bucket("house", 500),
    totalZarMinor: 12_500 * 100,
    priorTotalZarMinor: 7_500 * 100,
    otherCurrencies: [{ currency: "USD", totalMinor: 12_345, invoices: 1 }],
  }));
  const report = { activeUserCount: 2, rows: [costRow("u1", "Peet", 100), costRow("u2", "Anna", 400), costRow(null, null, 10)], team: { avgBilledCents: 25_250, medianBilledCents: 0, avgNotionalCents: 5000, companyTotalBilledCents: 51_750, companyTotalNotionalCents: 15_000, notionalUnpricedRunCount: 3 } };
  return { generatedAt: NOW.toISOString(), usdRate: 18, windows, cost: { "30d": report, month: report, "90d": report } as never, costError: null, ...over };
}

describe("economics view model", () => {
  it("never adds notional or originated figures to a total and keeps net on billed cost", () => {
    const view = economicsView(data(), "30d");
    const u1 = view.rows.find((r) => r.key === "u1")!;
    expect(u1.billedUsd).toBeCloseTo(102.5);
    expect(u1.billedZar).toBeCloseTo(102.5 * 18);
    expect(u1.netZar).toBeCloseTo(10_000 - 102.5 * 18);
    expect(u1.notionalUsd).toBe(50);
    expect(u1.originatedZar).toBe(3_000);
    expect(view.kpis.totalPaidZar).toBe(12_500);
    expect(view.kpis.totalBilledUsd).toBe(517.5);
  });
  it("reconciles members + Former users + House to the company total, exactly, in USD and ZAR", () => {
    const d = data({ usdRate: 18.37 });
    const mk = (id: string | null, name: string | null, cents: number) => costRow(id, name, 0, { totalBilledCents: cents });
    // u1 is the only active member; "susp" (suspended) and "gone" (removed) have no member bucket; null = no user.
    const report = { activeUserCount: 1, rows: [mk("u1", "Peet", 10_001), mk("susp", "Sue", 3_333), mk("gone", null, 777), mk(null, null, 1_234)], team: { avgBilledCents: 10_001, medianBilledCents: 0, avgNotionalCents: 0, companyTotalBilledCents: 10_001 + 3_333 + 777 + 1_234, companyTotalNotionalCents: 0, notionalUnpricedRunCount: 0 } };
    d.cost = { "30d": report, month: report, "90d": report } as never;
    d.windows = d.windows.map((w) => ({ ...w, members: [bucket("u1", 10_000)] }));
    const view = economicsView(d, "30d");
    const former = view.rows.find((r) => r.former)!;
    const house = view.rows.find((r) => r.house)!;
    expect(former.name).toBe("Former users");
    expect(former.billedUsd).toBe(41.1);
    expect(house.billedUsd).toBe(12.34);
    expect(view.costReconciled).toBe(true);
    const cents = view.rows.reduce((s, r) => s + Math.round(r.billedUsd * 100), 0);
    expect(cents).toBe(Math.round(view.kpis.totalBilledUsd * 100));
    const zarCents = view.rows.reduce((s, r) => s + Math.round(r.billedZar * 100), 0);
    expect(zarCents).toBe(Math.round(view.kpis.totalBilledZar * 100));
    expect(view.rows.map((r) => Math.round(r.billedZar * 100))).toEqual([10_001, 3_333 + 777, 1_234].map((c, i) => (i === 1 ? Math.round(4_110 * 18.37) : Math.round(c * 18.37))));
    expect(sortRows(view.rows, "billed", "asc").map((r) => r.key)).toEqual(["u1", "former", "house"]);
    expect(view.kpis.highestSpend?.name).toBe("Peet");
  });
  it("flags a company total that does not match the rows", () => {
    const d = data();
    const base = d.cost["30d"]!;
    d.cost = { ...d.cost, "30d": { ...base, team: { ...base.team, companyTotalBilledCents: 1 } } };
    expect(economicsView(d, "30d").costReconciled).toBe(false);
  });
  it("picks highest ROI, highest spend and the team average ratio from members only", () => {
    const { kpis } = economicsView(data(), "30d");
    expect(kpis.highestRoi?.name).toBe("Peet");
    expect(kpis.highestSpend?.name).toBe("Anna");
    expect(kpis.teamAvgRatio).not.toBeNull();
  });
  it("sorts by any column, keeps House last, and puts missing values after present ones", () => {
    const rows = economicsView(data(), "30d").rows;
    expect(sortRows(rows, "billed", "desc").map((r) => r.name)).toEqual(["Anna", "Peet", "Unassigned / House"]);
    expect(sortRows(rows, "paid", "asc").map((r) => r.name)).toEqual(["Anna", "Peet", "Unassigned / House"]);
    expect(sortRows(rows, "member", "asc")[0]!.name).toBe("Anna");
    expect(sortRows(rows, "vsTeam", "desc").at(-1)!.house).toBe(true);
  });
  it("trends: none without a prior, flat under half a percent", () => {
    expect(trendOf(10, null).direction).toBe("none");
    expect(trendOf(10, 0).direction).toBe("none");
    expect(trendOf(100.2, 100).direction).toBe("flat");
    expect(trendOf(150, 100)).toEqual({ pct: 50, direction: "up" });
    expect(trendOf(50, 100).direction).toBe("down");
  });
  it("a missing cost report leaves revenue and flags the cost", () => {
    const d = data();
    d.cost = { "30d": null, month: null, "90d": null };
    const view = economicsView(d, "30d");
    expect(view.costMissing).toBe(true);
    expect(view.rows[0]!.paidZar).toBe(10_000);
    expect(view.rows[0]!.billedZar).toBe(0);
  });
});

describe("Member Economics page", () => {
  const html = (d = data(), w: WindowKey = "30d") => renderToStaticMarkup(createElement(EconomicsBody, { data: d, initialWindow: w }));
  it("uses the worker's data key", () => expect(ECONOMICS_DATA_KEY).toBe(MEMBER_ECONOMICS_KEY));
  it("renders KPIs, bars, every column, the labelled notional and the footnotes", () => {
    const out = html();
    for (const text of ["Highest ROI", "Highest spend", "Team avg cost / revenue", "Billed cost", "Paid revenue", "Cost against revenue", "Paid revenue (ZAR)", "Billed cost (ZAR / USD)", "Notional, not billed", "Net contribution (ZAR)", "Cost / revenue %", "Share of team spend %", "vs team avg", "Originated by (not in totals)", "not billed", "Retainer timing", "House accounts", "Unassigned / House", "Peet", "Anna"]) expect(out).toContain(text);
    expect(out).toContain("123.45 USD");
    expect(out).toContain("▲");
  });
  it("offers the three windows", () => {
    const out = html();
    for (const text of ["Last 30 days", "This month (vs last month)", "Last 90 days"]) expect(out).toContain(text);
    expect(html(data(), "month")).toContain("last month");
  });
  it("says so when cost could not be read", () => {
    const d = data({ costError: "costs.by-user.read is not granted" });
    d.cost = { "30d": null, month: null, "90d": null };
    expect(html(d)).toContain("Cost could not be read: costs.by-user.read is not granted");
  });
  it("a refused read keeps the economics tab so the Not available card shows", () => {
    expect(tabAfterGates("economics", { growthGone: false })).toBe("economics");
    expect(tabAfterGates("growth", { growthGone: true })).toBe("overview");
  });
  it("owner refusal renders only 'not available' and hides the tab", () => {
    const out = renderToStaticMarkup(createElement(EconomicsView, { state: { status: "refused" }, onRetry: () => {} }));
    expect(out).toContain("Not available");
    expect(out).not.toContain("<table");
    expect(isOwnerRefusal("Member economics is for the company owner only.")).toBe(true);
    expect(isOwnerRefusal("network down")).toBe(false);
    expect(economicsAllowed({ status: "refused" })).toBe(false);
    expect(economicsAllowed({ status: "loading" })).toBe(false);
    expect(economicsAllowed({ status: "ready", data: data() })).toBe(true);
  });
  it("maps the worker's answer: { allowed: false } is a refusal at once, a 0.37.1 bare report still reads, an error shows (PAR-16398)", () => {
    const C = "company-1";
    expect(economicsState(C, { data: { allowed: false }, error: null })).toEqual({ status: "refused" });
    expect(economicsState(C, { data: { allowed: true, ...data() }, error: null }).status).toBe("ready");
    expect(economicsState(C, { data: data(), error: null }).status).toBe("ready");
    expect(economicsState(C, { data: null, error: { message: "Member economics is for the company owner only." } })).toEqual({ status: "refused" });
    expect(economicsState(C, { data: null, error: { message: "Plugin is not ready" } })).toEqual({ status: "error", error: "Plugin is not ready" });
    expect(economicsState(C, { data: null, error: null })).toEqual({ status: "loading" });
    expect(economicsState(null, { data: null, error: null })).toEqual({ status: "refused" });
  });
  it("formats money and percentages", () => {
    expect(zar(1234.5)).toBe("R1,234.50");
    expect(zar(-5245)).toBe("-R5,245.00");
    expect(pct(null)).toBe("n/a");
    expect(pct(12.345)).toBe("12.3%");
  });
});


const ut = (tokens: number, runs = 1, billedCents = 0): UsageTotals => ({ inputTokens: tokens, cachedInputTokens: 0, outputTokens: 0, tokens, runs, billedCents, notionalCents: 0 });
const usage = (): WindowUsage => ({
  byProject: [
    { projectId: "p1", projectName: "Alpha", clientRef: "company:c1", clientName: "Acme", usage: ut(900, 3, 500), priorBilledCents: 250 },
    { projectId: "p2", projectName: "Loose", clientRef: null, clientName: null, usage: ut(300, 2, 100), priorBilledCents: 0 },
    { projectId: null, projectName: null, clientRef: null, clientName: null, usage: ut(100, 1, 50), priorBilledCents: null },
  ],
  byCompany: { clients: [{ clientRef: "company:c1", name: "Acme", accountOwner: "u1", revenueZarMinor: 500_000, projectCount: 1, usage: ut(900, 3, 500), carriedBy: [{ userId: "u1", usage: ut(900, 3, 500) }] }], noClient: ut(300, 2, 100), noProject: ut(100, 1, 50) },
  total: ut(1300, 6, 650), formerUsage: ut(0, 0), unattributedUsage: ut(0, 0), externalNoProjectCents: 1234, priorBilledCents: 250,
});
const withUsage = (over: Partial<EconomicsData> = {}, noWork = false): EconomicsData => {
  const d = data(over);
  d.windows = d.windows.map((w) => ({
    ...w,
    usage: usage(),
    members: w.members.map((m) => (m.key === "u1" ? { ...m, usageSplit: { managedClients: ut(noWork ? 100 : 800), otherClients: ut(50), noClient: ut(noWork ? 600 : 100), noProject: ut(noWork ? 250 : 50), managedRevenueZarMinor: m.zarMinor } } : m)),
  }));
  return d;
};

describe("Member Economics usage views (T5)", () => {
  const html = (d: EconomicsData) => renderToStaticMarkup(createElement(EconomicsBody, { data: d }));
  it("offers the three-view toggle and the tokens and per-person runs columns", () => {
    const out = html(withUsage());
    for (const text of ["By member", "By project", "By company", "Tokens", "Runs (per person)"]) expect(out).toContain(text);
  });
  it("flags a member whose no-client + no-project tokens are over 50%, and not one at or under it", () => {
    expect(splitView({ managedClients: ut(500), otherClients: ut(0), noClient: ut(250), noProject: ut(250), managedRevenueZarMinor: 0 }, 18).flagged).toBe(false);
    expect(splitView({ managedClients: ut(499), otherClients: ut(0), noClient: ut(250), noProject: ut(251), managedRevenueZarMinor: 0 }, 18).flagged).toBe(true);
    expect(html(withUsage({}, true))).toContain("of tokens went to no client");
    expect(html(withUsage({}, true))).not.toContain("no client or project");
    expect(html(withUsage())).not.toContain("went to no client");
  });
  it("pending links: says so, hides the split and the company grouping", () => {
    const d = withUsage({ linksPending: true });
    d.windows = d.windows.map((w) => ({ ...w, usage: { ...w.usage!, byCompany: null }, members: w.members.map((m) => ({ ...m, usageSplit: null })) }));
    const out = html(d);
    expect(out).toContain("Client links pending");
    expect(out).not.toContain("Managed clients");
    expect(projectGroups(d.windows[0]!.usage!, true, 18).map((g) => g.kind)).toEqual(["flat"]);
  });
  it("stale links: shows the last map with a stale note", () => {
    const out = html(withUsage({ linksStale: true }));
    expect(out).toContain("Client links are stale");
    expect(out).toContain("Client links stale");
  });
  it("multi-project note shows only when the share is present", () => {
    expect(html(withUsage({ multiProjectRunShare: 12 }))).toContain("12% of runs touch more than one project; their runs and notional count under the first one.");
    expect(html(withUsage())).not.toContain("touch more than one project");
    expect(html(withUsage({ multiProjectRunShare: 0.4 }))).not.toContain("touch more than one project");
  });
  it("notes: attribution, No project, external with no project cut, billed LLM only", () => {
    const out = html(withUsage());
    for (const text of [
      "Cost follows the run&#x27;s responsible person. Revenue follows the client&#x27;s current Account Owner, so changing an owner moves that client&#x27;s past revenue too, while its stored cost stays where it was.",
      "Unattributed cost: R0.00 and 0 tokens.",
      "The host Costs page may differ.",
      "External, no project cut", "R222.12", "Billed LLM only",
    ]) expect(out).toContain(text);
  });
  it("pending and stale states are wrapping callouts, one message each, not clipped chips", () => {
    const pending = withUsage({ linksPending: true });
    pending.windows = pending.windows.map((w) => ({ ...w, usage: { ...w.usage!, byCompany: null } }));
    const out = renderToStaticMarkup(createElement(EconomicsBody, { data: pending }));
    expect(out).toContain("Client links pending: usage by client");
    expect(out.match(/role="status"/g)?.length).toBe(1);
    expect(out).toContain("white-space:normal");
  });
  it("groups projects under their client, then No client, then No project", () => {
    expect(projectGroups(usage(), false, 18).map((g) => `${g.kind}:${g.clientName ?? ""}`)).toEqual(["client:Acme", "noClient:", "noProject:"]);
  });
});
