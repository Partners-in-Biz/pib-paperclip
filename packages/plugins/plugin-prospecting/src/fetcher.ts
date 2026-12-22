/**
 * The polite fetcher (W2-07, PAR-21558; plan PAR-21470 17.11 V6 and V8, 17.12 item 8): the only outbound HTTP path for
 * native sources. `tests/no-direct-fetch.spec.ts` proves no other Prospecting source file calls `ctx.http.fetch`, global
 * `fetch`, `node:http`, `node:net` or `undici`. No kit change: it runs its own redirect loop over `ctx.http.fetch` (the host
 * follows no redirect and hands the 3xx back).
 *
 * Every call, in this order, and nothing is fetched when a step refuses (`FetchRefusedError`):
 * 1. The company's `nativeDiscovery` gate (`native-discovery.ts`). `off`: no call, and the run (when given) is marked
 *    `refused`. `fixtures`: answers from `fixtures.ts`, never the network. A gate that cannot be read refuses.
 * 2. On every hop (the first URL and each redirect, at most 3 redirects):
 *    - the URL: http or https only, the scheme's own port only (80 for http, 443 for https; any other port, also after a
 *      redirect, is refused), no user name or password, no IP literal (the host also refuses private addresses);
 *    - the source policy (`policy.ts`) of the run's source and of the source the hop's host belongs to (`sourceForHost`),
 *      so a redirect to a `refused` source (LinkedIn, a social network, a refused directory) is refused;
 *    - robots.txt of the hop's host (`robots.ts`, cached a day in `fetch_hosts`, an hour after an error);
 *    - the per-host rate (live only): one conditional UPDATE on `fetch_hosts.next_allowed_at` takes the slot, so two
 *      workers and a restart cannot beat it. The interval is the longest of 1 s, the policy's and robots `Crawl-delay`.
 * 3. The page: over 2 MB it is dropped. The host reads up to 200 MB before it answers (rule PAR-11280), so the 2 MB cap is
 *    a `Content-Length` pre-check plus a post-check on the body, not a stream cut.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { NAMESPACE } from "./namespace.js";
import { NATIVE_FIXTURES, type RecordedResponse } from "./fixtures.js";
import { GATE_OFF_REASON, NativeDiscoveryError, readNativeDiscovery, refuseNativeRuns, type NativeDiscoveryMode } from "./native-discovery.js";
import { assertSourceAllowed, SourceRefusedError, type RefusalCode } from "./policy.js";
import { ROBOTS_MAX_BYTES, robotsDecision } from "./robots.js";

export const MAX_REDIRECTS = 3;
export const MAX_PAGE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MIN_INTERVAL_MS = 1000;
export const ROBOTS_TTL_MS = 86_400_000;
export const ROBOTS_ERROR_TTL_MS = 3_600_000;
export const DEFAULT_MAX_WAIT_MS = 15_000;
export const USER_AGENT = "PartnersInBizBot/1.0 (+https://partnersinbiz.online/book-a-call)";
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export type FetchRefusalCode =
  | RefusalCode
  | "gate_off"
  | "gate_unreadable"
  | "bad_url"
  | "scheme"
  | "port"
  | "credentials"
  | "ip_literal"
  | "robots"
  | "robots_unreadable"
  | "too_many_redirects"
  | "too_large"
  | "rate_limited"
  | "rate_unreadable"
  | "no_fixture"
  | "host_refused";

export class FetchRefusedError extends Error {
  constructor(readonly code: FetchRefusalCode, readonly url: string, message: string) {
    super(message);
    this.name = "FetchRefusedError";
  }
}

/**
 * Hosts that belong to a known source, so a hop to them is checked under that source's policy (17.2 table). A suffix
 * matches on a label boundary (`uk.linkedin.com` is LinkedIn). A host not listed belongs to the run's own source.
 */
