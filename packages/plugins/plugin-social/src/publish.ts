/**
 * Publishing engine (`publish-due` job, every 5 minutes).
 *
 * 1. Give back claims a crashed run left behind; fail scheduled posts with
 *    nothing left to try.
 * 2. For each due post (company id taken from the row): move scheduled →
 *    publishing, atomically claim its due destinations (attempts + 1).
 * 3. Resolve the account token (refresh when it lapses within 5 minutes),
 *    publish with the post's media and per-platform override, store the
 *    external id/url.
 * 4. Failures retry after 1m, 5m, 15m, 60m; the 5th failure is final.
 *    Published destinations are never published again.
 * 5. Roll the post up to published / partially_published / failed and open
 *    one issue on the first final failure.
 * 6. A manual account has no publishing link: its destination moves to
 *    `awaiting_manual` and one task asks a person to post it by hand. The
 *    post stays `publishing` until that person marks it as posted.
 */
import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import {
  AccountUnavailable,
  envFor,
  markNeedsReconnect,
  refreshAccountToken,
  toProviderAccount,
} from "./accounts.js";
import { saveToDrive } from "./drive.js";
import { reviewGateRefusal } from "./review-gate.js";
import { inScope, scopeLabel, scopeOfRow } from "./clients.js";
import { loadSocialConfig, type SocialConfig } from "./config.js";
import {
  archiveSkippedPost,
  claimDestinations,
  destinationsForPost,
  duePostRefs,
  getAccount,
  getPost,
  isManual,
  parkForHand,
  postsAwaitingHandWithoutIssue,
  getAccountsByIds,
  iso,
  postMedia,
  postOverrides,
  releaseStaleClaims,
  resetFailedDestinations,
  saveDestinationOutcome,
  scheduledPostsWithoutWork,
  setDestinationIssue,
  setManualIssue,
  setPostFailureIssue,
  setPostOutcome,
  setPostStatus,
  updatePostContent,
  type AccountRow,
  type DestinationRow,
  type PostRow,
} from "./db.js";
import { assertDestination, liveCopies, needsRefreshBeforePublish, nextDestinationState, rollupPostStatus, SocialError } from "./domain.js";
import { openManualPostIssue, openPublishFailureIssue } from "./issues.js";
import { parseRedditUrl, parseTweetUrl } from "./post-target.js";
import { graphemeLength } from "./oauth/providers/bluesky.js";
import { xWeightedLength } from "./oauth/providers/x.js";
import { ProviderHttpError } from "./oauth/http.js";
import { providerFor } from "./oauth/registry.js";
import type { PublishOutcome, PublishRequest } from "./oauth/types.js";
import { tiktokOptionsOf, tiktokRequestProblems } from "./oauth/providers/tiktok-post.js";
import { moduleGate } from "./modules.js";
import { isSocialPlatform, PLATFORM_LABELS, PLATFORM_LIMITS, type SocialPlatform } from "./platforms.js";

/** The request a destination publishes: the post plus that platform's override. */
export function buildPublishRequest(post: Pick<PostRow, "body" | "media" | "overrides" | "first_comment" | "reply_to_url" | "quote_url">, platform: SocialPlatform): PublishRequest {
  const override = postOverrides(post)[platform] ?? {};
  const pick = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
  return {
    text: pick(override.text) ?? post.body.trim(),
    title: pick(override.title),
    link: pick(override.link),
    privacy: pick(override.privacy),
    tiktok: platform === "tiktok" ? tiktokOptionsOf(override) : undefined,
    subreddit: pick(override.subreddit),
    boardId: pick(override.boardId),
    firstComment: pick(post.first_comment),
    replyToUrl: pick(post.reply_to_url),
    quoteUrl: pick(post.quote_url),
    media: postMedia(post),
  };
}

/** X supports X replies and quotes; Reddit supports Reddit thread/comment replies. Any other platform or mismatched URL is refused. */
export function unsupportedTargetProblem(platform: SocialPlatform, request: Pick<PublishRequest, "replyToUrl" | "quoteUrl">): string | null {
  if (!(request.replyToUrl || request.quoteUrl)) return null;
  if (platform === "x") {
    if (request.replyToUrl && !parseTweetUrl(request.replyToUrl)) return "X can only reply to an x.com link; remove this destination or change replyToUrl";
    if (request.quoteUrl && !parseTweetUrl(request.quoteUrl)) return "X can only quote an x.com link; remove this destination or change quoteUrl";
    return null;
  }
  if (platform === "reddit") {
    if (request.quoteUrl) return "Reddit cannot quote a post; remove this destination or quoteUrl";
    if (request.replyToUrl && parseRedditUrl(request.replyToUrl)) return null;
    return "Reddit can only reply to a reddit.com thread or comment link; remove this destination or change replyToUrl";
  }
  return `${PLATFORM_LABELS[platform]} cannot reply to or quote an X post yet; remove this destination or the ${request.replyToUrl ? "replyToUrl" : "quoteUrl"}`;
}

