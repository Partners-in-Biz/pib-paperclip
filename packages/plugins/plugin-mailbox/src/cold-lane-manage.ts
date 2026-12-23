/**
 * What a person does with the cold lane's mailboxes (add, pause, resume, remove, ceiling), the pause after hard bounces, and the log of
 * both. The worker only lets a board user call the first five.
 */
import { randomUUID } from "node:crypto";
import { COLD_BOUNCE_DAYS, COLD_BOUNCE_LIMIT, COLD_MAX_CEILING, coldCapToday, getColdMailbox, laneDay, listColdMailboxes, type ColdDb, type ColdMailboxRow } from "./cold-lane.js";
import { announceColdLane } from "./cold-lane-state.js";
import { MailboxError } from "./domain.js";
import { isEspProvider } from "./esp/types.js";
import type { Env } from "./gmail/env.js";
import type { AccountRow } from "./gmail/types.js";
import { NAMESPACE } from "./namespace.js";
import { hardBounceRecipients } from "./suppression.js";

const MAILBOXES = `${NAMESPACE}.cold_mailboxes`;
const ADDRESS = /^[^\s@<>,;"]+@[^\s@<>,;"]+\.[^\s@<>,;"]+$/;

const laneDb = (env: Env): ColdDb => env.ctx.db as unknown as ColdDb;

async function log(env: Env, row: Pick<ColdMailboxRow, "id" | "company_id" | "address">, action: string, message: string, by: string | null, detail: Record<string, unknown> = {}): Promise<void> {
  await env.ctx.activity.log({ companyId: row.company_id, message, entityType: "cold_mailbox", entityId: row.id, metadata: { action, address: row.address, by, ...detail } });
}

function checkedCeiling(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > COLD_MAX_CEILING) throw new MailboxError(`The ceiling must be a whole number from 1 to ${COLD_MAX_CEILING}`);
  return value;
}

async function required(env: Env, companyId: string, id: string): Promise<ColdMailboxRow> {
  const row = await getColdMailbox(laneDb(env), companyId, id);
  if (!row) throw new MailboxError("Lane mailbox not found");
  return row;
}

export function laneAddress(value: unknown): string {
  const address = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!ADDRESS.test(address)) throw new MailboxError("Enter one full email address");
  return address;
}

/** An ordinary account may only join the lane when nothing else sends from it. */
export function assertMayJoinLane(account: AccountRow): void {
  if (isEspProvider(account.provider)) throw new MailboxError("This is a send-only provider account. The cold lane sends from Gmail mailboxes only.");
  if (account.is_default) throw new MailboxError("This is the default mailbox. Make another mailbox the default first.");
  if (account.client_ref) throw new MailboxError("This mailbox belongs to a client, so it cannot send cold mail.");
}

const NEW_PAUSED = "New. Resume it when it is ready.";

/** Puts an address in the lane, always paused: only a person resumes it. */
export async function addColdMailbox(env: Env, companyId: string, userId: string, input: { address: string; accountId?: string | null; ceiling?: unknown }): Promise<ColdMailboxRow> {
  const address = laneAddress(input.address);
  const ceiling = input.ceiling === undefined || input.ceiling === null ? null : checkedCeiling(input.ceiling);
  // The foreign key does not know the company, so the account is always looked up inside it.
  let account: AccountRow | null;
  if (input.accountId) {
    account = await env.store.getAccount(companyId, input.accountId);
    if (!account) throw new MailboxError("Mailbox not found");
    if (account.address.trim().toLowerCase() !== address) throw new MailboxError("That account has another address");
  } else {
    account = (await env.store.listAccounts(companyId)).find((row) => row.address.trim().toLowerCase() === address) ?? null;
  }
  if (account) assertMayJoinLane(account);
  // A removed address keeps its row, and with it its sending history: adding it again brings the row back.
  const saved = await laneDb(env).execute(
    `INSERT INTO ${MAILBOXES} AS m (id, company_id, address, account_id, ceiling, status, pause_reason) VALUES ($1, $2, $3, $4, COALESCE($5::int, ${COLD_MAX_CEILING}), 'paused', $6)
     ON CONFLICT (company_id, address) DO UPDATE SET status = 'paused', pause_reason = EXCLUDED.pause_reason, account_id = EXCLUDED.account_id, ceiling = COALESCE($5::int, m.ceiling), updated_at = now()
     WHERE m.status = 'removed'`,
    [randomUUID(), companyId, address, account?.id ?? null, ceiling, NEW_PAUSED],
  );
  if (saved.rowCount === 0) throw new MailboxError("This address is already a lane mailbox");
  const row = (await listColdMailboxes(laneDb(env), companyId)).find((item) => item.address === address)!;
  await log(env, row, "add", `Lane mailbox ${address} added`, userId, { ceiling: row.ceiling });
  await announceColdLane(env, companyId);
  return row;
}