export const SOURCE_HOSTS: Readonly<Record<string, string>> = Object.freeze({
  "company-information.service.gov.uk": "native:companies-house",
  "sec.gov": "native:sec-edgar",
  "cipc.co.za": "native:cipc-api",
  "serper.dev": "native:serper",
  "places.googleapis.com": "native:google-places",
  "maps.googleapis.com": "native:google-places",
  "overpass-api.de": "native:osm-overpass",
  "overpass.kumi.systems": "native:osm-overpass",
  "nominatim.openstreetmap.org": "native:osm-nominatim",
  "search.brave.com": "native:brave-search",
  "opencorporates.com": "native:opencorporates",
  "bing.com": "native:bing",
  "api.bing.microsoft.com": "native:bing",
  "commoncrawl.org": "native:common-crawl",
  "brabys.com": "native:brabys",
  "saica.org.za": "native:saica-directory",
  "yellowpages.co.za": "native:yellow-pages-za",
  "yep.co.za": "native:yellow-pages-za",
  "sacci.org.za": "native:sacci",
  "capechamber.co.za": "native:cape-chamber",
  "ecsa.co.za": "native:ecsa",
  "jcci.co.za": "native:jcci",
  "linkedin.com": "native:linkedin",
  "lnkd.in": "native:linkedin",
  "facebook.com": "native:social-network",
  "fb.com": "native:social-network",
  "instagram.com": "native:social-network",
  "x.com": "native:social-network",
  "twitter.com": "native:social-network",
  "t.co": "native:social-network",
  "tiktok.com": "native:social-network",
  "threads.net": "native:social-network",
  "youtube.com": "native:social-network",
  "pinterest.com": "native:social-network",
});

/** The source a host belongs to, or null when it belongs to none we list. */
export function sourceForHost(host: string): string | null {
  const name = host.toLowerCase().replace(/\.$/, "");
  for (const [suffix, key] of Object.entries(SOURCE_HOSTS)) if (name === suffix || name.endsWith(`.${suffix}`)) return key;
  return null;
}

export interface FetchPageInput {
  companyId: string;
  /** The run's source, e.g. `native:site`. */
  sourceKey: string;
  url: string;
  /** The queued run: marked `refused` when the gate is off. */
  runId?: string;
  accept?: string;
  /**
   * An `Authorization` header for an API source (W2-08, Companies House). Live only: never sent in `fixtures`, never to
   * robots.txt, only over https, and only to a hop on the first URL's own host (a redirect to another host, or to http on
   * the same host, goes without it). Never logged.
   */
  authorization?: string;
}

export interface FetchDeps {
  sleep?: (ms: number) => Promise<void>;
  /** The longest wait for one host slot before `rate_limited` (default 15 s, under the host's 30 s call limit). */
  maxWaitMs?: number;
  fixtures?: ReadonlyMap<string, RecordedResponse>;
  now?: Date;
}

export interface FetchedPage {
  url: string;
  status: number;
  contentType: string | null;
  body: string;
  /** Every URL fetched for the page, the first one first (robots files not counted). */
  hops: string[];
  mode: Exclude<NativeDiscoveryMode, "off">;
}

/** What the fetcher needs of a response: `ctx.http.fetch` returns a `Response`; fixtures build one of these. */
interface WireResponse {
  status: number;
  headers: Headers;
  text(): Promise<string>;
}
type Transport = (url: string, accept: string, authorization?: string) => Promise<WireResponse>;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 300);
const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const IPV4_LITERAL = /^\d{1,3}(\.\d{1,3}){3}$/;

