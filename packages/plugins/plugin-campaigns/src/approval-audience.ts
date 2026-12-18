/**
 * The approved audience: who a launch would enroll right now, as a count and a
 * hash of the sorted contact ids. Stored when approval is requested and
 * compared before a launch, so someone tagged between the request and the
 * approval is noticed. Uses the same resolution as the launch (`launchAudience`).
 */
import { createHash } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { launchAudience } from "./audience.js";
import { countCurrentClients } from "./client-exclusion.js";
import type { CampaignDraft, CampaignStepDraft } from "./domain.js";

export interface ApprovalAudience {
  /** Contact ids a launch would enroll, sorted. */
  contactIds: string[];
  count: number;
  hash: string;
}

/** Same people in any order give the same hash; one more or one less changes it. */
export function audienceFingerprint(contactIds: Iterable<string>): ApprovalAudience {
  const sorted = [...new Set(contactIds)].sort();
  const hash = createHash("sha256").update(sorted.join("\n")).digest("hex");
  return { contactIds: sorted, count: sorted.length, hash };
}

/** The people a launch of this campaign would enroll now (the launch's own resolution, no explicit ids). */
export async function approvalAudience(
  ctx: PluginContext,
  companyId: string,
  campaign: CampaignDraft,
  steps: CampaignStepDraft[],
  defaultCountry?: string,
): Promise<ApprovalAudience> {
  const { eligible } = await launchAudience(ctx, companyId, campaign, steps, [], defaultCountry);
  return audienceFingerprint(eligible.map((contact) => contact.id));
}

/** `launchCampaign` refuses a client's campaign's first launch without the client's written yes on record. */
export const CLIENT_YES_MISSING = "Record the client's yes on the campaign screen: where the client said yes (a link to the comment or email) and a tick that you have seen it, then Approve and launch.";

/** The refusal when the people a launch would reach are not the ones the approver saw. */
export function audienceChangedMessage(before: number | null | undefined, now: number): string {
  return `The audience changed since you looked (${before ?? "unknown"}, now ${now}). Look again.`;
}

/**
 * How many of these contacts are current clients (F17; W1-23): CRM lifecycle `customer`, or a contact whose
 * `account_ids` point to a company with lifecycle `customer`. Null when the read fails: shown as unknown, never 0 (S6).
 */
export async function customerCount(ctx: PluginContext, companyId: string, contactIds: string[]): Promise<number | null> {
  if (contactIds.length === 0) return 0;
  return countCurrentClients(ctx, companyId, contactIds).catch(() => null);
}
