/**
 * TikTok's Content Sharing Guidelines (Direct Post, rule 5c): a post goes to a connected TikTok account only after a person
 * agreed to TikTok's terms beside the button that posts. That click is the owner's sign-off, and its ledger row keeps the
 * exact text agreed to. An agent, the client's link, a policy change or the autonomy ladder can never give it.
 * A manual account is posted by hand in TikTok, where the person agrees there: it is not gated.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { postFingerprint } from "./content-hash.js";
import { destinationsForPost, getAccountsByIds, isManual, postOverrides, type PostRow } from "./db.js";
import { liveCopies, SocialError } from "./domain.js";
import { tiktokConsentText } from "./oauth/providers/tiktok-post.js";
import { currentSignoffs, latestAt, outcomesForPost, stampOf, type OutcomeRow } from "./review-outcomes.js";

export const NEEDS_PERSON = "This post goes to a connected TikTok account, so a person must approve it: open the post on the Social page → Posts, check the TikTok choices and click Approve. TikTok asks a person to agree to its terms; an agent, a policy or the client's link cannot.";

const NOTE_PREFIX = "TikTok consent: ";

/** The post still goes to a TikTok account we post to ourselves (one already published or skipped needs nothing more). Unreadable rows throw: the caller must not go on. */
export async function hasConnectedTikTok(ctx: PluginContext, companyId: string, post: Pick<PostRow, "id">): Promise<boolean> {
  const ids = liveCopies(await destinationsForPost(ctx, post.id)).filter((d) => d.status !== "published").map((d) => d.account_id);
  if (ids.length === 0) return false;
  return (await getAccountsByIds(ctx, companyId, ids)).some((a) => a.platform === "tiktok" && !isManual(a));
}

export function consentNote(post: PostRow): string {
  return NOTE_PREFIX + tiktokConsentText(postOverrides(post).tiktok);
}

/** The text the person saw beside Approve must be the one this version of the post needs (it changes with branded content). */
export function assertConsentGiven(post: PostRow, consent: string | undefined): void {
  if (!consent) throw new SocialError("Not approved: this post goes to a connected TikTok account. Reload the page and approve it beside TikTok's consent line.");
  if (consent !== tiktokConsentText(postOverrides(post).tiktok)) throw new SocialError("Not approved: the TikTok choices of this post changed after you opened it. Reload and check them again.");
}

/**
 * The owner's latest sign-off is a person's consent to this version's text, given after the post last went back to draft:
 * pulling a post back withdraws the consent, even when it is sent for review again unchanged. An unreadable time does not count. Pure.
 */
export function consentInLedger(rows: OutcomeRow[], post: PostRow, hash: string): boolean {
  if (currentSignoffs(rows, hash).owner !== "approved") return false;
  const latest = latestAt(rows, "owner");
  if (latest?.via !== "ui" || latest.actor_agent_id || latest.note !== consentNote(post)) return false;
  return post.drafted_at == null || stampOf(latest.created_at) > stampOf(post.drafted_at);
}

/** Null when the post may be approved; otherwise why not. Read again from the ledger, whoever asks. */
export async function tiktokConsentRefusal(ctx: PluginContext, companyId: string, post: PostRow): Promise<string | null> {
  if (!(await hasConnectedTikTok(ctx, companyId, post))) return null;
  const { hash } = await postFingerprint(ctx, post);
  return consentInLedger(await outcomesForPost(ctx, companyId, post.id), post, hash) ? null : NEEDS_PERSON;
}
