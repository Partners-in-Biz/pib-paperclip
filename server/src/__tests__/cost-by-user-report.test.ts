import { describe, expect, it } from "vitest";
import { assembleCostByUserReport, type ByUserLlmRow, type ByUserMember } from "../services/cost-by-user-report.js";

const member = (userId: string, status = "active"): ByUserMember => ({ userId, status, userName: userId.toUpperCase(), userImage: null });
const llm = (userId: string | null, costCentsExact: string, tokens = 0): ByUserLlmRow => ({
  userId, eventCount: 1, estimatedEventCount: 0, unpricedEventCount: 0, costCentsExact,
  inputTokens: tokens, cachedInputTokens: 0, outputTokens: 0, runCount: 1,
});

describe("assembleCostByUserReport", () => {
  it("returns zero team figures and no prior period for an empty company", () => {
    const report = assembleCostByUserReport({ members: [member("a")], llm: [], notional: [], external: [], prior: null });
    expect(report.team).toEqual({ avgBilledCents: 0, medianBilledCents: 0, avgNotionalCents: 0, companyTotalBilledCents: 0, companyTotalNotionalCents: 0, companyTotalBilledCentsExact: "0.0000000", companyTotalNotionalCentsExact: "0.0000000", notionalUnpricedRunCount: 0 });
    expect(report.rows).toEqual([expect.objectContaining({ userId: "a", userName: "A", shareOfBilledPct: 0, shareOfTokensPct: 0, prevPeriodBilledCents: null, totalBilledCents: 0 })]);
  });

  it("keeps sub-cent money exact and computes the median of an odd and an even peer set", () => {
    const members = ["a", "b", "c", "d"].map(id => member(id));
    const odd = assembleCostByUserReport({
      members, llm: [llm("a", "0.0000001"), llm("b", "10.0000002"), llm("c", "3")], notional: [], external: [], prior: null,
    });
    expect(odd.team.medianBilledCents).toBe(3);
    expect(odd.team.companyTotalBilledCents).toBe(13.0000003);
    const even = assembleCostByUserReport({
      members, llm: [llm("a", "1"), llm("b", "10"), llm("c", "3"), llm("d", "4")], notional: [], external: [], prior: null,
    });
    expect(even.team).toMatchObject({ medianBilledCents: 3.5, avgBilledCents: 4.5 });
  });

  it("leaves negative and zero members, Unattributed and inactive members out of the peer figures", () => {
    const report = assembleCostByUserReport({
      members: [member("a"), member("b"), member("gone", "suspended")],
      llm: [llm("a", "100"), llm(null, "900"), llm("gone", "500")],
      notional: [{ userId: "b", notionalCentsExact: "0", unpricedRunCount: 2 }],
      external: [{ userId: "b", biller: "x", netCentsExact: "-20", estimatedNetCentsExact: "0", estimated: false }],
      prior: { llm: [{ userId: "a", centsExact: "50" }], external: [{ userId: "a", centsExact: "25" }, { userId: null, centsExact: "1" }] },
    });
    expect(report.team).toMatchObject({ avgBilledCents: 100, medianBilledCents: 100, avgNotionalCents: 0, notionalUnpricedRunCount: 2, companyTotalBilledCents: 1480 });
    const rows = new Map(report.rows.map(row => [row.userId, row]));
    expect(rows.get("a")!.prevPeriodBilledCents).toBe(75);
    expect(rows.get(null)!.prevPeriodBilledCents).toBe(1);
    expect(rows.get("gone")!.userName).toBe("GONE");
    expect(rows.get("b")!.totalBilledCents).toBe(-20);
  });

  it("gives every row a 0 share when the company billed total is not above 0", () => {
    const report = assembleCostByUserReport({
      members: [member("a")], llm: [llm("a", "0")], notional: [],
      external: [{ userId: "a", biller: "x", netCentsExact: "-5", estimatedNetCentsExact: "0", estimated: false }], prior: null,
    });
    expect(report.rows[0]!.shareOfBilledPct).toBe(0);
  });

  it("names a spending non-directory user Former user and sorts billers by net, highest first", () => {
    const report = assembleCostByUserReport({
      members: [], llm: [llm("ghost", "1")], notional: [],
      external: [
        { userId: "ghost", biller: "small", netCentsExact: "1", estimatedNetCentsExact: "0", estimated: false },
        { userId: "ghost", biller: "big", netCentsExact: "9", estimatedNetCentsExact: "9", estimated: true },
      ],
      prior: null,
    });
    expect(report.rows[0]).toMatchObject({ userName: "Former user", externalCostCents: 10, externalEstimatedCents: 9, totalBilledCents: 11 });
    expect(report.rows[0]!.externalByBiller.map(entry => entry.biller)).toEqual(["big", "small"]);
  });
});
