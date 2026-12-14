/**
 * Growth Partner programme (PAR-19347 T1): South African working-day calendar
 * and the monthly report due date.
 *
 * Calendar rule: a report for period M (YYYY-MM) is built on the 1st of M+1
 * and approved by working day REPORT_DUE_WORKING_DAY of M+1. Working days skip
 * weekends and South African public holidays (Public Holidays Act 36 of 1994),
 * including the rule that a holiday falling on a Sunday moves to the Monday.
 */

import { periodBounds, previousPeriod } from "./report-render.js";

export const REPORT_DUE_WORKING_DAY = 3;

const SAST_OFFSET_MS = 2 * 3_600_000;
const DAY_MS = 86_400_000;

/** Fixed-date SA public holidays as [month (1-12), day]. */
const FIXED_HOLIDAYS: ReadonlyArray<readonly [number, number]> = [
  [1, 1], // New Year's Day
  [3, 21], // Human Rights Day
  [4, 27], // Freedom Day
  [5, 1], // Workers' Day
  [6, 16], // Youth Day
  [8, 9], // National Women's Day
  [9, 24], // Heritage Day
  [12, 16], // Day of Reconciliation
  [12, 25], // Christmas Day
  [12, 26], // Day of Goodwill
];

const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

/** Easter Sunday (Gregorian, anonymous algorithm) as a UTC-midnight date. */
export function easterSunday(year: number): Date {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(year, month - 1, day));
}

const holidayCache = new Map<number, Set<string>>();

/** Every SA public holiday in `year` as YYYY-MM-DD, Sunday holidays also adding the Monday. */
export function saPublicHolidays(year: number): Set<string> {
  const cached = holidayCache.get(year);
  if (cached) return cached;
  const out = new Set<string>();
  const add = (d: Date) => {
    out.add(ymd(d));
    if (d.getUTCDay() === 0) out.add(ymd(new Date(d.getTime() + DAY_MS)));
  };
  for (const [month, day] of FIXED_HOLIDAYS) add(new Date(Date.UTC(year, month - 1, day)));
  const easter = easterSunday(year).getTime();
  add(new Date(easter - 2 * DAY_MS)); // Good Friday
  add(new Date(easter + DAY_MS)); // Family Day
  holidayCache.set(year, out);
  return out;
}

/** True when the SAST calendar day of `date` is a weekday and not an SA public holiday. */
export function isSaWorkingDay(date: Date): boolean {
  const sast = new Date(date.getTime() + SAST_OFFSET_MS);
  const dow = sast.getUTCDay();
  if (dow === 0 || dow === 6) return false;
  return !saPublicHolidays(sast.getUTCFullYear()).has(ymd(sast));
}

function parsePeriod(period: string): { year: number; month: number } {
  const m = /^(\d{4})-(\d{2})$/.exec(period);
  if (!m) throw new Error("period must be YYYY-MM");
  const month = Number(m[2]);
  if (month < 1 || month > 12) throw new Error("period must be YYYY-MM");
  return { year: Number(m[1]), month };
}

/** The SAST calendar date (YYYY-MM-DD) of working day REPORT_DUE_WORKING_DAY of the month after `period`. */
export function reportDueDate(period: string): string {
  const { year, month } = parsePeriod(period);
  // Noon SAST on the 1st of M+1 (expressed in UTC) keeps the day stable under the offset.
  let cursor = Date.UTC(year, month, 1, 12) - SAST_OFFSET_MS;
  let count = 0;
  for (;;) {
    const day = new Date(cursor);
    if (isSaWorkingDay(day)) {
      count += 1;
      if (count === REPORT_DUE_WORKING_DAY) return ymd(new Date(cursor + SAST_OFFSET_MS));
    }
    cursor += DAY_MS;
  }
}

/** The instant a period's report is due: the end of its due day in SAST (exclusive bound, 00:00 SAST next day). */
export function reportDueAt(period: string): Date {
  const [y, m, d] = reportDueDate(period).split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + 1) - SAST_OFFSET_MS);
}

/** SA working days after the due day, up to and including the SAST day of `at` (at least 1: `at` is past due). */
function workingDaysAfterDue(period: string, at: Date): number {
  const due = reportDueAt(period).getTime();
  // Noon SAST of each day after the due day, through the SAST day `at` falls in.
  const lastDay = ymd(new Date(at.getTime() + SAST_OFFSET_MS));
  let count = 0;
  for (let cursor = due + 10 * 3_600_000; ymd(new Date(cursor + SAST_OFFSET_MS)) <= lastDay; cursor += DAY_MS) {
    if (isSaWorkingDay(new Date(cursor))) count += 1;
  }
  return Math.max(1, count);
}

