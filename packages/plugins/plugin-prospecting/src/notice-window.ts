/**
 * The s18 notice window (W2-15, PAR-21559; plan PAR-21470 17.5 and 17.12 item 3). A candidate with no email is a person we
 * found without telling them yet. Its `notice_due_by` is set at insert to now plus `noticeWindowDays` (default
 * `RETENTION_DAYS`); once it is past, and the row is not promoted, the purge deletes it and leaves a person tombstone.
 *
 * Stored in `company_settings` under `noticeWindowDays`. A signed-in person may lower it (1 to `RETENTION_DAYS` days) and
 * may never raise it above `RETENTION_DAYS`; the worker refuses every agent. A read that fails throws, so the caller stops:
 * a row is never stored with a guessed date.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { NAMESPACE } from "./namespace.js";
import { RETENTION_DAYS } from "./retention.js";

export const NOTICE_WINDOW_KEY = "noticeWindowDays";
export const NOTICE_WINDOW_PERSON_ONLY = "Only a signed-in person can change the notice window. An agent cannot.";

/** The window could not be read, or a write was refused. Nothing was stored. */
export class NoticeWindowError extends Error {}

/** The company's window in days. No row, or a stored value that is not a whole number from 1, is `RETENTION_DAYS`; one above it is capped. Throws when the read fails. */
export async function readNoticeWindowDays(ctx: PluginContext, companyId: string): Promise<number> {
  let rows: Array<{ value: unknown }>;
  try {
    rows = await ctx.db.query<{ value: unknown }>(`SELECT value FROM ${NAMESPACE}.company_settings WHERE company_id = $1 AND key = $2`, [companyId, NOTICE_WINDOW_KEY]);
  } catch (error) {
    throw new NoticeWindowError(`The notice window could not be read, so no row was stored: ${error instanceof Error ? error.message : String(error)}`);
  }
  const value = rows[0]?.value;
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? Math.min(value, RETENTION_DAYS) : RETENTION_DAYS;
}

/** The date a row with no email must be dealt with by, when stored at `now`. Pure. */
export function noticeDueBy(now: Date, days: number): Date {
  return new Date(now.getTime() + days * 24 * 60 * 60 * 1000);
}

/**
 * Sets the company's window (a signed-in person only; the worker checks that). The rows already waiting (no email, not
 * promoted) take the earlier of their date and `created_at` plus the new window, so lowering applies to them too.
 */
export async function setNoticeWindow(ctx: PluginContext, companyId: string, actor: string, input: { days?: unknown }): Promise<{ days: number; shortened: number }> {
  const days = input.days;
  if (typeof days !== "number" || !Number.isInteger(days) || days < 1) throw new NoticeWindowError("days must be a whole number of days, 1 or more.");
  if (days > RETENTION_DAYS) throw new NoticeWindowError(`The window can be lowered but never raised above ${RETENTION_DAYS} days.`);
  await ctx.db.execute(
    `INSERT INTO ${NAMESPACE}.company_settings (company_id, key, value, set_by) VALUES ($1, $2, $3::jsonb, $4)
     ON CONFLICT (company_id, key) DO UPDATE SET value = EXCLUDED.value, set_by = EXCLUDED.set_by, set_at = now()`,
    [companyId, NOTICE_WINDOW_KEY, JSON.stringify(days), actor],
  );
  const { rowCount } = await ctx.db.execute(
    `UPDATE ${NAMESPACE}.candidates SET notice_due_by = created_at + ($2::int * interval '1 day'), updated_at = now()
      WHERE company_id = $1 AND email IS NULL AND status NOT IN ('promoting', 'promoted') AND (notice_due_by IS NULL OR notice_due_by > created_at + ($2::int * interval '1 day'))`,
    [companyId, days],
  );
  return { days, shortened: rowCount ?? 0 };
}
