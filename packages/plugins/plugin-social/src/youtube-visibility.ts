/**
 * YouTube visibility after publishing (PAR-22430): the recheck of already
 * published videos, and the change of one post's video. Neither ever uploads.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { envFor } from "./accounts.js";
import { loadSocialConfig, type SocialConfig } from "./config.js";
import { inScope, scopeLabel, scopeOfRow } from "./clients.js";
import {
  destinationsForPost,
  getAccount,
  saveDestinationVisibility,
  youtubeVisibilityDue,
  type AccountRow,
  type DestinationRow,
} from "./db.js";
import { assertDestination, SocialError } from "./domain.js";
import { socialOn } from "./modules.js";
import { providerFor } from "./oauth/registry.js";
import type { VideoPrivacy } from "./oauth/types.js";
import { reviewGateRefusal } from "./review-gate.js";
import { getPostDetail, requirePost, type Viewer } from "./service.js";
import { freshAccount } from "./tokens.js";

const RECHECK_AFTER_MS = 24 * 60 * 60_000;
const VISIBILITIES = ["public", "unlisted", "private"];

/** A failed read keeps the last known visibility and records why, so it is tried again a day later. */
function checkFields(read: VideoPrivacy): Record<string, unknown> {
  const privacyCheckedAt = new Date().toISOString();
  return read.privacy
    ? { actualPrivacy: read.privacy, privacyCheckedAt, privacyError: null }
    : { privacyCheckedAt, privacyError: (read.error ?? "Visibility could not be read").slice(0, 500) };
}

async function readAccount(ctx: PluginContext, config: SocialConfig, accountId: string, list: DestinationRow[]): Promise<Map<string, VideoPrivacy>> {
  const row = await getAccount(ctx, config.companyId, accountId);
  if (!row) throw new Error("The destination account was removed");
  const provider = providerFor("youtube");
  const account = await freshAccount(ctx, config, row);
  const env = await envFor(config, "youtube", account.meta);
  return provider.videoPrivacy!(env, account, [...new Set(list.map((d) => d.external_id!))]);
}

/** Part of the `collect-metrics` job. One read per account and 50 videos. */
export async function recheckYoutubeVisibility(ctx: PluginContext, ensureCompany: (companyId: string) => Promise<void>, now = new Date()) {
  const summary = { checked: 0, private: 0, unread: 0 };
  const rows = await youtubeVisibilityDue(ctx, new Date(now.getTime() - RECHECK_AFTER_MS).toISOString());
  const byAccount = new Map<string, DestinationRow[]>();
  for (const row of rows) byAccount.set(`${row.company_id} ${row.account_id}`, [...(byAccount.get(`${row.company_id} ${row.account_id}`) ?? []), row]);
  for (const group of byAccount.values()) {
    const { company_id: companyId, account_id: accountId } = group[0]!;
    const on = await socialOn(ctx, companyId);
    if (on) await ensureCompany(companyId).catch(() => undefined);
    const config = on ? await loadSocialConfig(ctx, companyId) : null;
    if (!config?.saved) {
      // Stamp them too: never-checked rows sort first, so unstamped ones would fill the batch on every run.
      for (const dest of group) await saveDestinationVisibility(ctx, dest.id, { privacyCheckedAt: now.toISOString() });
      continue;
    }
    for (let i = 0; i < group.length; i += 50) {
      const list = group.slice(i, i + 50);
      let reads = new Map<string, VideoPrivacy>();
      let failure: string | undefined;
      try {
        reads = await readAccount(ctx, config, accountId, list);
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
        ctx.logger.info("Social YouTube visibility read failed", { companyId, accountId, error: failure });
      }
      for (const dest of list) {
        const read = reads.get(dest.external_id!) ?? { error: failure };
        await saveDestinationVisibility(ctx, dest.id, checkFields(read));
        if (!read.privacy) summary.unread += 1;
        else {
          summary.checked += 1;
          if (read.privacy === "private") summary.private += 1;
        }
      }
    }
  }
  return summary;
}