// ---------------------------------------------------------------------------
// Stages, cap and report timeliness (plan Q6-Q8, Q16-Q17; frozen route contract)
// ---------------------------------------------------------------------------

export const STAGES = [
  "Lead",
  "Health Check",
  "First call",
  "Paid diagnostic",
  "Offer",
  "Contract",
  "Onboarding",
  "90-day sprint",
  "Monthly rhythm",
  "Review",
] as const;
export type Stage = 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
export const ONBOARDING_STAGE = 6;
export const QUEUED_STAGE = 5;
export const DELIVERY_STAGES: readonly number[] = [7, 8, 9];
export const ONBOARDING_CAP = 3;
export const LEVELS = ["A", "B", "C"] as const;
export type Level = (typeof LEVELS)[number];

export type CapState = "green" | "amber" | "red";
export type ReportStatus = "not_applicable" | "pending" | "on_time" | "late" | "overdue" | "dry_run" | "skipped";

export interface GrowthPartnerReport {
  period: string;
  status: ReportStatus;
  dueAt: string | null;
  readyAt: string | null;
  readySource: "approval" | "sent" | "created" | null;
  sentAt: string | null;
  workingDaysLate: number | null;
}

export function stageName(stage: number): string {
  return STAGES[stage] ?? `Stage ${stage}`;
}

export function isStage(value: unknown): value is Stage {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 9;
}

/** Green below the cap, amber at it, red above it (plan Q8). */
export function capState(onboardingCount: number): CapState {
  if (onboardingCount < ONBOARDING_CAP) return "green";
  return onboardingCount === ONBOARDING_CAP ? "amber" : "red";
}

/** The client_reports row of the evaluated period, if any. */
export interface ReportFacts {
  status: string;
  sentAt: string | null;
  createdAt: string | null;
}

/** The care_approvals row the report points at (`client_reports.approval_id`), if any. */
export interface ApprovalFacts {
  status: string;
  decidedAt: string | null;
}

export interface TimelinessInput {
  stage: number;
  deliverySince: string | null;
  report: ReportFacts | null;
  approval: ApprovalFacts | null;
  now: Date;
}

const APPROVED_STATUSES = new Set(["approved", "sent", "failed"]);

/**
 * When the report counted as built and approved (plan Q16), in order:
 * 1. an approval approved / sent / failed with a decision time: that time;
 * 2. any other approval (refused, still open), or no approval and a report not sent: not ready;
 * 3. no approval and the report sent: its send time, else its created time.
 */
export function reportReadyAt(report: ReportFacts | null, approval: ApprovalFacts | null): { readyAt: string; readySource: "approval" | "sent" | "created" } | null {
  if (!report) return null;
  if (approval) {
    if (APPROVED_STATUSES.has(approval.status) && approval.decidedAt) return { readyAt: approval.decidedAt, readySource: "approval" };
    return null;
  }
  if (report.status !== "sent") return null;
  if (report.sentAt) return { readyAt: report.sentAt, readySource: "sent" };
  return report.createdAt ? { readyAt: report.createdAt, readySource: "created" } : null;
}

/**
 * The report chip for one partner (plan Q9, Q16, Q17). The period is always the month before `now` (SAST); only partners
 * in delivery (stage 7-9) since the start of that month owe one.
 */
export function reportTimeliness(input: TimelinessInput): GrowthPartnerReport {
  const period = previousPeriod(input.now);
  const sentAt = input.report?.sentAt ?? null;
  const owes =
    DELIVERY_STAGES.includes(input.stage) && input.deliverySince != null && new Date(input.deliverySince).getTime() <= new Date(periodBounds(period).from).getTime();
  if (!owes) return { period, status: "not_applicable", dueAt: null, readyAt: null, readySource: null, sentAt, workingDaysLate: null };
  const due = reportDueAt(period);
  const dueAt = due.toISOString();
  if (input.report && (input.report.status === "dry_run" || input.report.status === "skipped")) {
    return { period, status: input.report.status, dueAt, readyAt: null, readySource: null, sentAt, workingDaysLate: null };
  }
  const ready = reportReadyAt(input.report, input.approval);
  if (ready) {
    const readyDate = new Date(ready.readyAt);
    const late = readyDate.getTime() >= due.getTime();
    return {
      period,
      status: late ? "late" : "on_time",
      dueAt,
      readyAt: readyDate.toISOString(),
      readySource: ready.readySource,
      sentAt,
      workingDaysLate: late ? workingDaysAfterDue(period, readyDate) : null,
    };
  }
  const overdue = input.now.getTime() >= due.getTime();
  return { period, status: overdue ? "overdue" : "pending", dueAt, readyAt: null, readySource: null, sentAt, workingDaysLate: overdue ? workingDaysAfterDue(period, input.now) : null };
}
