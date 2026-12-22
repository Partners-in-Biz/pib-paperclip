/**
 * The send path of a cold request (PAR-22268, plan `stage5-tickets` on PAR-22196). It runs before any other sender is chosen, so cold
 * mail never meets the email provider, the default account or a fallback.
 *
 * It goes out only from a lane mailbox, while the window is open in all of the lead's zones, and inside the mailbox's and the
 * campaign's daily caps. When it cannot go yet the answer is `failed`, `permanent: false`, with `retryAt`: nothing is reserved or
 * stored, and Campaigns asks again then with every check run again.
 *
 * The lane is the company's own: a request whose context names a client is refused.
 *
 * Transport: cold mail has its own slot, and only the mock is registered, for a company in dry run. A live cold send is refused.
 */
import { isInColdWindow, nextColdWindow, type ColdSend, type MailSendRequested } from "@partnersinbiz/pib-plugin-kit";
import { assignedMailbox, assignMailbox, getColdMailbox, laneDay, reserveColdSlot, rotationOrder, type ColdMailboxRow } from "./cold-lane.js";
import { MailboxError } from "./domain.js";
import { DRY_RUN_PROVIDER, dryRunOutbox, readDryRun } from "./dry-run.js";
import { errorMessage, type Env } from "./gmail/env.js";
import { messageIdFor } from "./gmail/mime.js";
import type { SendRecordInput, SendRow } from "./gmail/types.js";
import { COLD_REFUSED } from "./pick-sender.js";
import { OWN_SENDER, requestSenderKey } from "./sender.js";
import { failed, resultFromRow, type SendOptions, type SendResult } from "./send-shared.js";
import { checkSuppression } from "./suppression.js";

/** Checks older than this are run again by Campaigns before anything goes out. */
export const COLD_CHECK_MAX_AGE_MS = 15 * 60_000;
/** How long a request waits for a paused mailbox before it asks again. */
const PAUSED_RETRY_MS = 60 * 60_000;

export const COLD_MAILBOX_REMOVED = "Not sent: the mailbox that sent this lead's first email was removed from the cold sending lane, and a follow-up never moves to another mailbox.";
export const COLD_NO_FIRST_STEP = "Not sent: this follow-up has no first email from the cold sending lane, so there is no mailbox to send it from.";
export const COLD_NO_WINDOW = "Not sent: the lead's time zones have no shared sending hours.";
export const COLD_CLIENT_REFUSED = "Not sent: this cold email is for a client, and the cold sending lane belongs to the company itself.";
export const COLD_RETRY_REFUSED = "A cold email cannot be sent again by hand. The campaign asks again itself, after it has checked that the lead may still be emailed.";

interface ColdTransport {
  provider: string;
  /** The id of a message already handed over under this key, or null. Asked before a second attempt. */
  find(key: string): Promise<string | null>;
  /** A live transport must send the header `Message-ID: messageIdFor(request.key, mailbox.address)`: that is what is recorded, and what a reply's In-Reply-To is matched on. */
  send(mailbox: ColdMailboxRow, request: MailSendRequested): Promise<string>;
}

function mockTransport(companyId: string): ColdTransport {
  const outbox = dryRunOutbox(companyId);
  const idempotencyKey = (key: string) => `${companyId}:${key}`.slice(0, 256);
  const addresses = (list: MailSendRequested["to"] | undefined) => (list ?? []).map((a) => a.email);
  return {
    provider: DRY_RUN_PROVIDER,
    find: async (key) => outbox.sent.find((sent) => sent.email.idempotencyKey === idempotencyKey(key))?.id ?? null,
    async send(mailbox, request) {
      // No Reply-To: an answer always arrives at the lane mailbox.
      const outcome = await outbox.send({
        from: mailbox.address,
        to: addresses(request.to),
        cc: addresses(request.cc),
        bcc: addresses(request.bcc),
        subject: request.subject,
        html: request.html ?? null,
        text: request.text ?? null,
        headers: {
          "Message-ID": messageIdFor(request.key, mailbox.address),
          ...(request.attachments?.length ? { "X-Dry-Run-Attachments": request.attachments.map((a) => a.filename).join(", ").slice(0, 500) } : {}),
        },
        tags: [{ name: "pib_dry_run", value: "1" }],
        idempotencyKey: idempotencyKey(request.key),
      });
      if (!outcome.ok) throw new MailboxError(`Dry run outbox refused the message: ${outcome.error}`);
      return outcome.id;
    },
  };
}

/** Only the mock exists, and only for a dry-run company. Null: a live cold send, which is refused. */
export async function coldTransport(env: Env, companyId: string): Promise<ColdTransport | null> {
  return (await readDryRun(env.ctx, companyId)).dryRun ? mockTransport(companyId) : null;
}

