/**
 * The queued native run job (W2-08, PAR-21560; plan PAR-21470 17.11 V5b, 17.12 items 9 and 16). `run-source` writes a
 * `native:*` run `queued`; every minute this job takes queued runs and works on each until it is done or the tick's budget
 * runs out. Nothing here runs inside a tool call.
 *
 * - **Claim.** One conditional UPDATE: `status = 'running', lease_until = now() + 5 min` where the run is `queued` or its
 *   lease has run out. Of any number of ticks exactly one gets a run; a tick that died leaves a stale lease, which the next
 *   tick takes over. The lease value read back is the holder's token: every later write names it, so a tick that lost its
 *   lease writes nothing.
 * - **Resume.** After each page the cursor (`progress`: term, start index, rows seen, stored, skipped) is written with the
 *   lease renewed. A tick killed between the inserts and that write redoes the page; the insert's conflict on
 *   `org_prospects_register` makes the redo store nothing twice (and still counts the run's own rows as found).
 * - **Budget.** A tick stops taking pages at `TICK_BUDGET_MS` (4 min; the host's job timeout is 5 min,
 *   `server/src/services/plugin-job-scheduler.ts:50`). An unfinished run goes back to `queued` with its cursor.
 * - **Gate.** `nativeDiscovery` is read before any work: `off` refuses the company's queued runs (and this one); `fixtures`
 *   reads the recorded answers in `fixtures.ts` from a `.test` host and never resolves the key; a gate that cannot be read
 *   puts the run back, untouched.
 * - **EDGAR (W2-09).** `native:sec-edgar` runs the same way through `workEdgar`: no key, the cursor is an index into the
 *   name matches of the tickers file, and each company is one submissions request.
 * - **Data.** Companies House and EDGAR rows go into `org_prospects` as company facts (no person names), kept `RETENTION_DAYS`. The
 *   API key comes from the plugin config `companiesHouse.apiKey`, a secret ref only (a raw string there is refused).
 */
import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { isSecretRef, readConfig, valueAtPath } from "@partnersinbiz/pib-plugin-kit";
import { NAMESPACE } from "./namespace.js";
import { insertCandidate, MAX_RUN_ROWS } from "./run-source.js";
import { RETENTION_DAYS } from "./retention.js";
import { GATE_OFF_REASON, readNativeDiscovery, refuseNativeRuns, type NativeDiscoveryMode } from "./native-discovery.js";
import { fetchPage, FetchRefusedError, type FetchDeps, type FetchedPage } from "./fetcher.js";
import type { RecordedResponse } from "./fixtures.js";
import { cleanText, normalizeCandidate, type NormalizedCandidate } from "./adapters/normalize.js";
import { extractPage, parseName } from "./extract.js";
import { filterCandidates } from "./filter.js";
import { getIcp } from "./icps.js";
import { NoticeWindowError, noticeDueBy, readNoticeWindowDays } from "./notice-window.js";
import { assertSourceAllowed, SourceRefusedError } from "./policy.js";
import { normaliseDomain, onSite, PeopleCollector, registeredCompany, SitePlanner, SITE_SOURCE_KEY } from "./adapters/native/site.js";
import {
  chAuthorization,
  chOfficersPage,
  chOfficersUrl,
  parseChOfficers,
  CH_API_BASE,
  CH_FIXTURE_BASE,
  CH_MAX_START_INDEX,
  CH_PAGE_SIZE,
  CH_SOURCE_KEY,
  chSearchUrl,
  CompaniesHouseError,
  parseChPage,
  type ChQuery,
} from "./adapters/native/companies-house.js";
import {
  edgarSubmissionsUrl,
  edgarTickersUrl,
  EdgarError,
  EDGAR_DATA,
  EDGAR_FIXTURE_DATA,
  EDGAR_FIXTURE_WWW,
  EDGAR_SOURCE_KEY,
  EDGAR_WWW,
  parseEdgarSubmissions,
  parseEdgarTickers,
  type EdgarMatch,
  type EdgarOrg,
} from "./adapters/native/edgar.js";

