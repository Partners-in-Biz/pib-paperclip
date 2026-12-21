/**
 * robots.txt (RFC 9309) for the polite fetcher (W2-07, PAR-21558). Pure: `fetcher.ts` fetches and caches the file in
 * `fetch_hosts`; this file decides.
 *
 * - The group for our product token wins over `*`; groups with the same agent are merged. No matching group: allowed.
 * - The longest matching `allow` or `disallow` path wins; on a tie `allow` wins. `*` matches any run, `$` ends the path.
 * - `Crawl-delay` (not in RFC 9309, but honoured) of the chosen group, in seconds, capped at one hour.
 * - Status: 2xx parses the file; 4xx means "unavailable", so everything is allowed; 5xx, a network error or anything else
 *   means "unreachable", so everything is disallowed. One stricter choice than the RFC: 429 counts as unreachable (the site
 *   is asking us to slow down), so it disallows.
 * - At most 512 KiB of the file is parsed (the RFC asks for at least 500 KiB).
 */

export const ROBOTS_TOKEN = "partnersinbizbot";
export const ROBOTS_MAX_BYTES = 512 * 1024;
const MAX_CRAWL_DELAY_MS = 3_600_000;

interface Rule {
  allow: boolean;
  path: string;
}

export interface RobotsRules {
  rules: Rule[];
  crawlDelayMs: number | null;
}

export interface RobotsDecision {
  allowed: boolean;
  crawlDelayMs: number | null;
  reason: string;
}

/** Percent-encodes what should be encoded and normalises existing escapes to upper case, so paths compare byte for byte. */
function normalisePath(path: string): string {
  return path.replace(/%[0-9a-fA-F]{2}/g, (m) => m.toUpperCase()).replace(/[^\x21-\x7e]/gu, (c) => encodeURIComponent(c));
}

/** The groups for our token (or `*` when none names us), merged. */
export function parseRobots(text: string, token: string = ROBOTS_TOKEN): RobotsRules {
  const lines = text.slice(0, ROBOTS_MAX_BYTES).split(/\r\n|\r|\n/);
  type Group = { agents: string[]; rules: Rule[]; delay: number | null };
  const groups: Group[] = [];
  let current: Group | null = null;
  let lastWasAgent = false;
  for (const raw of lines) {
    const line = raw.replace(/#.*$/, "").trim();
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const field = m[1]!.toLowerCase();
    const value = m[2]!.trim();
    if (field === "user-agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [], delay: null };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;
    if (field === "allow" || field === "disallow") {
      // An empty disallow allows everything: it adds no rule.
      if (value) current.rules.push({ allow: field === "allow", path: normalisePath(value) });
    } else if (field === "crawl-delay") {
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds >= 0) current.delay = Math.min(MAX_CRAWL_DELAY_MS, Math.round(seconds * 1000));
    }
  }
  const named = groups.filter((g) => g.agents.some((a) => a === token.toLowerCase()));
  const chosen = named.length ? named : groups.filter((g) => g.agents.includes("*"));
  const delays = chosen.map((g) => g.delay).filter((d): d is number => d !== null);
  return { rules: chosen.flatMap((g) => g.rules), crawlDelayMs: delays.length ? Math.max(...delays) : null };
}

function patternMatches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const regex = body.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
  return new RegExp(`^${regex}${anchored ? "$" : ""}`).test(path);
}

/** Whether `pathWithQuery` (the URL path and query) may be fetched under these rules. */
export function isPathAllowed(rules: RobotsRules, pathWithQuery: string): boolean {
  const path = normalisePath(pathWithQuery || "/");
  if (path === "/robots.txt") return true;
  let best: Rule | null = null;
  for (const rule of rules.rules) {
    if (!patternMatches(rule.path, path)) continue;
    const length = rule.path.length;
    if (!best || length > best.path.length || (length === best.path.length && rule.allow && !best.allow)) best = rule;
  }
  return best ? best.allow : true;
}

/** The answer for one path from the robots fetch result: its status (0 for a network error) and its text. */
export function robotsDecision(status: number, text: string | null, pathWithQuery: string): RobotsDecision {
  if (status >= 200 && status < 300) {
    const rules = parseRobots(text ?? "");
    const allowed = isPathAllowed(rules, pathWithQuery);
    return { allowed, crawlDelayMs: rules.crawlDelayMs, reason: allowed ? "robots.txt allows this path." : "robots.txt disallows this path." };
  }
  if (status >= 400 && status < 500 && status !== 429) return { allowed: true, crawlDelayMs: null, reason: `robots.txt answered ${status} (unavailable): allowed.` };
  return { allowed: false, crawlDelayMs: null, reason: status === 0 ? "robots.txt could not be fetched (unreachable): disallowed." : `robots.txt answered ${status} (unreachable): disallowed.` };
}
