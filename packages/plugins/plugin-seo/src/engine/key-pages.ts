/**
 * PAR-16197 T2b: key pages and their inbound links. A key page is the page of an approved money-page preview. A paged
 * internal-link crawl pins the key pages, stores only the links that point at them, and the close of a money-page task waits
 * for a complete crawl that finds 2+ distinct pages linking to each. Pure; the crawl is in checks/site.ts, the writes in
 * service/checks.ts, the close blocker in service/key-page-links.ts.
 */
import { stripCacheBusters } from "../service/url-guards.js";

/** Sprints seeded under plan v5, or moved to it by a person's change-plan (same switch as the crawl gate). */
export const KEY_LINK_MIN_VERSION = 5;
/** Task types whose approved previews are key pages. T4 adds its service x city types here. */
export const MONEY_PAGE_TYPES: ReadonlySet<string> = new Set(["page-write", "area-pages", "collection-pages"]);
export const KEY_LINK_CATEGORY = "links-key";
export const KEY_LINK_SOURCE = "internal-link-audit-key";
/** Distinct pages that must link to a key page. */
export const KEY_LINK_MIN_INBOUND = 2;
/** The pinned crawl list is capped here; over it the crawl cannot finish as complete. */
export const CRAWL_LIST_CAP = 2000;
/** An unfinished crawl older than this is abandoned and may be deleted. */
export const CRAWL_ABANDON_DAYS = 7;
export const KEY_LINK_COMMAND = "Run internal-link-audit with sprintId until nextStartAt is null, add links, then complete.";
export const KEY_LINK_RERUN = "Some pages were skipped: run the audit again from startAt 0.";

export function keyLinksApply(sprint: { templateVersion: number }): boolean {
  return sprint.templateVersion >= KEY_LINK_MIN_VERSION;
}

export function isMoneyPageType(taskType: string): boolean {
  return MONEY_PAGE_TYPES.has(taskType);
}

/**
 * One URL form for key pages and crawled links: lower-case host, no `www.`, no cache-busters, no fragment, no trailing
 * slash (the home page is the bare origin). Null when the value is not an http(s) URL.
 */
export function normaliseKeyUrl(value: string): string | null {
  try {
    const u = new URL(stripCacheBusters(value));
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.hash = "";
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
    const path = u.pathname.replace(/\/+$/, "");
    return `${u.protocol}//${u.host}${path}${u.search}`;
  } catch {
    return null;
  }
}

export function normaliseKeyUrls(values: string[]): string[] {
  const out = new Set<string>();
  for (const v of values) {
    const n = normaliseKeyUrl(v);
    if (n) out.add(n);
  }
  return [...out];
}

export interface KeyPageCount {
  url: string;
  inbound: number;
}

export function keyLinkFinding(count: KeyPageCount): string {
  return `Key page has ${count.inbound} internal link${count.inbound === 1 ? "" : "s"} from other pages; it needs at least ${KEY_LINK_MIN_INBOUND} (link to it from related pages)`;
}
