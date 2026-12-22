/**
 * What the Mailbox tells other modules about the cold lane (`mail.cold-lane.state`, PAR-22271): open or closed, and the health of each
 * lane domain. Campaigns enrolls cold leads only on a fresh `open`. It decides nothing about a send: `cold-send.ts` reads the
 * transport and the mailbox again for every email.
 */
import { MAIL_EVENTS, type ColdLaneState } from "@partnersinbiz/pib-plugin-kit";
import { listColdMailboxes } from "./cold-lane.js";
import { coldTransport } from "./cold-send.js";
import { sendingDomain } from "./dns.js";
import { senderDomainHealth } from "./domain-health.js";
import { errorMessage, type Env } from "./gmail/env.js";

/** The lane as it is now, or null for a company that never had a lane mailbox. An unreadable lane is closed. */
export async function coldLaneState(env: Env, companyId: string): Promise<ColdLaneState | null> {
  // Taken before the reads: of two states, the one with the later time then also read the lane later.
  const now = env.now();
  const checkedAt = new Date(now).toISOString();
  const state = (transport: string | null, reason: string | null, domains: ColdLaneState["domains"] = []): ColdLaneState => ({
    key: `cold-lane:${checkedAt}`,
    open: reason === null,
    transport,
    reason,
    checkedAt,
    domains,
  });
  try {
    const mailboxes = await listColdMailboxes(env.ctx.db, companyId);
    if (mailboxes.length === 0) return null;
    const transport = (await coldTransport(env, companyId))?.provider ?? null;
    const names = new Set(mailboxes.filter((row) => row.status !== "removed").map((row) => sendingDomain(row.address) ?? row.address.slice(row.address.lastIndexOf("@") + 1)));
    const domains: ColdLaneState["domains"] = [];
    for (const name of [...names].sort()) {
      const health = await senderDomainHealth(env.store, companyId, name, now);
      domains.push({ domain: name, status: health.status, reasons: health.reasons, checkedAt: health.checkedAt, stale: health.stale });
    }
    if (!transport) return state(null, "Nothing can send cold email for this company yet.", domains);
    if (!mailboxes.some((row) => row.status === "active")) return state(transport, "No lane mailbox is active.", domains);
    return state(transport, null, domains);
  } catch (error) {
    env.ctx.logger.warn("The cold lane cannot be read, so it is announced closed", { companyId, error: errorMessage(error) });
    return state(null, "The cold sending lane could not be read.");
  }
}

/** Announces the lane. Never throws: a lost event is made up within the hour, and a receiver that hears nothing keeps the lane closed. */
export async function announceColdLane(env: Env, companyId: string): Promise<void> {
  try {
    const state = await coldLaneState(env, companyId);
    if (state) await env.ctx.events.emit(MAIL_EVENTS.coldLaneState, companyId, state as unknown as Record<string, unknown>);
  } catch (error) {
    env.ctx.logger.info("mail.cold-lane.state emit failed", { companyId, error: errorMessage(error) });
  }
}
