/** The cold lane's day, ramp and idle rules (PAR-22264), without a database. */
import { describe, expect, it } from "vitest";
import { laneDay, rampCap, sendingDayNumber } from "../src/cold-lane.js";

const daysBack = (today: string, ...ago: number[]) => ago.map((n) => new Date(Date.parse(today) - n * 86_400_000).toISOString().slice(0, 10));
const TODAY = "2026-12-22";

describe("cold lane rules", () => {
  it("the cap day turns at midnight in Johannesburg (22:00 UTC)", () => {
    expect(laneDay(new Date("2026-12-22T21:59:59.999Z"))).toBe("2026-12-22");
    expect(laneDay(new Date("2026-12-22T22:00:00.000Z"))).toBe("2026-12-23");
  });

  it("ramps 10, 15, 20, 25 in steps of five sending days", () => {
    expect([1, 5, 6, 10, 11, 15, 16, 200].map(rampCap)).toEqual([10, 10, 15, 15, 20, 20, 25, 25]);
  });

  it("counts days with a send, not calendar days", () => {
    expect(sendingDayNumber(TODAY, [])).toBe(1);
    expect(sendingDayNumber(TODAY, daysBack(TODAY, 1, 4, 5, 12))).toBe(5);
  });

  it("starts again after 14 days without a send, not after 13", () => {
    expect(sendingDayNumber(TODAY, daysBack(TODAY, 14, 15, 16))).toBe(4);
    expect(sendingDayNumber(TODAY, daysBack(TODAY, 15, 16, 17))).toBe(1);
    // An old gap counts too: only the days after it are part of this ramp.
    expect(sendingDayNumber(TODAY, daysBack(TODAY, 1, 2, 17, 18, 19))).toBe(3);
  });
});
