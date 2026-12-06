/** The TikTok compose step's rules, pure so tests can reach them (PAR-16687). */
import type { PlatformOverride } from "../platforms.js";
import { TIKTOK_PRIVATE } from "../oauth/providers/tiktok-post.js";

export interface TikTokCreatorView {
  accountId: string;
  nickname: string;
  username: string | null;
  avatarUrl: string | null;
  privacyOptions: string[];
  commentDisabled: boolean;
  duetDisabled: boolean;
  stitchDisabled: boolean;
  maxVideoDurationSec: number | null;
}

export const TIKTOK_PRIVACY_LABELS: Record<string, string> = {
  PUBLIC_TO_EVERYONE: "Everyone",
  MUTUAL_FOLLOW_FRIENDS: "Friends",
  FOLLOWER_OF_CREATOR: "Followers",
  SELF_ONLY: "Only me",
};

export const MUSIC_USAGE_URL = "https://www.tiktok.com/legal/page/global/music-usage-confirmation/en";
export const BRANDED_CONTENT_URL = "https://www.tiktok.com/legal/page/global/bc-policy/en";

export const isOn = (v: string | undefined) => v === "true";

/** The "Disclose commercial content" switch is on when either choice is. */
export function commercialOn(entry: PlatformOverride | undefined, switchedOn: boolean): boolean {
  return switchedOn || isOn(entry?.brandOrganic) || isOn(entry?.brandContent);
}

/** Why Post / Save must stay disabled for the TikTok step; empty when it is ready. */
export function tiktokBlockers(args: {
  entry: PlatformOverride | undefined;
  commercialSwitch: boolean;
  videoDurationS: number | null | undefined;
  creator: TikTokCreatorView | null;
}): string[] {
  const { entry, creator } = args;
  const out: string[] = [];
  const privacy = entry?.privacy;
  if (!privacy) out.push("Choose who can view this video.");
  else if (creator && creator.privacyOptions.length && !creator.privacyOptions.includes(privacy)) out.push("The chosen privacy is not available for this TikTok account.");
  if (commercialOn(entry, args.commercialSwitch) && !isOn(entry?.brandOrganic) && !isOn(entry?.brandContent)) {
    out.push("Pick Your brand, Branded content, or both, or switch off Disclose commercial content.");
  }
  if (isOn(entry?.brandContent) && privacy === TIKTOK_PRIVATE) out.push("Branded content cannot be private. Pick another privacy option.");
  const max = creator?.maxVideoDurationSec;
  if (max && args.videoDurationS && args.videoDurationS > max) out.push(`This video is ${Math.round(args.videoDurationS)}s; this TikTok account allows up to ${max}s.`);
  return out;
}

/** The consent sentence beside Post: Branded Content Policy joins it when branded content is on. */
export function consentParts(entry: PlatformOverride | undefined): { music: string; branded: string | null } {
  return { music: MUSIC_USAGE_URL, branded: isOn(entry?.brandContent) ? BRANDED_CONTENT_URL : null };
}

/** Next override entry after one control changes. Ticking Branded content while "Only me" is chosen clears the privacy, so the person picks again. */
export function applyTikTokChange(entry: PlatformOverride | undefined, change: Partial<PlatformOverride>): PlatformOverride {
  const next: PlatformOverride = { ...(entry ?? {}), ...change };
  if (isOn(next.brandContent) && next.privacy === TIKTOK_PRIVATE) next.privacy = "";
  return next;
}
