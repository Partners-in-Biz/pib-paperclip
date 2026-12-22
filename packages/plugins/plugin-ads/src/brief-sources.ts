/**
 * What may be a source of a brief (PAR-22197, research PAR-22199):
 * - A `checked` source has an https link and the day it was seen. A `not_checked` one says why, and carries no claim.
 * - Links to Meta's Ad Library, Hellopeter and Google Maps come from a signed-in person only. Reddit links come from nobody.
 * - A competitor ad is a note in our own words, 500 characters at most. There is no field for its text, a screenshot or a username, and a field
 *   this list does not know is refused, not dropped.
 */
import type { NewSource, SourceState, SourceType } from "./briefs-db.js";
import { isDay } from "./dates.js";
import { AdsError, objectParams, optionalChoice, optionalString } from "./domain.js";

export const SOURCE_TYPES: readonly SourceType[] = ["buyer_question", "competitor_ad", "own_material"];
export const SOURCE_STATES: readonly SourceState[] = ["checked", "not_checked"];
export const NOTE_MAX = 500;
const CLAIM_MAX = 1000;
const SOURCE_FIELDS = ["type", "state", "claim", "note", "link", "seenOn", "reason"];

export type LinkClass = "open" | "person_only" | "refused" | "short";

/** Addresses that hide where they go, so nobody can tell whether the site behind them is allowed. */
const SHORTENERS = ["bit.ly", "tinyurl.com", "t.co", "goo.gl", "g.co", "share.google", "ow.ly", "is.gd", "buff.ly", "cutt.ly", "rebrand.ly", "lnkd.in", "fb.me"];
const REDDIT = ["reddit.com", "redd.it", "reddit.app.link", "redditmedia.com"];
const FACEBOOK = ["facebook.com", "fb.com"];

const isHost = (host: string, domains: readonly string[]) => domains.some((d) => host === d || host.endsWith(`.${d}`));

/** Decodes until nothing changes, so an address wrapped in another (a redirect, an archive copy) can be read. */
function decoded(value: string): string {
  let out = value;
  for (let i = 0; i < 5; i += 1) {
    let next: string;
    try {
      next = decodeURIComponent(out);
    } catch {
      break;
    }
    if (next === out) break;
    out = next;
  }
  return out.toLowerCase();
}

