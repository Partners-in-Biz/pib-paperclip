/**
 * Growth Partner programme (PAR-19347 T1): South African working-day calendar
 * and the monthly report due date.
 *
 * Calendar rule: a report for period M (YYYY-MM) is built on the 1st of M+1
 * and approved by working day REPORT_DUE_WORKING_DAY of M+1. Working days skip
 * weekends and South African public holidays (Public Holidays Act 36 of 1994),
 * including the rule that a holiday falling on a Sunday moves to the Monday.
 */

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
  const [y, m, d] = reportDueDate(period).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + 1) - SAST_OFFSET_MS);
}
