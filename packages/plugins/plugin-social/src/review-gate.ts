/**
 * The review gate on a post's live state (PAR-18527). Approving, scheduling, retrying and publishing a post in a scope
 * whose policy asks for the Reviewer all need the Reviewer's latest verdict to be a pass of the post's current content
 * version, with no "changes" from any stage after it (`reviewGate`). Post cd81ce15 was returned, resubmitted unchanged
 * and approved on an older pass; this check stops that at every step, up to the platform call.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { getPolicyStrict } from "./approval-policy.js";
import { scopeOfRow } from "./clients.js";
import { contentHashOf, postFingerprint } from "./content-hash.js";
import type { PostRow } from "./db.js";
import { outcomesForPost, reviewGate } from "./review-outcomes.js";

export interface GateRefusal {
  message: string;
  /** The policy or the sign-offs could not be read: nothing is known to be wrong, so a job tries again later. */
  unreadable: boolean;
}

/**
 * Null when the post may go on; otherwise why not. Personal posts and scopes whose policy does not ask for the Reviewer are not
 * gated (a person's approval is the gate there). Fail closed: an unreadable policy or ledger refuses.
 */
export async function reviewGateRefusal(ctx: PluginContext, companyId: string, post: PostRow): Promise<GateRefusal | null> {
  if (post.scope === "personal") return null;
  let requireReviewer: boolean;
  try {
    requireReviewer = (await getPolicyStrict(ctx, companyId, scopeOfRow(post))).requireReviewer;
  } catch {
    return { message: "The approval policy could not be read, so the Reviewer's pass could not be checked. Try again.", unreadable: true };
  }
  if (!requireReviewer) return null;
  let rows: Awaited<ReturnType<typeof outcomesForPost>>;
  let fingerprint: Awaited<ReturnType<typeof postFingerprint>>;
  try {
    [rows, fingerprint] = await Promise.all([outcomesForPost(ctx, companyId, post.id), postFingerprint(ctx, post)]);
  } catch {
    return { message: "The sign-offs could not be read, so the Reviewer's pass could not be checked. Try again.", unreadable: true };
  }
  // Rows written before the content version existed are compared by hash: the time now, or no time (it was picked after approval).
  const hashes = [fingerprint.hash, contentHashOf({ ...post, scheduled_at: null }, fingerprint.accountIds)];
  const gate = reviewGate(rows, { hashes, version: fingerprint.version });
  return gate.ok ? null : { message: gate.message, unreadable: false };
}
