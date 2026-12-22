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

/** One connected TikTok account a post goes to, with the answer (or not yet, or the error) of its creator query. */
export interface TikTokAccountState {
  accountId: string;
  /** The account's name in Social, for when TikTok did not answer. */
  name: string;
  creator: TikTokCreatorView | null;
  error: string;
}

export const TIKTOK_LIMIT_TEXT = "TikTok is not accepting more posts from this account right now. Try again later.";
export const TIKTOK_DISCLOSURE_TEXT = "You need to indicate if your content promotes yourself, a third party, or both.";
export const TIKTOK_BRANDED_PRIVATE_TEXT = "Branded content visibility cannot be set to private.";
export const TIKTOK_LOADING_TEXT = "Checking this TikTok account with TikTok…";

/** What to tell the person when the creator query failed. A posting limit gets TikTok's "try again later" prompt. */
export function creatorErrorText(error: string): string {
  return /spam_risk|reached_active_user_cap/.test(error) ? TIKTOK_LIMIT_TEXT : error;
}

/** Why Post / Save must stay disabled for one TikTok account; empty when it is ready. No answer from TikTok is never "ready". */
export function tiktokBlockers(args: {
  entry: PlatformOverride | undefined;
  commercialSwitch: boolean;
  videoDurationS: number | null | undefined;
  creator: TikTokCreatorView | null;
  creatorError?: string;
}): string[] {
  const { entry, creator } = args;
  const out: string[] = [];
  if (!creator) out.push(args.creatorError ? creatorErrorText(args.creatorError) : TIKTOK_LOADING_TEXT);
  const privacy = entry?.privacy;
  if (!privacy) out.push("Choose who can view this video.");
  else if (creator && !creator.privacyOptions.includes(privacy)) out.push("The chosen privacy is not available for this TikTok account.");
  if (commercialOn(entry, args.commercialSwitch) && !isOn(entry?.brandOrganic) && !isOn(entry?.brandContent)) out.push(TIKTOK_DISCLOSURE_TEXT);
  if (isOn(entry?.brandContent) && privacy === TIKTOK_PRIVATE) out.push(TIKTOK_BRANDED_PRIVATE_TEXT);
  const max = creator?.maxVideoDurationSec;
  if (max && args.videoDurationS && args.videoDurationS > max) out.push(`This video is ${Math.round(args.videoDurationS)}s; this TikTok account allows up to ${max}s.`);
  return out;
}

/** The gate for a post: every connected TikTok account it goes to has to be ready. No such account, no gate. */
export function tiktokGate(accounts: TikTokAccountState[], rest: { entry: PlatformOverride | undefined; commercialSwitch: boolean; videoDurationS: number | null | undefined }): string[] {
  return [...new Set(accounts.flatMap((a) => tiktokBlockers({ ...rest, creator: a.creator, creatorError: a.error })))];
}

/** Hover text of the disabled button: TikTok's own sentence for an unfinished disclosure, else the first thing to fix. */
export function gateTitle(blockers: string[]): string | undefined {
  return blockers.includes(TIKTOK_DISCLOSURE_TEXT) ? TIKTOK_DISCLOSURE_TEXT : blockers[0];
}

/** How TikTok labels the video, from the disclosure choices. */
export function commercialLabel(entry: PlatformOverride | undefined): string | null {
  if (isOn(entry?.brandContent)) return "Paid partnership";
  return isOn(entry?.brandOrganic) ? "Promotional content" : null;
}

/** The TikTok choices of a post in plain words. With a creator, an interaction their TikTok settings switch off reads as off. */
export function tiktokChoices(entry: PlatformOverride | undefined, creator?: TikTokCreatorView | null): { view: string; allowed: string; label: string } {
  const allowed = [
    isOn(entry?.allowComment) && !creator?.commentDisabled ? "Comment" : null,
    isOn(entry?.allowDuet) && !creator?.duetDisabled ? "Duet" : null,
    isOn(entry?.allowStitch) && !creator?.stitchDisabled ? "Stitch" : null,
  ].filter(Boolean);
  const label = commercialLabel(entry);
  return {
    view: entry?.privacy ? TIKTOK_PRIVACY_LABELS[entry.privacy] ?? entry.privacy : "Not chosen",
    allowed: allowed.length ? allowed.join(", ") : "None (comment, duet and stitch are off)",
    label: label ? `"${label}"` : "None (no commercial content disclosed)",
  };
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