export const LEASE_MINUTES = 5;
/** Per tick. Under the host's 5 min job timeout, with a minute to spare for the last page. */
export const TICK_BUDGET_MS = 4 * 60_000;
/** Runs one tick looks at. */
export const TICK_RUNS = 10;
/** A page that fails for a reason that may pass (rate, network, 5xx) is tried again on later ticks, this often. */
export const MAX_PAGE_RETRIES = 3;
export const CH_KEY_PATH = "companiesHouse.apiKey";

export interface NativeProgress {
  term: number;
  start: number;
  /** Register rows read (stored, duplicate or invalid): the run stops at `requested`. */
  seen: number;
  found: number;
  duplicate: number;
  invalid: number;
  retries: number;
}

export interface TickDeps {
  /** The clock the budget is measured on (tests move it). */
  clock?: () => number;
  budgetMs?: number;
  pageSize?: number;
  fetch?: FetchDeps;
  fixtures?: ReadonlyMap<string, RecordedResponse>;
  /** Tests only: called after a page's rows are written and before its cursor is. A throw here is a kill mid-tick. */
  afterInsert?: (runId: string, page: number) => Promise<void> | void;
}

export interface TickResult {
  claimed: number;
  done: number;
  failed: number;
  refused: number;
  released: number;
  lost: number;
}

interface RunRow {
  id: string;
  company_id: string;
  icp_id: string;
  adapter: string;
  query: Record<string, unknown> | null;
  requested: number;
  progress: Partial<NativeProgress> | null;
}

type Outcome = "done" | "failed" | "refused" | "released" | "lost";

const errText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);

/** The claim of plan 17.12 item 9. True when this caller holds the run now. */
export async function claimRun(ctx: PluginContext, runId: string): Promise<boolean> {
  const { rowCount } = await ctx.db.execute(
    `UPDATE ${NAMESPACE}.source_runs SET status = 'running', lease_until = now() + interval '${LEASE_MINUTES} minutes', started_at = coalesce(started_at, now()) WHERE id = $1 AND adapter LIKE 'native:%' AND (status = 'queued' OR (status = 'running' AND lease_until < now()))`,
    [runId],
  );
  return rowCount === 1;
}

/** The lease value as text (full precision): the holder's token. */
async function leaseToken(ctx: PluginContext, runId: string): Promise<string | null> {
  const rows = await ctx.db.query<{ lease: string | null }>(`SELECT lease_until::text AS lease FROM ${NAMESPACE}.source_runs WHERE id = $1 AND status = 'running'`, [runId]);
  return rows[0]?.lease ?? null;
}

function startProgress(p: Partial<NativeProgress> | null): NativeProgress {
  const n = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0);
  return { term: n(p?.term), start: n(p?.start), seen: n(p?.seen), found: n(p?.found), duplicate: n(p?.duplicate), invalid: n(p?.invalid), retries: n(p?.retries) };
}

class NativeRun {
  private token: string;
  private progress: NativeProgress;

  constructor(
    private readonly ctx: PluginContext,
    private readonly run: RunRow,
    token: string,
    private readonly deps: TickDeps,
    private readonly deadline: number,
  ) {
    this.token = token;
    this.progress = startProgress(run.progress);
  }

  private get limit(): number {
    return Math.min(Math.max(0, this.run.requested), MAX_RUN_ROWS);
  }

  /** Writes the cursor and renews the lease, only while this tick still holds it. False when the lease was lost. */
  private async saveProgress(): Promise<boolean> {
    const { rowCount } = await this.ctx.db.execute(
      `UPDATE ${NAMESPACE}.source_runs SET progress = $3::jsonb, found = $4, lease_until = now() + interval '${LEASE_MINUTES} minutes' WHERE id = $1 AND status = 'running' AND lease_until = $2::timestamptz`,
      [this.run.id, this.token, JSON.stringify(this.progress), this.progress.found],
    );
    if (rowCount !== 1) return false;
    const next = await leaseToken(this.ctx, this.run.id);
    if (!next) return false;
    this.token = next;
    return true;
  }

