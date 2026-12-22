import { wakeCauseOf } from "./wake-cause.js";
/**
 * Manual accounts: a platform account with no publishing link. The platform has not approved our app yet (TikTok),
 * or a person prefers to post there themselves. Posts to it are drafted, reviewed, approved and scheduled like any
 * other; at the publish time the destination waits (`awaiting_manual`), a task asks a person, and the post page gives
 * them the caption, the media and the platform's own composer. `markDestinationPostedRecord` records that they posted.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { scopeColumns, scopeFromParams, scopeLabel, type ResolvedScope } from "./clients.js";
import { resolveConnectRequests } from "./connect-requests.js";
import {
  type DestinationRow,
  type PostRow,
  archiveSkippedPost,
  clearPostArchived,
  destinationsForPost,
  findAccountByExternal,
  getAccountsByIds,
  insertManualAccount,
  isManual,
  saveDestinationOutcome,
  setPostOutcome,
  skipAwaitingDestination,
} from "./db.js";
import { liveCopies, rollupPostStatus, SocialError } from "./domain.js";
import { closeManualPostIssue } from "./issues.js";
import { startPlan } from "./plan-trigger.js";
import { isSocialPlatform, manualExternalId, PLATFORM_LABELS } from "./platforms.js";
import { assertOwnTarget, getPostDetail, optionalString, requiredString, requirePost, requireUser, xStatusIdFor, type Viewer } from "./service.js";
import { spaceOf } from "./space.js";

const HANDLE = /^[A-Za-z0-9._-]{1,60}$/;

/** `@name`, `name` or a profile link: the bare handle. */
export function cleanHandle(input: string): string {
  let value = input.trim();
  const link = /^https?:\/\/[^/]+\/(?:@|c\/|channel\/|company\/|in\/|r\/|u\/|user\/)?([^/?#]+)/i.exec(value);
  if (link) value = link[1]!;
  value = value.replace(/^@+/, "");
  if (!HANDLE.test(value)) throw new SocialError("Enter the account's handle, like @partnersinbiz (letters, numbers, dots, dashes and underscores)");
  return value;
}

/** A person adds a manual account to this page's scope (own work, a client, or My Social). */
export async function addManualAccountRecord(ctx: PluginContext, viewer: Viewer, params: Record<string, unknown>) {
  const userId = requireUser(viewer, "add a manual account");
  const platform = requiredString(params, "platform");
  if (!isSocialPlatform(platform)) throw new SocialError(`Unknown platform ${platform}`);
  const handle = cleanHandle(requiredString(params, "handle"));
  const personal = spaceOf(params) === "me";
  const target: ResolvedScope = await scopeFromParams(ctx, viewer.companyId, personal ? { ...params, client: null } : params);
  assertOwnTarget(viewer, target.scope);
  const profileUrl = optionalString(params, "profileUrl") ?? null;
  if (profileUrl && !/^https:\/\//i.test(profileUrl)) throw new SocialError("The profile link must start with https://");
  const externalId = manualExternalId(handle);
  const space = { scope: personal ? ("personal" as const) : ("org" as const), ownerUserId: personal ? userId : null };
  const existing = await findAccountByExternal(ctx, viewer.companyId, platform, externalId, space);
  if (existing) throw new SocialError(`@${handle} is already added on ${PLATFORM_LABELS[platform]} (${scopeLabel(existing)})`);
  const displayName = optionalString(params, "displayName") ?? `@${handle}`;
  const saved = await insertManualAccount(ctx, {
    company_id: viewer.companyId,
    platform,
    display_name: displayName.slice(0, 120),
    external_id: externalId,
    handle: `@${handle}`,
    meta: { kind: "manual", via: "manual", ...(profileUrl ? { profileUrl } : {}) },
    scope: space.scope,
    owner_user_id: space.ownerUserId,
    ...scopeColumns(target),
    created_by_user_id: userId,
  });
  if (!personal) {
    // Same follow-ups as a signed-in account: the scope's first plan, and the agent that asked for this platform is told.
    await startPlan(ctx, viewer.companyId, target, wakeCauseOf(viewer));
    await resolveConnectRequests(
      ctx,
      viewer.companyId,
      { platform, accountId: saved.id, displayName, scope: target.scope, reconnectIssueId: null, reconnected: false },
      target.client?.name ?? null,
      wakeCauseOf(viewer),
    );
  }
  return { id: saved.id, platform, displayName, handle: `@${handle}`, manual: true, belongsTo: personal ? "My Social" : scopeLabel(target) };
}

const MARKABLE_POST = new Set(["approved", "scheduled", "publishing", "partially_published", "failed"]);

/**
 * A person posted one destination by hand. `url` is the link to what they posted (optional: not every platform shows
 * one at once). The post rolls up like after a publish run, and the post-by-hand task closes when nothing waits.
 * A skipped copy can be marked too: that corrects the skip, also on a published post or one the skip archived.
 */
export async function markDestinationPostedRecord(ctx: PluginContext, viewer: Viewer, params: Record<string, unknown>) {
  const userId = requireUser(viewer, "mark a post as posted");
  const post = await requirePost(ctx, viewer, requiredString(params, "postId"));
  const destinationId = requiredString(params, "destinationId");
  const url = optionalString(params, "url") || null;
  if (url && !/^https:\/\//i.test(url)) throw new SocialError("The link must start with https://");
  const destinations = await destinationsForPost(ctx, post.id);
  const destination = destinations.find((d) => d.id === destinationId);
  if (!MARKABLE_POST.has(post.status) && !(post.status === "published" && destination?.status === "skipped")) {
    throw new SocialError(`A ${post.status} post cannot be marked as posted. Approve it first.`);
  }
  if (!destination) throw new SocialError("That destination is not on this post");
  if (destination.status === "published") throw new SocialError("That destination is already published");
  if (destination.status === "publishing") throw new SocialError("That destination is being published right now. Try again in a minute.");
  const account = (await getAccountsByIds(ctx, viewer.companyId, [destination.account_id]))[0];
  // An account with a publishing link publishes itself; only a failed attempt or a skipped copy there is settled by hand.
  if (account && !isManual(account) && destination.status !== "failed" && destination.status !== "skipped") {
    throw new SocialError(`${account.display_name} publishes on its own. Only a failed destination can be marked as posted by hand.`);
  }
  await saveDestinationOutcome(ctx, destination.id, {
    status: "published",
    nextAttemptAt: null,
    externalId: xStatusIdFor(account, url),
    externalUrl: url,
    lastError: null,
    result: { ok: true, manual: true, at: new Date().toISOString(), by: userId },
  });
  return settleAfterHand(ctx, viewer, post, destination, true);
}

/** A skip without a reason, from a person: the page has no reason field yet. Agents always give one. */
export const NO_SKIP_REASON = "No reason given";
const SKIP_REASON_MIN = 3;
const SKIP_REASON_MAX = 500;

function skipReason(viewer: Viewer, params: Record<string, unknown>): string {
  const reason = optionalString(params, "reason")?.trim() ?? "";
  if (!reason && !viewer.isAgent) return NO_SKIP_REASON;
  if (reason.length < SKIP_REASON_MIN || reason.length > SKIP_REASON_MAX) {
    throw new SocialError(`Say why this copy is skipped (reason, ${SKIP_REASON_MIN} to ${SKIP_REASON_MAX} characters)`);
  }
  return reason;
}

/**
 * Skip one copy that waits to be posted by hand (a person or an agent). The row stays with who, when and why; nothing
 * is posted and nothing counts as failed. Same access as detach-destination, with two differences: agents are always
 * refused on a personal post, and a delegated approver may skip, because the post's content does not change.
 */
export async function skipDestinationRecord(ctx: PluginContext, viewer: Viewer, params: Record<string, unknown>) {
  const post = await requirePost(ctx, viewer, requiredString(params, "postId"));
  if (viewer.isAgent && post.scope === "personal") throw new SocialError("Agents cannot skip a copy of a personal post. Its owner decides that.");
  const by = viewer.isAgent ? { kind: "agent" as const, id: viewer.agentId } : { kind: "person" as const, id: requireUser(viewer, "skip a copy") };
  const destinationId = requiredString(params, "destinationId");
  const reason = skipReason(viewer, params);
  const destination = (await destinationsForPost(ctx, post.id)).find((d) => d.id === destinationId);
  if (!destination) throw new SocialError("That destination is not on this post");
  if (destination.status !== "awaiting_manual") throw new SocialError("Only a destination that waits to be posted by hand can be skipped");
  if (!(await skipAwaitingDestination(ctx, { companyId: viewer.companyId, postId: post.id, destinationId, by, reason }))) {
    throw new SocialError("That destination no longer waits to be posted by hand");
  }
  ctx.logger.info("Hand-post skipped", { companyId: viewer.companyId, postId: post.id, accountId: destination.account_id, by: `${by.kind}:${by.id ?? "unknown"}`, reason });
  return settleAfterHand(ctx, viewer, post, destination, false);
}

/**
 * Roll the post up after one copy was settled by hand, and close the post-by-hand task when nothing waits.
 * `marked`: a person marked it as posted, so the post is never left archived, whatever `post` said when it was read.
 */
async function settleAfterHand(ctx: PluginContext, viewer: Viewer, post: PostRow, destination: DestinationRow, marked: boolean) {
  let after = await destinationsForPost(ctx, post.id);
  if (after.length > 0 && liveCopies(after).length === 0 && !(await archiveSkippedPost(ctx, viewer.companyId, post.id))) {
    // A person marked a copy as posted in between: settle on what is there now.
    after = await destinationsForPost(ctx, post.id);
  }
  const live = liveCopies(after);
  if (live.length > 0) {
    const status = rollupPostStatus(live.map((d) => d.status));
    const failed = live.filter((d) => d.status === "failed").length;
    // Before its time (approved, scheduled) the post keeps its status until the last destination is out.
    const early = post.status === "approved" || post.status === "scheduled";
    if (status === "published" || (!early && status !== "publishing")) {
      await setPostOutcome(ctx, post.id, {
        status,
        error: failed ? `${failed} of ${live.length} destinations were not published` : null,
        publishedAt: live.some((d) => d.status === "published"),
        unarchive: marked,
      });
    } else if (marked) {
      await clearPostArchived(ctx, viewer.companyId, post.id);
    }
  }
  if (destination.issue_id && destination.status === "awaiting_manual" && !after.some((d) => d.status === "awaiting_manual" && d.issue_id === destination.issue_id)) {
    await closeManualPostIssue(ctx, viewer.companyId, destination.issue_id);
  }
  return getPostDetail(ctx, viewer, post.id);
}
