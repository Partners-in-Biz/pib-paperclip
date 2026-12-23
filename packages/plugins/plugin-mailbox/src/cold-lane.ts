/**
 * The cold sending lane (PAR-22264): which mailboxes may send cold mail, how many a day, and how far apart.
 *
 * Nothing here sends. `reserveColdSlot` only claims a place in a mailbox's day; every limit is decided inside one SQL statement, so
 * requests that arrive together cannot pass a limit together. The rows live in migrations 016 and 017.
 */
import { MailboxError } from "./domain.js";
import { LANE_PROVIDER } from "./lane-provider.js";
import { NAMESPACE } from "./namespace.js";

/** Said wherever ordinary mail, or an ordinary setting, meets a lane mailbox. */
export const COLD_LANE_REFUSED = "This mailbox belongs to the cold sending lane, so it cannot be the default, belong to a client or send other mail.";

export const COLD_MAX_CEILING = 25;
export const COLD_SPACING_MS = 5 * 60_000;
export const COLD_IDLE_DAYS = 14;
export const COLD_BOUNCE_LIMIT = 3;
export const COLD_BOUNCE_DAYS = 7;
const DAY_MS = 86_400_000;
/** The cap day is the calendar day in Africa/Johannesburg, which is UTC+2 all year. */
const LANE_OFFSET_MS = 2 * 3_600_000;
/** Every lost race means another request took a slot, and a day has at most 25 of them. */
const MAX_ATTEMPTS = COLD_MAX_CEILING + 5;
/** After this many sending days the ramp is at its top. */
const RAMP_DAYS = 15;

export type ColdMailboxStatus = "active" | "paused" | "removed";

export interface ColdMailboxRow {
  id: string;
  company_id: string;
  address: string;
  account_id: string | null;
  status: ColdMailboxStatus;
  ceiling: number;
  pause_reason: string | null;
  created_at: string;
  /** When the status last changed. Bounces are counted from here, so ceiling and link changes leave it alone. */
  updated_at: string;
}

export interface ColdDb {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  execute(sql: string, params?: unknown[]): Promise<{ rowCount: number }>;
}

export function laneDay(at: Date): string {
  return new Date(at.getTime() + LANE_OFFSET_MS).toISOString().slice(0, 10);
}

function laneDayStart(day: string): number {
  return Date.parse(`${day}T00:00:00.000Z`) - LANE_OFFSET_MS;
}

/** The first moment of the next lane day at which a slot can be reserved. */
function nextLaneOpening(day: string): Date {
  return new Date(laneDayStart(day) + DAY_MS + COLD_SPACING_MS);
}

/** 10 a day for sending days 1-5, 15 for 6-10, 20 for 11-15, then 25. */
export function rampCap(sendingDay: number): number {
  if (sendingDay <= 5) return 10;
  if (sendingDay <= 10) return 15;
  if (sendingDay <= 15) return 20;
  return COLD_MAX_CEILING;
}

/** Which sending day `today` is, from the earlier days with a send (newest first). 14 days without one start the ramp again. */
export function sendingDayNumber(today: string, earlier: readonly string[]): number {
  let next = Date.parse(today);
  let count = 0;
  for (const day of earlier) {
    const at = Date.parse(day);
    if ((next - at) / DAY_MS - 1 >= COLD_IDLE_DAYS) break;
    count += 1;
    next = at;
  }
  return count + 1;
}

/**
 * SQL condition: this account belongs to the cold lane. It matches the address as well as the link, so an account connected before it
 * is linked is already isolated. A removed mailbox that never sent cold mail is an ordinary account again; one that did stays out.
 */
export function coldLaneCondition(account: string): string {
  // An SMTP/IMAP account exists only for the lane, so it stays one when its address leaves the lane.
  return `(${account}.provider = '${LANE_PROVIDER}' OR EXISTS (SELECT 1 FROM ${NAMESPACE}.cold_mailboxes cm WHERE cm.company_id = ${account}.company_id
    AND (cm.account_id = ${account}.id OR cm.address = lower(btrim(${account}.address)))
    AND (cm.status <> 'removed' OR EXISTS (SELECT 1 FROM ${NAMESPACE}.cold_sends cs WHERE cs.mailbox_id = cm.id))))`;
}

