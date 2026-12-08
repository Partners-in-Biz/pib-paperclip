/**
 * PAR-16197 T5a: the Google Business Profile rules, pure. They judge the numbers a person, the client or an agent recorded
 * with `record-gbp-snapshot` (there is no API: the facts are typed in). `gbp-check` (service/gbp.ts) turns them into
 * findings of category `gbp`; the monthly routing (T5b) reads `velocity`.
 */

export const GBP_CATEGORY = "gbp";
export const GBP_SOURCE = "gbp-check";
/** PAR-16197 T5b: the monthly lines (record the numbers, ask for reviews) are for sprints seeded from template version 5. */
export const GBP_MONTHLY_MIN_VERSION = 5;
/** The record line shows when the newest snapshot is this many days old (or there is none). */
export const GBP_RECORD_EVERY_DAYS = 30;
/** A review left unanswered longer than this breaks the reply promise of the review engine. */
export const REPLY_SLA_HOURS = 48;
/** `velocity` needs at least `days - HISTORY_SLACK_DAYS` between the two snapshots. */
export const HISTORY_SLACK_DAYS = 5;

/**
 * Primary categories too broad to win the Map Pack for a specific service. Lower case, compared after trimming. A business
 * with one of these should pick the most specific category Google offers for its main service.
 */
export const GENERIC_CATEGORIES: readonly string[] = [
  "law firm",
  "lawyer",
  "attorney",
  "legal services",
  "beauty salon",
  "lodging",
  "store",
  "shop",
  "service establishment",
  "corporate office",
  "consultant",
  "contractor",
];

const norm = (s: string): string => s.trim().toLowerCase().replace(/\s+/g, " ");

export interface GenericCategoryResult {
  category: string;
  /** Plain-language finding for the person who manages the profile. */
  finding: string;
  /** Services of the sprint that could point to a more specific category (at most 3). */
  suggestions: string[];
}

/** Null when the category is specific enough (or not recorded); otherwise the finding and up to 3 services to choose from. */
export function genericCategory(category: string | null | undefined, services: readonly string[] = []): GenericCategoryResult | null {
  if (!category || !category.trim()) return null;
  if (!GENERIC_CATEGORIES.includes(norm(category))) return null;
  const suggestions = [...new Set(services.map((s) => s.trim()).filter(Boolean))].slice(0, 3);
  const hint = suggestions.length
    ? `Pick the most specific category Google offers for the main service (${suggestions.map((s) => `"${s}"`).join(", ")}).`
    : "Pick the most specific category Google offers for the main service.";
  return { category: category.trim(), finding: `The primary category "${category.trim()}" is generic. ${hint}`, suggestions };
}

export interface WebsiteUrlInput {
  /** The website URL the profile links to. */
  websiteUrl: string | null | undefined;
  /** The sprint's site. */
  siteUrl: string;
  /** The client has several locations, or city pages: each profile should land on its own location page. */
  multiLocation: boolean;
}

/** The finding about the profile's website link, or null when it is fine. */
export function websiteUrlCheck(input: WebsiteUrlInput): string | null {
  const raw = input.websiteUrl?.trim();
  if (!raw) return "The profile has no website link. Add the site (a location page when there are several locations).";
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return `The profile's website link "${raw}" is not a valid URL.`;
  }
  const bare = (host: string) => host.toLowerCase().replace(/^www\./, "");
  let siteHost: string | null = null;
  try {
    siteHost = bare(new URL(input.siteUrl).hostname);
  } catch {
    siteHost = null;
  }
  if (siteHost && bare(url.hostname) !== siteHost) return `The profile links to ${url.hostname}, not to the sprint's site (${siteHost}).`;
  const path = url.pathname.replace(/\/+$/, "");
  if (input.multiLocation && path === "") {
    return "The profile links to the home page. With several locations or city pages, link each profile to its own city or location page.";
  }
  return null;
}

export interface VelocitySnapshot {
  recordedOn: string;
  reviewsTotal: number | null;
}

export type Velocity =
  | { enough: true; gained: number; fromOn: string; toOn: string; spanDays: number; days: number }
  | { enough: false; reason: string; days: number };

const dayNumber = (iso: string): number => Math.round(Date.parse(`${iso.slice(0, 10)}T00:00:00Z`) / 86_400_000);

/**
 * New reviews over about `days` days: the newest `reviewsTotal` minus the one recorded nearest `days` before it (a tie
 * takes the older). Not enough history when there is no earlier snapshot or the two are less than `days - 5` days apart.
 * Snapshots without a review count are ignored. The input order does not matter.
 */
