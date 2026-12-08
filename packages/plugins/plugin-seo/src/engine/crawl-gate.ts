/**
 * PAR-16197 T2a: the site-level crawl gate. The daily run probes a v5 sprint's site live (robots.txt and the home page) and,
 * while the site cannot be crawled, ranking work (posts, pages, pitches) waits; technical tasks keep opening so the agent can
 * fix it. Pure: the probe is fetched in service/checks.ts, the hold is applied in service/tasks.ts.
 */
import { robotsAllows, type ParsedRobots } from "../checks/parse.js";

/** The finding's source and category: only the daily live probe writes or resolves it (resolve-finding refuses it). */
export const CRAWL_GATE_SOURCE = "crawl-gate";
export const CRAWL_GATE_CATEGORY = "crawl-gate";
/** Sprints seeded under plan v5, or moved to it by a person's change-plan (PAR-16197 R1). */
export const CRAWL_GATE_MIN_VERSION = 5;
/** A gate finding the daily run has not refreshed for this long no longer holds anything (a missed run never holds forever). */
export const CRAWL_GATE_MAX_AGE_HOURS = 48;
export const CRAWL_HOLD_NOTE = "Ranking work waits: fix crawl first";
export const CRAWL_GATE_SELF_CLEARS = "This clears itself when the daily live check passes.";

/** Task types that wait while the gate fails: work that only pays off once Google can crawl the site. */
export const RANKING_TASK_TYPES: ReadonlySet<string> = new Set([
  "post-publish",
  "post-repurpose",
  "pillar-publish",
  "cluster-publish",
  "page-write",
  "area-pages",
  "collection-pages",
  "guest-post-pitch",
]);

export function gateApplies(sprint: { templateVersion: number }): boolean {
  return sprint.templateVersion >= CRAWL_GATE_MIN_VERSION;
}

export function isRankingTask(task: { taskType: string }): boolean {
  return RANKING_TASK_TYPES.has(task.taskType);
}

export interface CrawlProbe {
  siteUrl: string;
  /** null: robots.txt could not be fetched on our side (timeout, DNS, status 0). */
  robots: { status: number; robots: ParsedRobots } | null;
  /** null: the home page could not be fetched on our side. `finalUrl` is after redirects. */
  home: { status: number; finalUrl: string; robotsMeta: string | null; xRobotsTag: string | null } | null;
}

export type CrawlGatePart = "robots" | "home";

export interface CrawlGateResult {
  failing: boolean;
  reasons: string[];
  /** Parts the probe could not judge: their stored reasons are left as they were. */
  unjudged: CrawlGatePart[];
}

const ROBOTS_REASON = "robots.txt blocks Googlebot from the whole site (Disallow: /)";
const HOME_PREFIX = "The home page";

/** Which part of the probe a stored reason came from. */
export function crawlReasonPart(reason: string): CrawlGatePart {
  return reason.startsWith(HOME_PREFIX) ? "home" : "robots";
}

/** X-Robots-Tag directives that carry a value after a colon; any other `name:` prefix names a user agent. */
const VALUE_DIRECTIVES = new Set(["max-snippet", "max-image-preview", "max-video-preview", "unavailable_after", "indexifembedded"]);
const NOINDEX = /^(noindex|none)$/;

/**
 * Whether an X-Robots-Tag value tells Google not to index the page. A directive counts when it has no user-agent prefix or
 * a `googlebot:` one; `bingbot: noindex` is for another crawler and holds nothing. A prefix applies until the next one.
 */
export function xRobotsNoindexForGoogle(value: string | null): boolean {
  if (!value) return false;
  let agent: string | null = null;
  for (const raw of value.toLowerCase().split(",")) {
    let token = raw.trim();
    const prefixed = /^([a-z0-9_-]+)\s*:\s*(.*)$/.exec(token);
    if (prefixed && !VALUE_DIRECTIVES.has(prefixed[1]!)) {
      agent = prefixed[1]!;
      token = prefixed[2]!.trim();
    }
    if (NOINDEX.test(token) && (agent === null || agent === "googlebot")) return true;
  }
  return false;
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

/**
 * Fails only on a critical, site-level crawl block: robots.txt blocking Googlebot from `/`; the home page not 2xx after
 * redirects, set to noindex (meta or X-Robots-Tag), or redirecting to another site. A `*`-only robots block, the sitemap
 * and our own fetch errors never fail it.
 */
export function crawlGate(probe: CrawlProbe): CrawlGateResult {
  const reasons: string[] = [];
  const unjudged: CrawlGatePart[] = [];
  const robots = probe.robots;
  // A robots.txt that answers 5xx says nothing about the rules: its stored reason is left as it was.
  if (!robots || robots.status === 0 || robots.status >= 500) unjudged.push("robots");
  else if (robots.status >= 200 && robots.status < 300 && !robotsAllows(robots.robots, "Googlebot", "/")) reasons.push(ROBOTS_REASON);
  const home = probe.home;
  if (!home || home.status === 0) unjudged.push("home");
  else {
    const siteHost = hostOf(probe.siteUrl);
    const finalHost = hostOf(home.finalUrl);
    if (siteHost && finalHost && siteHost !== finalHost) reasons.push(`${HOME_PREFIX} redirects to another site (${finalHost})`);
    else if (home.status < 200 || home.status >= 300) reasons.push(`${HOME_PREFIX} answers HTTP ${home.status}`);
    else if (xRobotsNoindexForGoogle(home.xRobotsTag)) reasons.push(`${HOME_PREFIX} is set to noindex (X-Robots-Tag)`);
    // The robots meta here is `<meta name="robots">` and `<meta name="googlebot">` together: both apply to Google.
    else if (/\bnoindex\b|\bnone\b/.test((home.robotsMeta ?? "").toLowerCase())) reasons.push(`${HOME_PREFIX} is set to noindex (robots meta)`);
  }
  return { failing: reasons.length > 0, reasons, unjudged };
}

/** The line people and the agent read while the gate holds. */
export function crawlHoldLine(reason: string): string {
  return `${CRAWL_HOLD_NOTE} (${reason})`;
}