/** Problems that would make a destination fail for sure. Checked before scheduling. */
export function validateDestination(platform: SocialPlatform, request: PublishRequest, accountMeta: Record<string, unknown> = {}): string[] {
  const label = PLATFORM_LABELS[platform];
  const limits = PLATFORM_LIMITS[platform];
  const problems: string[] = [];
  const targetProblem = unsupportedTargetProblem(platform, request);
  if (targetProblem) problems.push(targetProblem);
  if (platform === "x" && !request.replyToUrl && !request.quoteUrl && /^\s*(reply(ing)? to|in reply to)\s*(:|@|https?:)/i.test(request.text)) {
    problems.push("This reads like a reply but would go out as a normal post. Pass the post link as replyToUrl and write only the reply text.");
  }
  const imgs = request.media.filter((m) => m.kind === "image").length;
  const vids = request.media.filter((m) => m.kind === "video").length;
  if (limits.needsMedia === "any" && request.media.length === 0) problems.push(`${label} needs an image or a video`);
  if (limits.needsMedia === "image" && imgs === 0) problems.push(`${label} needs an image`);
  if (limits.needsMedia === "video" && vids !== 1) problems.push(`${label} needs exactly one video`);
  if (!limits.video && vids > 0) problems.push(`${label} posts from here do not support video`);
  if (request.media.length > limits.maxMedia) problems.push(`${label} takes at most ${limits.maxMedia} media items`);
  const length = platform === "x" ? xWeightedLength(request.link && !request.text.includes(request.link) ? `${request.text}\n\n${request.link}` : request.text)
    : platform === "bluesky" ? graphemeLength(request.text)
    : Array.from(request.text).length;
  const redditReply = platform === "reddit" && Boolean(request.replyToUrl && parseRedditUrl(request.replyToUrl));
  const maxText = platform === "x" && accountMeta.longPosts ? 25_000 : redditReply ? 10_000 : limits.maxText;
  if (length > maxText) problems.push(`${label} text is ${length} characters; the limit is ${maxText}. Add a ${label} override.`);
  if (platform === "reddit" && !redditReply && !request.subreddit && !accountMeta.defaultSubreddit) problems.push("Reddit needs a subreddit (post override or account default)");
  if (platform === "pinterest" && !request.boardId && !accountMeta.boardId) problems.push("Pinterest needs a board");
  if (platform === "reddit" && !redditReply && !(request.title ?? request.text.split("\n")[0] ?? "").trim()) problems.push("Reddit needs a title");
  if (redditReply && !request.text.trim()) problems.push("Reddit reply needs text");
  if (!request.text && request.media.length === 0 && !request.link) problems.push(`${label} needs text or media`);
  if (platform === "tiktok") problems.push(...tiktokRequestProblems(request, accountMeta.manual === true));
  return problems;
}

function publishable(account: AccountRow): string | null {
  if (account.status === "disabled") return `${account.display_name} is disconnected`;
  if (!isManual(account) && !account.token_enc) return `${account.display_name} is disconnected`;
  return null;
}