/** The lane's facts of a request, or null when one is missing or unreadable (the request is then refused, never guessed at). */
export function readColdSend(value: unknown): ColdSend | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const text = (item: unknown) => (typeof item === "string" && item.trim() && item.length <= 300 ? item.trim() : null);
  const enrollmentId = text(v.enrollmentId);
  const campaignId = text(v.campaignId);
  const checkedAt = text(v.checkedAt);
  if (!enrollmentId || !campaignId || !checkedAt || Number.isNaN(Date.parse(checkedAt))) return null;
  if (v.step !== "first" && v.step !== "follow_up") return null;
  if (!Array.isArray(v.timeZones) || !v.timeZones.every((zone) => text(zone))) return null;
  const cap = v.poolDailyCap ?? null;
  if (cap !== null && !(typeof cap === "number" && Number.isInteger(cap) && cap >= 0 && cap <= 1_000_000)) return null;
  const followUpsDue: NonNullable<ColdSend["followUpsDue"]> = [];
  if (v.followUpsDue != null && !Array.isArray(v.followUpsDue)) return null;
  for (const item of (v.followUpsDue ?? []) as Array<Record<string, unknown> | null>) {
    const key = text(item?.key);
    const enrollment = text(item?.enrollmentId);
    if (!key || !enrollment) return null;
    followUpsDue.push({ key, enrollmentId: enrollment });
  }
  return { timeZones: v.timeZones.map((zone) => String(zone).trim()), checkedAt, campaignId, enrollmentId, step: v.step, poolDailyCap: cap as number | null, ...(v.step === "first" ? { followUpsDue } : {}) };
}

function waiting(request: MailSendRequested, error: string, retryAt: Date): SendResult {
  return { key: request.key, status: "failed", messageId: null, threadId: null, sentAt: null, error, permanent: false, retryAt: retryAt.toISOString(), context: request.context };
}

type Slot = { kind: "slot"; mailbox: ColdMailboxRow } | { kind: "wait"; error: string; at: Date } | { kind: "refused"; error: string };

const WAIT_REASONS = {
  spacing: "the lane mailbox sent an email less than 5 minutes ago",
  cap: "the lane mailboxes have no room left today",
  campaign_cap: "the campaign has started its daily number of new leads",
  day_change: "the new sending day has just begun",
  busy: "the lane is busy",
} as const;

/** A slot on the enrollment's own mailbox, or for its first step on the active mailbox with the fewest sends that has room. */
async function takeSlot(env: Env, companyId: string, request: MailSendRequested, facts: ColdSend): Promise<Slot> {
  const db = env.ctx.db;
  const now = () => new Date(env.now());
  let candidates: string[];
  try {
    const assigned = await assignedMailbox(db, companyId, facts.enrollmentId);
    if (assigned) {
      const mailbox = await getColdMailbox(db, companyId, assigned);
      if (!mailbox) return { kind: "refused", error: COLD_REFUSED };
      if (mailbox.status === "removed") return { kind: "refused", error: COLD_MAILBOX_REMOVED };
      candidates = [assigned];
    } else if (facts.step === "follow_up") {
      return { kind: "refused", error: COLD_NO_FIRST_STEP };
    } else {
      candidates = await rotationOrder(db, companyId, laneDay(now()));
    }
  } catch (error) {
    env.ctx.logger.warn("Cold send refused: the lane cannot be read", { companyId, key: request.key, error: errorMessage(error) });
    return { kind: "refused", error: COLD_REFUSED };
  }

  let wait: Extract<Slot, { kind: "wait" }> = { kind: "wait", error: "Not sent yet: no mailbox of the cold sending lane is active.", at: new Date(env.now() + PAUSED_RETRY_MS) };
  let known = false;
  for (const mailboxId of candidates) {
    const reservation = await reserveColdSlot(
      db,
      { companyId, mailboxId, sendKey: request.key, enrollmentId: facts.enrollmentId, campaignId: facts.campaignId, stepKind: facts.step, campaignDailyCap: facts.poolDailyCap, followUpsDue: facts.followUpsDue },
      now,
    );
    if (reservation.kind === "refused") continue;
    if (reservation.kind === "wait") {
      const at = new Date(reservation.retryAt);
      if (!known || at < wait.at) wait = { kind: "wait", error: `Not sent yet: ${WAIT_REASONS[reservation.reason]}.`, at };
      known = true;
      continue;
    }
    if ((await assignMailbox(db, companyId, facts.enrollmentId)) !== mailboxId) throw new MailboxError("This lead already belongs to another lane mailbox");
    const mailbox = await getColdMailbox(db, companyId, mailboxId);
    // Paused or removed since the slot was taken: the slot stays used, the email does not go.
    if (mailbox?.status === "active") return { kind: "slot", mailbox };
    if (mailbox?.status === "removed") return { kind: "refused", error: COLD_MAILBOX_REMOVED };
    return { kind: "wait", error: "Not sent yet: the lead's lane mailbox is paused.", at: new Date(env.now() + PAUSED_RETRY_MS) };
  }
  return wait;
}

