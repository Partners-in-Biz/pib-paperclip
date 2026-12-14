import { describe, expect, it } from "vitest";
import { capState, easterSunday, isSaWorkingDay, reportTimeliness, REPORT_DUE_WORKING_DAY, reportDueAt, reportDueDate, saPublicHolidays } from "../src/growth-partners.js";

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

describe("stages and cap", () => {
  it("has the ten stages in order, cap 3 on stage 6, queue at 5, delivery 7-9", async () => {
    const gp = await import("../src/growth-partners.js");
    expect(gp.STAGES).toEqual(["Lead", "Health Check", "First call", "Paid diagnostic", "Offer", "Contract", "Onboarding", "90-day sprint", "Monthly rhythm", "Review"]);
    expect([gp.ONBOARDING_STAGE, gp.QUEUED_STAGE, gp.ONBOARDING_CAP, gp.DELIVERY_STAGES]).toEqual([6, 5, 3, [7, 8, 9]]);
  });

  it("colours the cap green below 3, amber at 3, red above", () => {
    expect([capState(2), capState(3), capState(4), capState(0)]).toEqual(["green", "amber", "red", "green"]);
  });
});

describe("report timeliness (period Nov 2026, due end of Thu 3 Dec 2026 SAST)", () => {
  const DUE = "2026-12-03T22:00:00.000Z";
  const AFTER = new Date("2026-12-14T08:00:00Z"); // well past due
  const BEFORE = new Date("2026-12-02T08:00:00Z"); // before due
  const delivery = { stage: 8, deliverySince: "2026-10-01T00:00:00.000Z" };
  const report = (status: string, sentAt: string | null = null, createdAt: string | null = "2026-12-01T04:00:00.000Z") => ({ status, sentAt, createdAt });
  const run = (extra: Partial<Parameters<typeof reportTimeliness>[0]>, now = AFTER) => reportTimeliness({ ...delivery, report: null, approval: null, now, ...extra });

  it("is not_applicable outside delivery or when delivery started inside the month", () => {
    expect(run({ stage: 6 })).toMatchObject({ period: "2026-11", status: "not_applicable", dueAt: null, readyAt: null, workingDaysLate: null });
    expect(run({ stage: 7, deliverySince: "2026-11-05T08:00:00.000Z" }).status).toBe("not_applicable");
    expect(run({ stage: 9, deliverySince: null }).status).toBe("not_applicable");
    // Started at 00:00 SAST on 1 Nov exactly: owes the November report.
    expect(run({ deliverySince: "2026-10-31T22:00:00.000Z" }).status).toBe("overdue");
  });

  it("pending before due, overdue after (with working days late)", () => {
    expect(run({}, BEFORE)).toMatchObject({ status: "pending", dueAt: DUE, readyAt: null, workingDaysLate: null });
    // Fri 4, Mon 7 - Fri 11, Mon 14 Dec = 7 working days.
    expect(run({})).toMatchObject({ status: "overdue", dueAt: DUE, workingDaysLate: 7 });
    expect(run({ report: report("built") }, BEFORE).status).toBe("pending");
    expect(run({ report: report("awaiting_approval") }).status).toBe("overdue");
  });

  it("approved: ready at the decision time", () => {
    const approved = run({ report: report("awaiting_approval"), approval: { status: "approved", decidedAt: "2026-12-02T08:00:00.000Z" } });
    expect(approved).toMatchObject({ status: "on_time", readyAt: "2026-12-02T08:00:00.000Z", readySource: "approval", workingDaysLate: null });
    const late = run({ report: report("sent", "2026-12-08T09:00:00.000Z"), approval: { status: "sent", decidedAt: "2026-12-04T08:00:00.000Z" } });
    expect(late).toMatchObject({ status: "late", readySource: "approval", sentAt: "2026-12-08T09:00:00.000Z", workingDaysLate: 1 });
  });

  it("failed after approval still counts from the decision", () => {
    const failed = run({ report: report("awaiting_approval"), approval: { status: "failed", decidedAt: "2026-12-03T15:00:00.000Z" } });
    expect(failed).toMatchObject({ status: "on_time", readyAt: "2026-12-03T15:00:00.000Z", readySource: "approval" });
  });

  it("refused (or an open approval) is never ready, even with an early created time", () => {
    expect(run({ report: report("built"), approval: { status: "refused", decidedAt: "2026-12-01T09:00:00.000Z" } })).toMatchObject({ status: "overdue", readyAt: null, readySource: null });
    expect(run({ report: report("awaiting_approval"), approval: { status: "open", decidedAt: null } }, BEFORE).status).toBe("pending");
    expect(run({ report: report("sent", "2026-12-02T08:00:00.000Z"), approval: { status: "approved", decidedAt: null } }).status).toBe("overdue");
  });

  it("sent without an approval row: ready at the send time, else the created time", () => {
    expect(run({ report: report("sent", "2026-12-02T08:00:00.000Z") })).toMatchObject({ status: "on_time", readyAt: "2026-12-02T08:00:00.000Z", readySource: "sent" });
    // Created Sat 5 Dec: late by Fri 4 Dec = 1 working day.
    expect(run({ report: report("sent", null, "2026-12-05T08:00:00.000Z") })).toMatchObject({ status: "late", readyAt: "2026-12-05T08:00:00.000Z", readySource: "created", workingDaysLate: 1 });
  });

  it("ready exactly at the due moment is late; one millisecond before is on time", () => {
    expect(run({ report: report("sent", DUE) }).status).toBe("late");
    expect(run({ report: report("sent", "2026-12-03T21:59:59.999Z") }).status).toBe("on_time");
  });

  it("dry_run and skipped show as such, never late", () => {
    for (const status of ["dry_run", "skipped"] as const) {
      expect(run({ report: report(status) })).toMatchObject({ status, dueAt: DUE, readyAt: null, workingDaysLate: null });
    }
  });

  it("uses the month before now in SAST", () => {
    // 23:30 UTC on 31 Dec 2026 is already January in SAST: the period is December.
    expect(run({}, new Date("2026-12-31T23:30:00Z"))).toMatchObject({ period: "2026-12", dueAt: "2027-01-06T22:00:00.000Z", status: "pending" });
  });
});
