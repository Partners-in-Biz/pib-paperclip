/**
 * TikTok Direct Post compose rules (Content Sharing Guidelines, PAR-16687). Pure: the
 * composer, validation and the publish call all read the same rules.
 */
import type { PlatformOverride } from "../../platforms.js";
import type { PublishRequest, TikTokOptions } from "../types.js";

export const TIKTOK_PRIVATE = "SELF_ONLY";

/** Overrides arrive as text; only "true" ticks a box. */
export function tiktokOptionsOf(override: PlatformOverride): TikTokOptions {
  const on = (v: unknown) => typeof v === "string" && v.trim().toLowerCase() === "true";
  return {
    allowComment: on(override.allowComment),
    allowDuet: on(override.allowDuet),
    allowStitch: on(override.allowStitch),
    brandOrganic: on(override.brandOrganic),
    brandContent: on(override.brandContent),
  };
}

export interface TikTokCreator {
  privacy_level_options?: string[];
  comment_disabled?: boolean;
  duet_disabled?: boolean;
  stitch_disabled?: boolean;
  max_video_post_duration_sec?: number;
  creator_username?: string;
  creator_nickname?: string;
  creator_avatar_url?: string;
}

/** Why the chosen options cannot post. Shared by the composer, validate-post and publish. */
export function tiktokRequestProblems(request: Pick<PublishRequest, "privacy" | "tiktok">, manualAccount = false): string[] {
  if (manualAccount) return [];
  const problems: string[] = [];
  if (!request.privacy) problems.push("TikTok needs a privacy choice: pick who can view this video");
  if (request.tiktok?.brandContent && request.privacy?.toUpperCase() === TIKTOK_PRIVATE) {
    problems.push("Branded content cannot be private (Only me). Pick another privacy option or untick Branded content");
  }
  return problems;
}

/** The `post_info` TikTok receives. A box that is unticked, or that the creator has switched off, disables that feature. */
export function buildTikTokPostInfo(args: {
  title: string;
  privacy: string;
  options: TikTokOptions | undefined;
  creator: Pick<TikTokCreator, "comment_disabled" | "duet_disabled" | "stitch_disabled">;
}) {
  const o = args.options;
  const info: Record<string, unknown> = {
    title: args.title,
    privacy_level: args.privacy,
    disable_comment: !(o?.allowComment) || Boolean(args.creator.comment_disabled),
    disable_duet: !(o?.allowDuet) || Boolean(args.creator.duet_disabled),
    disable_stitch: !(o?.allowStitch) || Boolean(args.creator.stitch_disabled),
  };
  if (o?.brandContent || o?.brandOrganic) {
    info.brand_content_toggle = Boolean(o.brandContent);
    info.brand_organic_toggle = Boolean(o.brandOrganic);
  }
  return info;
}

/** The consent line TikTok requires beside the button that posts, word for word (Content Sharing Guidelines, Direct Post, rule 4). */
export function tiktokConsentText(entry: { brandContent?: unknown } | undefined): string {
  return entry?.brandContent === "true" || entry?.brandContent === true
    ? "By posting, you agree to TikTok's Branded Content Policy and Music Usage Confirmation."
    : "By posting, you agree to TikTok's Music Usage Confirmation.";
}