const COLUMNS = "id, company_id, address, account_id, status, ceiling, pause_reason, created_at, updated_at";
const MAILBOXES = `${NAMESPACE}.cold_mailboxes`;
const SENDS = `${NAMESPACE}.cold_sends`;
const ASSIGNMENTS = `${NAMESPACE}.cold_assignments`;

export async function listColdMailboxes(db: ColdDb, companyId: string): Promise<ColdMailboxRow[]> {
  return db.query<ColdMailboxRow>(`SELECT ${COLUMNS} FROM ${MAILBOXES} WHERE company_id = $1 ORDER BY address`, [companyId]);
}

export async function getColdMailbox(db: ColdDb, companyId: string, id: string): Promise<ColdMailboxRow | null> {
  return (await db.query<ColdMailboxRow>(`SELECT ${COLUMNS} FROM ${MAILBOXES} WHERE company_id = $1 AND id = $2`, [companyId, id]))[0] ?? null;
}

/** Today's cap of a mailbox: the ramp step, or the ceiling a person set when that is lower. */
export async function coldCapToday(db: ColdDb, mailbox: Pick<ColdMailboxRow, "id" | "company_id" | "ceiling">, day: string): Promise<{ cap: number; ramp: number; sendingDay: number }> {
  const days = await db.query<{ lane_day: string }>(
    `SELECT DISTINCT lane_day FROM ${SENDS} WHERE company_id = $1 AND mailbox_id = $2 AND lane_day < $3 ORDER BY lane_day DESC LIMIT ${RAMP_DAYS}`,
    [mailbox.company_id, mailbox.id, day],
  );
  const sendingDay = sendingDayNumber(day, days.map((row) => row.lane_day));
  const ramp = rampCap(sendingDay);
  return { cap: Math.min(ramp, mailbox.ceiling), ramp, sendingDay };
}

export interface ColdReservationRequest {
  companyId: string;
  mailboxId: string;
  sendKey: string;
  enrollmentId: string;
  campaignId: string;
  stepKind: "first" | "follow_up";
  /** First steps only: the most leads this campaign may start on one lane day, over all mailboxes. Null or absent: only the mailbox cap. */
  campaignDailyCap?: number | null;
  /** First steps only: the follow-ups due today. Each one that has no slot yet keeps a slot free on its own mailbox. */
  followUpsDue?: ReadonlyArray<{ key: string; enrollmentId: string }>;
}

export type ColdReservation =
  | { kind: "reserved"; mailboxId: string; laneDay: string; slot: number; reservedAt: string; existing: boolean }
  | { kind: "wait"; reason: "spacing" | "cap" | "campaign_cap" | "day_change" | "busy"; retryAt: string }
  | { kind: "refused"; reason: "unknown_mailbox" | "paused" | "removed" };

/** SQL: the slots of a mailbox kept for the due follow-ups of its enrollments that have none on this day yet. `due` is a jsonb array. */
function heldSlots(company: string, mailbox: string, day: string, due: string): string {
  return `(SELECT count(DISTINCT d.key) FROM jsonb_to_recordset(${due}::jsonb) AS d(key text, enrollment text)
            JOIN ${ASSIGNMENTS} a ON a.company_id = ${company} AND a.enrollment_id = d.enrollment AND a.mailbox_id = ${mailbox}
           WHERE NOT EXISTS (SELECT 1 FROM ${SENDS} h WHERE h.company_id = ${company} AND h.send_key = d.key AND h.lane_day = ${day}))`;
}

/** SQL: how many leads a campaign started on this day. */
function campaignStarts(company: string, campaign: string, day: string): string {
  return `(SELECT COALESCE(max(c.campaign_start), 0) FROM ${SENDS} c WHERE c.company_id = ${company} AND c.campaign_id = ${campaign} AND c.lane_day = ${day})`;
}