  /** Ends the run (done, failed or refused) or puts it back `queued` for the next tick, under this tick's lease. */
  private async settle(status: "done" | "failed" | "refused" | "queued", error: string | null): Promise<Outcome> {
    const final = status !== "queued";
    const skipped = { duplicate: this.progress.duplicate, invalid_row: this.progress.invalid };
    const { rowCount } = await this.ctx.db.execute(
      `UPDATE ${NAMESPACE}.source_runs SET status = $3, error = $4, progress = $5::jsonb, found = $6, lease_until = NULL, finished_at = CASE WHEN $7 THEN now() ELSE NULL END, query = CASE WHEN $7 THEN query || $8::jsonb ELSE query END WHERE id = $1 AND status = 'running' AND lease_until = $2::timestamptz`,
      [this.run.id, this.token, status, error, JSON.stringify(this.progress), this.progress.found, final, JSON.stringify({ skipped })],
    );
    if (rowCount !== 1) return "lost";
    return status === "queued" ? "released" : status;
  }

  /** The API key for `live`: a secret ref in the config, resolved now and never stored. */
  private async apiKey(): Promise<string> {
    const config = await readConfig(this.ctx, this.run.company_id);
    const raw = valueAtPath(config, CH_KEY_PATH);
    if (raw === undefined || raw === null || raw === "") throw new CompaniesHouseError(`The Companies House API key is not set: pick a Paperclip secret at ${CH_KEY_PATH} in the Prospecting settings.`);
    if (!isSecretRef(raw)) throw new CompaniesHouseError(`The Companies House API key must be a Paperclip secret (a secret ref), not text: pick the secret at ${CH_KEY_PATH}.`);
    const value = (await this.ctx.secrets.resolve(raw, { companyId: this.run.company_id, configPath: CH_KEY_PATH }))?.trim();
    if (!value) throw new CompaniesHouseError("The Companies House API key secret is empty.");
    return value;
  }