/** Change the visibility of one published post's YouTube video and report what YouTube holds afterwards. */
export async function setYoutubeVisibility(ctx: PluginContext, viewer: Viewer, params: Record<string, unknown>) {
  const postId = typeof params.postId === "string" ? params.postId.trim() : "";
  if (!postId) throw new SocialError("postId is required (one post id)");
  const wanted = typeof params.visibility === "string" ? params.visibility.trim().toLowerCase() : "";
  if (!VISIBILITIES.includes(wanted)) throw new SocialError("visibility must be public, unlisted or private");
  const post = await requirePost(ctx, viewer, postId);
  if (viewer.isAgent && post.scope === "personal" && post.created_by_agent_id !== viewer.agentId) {
    throw new SocialError("Agents can only change the visibility of personal posts they created");
  }
  const only = typeof params.accountId === "string" ? params.accountId.trim() : "";
  const videos: Array<{ dest: DestinationRow; account: AccountRow }> = [];
  for (const dest of await destinationsForPost(ctx, post.id)) {
    if (dest.status !== "published" || !dest.external_id || (only && dest.account_id !== only)) continue;
    const account = await getAccount(ctx, viewer.companyId, dest.account_id);
    if (account?.platform === "youtube") videos.push({ dest, account });
  }
  if (!videos.length) throw new SocialError("This post has no published YouTube video");
  if (videos.length > 1) {
    throw new SocialError(`This post is on ${videos.length} YouTube channels; name one with accountId: ${videos.map((v) => `${v.account.id} (${v.account.display_name})`).join(", ")}`);
  }
  const { dest, account: row } = videos[0]!;
  if (!inScope(row, scopeOfRow(post))) throw new SocialError(`${row.display_name} belongs to ${scopeLabel(row)}, not ${scopeLabel(post)}; not changed`);
  assertDestination({ postScope: post.scope, accountScope: row.scope, accountOwnerUserId: row.owner_user_id, actorUserId: post.owner_user_id });
  // Making a video visible to more people needs the same sign-off as publishing it. Hiding it does not.
  if (wanted !== "private") {
    const refusal = await reviewGateRefusal(ctx, viewer.companyId, post);
    if (refusal) throw new SocialError(`Not changed: ${refusal.message}`);
  }
  const config = await loadSocialConfig(ctx, viewer.companyId);
  const account = await freshAccount(ctx, config, row);
  const env = await envFor(config, "youtube", account.meta);
  const change = await providerFor("youtube").setVideoPrivacy!(env, account, dest.external_id!, wanted);
  const changed = change.actual === wanted;
  await saveDestinationVisibility(ctx, dest.id, {
    ...checkFields({ privacy: change.actual, error: change.readError }),
    ...(changed ? { privacy: wanted } : {}),
    // Google took the change but it could not be read back: the old visibility is no longer known.
    ...(!change.actual && !change.error ? { privacy: wanted, actualPrivacy: null } : {}),
  });
  ctx.logger.info("Social YouTube visibility change", { companyId: viewer.companyId, postId: post.id, destinationId: dest.id, wanted, actual: change.actual ?? null, agentId: viewer.agentId ?? null, userId: viewer.userId ?? null });
  return {
    postId: post.id,
    accountId: row.id,
    videoId: dest.external_id,
    url: dest.external_url,
    requested: wanted,
    actual: change.actual ?? null,
    changed,
    error: change.error ?? null,
    readError: change.readError ?? null,
    message: changed
      ? `The video is now ${change.actual} on YouTube.`
      : change.actual
        ? `The video is still ${change.actual} on YouTube.${change.error ? ` ${change.error}` : " YouTube gave no error."}`
        : `Visibility not checked: ${change.readError}${change.error ? `. ${change.error}` : ""}`,
    post: await getPostDetail(ctx, viewer, post.id),
  };
}