/**
 * Pauses the lane mailbox of this address because its connection was made or taken away, whatever it was before. Connecting also adds
 * the address to the lane when it is not there; `existingOnly` leaves a removed or unknown address alone.
 */
export async function pauseForConnection(env: Env, companyId: string, userId: string, address: string, reason: string, options: { existingOnly?: boolean } = {}): Promise<void> {
  const changed = options.existingOnly
    ? await laneDb(env).execute(`UPDATE ${MAILBOXES} SET status = 'paused', pause_reason = $3, updated_at = now() WHERE company_id = $1 AND address = $2 AND status = 'active'`, [companyId, address, reason])
    : await laneDb(env).execute(
        `INSERT INTO ${MAILBOXES} AS m (id, company_id, address, status, pause_reason) VALUES ($1, $2, $3, 'paused', $4)
         ON CONFLICT (company_id, address) DO UPDATE SET status = 'paused', pause_reason = EXCLUDED.pause_reason, updated_at = now() WHERE m.status <> 'paused'`,
        [randomUUID(), companyId, address, reason],
      );
  if (changed.rowCount === 0) return;
  const row = (await listColdMailboxes(laneDb(env), companyId)).find((item) => item.address === address);
  if (row) await log(env, row, "pause", `Lane mailbox ${address} paused: ${reason}`, userId, { reason });
  await announceColdLane(env, companyId);
}

async function setStatus(env: Env, companyId: string, id: string, from: ColdMailboxRow["status"][], to: ColdMailboxRow["status"], reason: string | null): Promise<ColdMailboxRow | null> {
  const changed = await laneDb(env).execute(
    `UPDATE ${MAILBOXES} SET status = $3, pause_reason = $4, updated_at = now() WHERE company_id = $1 AND id = $2 AND status IN (${from.map((status) => `'${status}'`).join(", ")})`,
    [companyId, id, to, reason],
  );
  if (changed.rowCount === 0) return null;
  await announceColdLane(env, companyId);
  return getColdMailbox(laneDb(env), companyId, id);
}

export async function pauseColdMailbox(env: Env, companyId: string, userId: string, id: string, reason: string | null): Promise<ColdMailboxRow> {
  const before = await required(env, companyId, id);
  const row = await setStatus(env, companyId, id, ["active"], "paused", reason?.trim().slice(0, 300) || "Paused by a person");
  if (!row) throw new MailboxError(`This lane mailbox is ${before.status === "active" ? "being changed, try again" : before.status}`);
  await log(env, row, "pause", `Lane mailbox ${row.address} paused`, userId, { reason: row.pause_reason });
  return row;
}

export async function resumeColdMailbox(env: Env, companyId: string, userId: string, id: string): Promise<ColdMailboxRow> {
  const before = await required(env, companyId, id);
  const row = await setStatus(env, companyId, id, ["paused"], "active", null);
  if (!row) throw new MailboxError(before.status === "removed" ? "This lane mailbox was removed. Add its address again." : "This lane mailbox is not paused");
  await log(env, row, "resume", `Lane mailbox ${row.address} resumed`, userId, { pausedFor: before.pause_reason });
  return row;
}