  private query(): ChQuery {
    const q = this.run.query ?? {};
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : []);
    const terms = list(q.terms);
    return { terms: terms.length ? terms : [""], sicCodes: list(q.sicCodes) };
  }

  async work(mode: Exclude<NativeDiscoveryMode, "off">): Promise<Outcome> {
    if (this.run.adapter === EDGAR_SOURCE_KEY) return this.workEdgar(mode);
    if (this.run.adapter === SITE_SOURCE_KEY) return this.workSite(mode);
    if (this.run.adapter !== CH_SOURCE_KEY) return this.settle("failed", `No connector for ${cleanText(this.run.adapter, 80) ?? "this source"} yet.`);
    let authorization: string | undefined;
    if (mode === "live") {
      try {
        authorization = chAuthorization(await this.apiKey());
      } catch (error) {
        // Fail closed: no key, no call. The message never carries the key (only our own text or the host's error).
        return this.settle("failed", error instanceof CompaniesHouseError ? error.message : `The Companies House API key could not be read, so nothing was fetched: ${errText(error)}`);
      }
    }
    const base = mode === "live" ? CH_API_BASE : CH_FIXTURE_BASE;
    const size = this.deps.pageSize ?? CH_PAGE_SIZE;
    const query = this.query();
    const clock = this.deps.clock ?? Date.now;
    for (let page = 0; ; page += 1) {
      const p = this.progress;
      if (p.seen >= this.limit || p.term >= query.terms.length) return this.settle("done", null);
      if (clock() >= this.deadline) return this.settle("queued", null);
      const url = chSearchUrl(base, query, p.term, p.start, size);
      const got = await this.get(url, authorization);
      if ("outcome" in got) return got.outcome;
      if (got.notFound) {
        // The search answers 404 when nothing (more) matches: this term is finished.
        this.nextTerm();
        if (!(await this.saveProgress())) return "lost";
        continue;
      }
      const body = got.body;
      let parsed;
      try {
        parsed = parseChPage(body);
      } catch (error) {
        if (error instanceof CompaniesHouseError) return this.settle("failed", error.message);
        throw error;
      }
      let room = this.limit - p.seen;
      const invalidHere = Math.min(parsed.invalid, room);
      p.invalid += invalidHere;
      p.seen += invalidHere;
      room -= invalidHere;
      for (const org of parsed.orgs.slice(0, room)) {
        p.seen += 1;
        if (await this.store(CH_SOURCE_KEY, org, url)) p.found += 1;
        else p.duplicate += 1;
      }
      await this.deps.afterInsert?.(this.run.id, page);
      const next = p.start + size;
      if (parsed.items < size || (parsed.hits !== null && next >= parsed.hits) || next > CH_MAX_START_INDEX) this.nextTerm();
      else p.start = next;
      p.retries = 0;
      if (!(await this.saveProgress())) return "lost";
    }
  }

  /** One polite fetch of the run's source. A body, a 404, or the outcome this tick ends with. */
  private async get(url: string, authorization?: string, sourceKey?: string): Promise<{ body: string; notFound?: false } | { notFound: true } | { outcome: Outcome }> {
    const source = (sourceKey ?? this.run.adapter) === EDGAR_SOURCE_KEY ? { sourceKey: EDGAR_SOURCE_KEY, name: "SEC EDGAR" } : { sourceKey: CH_SOURCE_KEY, name: "Companies House" };
    try {
      const res = await fetchPage(
        this.ctx,
        { companyId: this.run.company_id, sourceKey: source.sourceKey, url, runId: this.run.id, accept: "application/json", authorization },
        { ...this.deps.fetch, ...(this.deps.fixtures ? { fixtures: this.deps.fixtures } : {}) },
      );
      if (res.status === 404) return { notFound: true };
      if (res.status === 401 || res.status === 403) return { outcome: await this.settle("failed", `${source.name} refused the request (HTTP ${res.status})${source.sourceKey === CH_SOURCE_KEY ? ": check the API key secret" : ""}.`) };
      if (res.status === 429 || res.status >= 500 || res.status < 200 || res.status >= 300) return { outcome: await this.retryLater(`${source.name} answered HTTP ${res.status}.`) };
      return { body: res.body };
    } catch (error) {
      if (!(error instanceof FetchRefusedError)) throw error;
      if (error.code === "gate_off") return { outcome: "refused" }; // fetchPage marked the run refused already.
      if (["rate_limited", "rate_unreadable", "policy_unreadable", "robots_unreadable", "gate_unreadable", "host_refused"].includes(error.code)) return { outcome: await this.retryLater(error.message) };
      const policy = ["refused", "unknown_source", "terms_unchecked", "terms_stale", "invalid_key"].includes(error.code);
      return { outcome: await this.settle(policy ? "refused" : "failed", cleanText(error.message, 300)) };
    }
  }

  /**
   * SEC EDGAR (W2-09): the tickers file once per tick, matched against the run's terms, then one submissions file per match
   * from the cursor (`progress.start` is an index into the matches). No key; the declared User-Agent and the policy's
   * interval are the fetcher's. A company the SIC filter drops, an answer that is not that company's, or one with no
   * filing counts as `invalid`: read, not stored.
   */
  private async workEdgar(mode: "fixtures" | "live"): Promise<Outcome> {
    const www = mode === "live" ? EDGAR_WWW : EDGAR_FIXTURE_WWW;
    const data = mode === "live" ? EDGAR_DATA : EDGAR_FIXTURE_DATA;
    const clock = this.deps.clock ?? Date.now;
    const q = this.run.query ?? {};
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : []);
    const sic = list(q.sicCodes);
    const tickers = await this.get(edgarTickersUrl(www));
    if ("outcome" in tickers) return tickers.outcome;
    if (tickers.notFound) return this.settle("failed", "SEC EDGAR has no company list at the expected address.");
    let matches: EdgarMatch[];
    try {
      matches = parseEdgarTickers(tickers.body, list(q.terms));
    } catch (error) {
      if (error instanceof EdgarError) return this.settle("failed", error.message);
      throw error;
    }
    const p = this.progress;
    while (p.seen < this.limit && p.start < matches.length) {
      if (clock() >= this.deadline) return this.settle("queued", null);
      const match = matches[p.start] as EdgarMatch;
      const url = edgarSubmissionsUrl(data, match.cik);
      const got = await this.get(url);
      if ("outcome" in got) return got.outcome;
      let org: EdgarOrg | null = null;
      if (!got.notFound) {
        try {
          org = parseEdgarSubmissions(got.body, match);
        } catch (error) {
          if (!(error instanceof EdgarError)) throw error;
        }
      }
      p.seen += 1;
      p.start += 1;
      if (!org || (sic.length > 0 && !sic.includes(org.facts.sic ?? ""))) p.invalid += 1;
      else if (await this.store(EDGAR_SOURCE_KEY, org, url)) p.found += 1;
      else p.duplicate += 1;
      await this.deps.afterInsert?.(this.run.id, p.start);
      p.retries = 0;
      if (!(await this.saveProgress())) return "lost";
    }
    return this.settle("done", null);
  }

  /**
   * One page of a company site (W2-10). A page that cannot be read for a reason of its own (robots.txt, a 4xx, too large, a
   * redirect to another site or to a refused source) is skipped, not a failure of the run; our own limits and a 429 or 5xx put
   * the run back; a refusal on the site's own host (policy, gate) ends it.
   */
  private async getSitePage(url: string, domain: string): Promise<{ page: FetchedPage } | { skip: true } | { outcome: Outcome }> {
    try {
      const page = await fetchPage(
        this.ctx,
        { companyId: this.run.company_id, sourceKey: SITE_SOURCE_KEY, url, runId: this.run.id, accept: "text/html" },
        { ...this.deps.fetch, ...(this.deps.fixtures ? { fixtures: this.deps.fixtures } : {}) },
      );
      if (page.status === 429 || page.status >= 500) return { outcome: await this.retryLater(`The site answered HTTP ${page.status}.`) };
      return page.status >= 200 && page.status < 300 ? { page } : { skip: true };
    } catch (error) {
      if (!(error instanceof FetchRefusedError)) throw error;
      if (error.code === "gate_off") return { outcome: "refused" };
      if (["rate_limited", "rate_unreadable", "policy_unreadable", "robots_unreadable", "gate_unreadable"].includes(error.code)) return { outcome: await this.retryLater(error.message) };
      const policy = ["refused", "unknown_source", "terms_unchecked", "terms_stale", "invalid_key"].includes(error.code);
      if (policy && onSite(error.url, domain)) return { outcome: await this.settle("refused", cleanText(error.message, 300)) };
      return { skip: true };
    }
  }

  /**
   * The company-site connector (W2-10): one organisation's own site, at most `MAX_SITE_PAGES` pages (the policy's `max_pages`
   * lowers it). Pages are read by `extract.ts` rules only; people go into the pool as `native:site` candidates (an address only
   * when listed on the page, else null) and, for a Companies House organisation, its current officers by company number.
   * Nothing is stored before every read that decides it has worked: a read that throws puts the run back.
   */
  private async workSite(mode: "fixtures" | "live"): Promise<Outcome> {
    const clock = this.deps.clock ?? Date.now;
    const orgId = typeof this.run.query?.orgProspectId === "string" ? this.run.query.orgProspectId : "";
    let org: { name: string; country: string | null; source_key: string; register_id: string | null; domain: string | null; reg_type: string | null } | undefined;
    try {
      org = (await this.ctx.db.query<NonNullable<typeof org>>(`SELECT name, country, source_key, register_id, domain, facts->>'type' AS reg_type FROM ${NAMESPACE}.org_prospects WHERE company_id = $1 AND id = $2`, [this.run.company_id, orgId]))[0];
    } catch (error) {
      return this.retryLater(`The organisation could not be read: ${errText(error)}`);
    }
    if (!org?.domain) return this.settle("failed", "The organisation has no domain (or it was deleted).");
    let domain: string;
    try {
      domain = normaliseDomain(org.domain);
    } catch {
      return this.settle("failed", "The organisation's domain is not a host name.");
    }
    let maxPages: number | null;
    try {
      maxPages = (await assertSourceAllowed(this.ctx, this.run.company_id, SITE_SOURCE_KEY)).maxPages;
    } catch (error) {
      if (error instanceof SourceRefusedError && error.code !== "policy_unreadable") return this.settle("refused", cleanText(error.message, 300));
      return this.retryLater(`The source policy could not be read: ${errText(error)}`);
    }
    if (clock() >= this.deadline) return this.settle("queued", null);

    const planner = new SitePlanner(domain, maxPages);
    const collector = new PeopleCollector({ name: org.name, domain, country: org.country, entityType: registeredCompany(org.source_key, org.reg_type) }, new Date().toISOString());
    const p = this.progress;
    for (let url = planner.next(); url; url = planner.next()) {
      if (clock() >= this.deadline) return this.settle("queued", null);
      const got = await this.getSitePage(url, domain);
      if ("outcome" in got) return got.outcome;
      p.seen = planner.pages;
      if (!("skip" in got) && onSite(got.page.url, domain) && /html/i.test(got.page.contentType ?? "text/html")) {
        planner.markSeen(got.page.url);
        const read = extractPage(got.page.body, got.page.url, domain);
        if (!read.walled) {
          planner.addLinks(read.links);
          collector.add(read, got.page.url);
        }
      }
      if (!(await this.saveProgress())) return "lost";
    }

    if (org.source_key === CH_SOURCE_KEY && org.register_id) {
      const officers = await this.readOfficers(mode, org.register_id);
      if ("outcome" in officers) return officers.outcome;
      for (const o of officers.list) {
        const name = parseName(o.name);
        if (name) collector.addOfficer(name, cleanText(o.role, 60), chOfficersPage(org.register_id));
      }
    }

    // The notice window is read once, before anything is stored: a failed read stores nothing (W2-15).
    const retrievedAt = new Date().toISOString();
    const candidates: NormalizedCandidate[] = [];
    for (const row of collector.rows()) {
      const n = normalizeCandidate(row, SITE_SOURCE_KEY, retrievedAt);
      if ("skip" in n) p.invalid += 1;
      else candidates.push(n.candidate);
    }
    let days: number | undefined;
    if (candidates.some((c) => !c.email)) {
      try {
        days = await readNoticeWindowDays(this.ctx, this.run.company_id);
      } catch (error) {
        if (!(error instanceof NoticeWindowError)) throw error;
        return this.retryLater(error.message);
      }
    }
    const stored: string[] = [];
    for (const c of candidates) {
      const id = randomUUID();
      const res = await insertCandidate(this.ctx, this.run.company_id, this.run.icp_id, this.run.id, id, c, c.email || days === undefined ? null : noticeDueBy(new Date(), days));
      if (res.rowCount) {
        p.found += 1;
        stored.push(id);
      } else p.duplicate += 1;
      await this.deps.afterInsert?.(this.run.id, stored.length);
    }
    try {
      const icp = await getIcp(this.ctx, this.run.company_id, this.run.icp_id);
      if (icp) await filterCandidates(this.ctx, this.run.company_id, icp, stored);
    } catch (error) {
      // The rows stay `excluded` (unfiltered): never `new` until the filter chain has judged them. The next filter-candidates takes them.
      this.ctx.logger.warn("Prospecting site run: the filter chain failed; rows stay unfiltered", { runId: this.run.id, error: errText(error) });
    }
    return this.settle("done", null);
  }

  /** The current officers of a Companies House organisation, when the policy lets us store officer names. A refused or unreadable policy reads none. */
  private async readOfficers(mode: "fixtures" | "live", number: string): Promise<{ list: Array<{ name: string; role: string }> } | { outcome: Outcome }> {
    try {
      const policy = await assertSourceAllowed(this.ctx, this.run.company_id, CH_SOURCE_KEY);
      if (!policy.mayStoreFields.includes("officer_name")) return { list: [] };
    } catch (error) {
      if (error instanceof SourceRefusedError && error.code !== "policy_unreadable") return { list: [] };
      return { outcome: await this.retryLater(`The Companies House policy could not be read: ${errText(error)}`) };
    }
    let authorization: string | undefined;
    if (mode === "live") {
      try {
        authorization = chAuthorization(await this.apiKey());
      } catch {
        return { list: [] };
      }
    }
    const got = await this.get(chOfficersUrl(mode === "live" ? CH_API_BASE : CH_FIXTURE_BASE, number), authorization, CH_SOURCE_KEY);
    if ("outcome" in got) return got;
    if (got.notFound) return { list: [] };
    try {
      return { list: parseChOfficers(got.body) };
    } catch (error) {
      if (error instanceof CompaniesHouseError) return { list: [] };
      throw error;
    }
  }

  private nextTerm(): void {
    this.progress.term += 1;
    this.progress.start = 0;
  }

  /** A page that may work later: back to `queued` with the cursor, or `failed` after `MAX_PAGE_RETRIES` tries. */
  private async retryLater(reason: string): Promise<Outcome> {
    this.progress.retries += 1;
    if (this.progress.retries >= MAX_PAGE_RETRIES) return this.settle("failed", cleanText(`${reason} Tried ${MAX_PAGE_RETRIES} times.`, 300));
    this.ctx.logger.warn("Prospecting native run: page put back for a later tick", { runId: this.run.id, reason: reason.slice(0, 200) });
    return this.settle("queued", null);
  }

  /**
   * True when the company is this run's: new, or stored by this same run before a kill (the redo of a page, a no-op
   * update). A company another run stored is left as it is: a duplicate.
   */
  private async store(sourceKey: string, org: { registerId: string; name: string; country: string; facts: object; url: string }, searchUrl: string): Promise<boolean> {
    const { rowCount } = await this.ctx.db.execute(
      `INSERT INTO ${NAMESPACE}.org_prospects AS o (id, company_id, icp_id, run_id, source_key, register_id, name, country, facts, provenance, retain_until)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, now() + interval '${RETENTION_DAYS} days')
       ON CONFLICT (company_id, source_key, register_id) WHERE register_id IS NOT NULL DO UPDATE SET updated_at = o.updated_at WHERE o.run_id = $4`,
      [
        randomUUID(),
        this.run.company_id,
        this.run.icp_id,
        this.run.id,
        sourceKey,
        org.registerId,
        org.name,
        org.country,
        JSON.stringify(org.facts),
        JSON.stringify({ source_kind: "register", method: "api", url: org.url, search_url: searchUrl, collected_at: new Date().toISOString() }),
      ],
    );
    return rowCount === 1;
  }
}