/** The active mailboxes, the one with the fewest sends on this day first, then by id. */
export async function rotationOrder(db: ColdDb, companyId: string, day: string): Promise<string[]> {
  const rows = await db.query<{ id: string }>(
    `SELECT m.id FROM ${MAILBOXES} m WHERE m.company_id = $1 AND m.status = 'active'
      ORDER BY (SELECT count(*) FROM ${SENDS} s WHERE s.company_id = m.company_id AND s.mailbox_id = m.id AND s.lane_day = $2), m.id`,
    [companyId, day],
  );
  return rows.map((row) => row.id);
}

/** The mailbox an enrollment stays on. A slot without an assignment (a crash between the two writes) counts as one. */
export async function assignedMailbox(db: ColdDb, companyId: string, enrollmentId: string): Promise<string | null> {
  const rows = await db.query<{ mailbox_id: string | null }>(
    `SELECT COALESCE((SELECT a.mailbox_id FROM ${ASSIGNMENTS} a WHERE a.company_id = $1 AND a.enrollment_id = $2),
                     (SELECT s.mailbox_id FROM ${SENDS} s WHERE s.company_id = $1 AND s.enrollment_id = $2 ORDER BY s.reserved_at, s.mailbox_id LIMIT 1)) AS mailbox_id`,
    [companyId, enrollmentId],
  );
  return rows[0]?.mailbox_id ?? null;
}

/** Fixes the enrollment to the mailbox of its first slot, once; it is never changed. Answers the mailbox that holds it. */
export async function assignMailbox(db: ColdDb, companyId: string, enrollmentId: string): Promise<string | null> {
  await db.execute(
    `INSERT INTO ${ASSIGNMENTS} (company_id, enrollment_id, mailbox_id)
     SELECT s.company_id, s.enrollment_id, s.mailbox_id FROM ${SENDS} s WHERE s.company_id = $1 AND s.enrollment_id = $2 ORDER BY s.reserved_at, s.mailbox_id LIMIT 1
     ON CONFLICT DO NOTHING`,
    [companyId, enrollmentId],
  );
  return assignedMailbox(db, companyId, enrollmentId);
}

/**
 * Claims one slot of a mailbox's lane day.
 *
 * Races: two requests that cannot see each other compute the same next slot, so the primary key lets one in. The loser inserts
 * nothing, reads again, and now sees the winner in both the cap and the spacing check. A pause or a lower ceiling saved at the same
 * moment is waited for by FOR SHARE and checked again. The key only covers one day, so nothing is reserved in the first five minutes
 * of a day: that keeps the spacing across midnight. Slots are never deleted, or the first argument would not hold.
 *
 * The campaign cap works the same way. Two first steps on different mailboxes share no slot, so each first step also takes the next
 * start number of its campaign and day, which is unique (migration 017): only one of them gets it and the other counts again.
 */