export async function removeColdMailbox(env: Env, companyId: string, userId: string, id: string): Promise<ColdMailboxRow> {
  await required(env, companyId, id);
  const row = await setStatus(env, companyId, id, ["active", "paused"], "removed", null);
  if (!row) throw new MailboxError("This lane mailbox is already removed");
  await log(env, row, "remove", `Lane mailbox ${row.address} removed`, userId);
  return row;
}

export async function setColdCeiling(env: Env, companyId: string, userId: string, id: string, value: unknown): Promise<ColdMailboxRow> {
  const ceiling = checkedCeiling(value);
  const before = await required(env, companyId, id);
  const changed = await laneDb(env).execute(`UPDATE ${MAILBOXES} SET ceiling = $3 WHERE company_id = $1 AND id = $2 AND status <> 'removed'`, [companyId, id, ceiling]);
  if (changed.rowCount === 0) throw new MailboxError("This lane mailbox was removed. Add its address again.");
  await log(env, before, "ceiling", `Lane mailbox ${before.address} ceiling set to ${ceiling}`, userId, { from: before.ceiling, to: ceiling });
  return { ...before, ceiling };
}

/** The lane as a person sees it: each mailbox with today's cap and use. */
export async function coldLaneView(env: Env, companyId: string, now: Date = new Date()) {
  const db = laneDb(env);
  const day = laneDay(now);
  const used = new Map(
    (await db.query<{ mailbox_id: string; used: number | string }>(`SELECT mailbox_id, count(*) AS used FROM ${NAMESPACE}.cold_sends WHERE company_id = $1 AND lane_day = $2 GROUP BY mailbox_id`, [companyId, day])).map((row) => [row.mailbox_id, Number(row.used)]),
  );
  const mailboxes = [];
  for (const row of await listColdMailboxes(db, companyId)) {
    const { cap, ramp, sendingDay } = await coldCapToday(db, row, day);
    mailboxes.push({ id: row.id, address: row.address, accountId: row.account_id, status: row.status, pauseReason: row.pause_reason, ceiling: row.ceiling, rampCap: ramp, sendingDay, capToday: cap, reservedToday: used.get(row.id) ?? 0 });
  }
  return { laneDay: day, mailboxes };
}

/**
 * Pauses the lane mailbox behind this account when 3 different people hard bounced in 7 days. Called on every sync of the account, so a
 * run that failed here is made up by the next one. Bounces from before the last status change do not count: a person who resumed the
 * mailbox has seen them.
 */
export async function pauseForHardBounces(env: Env, account: AccountRow, now: Date = new Date()): Promise<boolean> {
  const companyId = account.company_id;
  const address = account.address.trim().toLowerCase();
  const mailbox = (await listColdMailboxes(laneDb(env), companyId)).find((row) => row.status === "active" && (row.account_id === account.id || row.address === address));
  if (!mailbox) return false;
  const since = new Date(Math.max(now.getTime() - COLD_BOUNCE_DAYS * 86_400_000, Date.parse(mailbox.updated_at)));
  const dead = new Set<string>();
  for (const row of await env.store.bouncesSince(companyId, account.id, since.toISOString())) {
    for (const email of await hardBounceRecipients(env.store, companyId, row)) dead.add(email);
  }
  if (dead.size < COLD_BOUNCE_LIMIT) return false;
  const reason = `${dead.size} hard bounces in ${COLD_BOUNCE_DAYS} days`;
  const paused = await setStatus(env, companyId, mailbox.id, ["active"], "paused", reason);
  if (!paused) return false;
  await log(env, paused, "pause", `Lane mailbox ${paused.address} paused: ${reason}`, null, { reason });
  return true;
}