/** Who may add this link. Also reads an address carried inside another (`?url=`, web.archive.org/web/…, translate.goog). */
export function classifyLink(url: URL): LinkClass {
  const translated = url.hostname.toLowerCase().replace(/\.+$/, "");
  const host = translated.endsWith(".translate.goog") ? translated.slice(0, -".translate.goog".length).replace(/--/g, "\0").replace(/-/g, ".").replace(/\0/g, "-") : translated;
  const path = decoded(url.pathname).replace(/\/{2,}/g, "/");
  const rest = decoded(`${url.pathname}${url.search}${url.hash}`);
  const carries = (domain: string) => new RegExp(`(^|[/=.@?&#])${domain.replace(/\./g, "\\.")}([/:?&#]|$)`).test(rest);

  if (isHost(host, REDDIT) || REDDIT.some(carries)) return "refused";
  if (isHost(host, ["hellopeter.com"]) || carries("hellopeter.com")) return "person_only";
  if (isHost(host, FACEBOOK) && /\/ads\/(library|archive)|ads_archive/.test(rest)) return "person_only";
  if (/(facebook|fb)\.com\/+ads\/+(library|archive)/.test(rest)) return "person_only";
  if (isHost(host, ["maps.app.goo.gl", "g.page"]) || /^maps\.google\.[a-z.]+$/.test(host) || (host === "goo.gl" && path.startsWith("/maps"))) return "person_only";
  if (/^([a-z0-9-]+\.)*google\.[a-z]{2,3}(\.[a-z]{2})?$/.test(host) && (/^\/(maps|local)(\/|$)/.test(path) || /[?&#](lrd|ludocid)=/.test(rest) || /[?&]tbm=lcl/.test(rest))) return "person_only";
  if (/maps\.google\.|google\.[a-z.]{2,6}\/+maps|maps\.app\.goo\.gl/.test(rest)) return "person_only";
  if (isHost(host, SHORTENERS) || SHORTENERS.some(carries)) return "short";
  return "open";
}

export function httpsUrl(raw: string, field: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AdsError(`${field} is not a web address.`);
  }
  if (url.protocol !== "https:") throw new AdsError(`${field} must start with https://.`);
  if (url.username || url.password) throw new AdsError(`${field} must not carry a login.`);
  return url;
}

function linkFrom(raw: string, byPerson: boolean): string {
  const url = httpsUrl(raw, "link");
  switch (classifyLink(url)) {
    case "refused":
      throw new AdsError("Reddit links cannot be a source, whoever adds them. Use the client's own material, or a page we may use.");
    case "person_only":
      if (byPerson) break;
      throw new AdsError("Links to Meta's Ad Library, Hellopeter and Google Maps are added by a signed-in person on the Ads page. An agent cannot add them: leave the source out, or ask a person to look and add it.");
    case "short":
      throw new AdsError("link is a shortened address. Give the full address of the page.");
    case "open":
      break;
  }
  return url.toString();
}

/** Sites whose bare name is already an address in a text: the ones with a rule of their own, and the shorteners that can hide them. */
const NAMED_SITES = new RegExp(`(^|[^a-z0-9-])(${[...REDDIT, "hellopeter.com", "g.page", "maps.google", ...SHORTENERS].map((d) => d.replace(/\./g, "\\.")).join("|")})(?![a-z0-9-])`);
/** Any other address without its https://: a name with a dot, then a path ("facebook.com/ads/library"). */
const BARE_ADDRESS = /[a-z0-9-]+\.[a-z]{2,}(:\d+)?\/[^\s]/;

function hasAddress(text: string): boolean {
  const plain = decoded(text);
  return /https?:|www\./.test(plain) || NAMED_SITES.test(plain) || BARE_ADDRESS.test(plain);
}

/** Text of a source. A link has its own field, where the rules above are checked. */
function plainText(p: Record<string, unknown>, key: string, max: number): string | null {
  const text = optionalString(p, key, max);
  if (!text) return null;
  if (hasAddress(text)) throw new AdsError(`Leave web addresses out of ${key}; the source's address goes in link.`);
  return text;
}

/** One source, checked. `today` is the latest day it can have been seen on. */
export function sourceFrom(raw: unknown, options: { byPerson: boolean; today: string }): NewSource {
  const p = objectParams(raw);
  const unknown = Object.keys(p).filter((k) => !SOURCE_FIELDS.includes(k));
  if (unknown.length) throw new AdsError(`A source has no field ${unknown.map((k) => `"${k}"`).join(", ")}. Its fields are ${SOURCE_FIELDS.join(", ")}. We do not keep ad text, screenshots or usernames.`);
  const type = optionalChoice(p, "type", SOURCE_TYPES);
  if (!type) throw new AdsError(`A source needs a type: ${SOURCE_TYPES.join(", ")}.`);
  const state = optionalChoice(p, "state", SOURCE_STATES);
  if (!state) throw new AdsError(`A source needs a state: ${SOURCE_STATES.join(" or ")}.`);
  const claim = plainText(p, "claim", CLAIM_MAX);
  const note = plainText(p, "note", NOTE_MAX);
  const reason = plainText(p, "reason", NOTE_MAX);
  const rawLink = optionalString(p, "link", 2000);
  const seenOn = optionalString(p, "seenOn", 10) ?? null;
  if (type === "competitor_ad" && claim) throw new AdsError(`A competitor ad carries a note in your own words (${NOTE_MAX} characters at most), not a claim.`);

  if (state === "not_checked") {
    if (!reason) throw new AdsError("A not_checked source needs a reason: why it could not be checked.");
    if (claim || note) throw new AdsError("A not_checked source cannot carry a claim or a note: nobody has seen what it says.");
    if (seenOn) throw new AdsError("A not_checked source has no seenOn date: nobody has seen it.");
    return { type, state, claim: null, note: null, link: rawLink ? linkFrom(rawLink, options.byPerson) : null, seenOn: null, reason };
  }
  if (!rawLink) throw new AdsError("A checked source needs an https link.");
  const link = linkFrom(rawLink, options.byPerson);
  if (!seenOn) throw new AdsError("A checked source needs seenOn: the day it was seen (YYYY-MM-DD).");
  if (!isDay(seenOn)) throw new AdsError("seenOn must be YYYY-MM-DD.");
  if (seenOn > options.today) throw new AdsError("seenOn is in the future.");
  if (reason) throw new AdsError("reason is for a not_checked source; a checked one has a claim or a note.");
  if (!claim && !note) throw new AdsError(type === "competitor_ad" ? "A checked competitor ad needs a note in your own words." : "A checked source needs a claim or a note: what it shows.");
  return { type, state, claim, note, link, seenOn, reason: null };
}
