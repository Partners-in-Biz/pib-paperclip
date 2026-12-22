/**
 * Named Meta placements (PAR-22924). Position names are Meta's: ad set targeting and asset customization rules share them.
 * https://developers.facebook.com/documentation/ads-commerce/marketing-api/audiences/reference/placement-targeting
 */
import { AdsError } from "./domain.js";

export const PLACEMENTS = {
  facebook_feed: { platform: "facebook", position: "feed", label: "Facebook Feed" },
  facebook_reels: { platform: "facebook", position: "facebook_reels", label: "Facebook Reels" },
  facebook_stories: { platform: "facebook", position: "story", label: "Facebook Stories" },
  instagram_feed: { platform: "instagram", position: "stream", label: "Instagram Feed" },
  instagram_reels: { platform: "instagram", position: "reels", label: "Instagram Reels" },
  instagram_stories: { platform: "instagram", position: "story", label: "Instagram Stories" },
} as const;

export type Placement = keyof typeof PLACEMENTS;
export const PLACEMENT_NAMES = Object.keys(PLACEMENTS) as Placement[];

/** Where a two-image creative shows its 9:16 image. Every other placement gets the square one. */
export const VERTICAL_PLACEMENTS: readonly Placement[] = ["facebook_stories", "facebook_reels", "instagram_stories", "instagram_reels"];

export const placementLabels = (names: readonly string[]): string => names.map((n) => PLACEMENTS[n as Placement]?.label ?? n).join(", ");

/** Meta's targeting fields for named placements: `publisher_platforms` plus each platform's positions. */
export function placementTargeting(names: readonly Placement[]): { publisher_platforms: string[]; facebook_positions?: string[]; instagram_positions?: string[] } {
  const positions = (platform: "facebook" | "instagram") => names.filter((n) => PLACEMENTS[n].platform === platform).map((n) => PLACEMENTS[n].position);
  const facebook = positions("facebook");
  const instagram = positions("instagram");
  return {
    publisher_platforms: [...new Set(names.map((n) => PLACEMENTS[n].platform))],
    ...(facebook.length ? { facebook_positions: facebook } : {}),
    ...(instagram.length ? { instagram_positions: instagram } : {}),
  };
}

/** The asked-for placements, in a fixed order; empty when none were named. Anything unknown or contradictory is refused. */
export function placementsFrom(value: unknown, publisherPlatforms: readonly string[]): Placement[] {
  if (value === undefined || value === null || value === "") return [];
  if (!Array.isArray(value)) throw new AdsError(`placements must be a list of: ${PLACEMENT_NAMES.join(", ")}`);
  if (value.length === 0) return [];
  const unknown = value.filter((v) => typeof v !== "string" || !Object.hasOwn(PLACEMENTS, v));
  if (unknown.length) throw new AdsError(`Unknown placement ${unknown.map((v) => JSON.stringify(v)).join(", ")}. Use: ${PLACEMENT_NAMES.join(", ")}.`);
  const names = PLACEMENT_NAMES.filter((n) => value.includes(n));
  const platforms = placementTargeting(names).publisher_platforms;
  if (publisherPlatforms.length && [...publisherPlatforms].sort().join() !== [...platforms].sort().join()) {
    throw new AdsError(`publisherPlatforms (${publisherPlatforms.join(", ")}) contradicts placements, which are on ${platforms.join(" and ")}. Leave publisherPlatforms out, or make the two agree.`);
  }
  // Meta refuses Facebook Stories unless Facebook Feed or Instagram Stories is selected too.
  if (names.includes("facebook_stories") && !names.includes("facebook_feed") && !names.includes("instagram_stories")) {
    throw new AdsError("Meta does not allow facebook_stories on its own: add facebook_feed or instagram_stories.");
  }
  return names;
}