async function publishDestination(
  ctx: PluginContext,
  config: SocialConfig,
  post: PostRow,
  destination: DestinationRow,
): Promise<{ outcome: PublishOutcome; account: AccountRow | null; manual?: boolean }> {
  const companyId = post.company_id;
  const account = await getAccount(ctx, companyId, destination.account_id);
  if (!account) return { outcome: { ok: false, retryable: false, error: "The destination account was removed" }, account: null };
  const blocked = publishable(account);
  if (blocked) return { outcome: { ok: false, retryable: false, error: blocked }, account };
  // Never publish one client's post to another client's (or own) account, e.g. after the account moved.
  if (!inScope(account, scopeOfRow(post))) {
    return {
      outcome: { ok: false, retryable: false, error: `${account.display_name} belongs to ${scopeLabel(account)}, not ${scopeLabel(post)}; not published` },
      account,
    };
  }
  // Personal posts can only be published to personal accounts by their owner.
  // Org posts cannot use personal accounts.
  try {
    assertDestination({
      postScope: post.scope,
      accountScope: account.scope,
      accountOwnerUserId: account.owner_user_id,
      actorUserId: post.owner_user_id,
    });
  } catch (error) {
    return {
      outcome: { ok: false, retryable: false, error: error instanceof Error ? error.message : String(error) },
      account,
    };
  }
  if (!isSocialPlatform(account.platform)) return { outcome: { ok: false, retryable: false, error: `Unsupported platform ${account.platform}` }, account };
  const platform = account.platform;
  if (isManual(account)) {
    // Checked like any other destination, then handed to a person instead of a provider.
    const targetProblem = unsupportedTargetProblem(platform, buildPublishRequest(post, platform));
    if (targetProblem) return { outcome: { ok: false, retryable: false, error: targetProblem }, account };
    return { outcome: { ok: false, retryable: false }, account, manual: true };
  }
  const provider = providerFor(platform);
  try {
    const keyring = await config.keyring();
    let current = toProviderAccount(account, keyring);
    if (provider.refresh && provider.refreshKind !== "none" && needsRefreshBeforePublish(iso(account.token_expires_at))) {
      try {
        current = (await refreshAccountToken(ctx, config, account)).account;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if ((error instanceof ProviderHttpError && !error.retryable) || error instanceof AccountUnavailable) {
          await markNeedsReconnect(ctx, companyId, account, `Token refresh failed: ${message}`);
        }
        return { outcome: { ok: false, retryable: true, error: `Token refresh failed: ${message}` }, account };
      }
    }
    const env = await envFor(config, platform, current.meta, { idempotencyKey: destination.id });
    const request = buildPublishRequest(post, platform);
    // The draft may have been validated before this destination was attached or the target was added: never fall back to a plain post.
    const targetProblem = unsupportedTargetProblem(platform, request);
    if (targetProblem) return { outcome: { ok: false, retryable: false, error: targetProblem }, account };
    const outcome = await provider.publish(env, current, request);
    if (!outcome.ok && outcome.tokenInvalid) {
      await markNeedsReconnect(ctx, companyId, account, outcome.error ?? "The platform rejected the token");
    }
    // A personal post stays its owner's: no copy in the company Drive.
    if (outcome.ok && post.scope !== "personal") {
      // Not awaited: publish returns immediately; Drive save continues in the background.
      void saveToDrive(ctx, {
        companyId,
        post: { id: post.id, body: post.body, client_kind: post.client_kind, client_ref: post.client_ref },
        platform,
        media: postMedia(post),
        publishedAt: new Date(),
      }).catch(() => undefined);
    }
    return { outcome, account };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof AccountUnavailable) {
      if (error.needsReconnect) await markNeedsReconnect(ctx, companyId, account, message);
      return { outcome: { ok: false, retryable: false, error: message }, account };
    }
    // Configuration problems (missing secret, key...) can be fixed within the retry window.
    return { outcome: { ok: false, retryable: !(error instanceof SocialError), error: message }, account };
  }
}

async function settlePost(ctx: PluginContext, companyId: string, postId: string, accounts: Map<string, AccountRow | null>): Promise<void> {
  const post = await getPost(ctx, companyId, postId);
  if (!post) return;
  let destinations = await destinationsForPost(ctx, postId);
  if (destinations.length > 0 && liveCopies(destinations).length === 0) {
    if (await archiveSkippedPost(ctx, companyId, postId)) return;
    // A person marked a copy as posted in between, or the post already settled: read again.
    destinations = await destinationsForPost(ctx, postId);
    if (liveCopies(destinations).length === 0) return;
  }
  const status = rollupPostStatus(destinations.map((d) => d.status));
  const failed = destinations.filter((d) => d.status === "failed");
  const published = destinations.filter((d) => d.status === "published").length;
  if (status !== "publishing") {
    await setPostOutcome(ctx, postId, {
      status,
      error: destinations.length === 0
        ? "No destination accounts were attached"
        : failed.length ? `${failed.length} of ${liveCopies(destinations).length} destinations failed` : null,
      publishedAt: published > 0,
    });
  }
  const unreported = failed.filter((d) => !d.issue_id);
  if (unreported.length === 0) return;
  for (const d of unreported) {
    if (!accounts.has(d.account_id)) accounts.set(d.account_id, await getAccount(ctx, companyId, d.account_id));
  }
  const rows = unreported.map((destination) => ({ destination, account: accounts.get(destination.account_id) ?? null }));
  if (post.failure_issue_id) {
    const lines = rows.map(({ destination, account }) => `- ${account ? `${account.platform} · ${account.display_name}` : destination.account_id}: ${destination.last_error ?? "failed"}`);
    try {
      await ctx.issues.createComment(post.failure_issue_id, `Publishing failed again:\n\n${lines.join("\n")}`, companyId);
    } catch (error) {
      ctx.logger.info("Could not comment on the failure issue", { postId, error: error instanceof Error ? error.message : String(error) });
    }
    await setDestinationIssue(ctx, postId, post.failure_issue_id);
    return;
  }
  const issueId = await openPublishFailureIssue(ctx, { companyId, post, failed: rows, published });
  if (issueId) {
    await setPostFailureIssue(ctx, postId, issueId);
    await setDestinationIssue(ctx, postId, issueId);
  }
}

