/**
 * Cold enrolment (W1-27, plan PAR-20807 rev 3, 5.2 and section 7; proof B1; opened by S5-14, PAR-22271).
 *
 * Enrolling into an icp campaign needs an open cold lane: the Mailbox said so (`mail.cold-lane.state`) less than 24 hours
 * ago, with a transport, AND the company's email gate is on `enforce`. A state that is missing, stale, unreadable or
 * without a transport is a closed lane, and so is a gate that is off, on warn or unreadable. A contact tagged
 * `outbound:*` is refused in every campaign without an ICP, whatever the lane says: at enrolment and at each step.
 * The Mailbox checks its lane again for every email; an open lane here sends nothing by itself.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { coldLaneIsOpen, readColdLaneState, type ColdLaneState } from "@partnersinbiz/pib-plugin-kit";
import type { CampaignDraft } from "./domain.js";
import { isColdCampaign, isOutboundContact } from "./client-exclusion.js";
import type { EmailBasisGate } from "./preferences.js";
import { addressHash, launchPlan } from "./tranche-approval.js";

export type ColdEnrolmentRefusal = "no_cold_lane" | "cold_gate_not_enforce";

const laneState = (companyId: string) => ({ scopeKind: "company" as const, scopeId: companyId, namespace: "campaigns-senders", stateKey: "cold-lane" });

/** One announcement of a company at a time: it is a read and then a write, and an older `open` must not land over a newer `closed`. */
const announcements = new Map<string, Promise<unknown>>();

/** Keeps the Mailbox's last word on the lane, the newest `checkedAt` winning (events can arrive late). False: not kept. */
export function rememberColdLane(ctx: PluginContext, companyId: string, payload: unknown): Promise<boolean> {
  const kept = (announcements.get(companyId) ?? Promise.resolve()).then(() => keepNewest(ctx, companyId, payload));
  announcements.set(companyId, kept.catch(() => undefined));
  return kept;
}

async function keepNewest(ctx: PluginContext, companyId: string, payload: unknown): Promise<boolean> {
  const state = readColdLaneState(payload);
  if (!state) return false;
  let before: ColdLaneState | null;
  try {
    before = readColdLaneState(await ctx.state.get(laneState(companyId)));
  } catch (error) {
    // It cannot be told whether this one is newer. Closing is always safe; opening is not.
    if (state.open) throw error;
    before = null;
  }
  if (before && Date.parse(before.checkedAt) > Date.parse(state.checkedAt)) return false;
  await ctx.state.set(laneState(companyId), state);
  return true;
}

/** The lane as the Mailbox last announced it, or null when that is missing, malformed or unreadable: closed. */
export async function readColdLane(ctx: PluginContext, companyId: string): Promise<ColdLaneState | null> {
  try {
    return readColdLaneState(await ctx.state.get(laneState(companyId)));
  } catch (error) {
    ctx.logger.warn("The cold lane state could not be read, so the lane counts as closed", { companyId, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/** Whether cold leads may be enrolled now: a fresh, open lane with a transport, and the email gate on `enforce`. */
export function hasColdLane(lane: ColdLaneState | null, gate: EmailBasisGate | null, now: number = Date.now()): boolean {
  return gate === "enforce" && coldLaneIsOpen(lane, now);
}

/** Why this enrolment is refused, or null. Only cold enrolments (icp campaign, `outbound:*` contact) are ever refused. */
export function coldEnrolmentRefusal(
  campaign: Pick<CampaignDraft, "id" | "icpId">,
  tags: readonly string[],
  gate: EmailBasisGate | null,
  lane: ColdLaneState | null,
  now: number = Date.now(),
): ColdEnrolmentRefusal | null {
  // Trap 9: the lane is for the leads a launch approval covers. An `outbound:*` contact in any other campaign has none.
  if (!isColdCampaign(campaign)) return isOutboundContact([...tags]) ? "no_cold_lane" : null;
  if (hasColdLane(lane, gate, now)) return null;
  return coldLaneIsOpen(lane, now) ? "cold_gate_not_enforce" : "no_cold_lane";
}

/** The refusal a person or agent reads; it starts with the reason code. */
export function coldEnrolmentMessage(refusal: ColdEnrolmentRefusal, who: string, campaign: Pick<CampaignDraft, "icpId">): string {
  if (!isColdCampaign(campaign)) return `no_cold_lane: ${who} cannot be enrolled. ${OUTBOUND_NEEDS_ICP}. Nobody was enrolled and nothing was sent.`;
  return refusal === "no_cold_lane"
    ? `no_cold_lane: ${who} cannot be enrolled. A campaign built from an ICP needs an open cold sending lane, and the Mailbox has not reported one in the last 24 hours. Nobody was enrolled and nothing was sent.`
    : `cold_gate_not_enforce: ${who} cannot be enrolled. Cold outreach needs the company's email gate on enforce. Nobody was enrolled and nothing was sent.`;
}

export const OUTBOUND_NEEDS_ICP = "A contact tagged outbound:* is a cold lead, and only a campaign built from an ICP may contact cold leads";

/**
 * Why a cold step may not go to `address`, or null. An `outbound:*` contact is never contacted by a campaign without an
 * ICP, and a lead only at the verified address it was promoted with, the one the launch approval covers. Pure.
 */
export function coldStepRefusal(campaign: Pick<CampaignDraft, "icpId" | "icpSnapshot">, contactId: string, address: string): string | null {
  if (!isColdCampaign(campaign)) return OUTBOUND_NEEDS_ICP;
  const approved = launchPlan(campaign)?.addressHashes[contactId];
  if (!approved) return "The launch approval does not say which verified address this lead was promoted with";
  return approved === addressHash(contactId, address) ? null : "The address in the CRM is no longer the verified address this lead was promoted with";
}

/**
 * The end of the lane day `at` falls in. The lane day is the calendar day in Africa/Johannesburg (the Mailbox counts its
 * slots by it), which has no daylight saving: always UTC+2.
 */
export function laneDayEnd(at: Date): Date {
  const day = 86_400_000;
  const offset = 2 * 3_600_000;
  return new Date((Math.floor((at.getTime() + offset) / day) + 1) * day - offset);
}
