/**
 * The company-site connector (W2-10, PAR-21562; plan PAR-21470 17.11 W2-10 and 17.12 item 1). Pure planning and mapping: which
 * pages of one site to read, and what a read becomes. The queued-run job (`native-runs.ts`) fetches each page through the
 * polite fetcher (gate, source policy, robots.txt, the host rate) and stores what this returns.
 *
 * - At most `MAX_SITE_PAGES` (6) pages per site, and never more than the policy's `max_pages`: the home page; the first about,
 *   team and contact page its links (or those pages' links) name; then two more links from the pages read. Only `GET`, only
 *   same-site http(s) links without a query. No form is read or sent, no login or paywalled page is read (`extract.ts`).
 * - A person is a name with a title the page states; an address counts only when it is listed beside that person and sits at
 *   the organisation's own domain. A person with no address is stored with name and domain (null email).
 * - Page text is hostile data (S7): every field here comes out of `extract.ts` patterns and then `normalizeCandidate`.
 */
import { cleanText } from "../normalize.js";
import { extractPage, PICK_ORDER, type ExtractedPerson, type LinkClass, type PageExtract, type PageLink } from "../../extract.js";

export const SITE_SOURCE_KEY = "native:site";
export const MAX_SITE_PAGES = 6;
/** The two links read beyond the home, about, team and contact pages. */
export const MAX_EXTRA_PAGES = 2;
export const MAX_SITE_PEOPLE = 100;

const DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export class SiteError extends Error {}

/**
 * The organisation's own domain from what a caller gave: a bare host name (a leading `www.` is dropped). A URL, a path, a port,
 * a user name, an IP address or a single label is refused.
 */
export function normaliseDomain(raw: unknown): string {
  const value = typeof raw === "string" ? raw.trim().toLowerCase().replace(/\.$/, "") : "";
  if (!value || value.length > 253 || /[\s/\\@:?#%]/.test(value)) throw new SiteError("domain must be a bare host name such as acme.example (no scheme, path, port or address)");
  const host = value.replace(/^www\./, "");
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || !DOMAIN.test(host)) throw new SiteError("domain must be a host name such as acme.example, not an IP address");
  return host;
}

/** The home page of a domain. */
export const siteHomeUrl = (domain: string): string => `https://${domain}/`;

const hostKey = (host: string): string => host.toLowerCase().replace(/^www\./, "");

/** True when a fetched page stayed on the organisation's site (a redirect to another site is read for nothing). */
export function onSite(url: string, domain: string): boolean {
  try {
    const host = hostKey(new URL(url).hostname);
    return host === domain || host.endsWith(`.${domain}`);
  } catch {
    return false;
  }
}

/** Chooses the pages to read. The caller fetches the URL it is given and reports each page's links back. */
export class SitePlanner {
  private readonly seen = new Set<string>();
  private readonly pool: PageLink[] = [];
  private readonly coreDone = new Set<LinkClass>();
  private extras = 0;
  private started = false;
  private taken = 0;
  readonly maxPages: number;

  constructor(private readonly domain: string, maxPages: number | null) {
    this.maxPages = Math.max(0, Math.min(MAX_SITE_PAGES, maxPages ?? MAX_SITE_PAGES));
  }

  get pages(): number {
    return this.taken;
  }

  /** The next URL to fetch, or null when the plan is done. Every URL it returns counts as a page. */
  next(): string | null {
    if (this.taken >= this.maxPages) return null;
    if (!this.started) {
      this.started = true;
      return this.take(siteHomeUrl(this.domain));
    }
    for (const cls of PICK_ORDER) {
      if (this.coreDone.has(cls)) continue;
      const link = this.pool.find((l) => l.class === cls && !this.seen.has(l.url));
      if (link) {
        this.coreDone.add(cls);
        return this.take(link.url);
      }
    }
    if (this.extras >= MAX_EXTRA_PAGES) return null;
    const link = this.pool.find((l) => l.class !== null && !this.seen.has(l.url)) ?? this.pool.find((l) => !this.seen.has(l.url));
    if (!link) return null;
    this.extras += 1;
    return this.take(link.url);
  }

  private take(url: string): string {
    this.seen.add(url);
    this.taken += 1;
    return url;
  }

  /** Records a URL as read (the final address of a redirect), so it is not read twice. */
  markSeen(url: string): void {
    this.seen.add(url);
  }

  /** Adds the links of a page that was read. */
  addLinks(links: readonly PageLink[]): void {
    for (const link of links) if (onSite(link.url, this.domain) && !this.pool.some((l) => l.url === link.url)) this.pool.push(link);
  }
}

/** A person row as `normalizeCandidate` takes it. */
export interface SiteRow {
  personName: string;
  title: string | null;
  email: string | null;
  orgName: string | null;
  orgDomain: string;
  country: string | null;
  entityType: "company" | "unknown";
  provenance: { url: string; source_kind: string; method: string; collected_at: string };
}

export interface SiteOrg {
  name: string;
  domain: string;
  country: string | null;
  entityType: "company" | "unknown";
}

/**
 * Whether a register lists the organisation as a company (the filter's corporate-only countries need it). Read from our own
 * stored register facts, never from a page: a Companies House type of a limited company, plc, LLP or private company; any
 * SEC filer. Anything else is `unknown`.
 */
export function registeredCompany(sourceKey: string, registerType: string | null): "company" | "unknown" {
  if (sourceKey === "native:sec-edgar") return "company";
  return sourceKey === "native:companies-house" && registerType !== null && /^(ltd|plc|llp|private-|oversea-company)/.test(registerType) ? "company" : "unknown";
}

/** Folds the people of every page read into rows, one per person (by lower-case name); an address listed on a later page fills a gap. */
export class PeopleCollector {
  private readonly byName = new Map<string, SiteRow>();

  constructor(private readonly org: SiteOrg, private readonly collectedAt: string, private readonly max = MAX_SITE_PEOPLE) {}

  add(page: PageExtract, pageUrl: string): void {
    for (const person of page.people) this.addPerson(person, pageUrl);
  }

  private addPerson(person: ExtractedPerson, pageUrl: string): void {
    const key = person.name.toLowerCase();
    const have = this.byName.get(key);
    if (have) {
      if (!have.email && person.email) {
        have.email = person.email;
        have.provenance = { ...have.provenance, url: pageUrl };
      }
      if (!have.title && person.title) have.title = person.title;
      return;
    }
    if (this.byName.size >= this.max) return;
    this.byName.set(key, {
      personName: person.name,
      title: person.title,
      email: person.email,
      orgName: cleanText(this.org.name, 200),
      orgDomain: this.org.domain,
      country: this.org.country,
      entityType: this.org.entityType,
      provenance: { url: pageUrl, source_kind: "site", method: "listed", collected_at: this.collectedAt },
    });
  }

  /** An officer read from a register for this company: a name and a role, never an address. */
  addOfficer(name: string, role: string | null, registerUrl: string): void {
    const key = name.toLowerCase();
    if (this.byName.has(key) || this.byName.size >= this.max) return;
    this.byName.set(key, {
      personName: name,
      title: role,
      email: null,
      orgName: cleanText(this.org.name, 200),
      orgDomain: this.org.domain,
      country: this.org.country,
      entityType: this.org.entityType,
      provenance: { url: registerUrl, source_kind: "register", method: "api", collected_at: this.collectedAt },
    });
  }

  rows(): SiteRow[] {
    return [...this.byName.values()];
  }
}

export { extractPage };
