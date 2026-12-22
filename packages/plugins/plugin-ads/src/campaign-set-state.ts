/**
 * What a run of a whole campaign (PAR-22253, spec PAR-22197 section 3) leaves on its proposal, and what that means for switching the campaign on.
 * `resume_campaign` is refused, when proposed and when run, for a campaign made by a set that failed, was cut off, is still running or did not match
 * on the read-back, until the owner or an admin clears that set.
 */
import { requireCapSetter } from "./campaign-caps.js";
import { audit, clearSetProposal, getCampaign, getProposal, setProposalsOfCampaign, type ProposalRow } from "./db.js";
import { AdsError } from "./domain.js";
import { note } from "./issues.js";
import type { CampaignTarget } from "./proposal-input.js";
import type { AdsRuntime } from "./runtime.js";

/** Saved in `proposals.execution`, before and after every call to Meta. */
export interface SetExecution {
  startedAt: string;
  finishedAt?: string;
  by: string;
  approvalId: string;
  approvedBy: string;
  /** The call to Meta that was about to be made and has no known answer: it may or may not have happened. Null when nothing is in doubt. */
  step: string | null;
  created: { campaignId: string | null; adSetId: string | null; ads: Array<{ name: string; creativeId: string | null; adId: string | null }> };
  results: Array<{ what: string; ok: boolean; externalId?: string; error?: string }>;
  /** Only true when the read-back found everything as approved. */
  verified: boolean;
  mismatches: string[];
  interrupted?: boolean;
  cleared?: { by: string; at: string; note: string | null };
}

/** The saved state of a set's run, or null when it never started (or a person made it by hand). */
export function setExecutionOf(p: Pick<ProposalRow, "kind" | "execution">): SetExecution | null {
  return p.kind === "create_campaign_set" && p.execution && "created" in p.execution ? (p.execution as unknown as SetExecution) : null;
}

/** What a person needs to know about a set that did not complete. */
export function setFailureText(x: SetExecution): string {
  const made = [x.created.campaignId ? `campaign ${x.created.campaignId}` : null, x.created.adSetId ? `ad set ${x.created.adSetId}` : null, ...x.created.ads.flatMap((a) => [a.creativeId ? `creative ${a.creativeId}` : null, a.adId ? `ad ${a.adId}` : null])].filter(Boolean);
  const parts = [made.length ? `Made in Meta, all created paused: ${made.join(", ")}.` : "No created part was recorded."];
  if (x.step) parts.push(`This step may or may not have happened, so look in Meta: ${x.step}.`);
  if (x.mismatches.length) parts.push(`Not as approved: ${x.mismatches.join("; ")}.`);
  parts.push("Nothing is retried by itself and the approval is used up. The campaign cannot be resumed from here until the owner or an admin has checked it and cleared this change.");
  return parts.join(" ");
}

/** Throws (code `set_not_cleared`) when a campaign to resume came from a set that is not finished and matching, and not cleared. */
export async function assertSetsMayResume(rt: AdsRuntime, targets: Array<Pick<CampaignTarget, "accountId" | "campaignExternalId" | "campaignName">>): Promise<void> {
  for (const t of targets) {
    const name = (await getCampaign(rt.ctx, rt.companyId, t.accountId, t.campaignExternalId))?.name ?? t.campaignName;
    const found = await setProposalsOfCampaign(rt.ctx, rt.companyId, { accountId: t.accountId, campaignExternalId: t.campaignExternalId, name });
    // A set that recorded this campaign decides. Only without one can a set whose campaign call got no answer have made it: that goes by name.
    const byId = found.filter((p) => setExecutionOf(p)?.created.campaignId === t.campaignExternalId);
    const bad = (byId.length ? byId : found).find((p) => {
      const x = setExecutionOf(p);
      return !x?.cleared && !(p.status === "executed" && x?.verified === true);
    });
    if (bad) {
      const why = bad.status === "executing" ? "is still being made" : setExecutionOf(bad)?.mismatches?.length ? "does not match what was approved" : "was not made completely";
      throw new AdsError(`"${t.campaignName}" ${why} (change ${bad.id}), so it cannot be switched on. The owner or an admin checks it in Meta and clears that change first.`, "set_not_cleared");
    }
  }
}

/** The owner or an admin has looked at a set that did not complete, and takes it as it is. It changes nothing in Meta; a resume is still its own proposal. */
export async function clearCampaignSet(rt: AdsRuntime, input: { proposalId: string; userId: string | null; note?: string | null }): Promise<ProposalRow> {
  if (!input.userId) throw new AdsError("Only a signed-in person clears a campaign that did not complete. An agent cannot.");
  await requireCapSetter(rt, input.userId, "clear a whole campaign that did not complete", "Only the company owner or an admin can clear a campaign that did not complete.");
  const p = await getProposal(rt.ctx, rt.companyId, input.proposalId);
  if (!p) throw new AdsError("That proposal was not found.");
  if (p.kind !== "create_campaign_set" || p.status !== "failed") throw new AdsError("Only a whole campaign whose run did not complete can be cleared.");
  if (setExecutionOf(p)?.cleared) return p;
  const by = `user:${input.userId}`;
  if (!(await clearSetProposal(rt.ctx, rt.companyId, p.id, { by, at: rt.now().toISOString(), note: input.note?.slice(0, 400) ?? null }))) throw new AdsError("This change moved on while you were looking at it. Open it again.");
  await audit(rt.ctx, rt.companyId, { actor: by, action: "proposal.set_cleared", scopeKey: p.scope_key, subject: p.id, detail: { note: input.note?.slice(0, 200) ?? null, campaignId: setExecutionOf(p)?.created.campaignId ?? null } });
  await note(rt.ctx, rt.companyId, p.approval_issue_id, "**Cleared.** The owner or an admin checked this campaign and cleared it. Clearing changed nothing in Meta; switching it on is a separate approved change.");
  return (await getProposal(rt.ctx, rt.companyId, p.id))!;
}
