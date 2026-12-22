import { describe, expect, it } from "vitest";
import { addDays } from "../src/dates.js";
import { judgeAds, pickWindow } from "../src/verdict-rules.js";

const span = (from: string, n: number) => Array.from({ length: n }, (_, i) => addDays(from, i));
const window = { start: "2026-10-01", end: "2026-10-07" };

describe("the verdict's window", () => {
  it("is seven full days from the first spend day, and not before the last one is over", () => {
    expect(pickWindow(span("2026-10-01", 9), "2026-10-07")).toEqual({ state: "waiting" });
    expect(pickWindow(span("2026-10-01", 9), "2026-10-08")).toEqual({ state: "full", window });
  });
  it("needs spend on five of the days", () => {
    const days = ["2026-10-01", "2026-10-02", "2026-10-04", "2026-10-07"];
    expect(pickWindow(days, "2026-10-09")).toEqual({ state: "waiting" });
    expect(pickWindow(days, "2026-10-14")).toEqual({ state: "none", best: window });
    expect(pickWindow([...days.slice(0, 3), "2026-10-05", "2026-10-07"], "2026-10-09")).toEqual({ state: "full", window });
  });
  it("starts again on the next spend day after a dropped window", () => {
    const days = ["2026-10-01", ...span("2026-10-12", 6)];
    expect(pickWindow(days, "2026-10-18")).toEqual({ state: "waiting" });
    expect(pickWindow(days, "2026-10-19")).toEqual({ state: "full", window: { start: "2026-10-12", end: "2026-10-18" } });
  });
  it("starts again inside the dropped week too", () => {
    const days = ["2026-10-01", ...span("2026-10-05", 7)];
    expect(pickWindow(days, "2026-10-11")).toEqual({ state: "waiting" });
    expect(pickWindow(days, "2026-10-12")).toEqual({ state: "full", window: { start: "2026-10-05", end: "2026-10-11" } });
  });
  it("without a full window, gives the one with the most spend days, not the last", () => {
    expect(pickWindow(["2026-10-01", ...span("2026-10-12", 3)], "2026-10-30")).toEqual({ state: "none", best: { start: "2026-10-12", end: "2026-10-18" } });
  });
  it("is nothing without spend", () => expect(pickWindow([], "2026-10-19")).toEqual({ state: "none", best: null }));
});

describe("the price line between keep and pause", () => {
  const ad = (id: string, spend: number) => ({ adExternalId: id, frequency: 1, days: [{ account_id: "x", campaign_external_id: "k", ad_external_id: id, day: "2026-10-03", spend_minor: spend, impressions: 2000, clicks: 20, conversions: 10, frequency: 1 }] });
  it("keeps an ad at exactly 30% dearer and pauses one just over", () => {
    const out = judgeAds([ad("a", 10_000), ad("b", 13_000), ad("c", 13_010)], { window, currency: "ZAR", countable: true, complete: true });
    expect(out.map((v) => [v.adExternalId, v.verdict, v.winner])).toEqual([["a", "keep", true], ["b", "keep", false], ["c", "pause", false]]);
  });
});