export async function reserveColdSlot(db: ColdDb, request: ColdReservationRequest, now: () => Date = () => new Date()): Promise<ColdReservation> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const at = now();
    const day = laneDay(at);
    const mailbox = await getColdMailbox(db, request.companyId, request.mailboxId);
    if (!mailbox) return { kind: "refused", reason: "unknown_mailbox" };
    if (mailbox.status !== "active") return { kind: "refused", reason: mailbox.status };

    const { cap, ramp } = await coldCapToday(db, mailbox, day);
    const from = new Date(at.getTime() - COLD_SPACING_MS).toISOString();
    const until = new Date(at.getTime() + COLD_SPACING_MS).toISOString();
    const first = request.stepKind === "first";
    const campaignCap = first ? (request.campaignDailyCap ?? null) : null;
    const due = JSON.stringify(first ? (request.followUpsDue ?? []).map((item) => ({ key: item.key, enrollment: item.enrollmentId })) : []);
    const state = (
      await db.query<{ used: number | string; near: string | null; held: number | string; started: number | string }>(
        `SELECT (SELECT count(*) FROM ${SENDS} WHERE company_id = $1 AND mailbox_id = $2 AND lane_day = $3) AS used,
                (SELECT max(reserved_at) FROM ${SENDS} WHERE company_id = $1 AND mailbox_id = $2 AND reserved_at > $4::timestamptz AND reserved_at < $5::timestamptz) AS near,
                ${heldSlots("$1", "$2", "$3", "$6")} AS held,
                ${campaignStarts("$1", "$7", "$3")} AS started`,
        [request.companyId, request.mailboxId, day, from, until, due, request.campaignId],
      )
    )[0]!;
    // Read after the use above: when a twin of this request made the day full or too close, its slot is found here.
    const mine = await db.query<{ mailbox_id: string; slot: number; reserved_at: string }>(
      `SELECT mailbox_id, slot, reserved_at FROM ${SENDS} WHERE company_id = $1 AND send_key = $2 AND lane_day = $3`,
      [request.companyId, request.sendKey, day],
    );
    if (mine[0]) {
      if (mine[0].mailbox_id !== request.mailboxId) throw new MailboxError("This cold send already holds a slot on another lane mailbox");
      return { kind: "reserved", mailboxId: mine[0].mailbox_id, laneDay: day, slot: Number(mine[0].slot), reservedAt: mine[0].reserved_at, existing: true };
    }
    if (at.getTime() < laneDayStart(day) + COLD_SPACING_MS) {
      return { kind: "wait", reason: "day_change", retryAt: new Date(laneDayStart(day) + COLD_SPACING_MS).toISOString() };
    }
    if (campaignCap !== null && Number(state.started) >= campaignCap) return { kind: "wait", reason: "campaign_cap", retryAt: nextLaneOpening(day).toISOString() };
    if (Number(state.used) + Number(state.held) >= cap) return { kind: "wait", reason: "cap", retryAt: nextLaneOpening(day).toISOString() };
    if (state.near) return { kind: "wait", reason: "spacing", retryAt: new Date(Date.parse(state.near) + COLD_SPACING_MS).toISOString() };

    const inserted = await db.execute(
      `INSERT INTO ${SENDS} (company_id, mailbox_id, lane_day, slot, send_key, enrollment_id, campaign_id, step_kind, reserved_at, campaign_start)
       SELECT m.company_id, m.id, $3, (SELECT COALESCE(max(s.slot), 0) + 1 FROM ${SENDS} s WHERE s.mailbox_id = m.id AND s.lane_day = $3), $4, $5, $6, $7, $8::timestamptz,
              CASE WHEN $7 = 'first' THEN ${campaignStarts("$1", "$6", "$3")} + 1 END
         FROM ${MAILBOXES} m
        WHERE m.company_id = $1 AND m.id = $2 AND m.status = 'active'
          AND (SELECT COALESCE(max(s.slot), 0) FROM ${SENDS} s WHERE s.mailbox_id = m.id AND s.lane_day = $3) + ${heldSlots("$1", "m.id", "$3", "$12")} < LEAST(m.ceiling, $9::int)
          AND ($13::int IS NULL OR ${campaignStarts("$1", "$6", "$3")} < $13::int)
          AND NOT EXISTS (SELECT 1 FROM ${SENDS} s WHERE s.mailbox_id = m.id AND s.reserved_at > $10::timestamptz AND s.reserved_at < $11::timestamptz)
          FOR SHARE OF m
       ON CONFLICT DO NOTHING`,
      [request.companyId, request.mailboxId, day, request.sendKey, request.enrollmentId, request.campaignId, request.stepKind, at.toISOString(), ramp, from, until, due, campaignCap],
    );
    if (inserted.rowCount === 1) {
      const row = (await db.query<{ slot: number; reserved_at: string }>(`SELECT slot, reserved_at FROM ${SENDS} WHERE company_id = $1 AND send_key = $2 AND lane_day = $3`, [request.companyId, request.sendKey, day]))[0]!;
      return { kind: "reserved", mailboxId: request.mailboxId, laneDay: day, slot: Number(row.slot), reservedAt: row.reserved_at, existing: false };
    }
  }
  return { kind: "wait", reason: "busy", retryAt: new Date(now().getTime() + COLD_SPACING_MS).toISOString() };
}