/** Sends, waits (`retryAt`) or refuses one cold request. `before` is its stored row: never `sent`, and never failed for good. */
export async function performColdSend(env: Env, companyId: string, request: MailSendRequested, options: SendOptions, before: SendRow | null, problem: string | null): Promise<SendResult> {
  const record = (mailbox: ColdMailboxRow | null): SendRecordInput => ({
    key: request.key,
    companyId,
    sourcePlugin: options.sourcePlugin,
    accountId: mailbox?.account_id ?? null,
    fromAddress: mailbox?.address ?? null,
    to: request.to,
    subject: request.subject,
    context: request.context,
    request,
  });
  const refuse = async (error: string, skipped: Parameters<typeof failed>[2] = []): Promise<SendResult> => {
    await env.store.recordSendFailure(record(null), error, true, skipped);
    return failed(request, error, skipped);
  };

  let transport: ColdTransport | null = null;
  try {
    transport = await coldTransport(env, companyId);
  } catch (error) {
    env.ctx.logger.warn("Cold send refused: the dry-run setting cannot be read", { companyId, key: request.key, error: errorMessage(error) });
  }
  const facts = request.coldSend;
  if (!transport || !facts?.enrollmentId) return refuse(COLD_REFUSED);
  if (problem) return refuse(problem);
  // The lane sends as the company and checks the company's do-not-email list, so a client's email never goes through it.
  if (requestSenderKey(request) !== OWN_SENDER) return refuse(COLD_CLIENT_REFUSED);

  const sent = async (mailbox: ColdMailboxRow | null, messageId: string, skipped: NonNullable<SendResult["suppressed"]>): Promise<SendResult> => {
    const address = mailbox?.address ?? before?.from_address ?? "";
    await env.store.markSendSentProvider(request.key, {
      provider: transport.provider,
      providerMessageId: messageId,
      accountId: mailbox?.account_id ?? before?.account_id ?? null,
      fromAddress: address,
      // An answer's In-Reply-To names this, so it is linked to this send even when it comes from another address.
      rfcMessageId: address ? messageIdFor(request.key, address) : null,
      skipped,
    });
    return {
      key: request.key,
      status: "sent",
      messageId: `${transport.provider}:${messageId}`,
      threadId: null,
      sentAt: new Date(env.now()).toISOString(),
      error: null,
      permanent: false,
      context: request.context,
      provider: transport.provider,
      dryRun: true,
      // The message carries no Reply-To, so an answer arrives at the lane mailbox it was sent from.
      replyTo: address || null,
      ...(skipped.length ? { suppressed: skipped } : {}),
    };
  };

  // An earlier attempt that may have gone out is settled first, whatever the window, the caps or the suppression list say now.
  if (before && before.attempts > 0) {
    const found = await transport.find(request.key);
    if (found) return sent(null, found, before.skipped ?? []);
  }

  const now = new Date(env.now());
  // A check time well ahead of our clock says nothing about its age either.
  if (Math.abs(now.getTime() - Date.parse(facts.checkedAt)) > COLD_CHECK_MAX_AGE_MS) return waiting(request, "Not sent yet: the checks on this lead are over 15 minutes old.", now);

  const check = await checkSuppression(env.store, companyId, request);
  if (check.blocked) return refuse(check.error ?? "Not sent: every recipient is on the do-not-email list.", check.skipped);

  const opening = nextColdWindow(now, facts.timeZones);
  if (!opening) return refuse(COLD_NO_WINDOW);
  if (!isInColdWindow(now, facts.timeZones)) return waiting(request, "Not sent yet: it is outside the lead's sending hours.", opening);

  const slot = await takeSlot(env, companyId, request, facts);
  if (slot.kind === "refused") return refuse(slot.error);
  if (slot.kind === "wait") return waiting(request, slot.error, nextColdWindow(slot.at, facts.timeZones) ?? slot.at);

  const row = record(slot.mailbox);
  if (!(await env.store.claimSend(row, false))) {
    const current = await env.store.getSend(companyId, request.key);
    if (current && (current.status === "sent" || (current.status === "failed" && current.permanent))) return resultFromRow(current);
    throw new MailboxError("This message is already being sent");
  }
  let messageId: string;
  try {
    // Another delivery may have tried since `before` was read.
    const attempts = (await env.store.getSend(companyId, request.key))?.attempts ?? 0;
    messageId = (attempts > 1 ? await transport.find(request.key) : null) ?? (await transport.send(slot.mailbox, check.request));
  } catch (error) {
    await env.store.markRetrying(row, errorMessage(error)).catch(() => undefined);
    throw error;
  }
  const result = await sent(slot.mailbox, messageId, check.skipped);
  env.ctx.logger.info("Dry run: cold message recorded, not sent", { companyId, key: request.key, mailboxId: slot.mailbox.id });
  return result;
}
