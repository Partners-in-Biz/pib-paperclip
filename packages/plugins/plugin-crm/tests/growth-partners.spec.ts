import { describe, expect, it } from "vitest";
import { easterSunday, isSaWorkingDay, REPORT_DUE_WORKING_DAY, reportDueAt, reportDueDate, saPublicHolidays } from "../src/growth-partners.js";

const sastNoon = (iso: string) => new Date(`${iso}T12:00:00+02:00`);

describe("SA working-day calendar", () => {
  it("computes Easter", () => {
    expect(easterSunday(2026).toISOString().slice(0, 10)).toBe("2026-04-05");
    expect(easterSunday(2027).toISOString().slice(0, 10)).toBe("2027-03-28");
  });

  it("skips weekends and public holidays, including Easter-based ones", () => {
    expect(isSaWorkingDay(sastNoon("2026-12-05"))).toBe(false); // Saturday
    expect(isSaWorkingDay(sastNoon("2026-12-16"))).toBe(false); // Reconciliation
    expect(isSaWorkingDay(sastNoon("2027-03-26"))).toBe(false); // Good Friday
    expect(isSaWorkingDay(sastNoon("2027-03-29"))).toBe(false); // Family Day
    expect(isSaWorkingDay(sastNoon("2026-12-03"))).toBe(true);
  });

  it("moves a Sunday holiday to the Monday", () => {
    // National Women's Day, 9 Aug 2026, is a Sunday.
    expect(saPublicHolidays(2026).has("2026-08-10")).toBe(true);
    expect(isSaWorkingDay(sastNoon("2026-08-10"))).toBe(false);
    expect(isSaWorkingDay(sastNoon("2026-08-11"))).toBe(true);
  });

  it("uses the SAST day, not the UTC day", () => {
    // 22:30 UTC on Fri 4 Dec 2026 is already Saturday in SAST.
    expect(isSaWorkingDay(new Date("2026-12-04T22:30:00Z"))).toBe(false);
  });
});

describe("report due date", () => {
  it("is working day 3 of the next month", () => {
    expect(REPORT_DUE_WORKING_DAY).toBe(3);
    expect(reportDueDate("2026-11")).toBe("2026-12-03"); // Thu
    expect(reportDueDate("2026-12")).toBe("2027-01-06"); // Wed (1 Jan holiday)
    expect(reportDueDate("2027-03")).toBe("2027-04-05"); // Mon (Easter weekend in March)
  });

  it("counts a Sunday-moved holiday as non-working", () => {
    // Jul 2026 report: Aug 3 Mon, 4 Tue, 5 Wed (no holiday before the 9th)
    expect(reportDueDate("2026-07")).toBe("2026-08-05");
    // 1 Jan 2023 was a Sunday -> Mon 2 Jan off; due day is Thu 5 Jan, not Wed 4 Jan.
    expect(reportDueDate("2022-12")).toBe("2023-01-05");
    expect(saPublicHolidays(2027).has("2027-12-27")).toBe(true); // 26 Dec 2027 is a Sunday
  });

  it("is due at the end of the SAST due day", () => {
    expect(reportDueAt("2026-11").toISOString()).toBe("2026-12-03T22:00:00.000Z");
  });

  it("rejects a bad period", () => {
    expect(() => reportDueDate("2026-13")).toThrow();
  });
});