/** The URL a hop may fetch, or a refusal: scheme, port, credentials, IP literal. `base` resolves a relative redirect. */
export function checkTarget(raw: string, base?: string): URL {
  let url: URL;
  try {
    url = base ? new URL(raw, base) : new URL(raw);
  } catch {
    throw new FetchRefusedError("bad_url", raw.slice(0, 300), "Not a valid URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new FetchRefusedError("scheme", url.href, `Scheme ${url.protocol} is refused: http or https only.`);
  if (url.username || url.password) throw new FetchRefusedError("credentials", url.href, "A URL with a user name or password is refused.");
  // URL drops the scheme's default port, so any port left is not 80 for http or 443 for https.
  if (url.port !== "") throw new FetchRefusedError("port", url.href, `Port ${url.port} is refused: 80 for http and 443 for https only.`);
  if (IPV4_LITERAL.test(url.hostname) || url.hostname.startsWith("[")) throw new FetchRefusedError("ip_literal", url.href, "An IP address is refused: native sources are fetched by name.");
  url.hash = "";
  return url;
}

/** The source policy of the run's source and of the host's own source. Returns the longest interval they ask for. */
async function checkPolicies(ctx: PluginContext, companyId: string, sourceKey: string, url: URL, now?: Date): Promise<number> {
  const keys = [...new Set([sourceKey, sourceForHost(url.hostname)].filter((k): k is string => Boolean(k)))];
  let interval = DEFAULT_MIN_INTERVAL_MS;
  for (const key of keys) {
    try {
      const policy = await assertSourceAllowed(ctx, companyId, key, now);
      interval = Math.max(interval, policy.minIntervalMs ?? 0);
    } catch (error) {
      if (error instanceof SourceRefusedError) throw new FetchRefusedError(error.code, url.href, error.message);
      throw new FetchRefusedError("policy_unreadable", url.href, `The source policy could not be read, so nothing is fetched: ${message(error)}`);
    }
  }
  return interval;
}

/**
 * Takes this host's next slot. The conditional UPDATE only matches when `next_allowed_at` has passed, and moves it on by
 * the interval in the same statement, so of any number of workers exactly one gets each slot; the time is the database's,
 * and the row outlives a restart. Waits (at most `maxWaitMs`) for the slot, then refuses with `rate_limited`.
 */
export async function acquireHostSlot(ctx: PluginContext, host: string, intervalMs: number, deps: Pick<FetchDeps, "sleep" | "maxWaitMs"> = {}): Promise<void> {
  const sleep = deps.sleep ?? sleepFor;
  const deadline = Date.now() + (deps.maxWaitMs ?? DEFAULT_MAX_WAIT_MS);
  const fail = (error: unknown): never => {
    throw new FetchRefusedError("rate_unreadable", host, `The host rate could not be read, so nothing is fetched: ${message(error)}`);
  };
  await ctx.db.execute(`INSERT INTO ${NAMESPACE}.fetch_hosts (host) VALUES ($1) ON CONFLICT (host) DO NOTHING`, [host]).catch(fail);
  for (;;) {
    if (await tryHostSlot(ctx, host, intervalMs).catch(fail)) return;
    const rows = await ctx.db
      .query<{ wait_ms: number }>(`SELECT GREATEST(0, ceil(EXTRACT(EPOCH FROM (next_allowed_at - now())) * 1000))::int AS wait_ms FROM ${NAMESPACE}.fetch_hosts WHERE host = $1`, [host])
      .catch(fail);
    const wait = Math.max(5, Number(rows[0]?.wait_ms ?? intervalMs));
    if (Date.now() + wait > deadline) throw new FetchRefusedError("rate_limited", host, `The next request to ${host} is allowed in ${wait} ms: later than this call may wait.`);
    await sleep(wait);
  }
}

/** One attempt at the slot: true when this caller got it. The row must exist. */
export async function tryHostSlot(ctx: PluginContext, host: string, intervalMs: number): Promise<boolean> {
  const { rowCount } = await ctx.db.execute(
    `UPDATE ${NAMESPACE}.fetch_hosts SET next_allowed_at = now() + ($2::double precision * interval '1 millisecond'), updated_at = now() WHERE host = $1 AND next_allowed_at <= now()`,
    [host, Math.max(0, Math.floor(intervalMs))],
  );
  return rowCount === 1;
}

interface RobotsCacheRow {
  robots_txt: string | null;
  robots_status: number | null;
  crawl_delay_ms: number | null;
  age_ms: number | null;
}

const TRANSIENT = new Set<FetchRefusalCode>(["rate_limited", "rate_unreadable", "policy_unreadable", "robots_unreadable"]);
const isErrorStatus = (status: number) => !(status >= 200 && status < 500) || status === 429;

class PoliteFetcher {
  constructor(
    private readonly ctx: PluginContext,
    private readonly input: FetchPageInput,
    private readonly mode: Exclude<NativeDiscoveryMode, "off">,
    private readonly deps: FetchDeps,
  ) {}

  private transport: Transport = async (url, accept, authorization) => {
    if (this.mode === "fixtures") {
      const fixture = (this.deps.fixtures ?? NATIVE_FIXTURES).get(url);
      if (!fixture) throw new FetchRefusedError("no_fixture", url, "nativeDiscovery is fixtures and there is no recorded fixture for this URL. Nothing was fetched.");
      return { status: fixture.status, headers: new Headers(fixture.headers ?? {}), text: async () => fixture.body };
    }
    try {
      return await this.ctx.http.fetch(url, { method: "GET", headers: { "user-agent": USER_AGENT, accept, ...(authorization ? { authorization } : {}) } });
    } catch (error) {
      throw new FetchRefusedError("host_refused", url, `The host refused or failed the request: ${message(error)}`);
    }
  };

  /** The slot for a host (live only; fixtures owe no site any politeness). */
  private async slot(host: string, intervalMs: number): Promise<void> {
    if (this.mode === "live") await acquireHostSlot(this.ctx, host, intervalMs, this.deps);
  }

  /** robots.txt status and text for an origin: from the cache when fresh, else fetched (its own redirects checked) and cached. */
  private async robotsFile(origin: URL, intervalMs: number): Promise<{ status: number; text: string | null; crawlDelayMs: number | null }> {
    const host = origin.hostname;
    const fail = (error: unknown): never => {
      if (error instanceof FetchRefusedError) throw error;
      throw new FetchRefusedError("robots_unreadable", origin.href, `The robots.txt cache could not be read or written, so nothing is fetched: ${message(error)}`);
    };
    if (this.mode === "live") {
      const rows = await this.ctx.db
        .query<RobotsCacheRow>(
          `SELECT robots_txt, robots_status, crawl_delay_ms, (EXTRACT(EPOCH FROM (now() - robots_fetched_at)) * 1000)::bigint AS age_ms FROM ${NAMESPACE}.fetch_hosts WHERE host = $1`,
          [host],
        )
        .catch(fail);
      const cached = rows[0];
      if (cached && cached.robots_status !== null && cached.age_ms !== null) {
        const ttl = isErrorStatus(cached.robots_status) ? ROBOTS_ERROR_TTL_MS : ROBOTS_TTL_MS;
        if (Number(cached.age_ms) < ttl) return { status: cached.robots_status, text: cached.robots_txt, crawlDelayMs: cached.crawl_delay_ms };
      }
    }
    let status = 0;
    let text: string | null = null;
    let target = new URL("/robots.txt", origin);
    try {
      for (let hop = 0; ; hop += 1) {
        await this.checkPoliciesFor(target);
        await this.slot(target.hostname, intervalMs);
        const res = await this.transport(target.href, "text/plain");
        const location = res.headers.get("location");
        if (REDIRECTS.has(res.status) && location) {
          if (hop >= MAX_REDIRECTS) throw new FetchRefusedError("too_many_redirects", target.href, "robots.txt redirected too often.");
          target = checkTarget(location, target.href);
          continue;
        }
        status = res.status;
        text = (await res.text()).slice(0, ROBOTS_MAX_BYTES);
        break;
      }
    } catch (error) {
      // Our own limits (rate, a database read) say nothing about the site: refuse this call and cache nothing.
      if (error instanceof FetchRefusedError && TRANSIENT.has(error.code)) throw error;
      // A robots.txt we cannot get is unreachable, so the site is disallowed (status 0), unless no fixture was recorded.
      if (error instanceof FetchRefusedError && error.code === "no_fixture") status = 404;
      else status = 0;
      text = null;
    }
    const crawlDelayMs = status >= 200 && status < 300 ? robotsDecision(status, text, "/").crawlDelayMs : null;
    if (this.mode === "live") {
      await this.ctx.db
        .execute(
          `INSERT INTO ${NAMESPACE}.fetch_hosts (host, robots_txt, robots_status, robots_fetched_at, crawl_delay_ms) VALUES ($1, $2, $3, now(), $4)
           ON CONFLICT (host) DO UPDATE SET robots_txt = EXCLUDED.robots_txt, robots_status = EXCLUDED.robots_status, robots_fetched_at = EXCLUDED.robots_fetched_at, crawl_delay_ms = EXCLUDED.crawl_delay_ms, updated_at = now()`,
          [host, text, status, crawlDelayMs],
        )
        .catch(fail);
    }
    return { status, text, crawlDelayMs };
  }

  private checkPoliciesFor(url: URL): Promise<number> {
    return checkPolicies(this.ctx, this.input.companyId, this.input.sourceKey, url, this.deps.now);
  }

  async fetch(): Promise<FetchedPage> {
    const accept = this.input.accept ?? "text/html, application/json;q=0.9, */*;q=0.5";
    const hops: string[] = [];
    let url = checkTarget(this.input.url);
    const authHost = url.hostname;
    for (let hop = 0; ; hop += 1) {
      const policyInterval = await this.checkPoliciesFor(url);
      const robots = await this.robotsFile(new URL(url.origin), policyInterval);
      const decision = robotsDecision(robots.status, robots.text, `${url.pathname}${url.search}`);
      if (!decision.allowed) throw new FetchRefusedError("robots", url.href, decision.reason);
      await this.slot(url.hostname, Math.max(policyInterval, robots.crawlDelayMs ?? 0));
      hops.push(url.href);
      // The key goes only over https, and only to the first URL's host: an https-to-http hop on the same host goes without it.
      const res = await this.transport(url.href, accept, url.protocol === "https:" && url.hostname === authHost ? this.input.authorization : undefined);
      const location = res.headers.get("location");
      if (REDIRECTS.has(res.status) && location) {
        if (hop >= MAX_REDIRECTS) throw new FetchRefusedError("too_many_redirects", url.href, `More than ${MAX_REDIRECTS} redirects: refused.`);
        url = checkTarget(location, url.href);
        continue;
      }
      const length = Number(res.headers.get("content-length") ?? "");
      if (Number.isFinite(length) && length > MAX_PAGE_BYTES) throw new FetchRefusedError("too_large", url.href, `The page says it is ${length} bytes (limit ${MAX_PAGE_BYTES}): dropped.`);
      const body = await res.text();
      const bytes = Buffer.byteLength(body, "utf8");
      if (bytes > MAX_PAGE_BYTES) throw new FetchRefusedError("too_large", url.href, `The page is ${bytes} bytes (limit ${MAX_PAGE_BYTES}): dropped after it was read.`);
      return { url: url.href, status: res.status, contentType: res.headers.get("content-type"), body, hops, mode: this.mode };
    }
  }
}

/** Fetches one page for a native source, or throws `FetchRefusedError`. See the file header for every check. */
export async function fetchPage(ctx: PluginContext, input: FetchPageInput, deps: FetchDeps = {}): Promise<FetchedPage> {
  let mode: NativeDiscoveryMode;
  try {
    mode = await readNativeDiscovery(ctx, input.companyId);
  } catch (error) {
    throw new FetchRefusedError("gate_unreadable", input.url.slice(0, 300), error instanceof NativeDiscoveryError ? error.message : message(error));
  }
  if (mode === "off") {
    if (input.runId) {
      await refuseNativeRuns(ctx, input.companyId, GATE_OFF_REASON, input.runId).catch((error) => {
        ctx.logger.warn("Prospecting fetcher: the run could not be marked refused", { runId: input.runId, error: message(error) });
      });
    }
    throw new FetchRefusedError("gate_off", input.url.slice(0, 300), GATE_OFF_REASON);
  }
  return new PoliteFetcher(ctx, input, mode, deps).fetch();
}

/** API hosts a paid service client may call (W2-13). Not a lead source: no robots or source policy, https only. */
export const SERVICE_API_HOSTS: ReadonlySet<string> = new Set(["api.millionverifier.com"]);

/** What a service client gets back: the status and the body text. */
export interface ServiceResponse {
  status: number;
  text(): Promise<string>;
}

/**
 * One GET to an allow-listed service API host (W2-13, the email verifier). The URL may carry a key in its query string,
 * so it is never logged and never put in an error: a refusal names only the host. The caller checked the gate and the
 * spend first.
 */
export async function serviceGet(ctx: PluginContext, url: string): Promise<ServiceResponse> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    throw new FetchRefusedError("bad_url", "(service url)", "The service URL could not be read. Nothing was fetched.");
  }
  if (target.protocol !== "https:" || target.port !== "" || target.username || target.password || !SERVICE_API_HOSTS.has(target.hostname)) {
    throw new FetchRefusedError("bad_url", target.hostname, "Only https to an allow-listed service API host is called. Nothing was fetched.");
  }
  try {
    return await ctx.http.fetch(target.href, { method: "GET", headers: { "user-agent": USER_AGENT, accept: "application/json" } });
  } catch {
    // The host's error text may quote the URL, and with it the key: say only which host failed.
    throw new FetchRefusedError("host_refused", target.hostname, `The service host ${target.hostname} refused or failed the request.`);
  }
}