/**
 * One tick: claims up to `TICK_RUNS` native runs, oldest first, and works on each until it ends or the budget runs out.
 * A run another tick holds is left alone. A thrown error ends the tick (the job fails) with the run still leased; the lease
 * runs out and a later tick takes over from the saved cursor.
 */
export async function runNativeTick(ctx: PluginContext, deps: TickDeps = {}): Promise<TickResult> {
  const clock = deps.clock ?? Date.now;
  const deadline = clock() + Math.min(deps.budgetMs ?? TICK_BUDGET_MS, TICK_BUDGET_MS);
  const result: TickResult = { claimed: 0, done: 0, failed: 0, refused: 0, released: 0, lost: 0 };
  const due = await ctx.db.query<{ id: string }>(
    `SELECT id FROM ${NAMESPACE}.source_runs WHERE adapter LIKE 'native:%' AND (status = 'queued' OR (status = 'running' AND lease_until < now())) ORDER BY created_at, id LIMIT ${TICK_RUNS}`,
  );
  const gates = new Map<string, NativeDiscoveryMode>();
  for (const { id } of due) {
    if (clock() >= deadline) break;
    if (!(await claimRun(ctx, id))) continue;
    result.claimed += 1;
    const token = await leaseToken(ctx, id);
    const rows = await ctx.db.query<RunRow>(`SELECT id, company_id, icp_id, adapter, query, requested, progress FROM ${NAMESPACE}.source_runs WHERE id = $1`, [id]);
    const run = rows[0];
    if (!token || !run) {
      result.lost += 1;
      continue;
    }
    let mode = gates.get(run.company_id);
    if (!mode) {
      try {
        mode = await readNativeDiscovery(ctx, run.company_id);
      } catch (error) {
        // Fail closed: nothing is fetched. The run goes back untouched; the next tick reads the gate again.
        ctx.logger.warn("Prospecting native run: the nativeDiscovery gate could not be read; run put back", { runId: id, error: errText(error) });
        await ctx.db.execute(`UPDATE ${NAMESPACE}.source_runs SET status = 'queued', lease_until = NULL WHERE id = $1 AND status = 'running' AND lease_until = $2::timestamptz`, [id, token]);
        result.released += 1;
        continue;
      }
      gates.set(run.company_id, mode);
    }
    if (mode === "off") {
      await refuseNativeRuns(ctx, run.company_id, GATE_OFF_REASON, id);
      await refuseNativeRuns(ctx, run.company_id, GATE_OFF_REASON);
      result.refused += 1;
      continue;
    }
    const outcome = await new NativeRun(ctx, run, token, deps, deadline).work(mode);
    result[outcome] += 1;
  }
  return result;
}
