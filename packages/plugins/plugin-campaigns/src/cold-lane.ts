/**
 * Cold enrolment (W1-27, plan PAR-20807 rev 3, 5.2 and section 7; proof B1).
 *
 * Enrolling into an icp campaign, or enrolling a contact tagged `outbound:*`, needs the company's email gate on
 * `enforce` AND the campaign on a cold lane (its own sending domain and mailboxes, Stage 5). No cold lane exists before
 * Stage 5, so in wave 1 every such enrolment is refused with `no_cold_lane`: `enroll-contact`, the page's enroll, a
 * launch and a resume. A running enrollment is judged at each step by the send gate instead (`mail.ts` `stepGate`).
 */
import type { CampaignDraft } from "./domain.js";
import { isColdCampaign, isOutboundContact } from "./client-exclusion.js";
import type { EmailBasisGate } from "./preferences.js";

export type ColdEnrolmentRefusal = "no_cold_lane" | "cold_gate_not_enforce";

/** Whether the campaign sends from a cold lane. None exists before Stage 5 (plan 6, M5): always false in wave 1. */
export function hasColdLane(_campaign: Pick<CampaignDraft, "id">): boolean {
  return false;
}

/** Why this enrolment is refused, or null. Only cold enrolments (icp campaign, `outbound:*` contact) are ever refused. */
export function coldEnrolmentRefusal(
  campaign: Pick<CampaignDraft, "id" | "icpId">,
  tags: readonly string[],
  gate: EmailBasisGate | null,
): ColdEnrolmentRefusal | null {
  if (!isColdCampaign(campaign) && !isOutboundContact([...tags])) return null;
  if (!hasColdLane(campaign)) return "no_cold_lane";
  return gate === "enforce" ? null : "cold_gate_not_enforce";
}

/** The refusal a person or agent reads; it starts with the reason code. */
export function coldEnrolmentMessage(refusal: ColdEnrolmentRefusal, who: string): string {
  return refusal === "no_cold_lane"
    ? `no_cold_lane: ${who} cannot be enrolled. Cold outreach (a campaign built from an ICP, or a contact tagged outbound:*) needs a cold sending lane, and there is none yet (Stage 5). Nobody was enrolled and nothing was sent.`
    : `cold_gate_not_enforce: ${who} cannot be enrolled. Cold outreach needs the company's email gate on enforce. Nobody was enrolled and nothing was sent.`;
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