/** Publish every due destination of one post. */
export async function publishPost(ctx: PluginContext, config: SocialConfig, postId: string): Promise<{ attempted: number; published: number }> {
  const companyId = config.companyId;
  const post = await getPost(ctx, companyId, postId);
  if (!post) return { attempted: 0, published: 0 };
  if (post.status === "scheduled") {
    // PAR-18527: the last check before the platform call. A post whose Reviewer pass no longer stands goes back to draft unpublished;
    // when the sign-offs cannot be read it stays scheduled and the next run checks again.
    const refusal = await reviewGateRefusal(ctx, companyId, post);
    if (refusal) {
      if (!refusal.unreadable) await holdBack(ctx, companyId, post, refusal.message);
      else ctx.logger.warn("Social publish deferred: the review gate could not be read", { companyId, postId, reason: refusal.message });
      return { attempted: 0, published: 0 };
    }
    if (!(await setPostStatus(ctx, companyId, postId, ["scheduled"], "publishing"))) return { attempted: 0, published: 0 };
  } else if (post.status !== "publishing") {
    return { attempted: 0, published: 0 };
  }
  const claimToken = randomUUID();
  const claimed = await claimDestinations(ctx, postId, claimToken);
  const accounts = new Map<string, AccountRow | null>();
  let published = 0;
  const byHand: Array<{ destination: DestinationRow; account: AccountRow }> = [];
  for (const destination of claimed) {
    const { outcome, account, manual } = await publishDestination(ctx, config, post, destination);
    accounts.set(destination.account_id, account);
    if (manual && account) {
      await parkForHand(ctx, destination.id);
      byHand.push({ destination, account });
      continue;
    }
    const next = nextDestinationState(destination.attempts, { ok: outcome.ok, retryable: outcome.retryable });
    if (outcome.ok) published += 1;
    await saveDestinationOutcome(ctx, destination.id, {
      status: next.status,
      nextAttemptAt: next.nextAttemptAt ? next.nextAttemptAt.toISOString() : null,
      externalId: outcome.externalId ?? null,
      externalUrl: outcome.url ?? null,
      lastError: outcome.ok ? null : (outcome.error ?? "Publish failed").slice(0, 2000),
      result: {
        ok: outcome.ok,
        attempt: destination.attempts,
        at: new Date().toISOString(),
        ...(outcome.detail ?? {}),
        ...(outcome.ok ? {} : { error: outcome.error, retryable: outcome.retryable !== false }),
      },
    });
  }
  if (byHand.length) await ensureManualIssue(ctx, companyId, post, byHand);
  await settlePost(ctx, companyId, postId, accounts);
  return { attempted: claimed.length, published };
}