export function velocity(snapshots: readonly VelocitySnapshot[], days: number): Velocity {
  const counted = snapshots.filter((s): s is VelocitySnapshot & { reviewsTotal: number } => s.reviewsTotal != null && !Number.isNaN(dayNumber(s.recordedOn)));
  if (counted.length === 0) return { enough: false, reason: "No review count recorded yet.", days };
  const newest = counted.reduce((a, b) => (dayNumber(b.recordedOn) > dayNumber(a.recordedOn) ? b : a));
  const target = dayNumber(newest.recordedOn) - days;
  const earlier = counted.filter((s) => dayNumber(s.recordedOn) < dayNumber(newest.recordedOn));
  const base = earlier.reduce<(typeof counted)[number] | null>((best, s) => {
    if (!best) return s;
    const d = Math.abs(dayNumber(s.recordedOn) - target);
    const bd = Math.abs(dayNumber(best.recordedOn) - target);
    return d < bd || (d === bd && dayNumber(s.recordedOn) < dayNumber(best.recordedOn)) ? s : best;
  }, null);
  const span = base ? dayNumber(newest.recordedOn) - dayNumber(base.recordedOn) : 0;
  if (!base || span < days - HISTORY_SLACK_DAYS) {
    return { enough: false, reason: `Not enough history: ${days}-day review velocity needs two counts at least ${days - HISTORY_SLACK_DAYS} days apart${base ? ` (the oldest usable one is ${span} days earlier)` : ""}.`, days };
  }
  return { enough: true, gained: newest.reviewsTotal - base.reviewsTotal, fromOn: base.recordedOn.slice(0, 10), toOn: newest.recordedOn.slice(0, 10), spanDays: span, days };
}

export interface ProfileStat {
  location: string;
  reviewsTotal: number | null;
  rating: number | null;
  /** The 30-day velocity (`enough: false` under 25 days of history). */
  velocity30: Velocity;
  /** The 90-day velocity, shown once it exists. */
  velocity90?: Velocity;
}

export interface WeakestProfile {
  location: string;
  /** `velocity`: every profile has 30 days of history and the fewest new reviews wins. `absolute`: lowest review total, then rating. */
  basis: "velocity" | "absolute";
  /** Plain-language reason for the person who asks for the reviews. */
  why: string;
}

/** An unrecorded number ranks last (it cannot be judged), never as the weakest. */
const rank = (n: number | null): number => (n === null ? Number.POSITIVE_INFINITY : n);

const absoluteOrder = (a: ProfileStat, b: ProfileStat): number =>
  rank(a.reviewsTotal) - rank(b.reviewsTotal) || rank(a.rating) - rank(b.rating) || a.location.localeCompare(b.location);

const nOf = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/**
 * The profile to ask reviews for this month (PAR-16197 T5b). With 30 days of history on every profile: the fewest new reviews
 * in 30 days (a tie falls to the absolute order). Otherwise (any profile under 25 days of history): the lowest `reviewsTotal`,
 * then the lowest rating. Null when there is no profile. The 90-day velocity is added to the reason once it exists.
 */
export function weakestProfile(profiles: readonly ProfileStat[]): WeakestProfile | null {
  if (profiles.length === 0) return null;
  const allVelocity = profiles.every((p) => p.velocity30.enough);
  const ordered = [...profiles].sort((a, b) => {
    if (allVelocity && a.velocity30.enough && b.velocity30.enough && a.velocity30.gained !== b.velocity30.gained) return a.velocity30.gained - b.velocity30.gained;
    return absoluteOrder(a, b);
  });
  const w = ordered[0]!;
  const v30 = w.velocity30;
  const v90 = w.velocity90?.enough ? ` Over 90 days: ${nOf(w.velocity90.gained, "new review")}.` : "";
  const total = w.reviewsTotal === null ? "" : ` It has ${nOf(w.reviewsTotal, "review")}${w.rating === null ? "" : `, rating ${w.rating}`}.`;
  const only = profiles.length === 1 ? "" : ` (the fewest of ${profiles.length} locations)`;
  if (allVelocity && v30.enough) {
    return { location: w.location, basis: "velocity", why: `"${w.location}" gained ${nOf(v30.gained, "new review")} in the last ${v30.spanDays} days${only}.${total}${v90}` };
  }
  const lowest = profiles.length === 1 ? "" : " It has the lowest review count of the locations (then the lowest rating).";
  return {
    location: w.location,
    basis: "absolute",
    why: `There is not yet 25 days of review history for every location, so locations are ranked by review count.${lowest}${total}${v90}`,
  };
}

/** The reply-SLA finding when reviews wait longer than 48 hours for an answer, else null. */
export function replySla(snapshot: { unrepliedOver48h: number | null | undefined }): string | null {
  const n = snapshot.unrepliedOver48h ?? 0;
  if (n <= 0) return null;
  return `${n} review${n === 1 ? " has" : "s have"} waited more than ${REPLY_SLA_HOURS} hours for a reply. Reply to every review within ${REPLY_SLA_HOURS} hours (thank, name the service, no customer details).`;
}