/** A scheduled post failed the review gate at its publish time: back to draft with the reason, and the Social agent is told. Never throws. */
async function holdBack(ctx: PluginContext, companyId: string, post: PostRow, reason: string): Promise<void> {
  try {
    if (!(await setPostStatus(ctx, companyId, post.id, ["scheduled"], "draft", null))) return;
    const line = `Not published: ${reason}`;
    const note = [post.note, line].filter(Boolean).join("\n");
    await updatePostContent(ctx, companyId, post.id, { note: note.length > 500 ? note.slice(note.length - 500) : note });
    ctx.logger.warn("Social post held back at publish time", { companyId, postId: post.id, reason });
    // Loaded here: review.js reaches back to this module through validate.js.
    const { handToSocialAgent } = await import("./review.js");
    await handToSocialAgent(ctx, companyId, { ...post, status: "draft" }, {
      task: "changes",
      note: `This post was due to publish but was not published: ${reason}\n\nIt is back in draft. Fix what the last review asked for, then send it for review again (\`request-review\`).`,
      wakeReason: "Social post held back at publish time",
    });
  } catch (error) {
    ctx.logger.error("Social post hold-back incomplete", { companyId, postId: post.id, error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * One post-by-hand task per post. A destination that came due later joins the task its waiting siblings already
 * have (`parkForHand` cleared its own id, so only a live task is found here). When the task cannot be opened the
 * destinations keep no id and the next job run tries again.
 */
async function ensureManualIssue(ctx: PluginContext, companyId: string, post: PostRow, waiting: Array<{ destination: DestinationRow; account: AccountRow }>): Promise<void> {
  const known = (await destinationsForPost(ctx, post.id)).find((d) => d.status === "awaiting_manual" && d.issue_id)?.issue_id ?? null;
  const issueId = known ?? (await openManualPostIssue(ctx, { companyId, post, waiting }));
  if (issueId) await setManualIssue(ctx, post.id, issueId);
}

/** Open the task for posts whose hand-post destinations still have none (the host refused it at the publish time). */
async function openMissingManualIssues(ctx: PluginContext, on: (companyId: string) => Promise<boolean>): Promise<void> {
  for (const ref of await postsAwaitingHandWithoutIssue(ctx)) {
    try {
      if (!(await on(ref.company_id))) continue;
      const post = await getPost(ctx, ref.company_id, ref.id);
      if (!post) continue;
      const waiting = (await destinationsForPost(ctx, post.id)).filter((d) => d.status === "awaiting_manual" && !d.issue_id);
      const accounts = new Map((await getAccountsByIds(ctx, ref.company_id, [...new Set(waiting.map((d) => d.account_id))])).map((a) => [a.id, a]));
      const rows = waiting.flatMap((destination) => {
        const account = accounts.get(destination.account_id);
        return account ? [{ destination, account }] : [];
      });
      if (rows.length) await ensureManualIssue(ctx, ref.company_id, post, rows);
    } catch (error) {
      ctx.logger.info("Could not open a post-by-hand task", { postId: ref.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
}

export interface PublishRunSummary {
  companies: number;
  posts: number;
  attempted: number;
  published: number;
  skipped: string[];
}

export async function publishDueJob(ctx: PluginContext, ensureCompany: (companyId: string) => Promise<void>): Promise<PublishRunSummary> {
  const summary: PublishRunSummary = { companies: 0, posts: 0, attempted: 0, published: 0, skipped: [] };
  const on = moduleGate(ctx);
  await releaseStaleClaims(ctx);
  for (const stuck of await scheduledPostsWithoutWork(ctx)) {
    if (!(await on(stuck.company_id))) continue;
    await settlePost(ctx, stuck.company_id, stuck.id, new Map());
  }
  await openMissingManualIssues(ctx, on);
  const due = await duePostRefs(ctx);
  const byCompany = new Map<string, string[]>();
  for (const row of due) byCompany.set(row.company_id, [...(byCompany.get(row.company_id) ?? []), row.id]);
  for (const [companyId, postIds] of byCompany) {
    summary.companies += 1;
    if (!(await on(companyId))) {
      // Switched off in Setup: leave the posts due until it is switched on again.
      summary.skipped.push(`${companyId}: Social is switched off`);
      continue;
    }
    await ensureCompany(companyId).catch(() => undefined);
    const config = await loadSocialConfig(ctx, companyId);
    if (!config.saved) {
      // Without a saved config row the host denies company-scoped calls; leave the posts due.
      summary.skipped.push(`${companyId}: Social settings not saved`);
      ctx.logger.info("Social publish skipped: settings not saved for company", { companyId });
      continue;
    }
    for (const postId of postIds) {
      try {
        const result = await publishPost(ctx, config, postId);
        summary.posts += 1;
        summary.attempted += result.attempted;
        summary.published += result.published;
      } catch (error) {
        ctx.logger.error("Social publish failed for post", { companyId, postId, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  return summary;
}

/** Manual retry: failed destinations go back to pending; published ones stay untouched. */
export async function retryPost(ctx: PluginContext, companyId: string, post: PostRow): Promise<{ reset: number; status: string }> {
  if (post.status !== "failed" && post.status !== "partially_published" && post.status !== "publishing") {
    throw new SocialError(`Only failed or partially published posts can be retried (this one is ${post.status.replace("_", " ")})`);
  }
  const reset = await resetFailedDestinations(ctx, companyId, post.id);
  if (reset === 0) throw new SocialError("There are no failed destinations to retry");
  if (post.status !== "publishing") await setPostStatus(ctx, companyId, post.id, ["failed", "partially_published"], "publishing");
  return { reset, status: "publishing" };
}
