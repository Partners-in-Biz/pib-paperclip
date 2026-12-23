/**
 * W2-07 (PAR-21558, plan PAR-21470 17.11 V6 and V8, 17.12 item 8): the polite fetcher and the nativeDiscovery gate on a
 * real Postgres through the host's SQL rules. The network is a fake `ctx.http.fetch` that records every URL it is asked
 * for, so "no call" is proven by an empty list. The real-route proof of the person-only gate write (session user allowed,
 * agent key and run JWT refused) is `server/src/__tests__/prospecting-native-discovery-real-route.test.ts`.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { NAMESPACE } from "../src/namespace.js";
import { acquireHostSlot, fetchPage, FetchRefusedError, MAX_PAGE_BYTES, tryHostSlot, type FetchPageInput } from "../src/fetcher.js";
import { readNativeDiscovery, setNativeDiscovery } from "../src/native-discovery.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const LIVE = "co-live";
const FIX = "co-fixtures";
const OFF = "co-off";
let pg: PgHarness;

beforeAll(async () => {
  if (available) pg = await startPg();
}, 180_000);
afterAll(async () => {
  if (available) await pg?.stop();
});
beforeEach(async () => {
  if (!available) return;
  await pg.reset();
  // A test source, allowed with fresh terms; the fetcher's 1 s floor is its interval.
  await pg.client.query(`INSERT INTO ${NAMESPACE}.source_policies (id, source_key, status, terms_checked_on, min_interval_ms) VALUES ('t', 'native:t', 'allowed', current_date, 0)`);
  // native:site (seed: limited, 5 s, terms unchecked) with this company's own terms check.
  for (const co of [LIVE, FIX]) await pg.client.query(`INSERT INTO ${NAMESPACE}.source_policies (id, company_id, source_key, status, terms_checked_on) VALUES ($1, $2, 'native:site', 'limited', current_date)`, [`${co}:site`, co]);
  await setNativeDiscovery(pg.ctx, LIVE, "user:test", { mode: "live" });
  await setNativeDiscovery(pg.ctx, FIX, "user:test", { mode: "fixtures" });
});
afterEach(() => {
  vi.unstubAllEnvs();
});

type Page = { status?: number; headers?: Record<string, string>; body?: string };
/** A fake network: unknown URLs answer 404. `calls` is every URL asked for. */
function network(pages: Record<string, Page>) {
  const calls: string[] = [];
  const fetch = vi.fn(async (url: string, _init?: RequestInit) => {
    calls.push(url);
    const page = pages[url];
    if (!page) return new Response("not found", { status: 404 });
    return new Response(page.body ?? "", { status: page.status ?? 200, headers: page.headers });
  });
  return { fetch, calls };
}
const withHttp = (ctx: PluginContext, fetch: unknown): PluginContext => ({ ...ctx, http: { fetch } }) as unknown as PluginContext;
/** robots.txt already cached for these hosts (fresh), so a test takes no robots slot. */
const cachedRobots = async (hosts: string[], status = 404, text: string | null = null) => {
  for (const host of hosts) await pg.client.query(`INSERT INTO ${NAMESPACE}.fetch_hosts (host, robots_txt, robots_status, robots_fetched_at) VALUES ($1, $2, $3, now())`, [host, text, status]);
};
const live = (url: string, extra: Partial<FetchPageInput> = {}): FetchPageInput => ({ companyId: LIVE, sourceKey: "native:t", url, ...extra });
const refusal = async (promise: Promise<unknown>): Promise<FetchRefusedError> => {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(FetchRefusedError);
    return error as FetchRefusedError;
  }
  throw new Error("expected a refusal");
};
const icpAndRun = async (co: string, runId: string, adapter: string, status = "queued") => {
  await pg.client.query(`INSERT INTO ${NAMESPACE}.icps (id, company_id, name, created_by) VALUES ($1, $2, 'I', 'test') ON CONFLICT DO NOTHING`, [`icp-${co}`, co]);
  await pg.client.query(`INSERT INTO ${NAMESPACE}.source_runs (id, company_id, icp_id, adapter, status) VALUES ($1, $2, $3, $4, $5)`, [runId, co, `icp-${co}`, adapter, status]);
};
const runStatus = async (id: string) => ((await pg.client.query(`SELECT status, error FROM ${NAMESPACE}.source_runs WHERE id = $1`, [id])).rows[0] as { status: string; error: string | null });

/** Logs each slot grant's time as the database stored it. A worker's own clock reads it late by however long the reply took. */
const logSlotGrants = async () => {
  await pg.client.query("CREATE TABLE public.slot_grants (at timestamptz NOT NULL)");
  await pg.client.query("CREATE FUNCTION public.log_slot_grant() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO public.slot_grants VALUES (NEW.updated_at); RETURN NEW; END $$");
  await pg.client.query(`CREATE TRIGGER log_slot_grant AFTER UPDATE OF next_allowed_at ON ${NAMESPACE}.fetch_hosts FOR EACH ROW EXECUTE FUNCTION public.log_slot_grant()`);
  return {
    /** Milliseconds between consecutive grants. */
    gaps: async () => {
      const { rows } = await pg.client.query("SELECT EXTRACT(EPOCH FROM (at - lag(at) OVER (ORDER BY at))) * 1000 AS ms FROM public.slot_grants ORDER BY at");
      return (rows as Array<{ ms: string | null }>).slice(1).map((r) => Number(r.ms));
    },
    drop: async () => {
      await pg.client.query("DROP FUNCTION public.log_slot_grant() CASCADE");
      await pg.client.query("DROP TABLE public.slot_grants");
    },
  };
};

describe.skipIf(!available)("per-host rate: the conditional next_allowed_at UPDATE", () => {
  it("two workers racing get exactly one slot; a restart (a new connection, nothing in memory) cannot take it early", async () => {
    const a = await pg.openWorker();
    const b = await pg.openWorker();
    try {
      await pg.client.query(`INSERT INTO ${NAMESPACE}.fetch_hosts (host) VALUES ('race.test')`);
      const tries = await Promise.all(Array.from({ length: 20 }, (_, i) => tryHostSlot((i % 2 ? a : b).ctx, "race.test", 60_000)));
      expect(tries.filter(Boolean)).toHaveLength(1);
      await a.close();
      const restarted = await pg.openWorker();
      try {
        expect(await tryHostSlot(restarted.ctx, "race.test", 60_000)).toBe(false);
        await expect(acquireHostSlot(restarted.ctx, "race.test", 60_000, { maxWaitMs: 200 })).rejects.toMatchObject({ code: "rate_limited" });
        // Once the database clock passes next_allowed_at, exactly one again.
        await pg.client.query(`UPDATE ${NAMESPACE}.fetch_hosts SET next_allowed_at = now() - interval '1 second' WHERE host = 'race.test'`);
        const again = await Promise.all([tryHostSlot(restarted.ctx, "race.test", 60_000), tryHostSlot(b.ctx, "race.test", 60_000), tryHostSlot(restarted.ctx, "race.test", 60_000)]);
        expect(again.filter(Boolean)).toHaveLength(1);
      } finally {
        await restarted.close();
      }
    } finally {
      await b.close();
    }
  });

  it("two waiting workers are spaced by the interval: no two grants closer than it", async () => {
    const a = await pg.openWorker();
    const b = await pg.openWorker();
    const grants = await logSlotGrants();
    try {
      const take = async (ctx: PluginContext) => {
        for (let i = 0; i < 3; i += 1) await acquireHostSlot(ctx, "spaced.test", 250, { maxWaitMs: 5000 });
      };
      await Promise.all([take(a.ctx), take(b.ctx)]);
      const gaps = await grants.gaps();
      expect(gaps).toHaveLength(5);
      expect(Math.min(...gaps)).toBeGreaterThanOrEqual(250);
    } finally {
      await grants.drop();
      await a.close();
      await b.close();
    }
  });

  it("two workers fetching the same host through fetchPage: the second page waits for the 1 s floor", async () => {
    await cachedRobots(["same.test"]);
    const net = network({});
    const grants = await logSlotGrants();
    const a = await pg.openWorker();
    const b = await pg.openWorker();
    try {
      await Promise.all([fetchPage(withHttp(a.ctx, net.fetch), live("https://same.test/a")), fetchPage(withHttp(b.ctx, net.fetch), live("https://same.test/b"))]);
      expect([...net.calls].sort()).toEqual(["https://same.test/a", "https://same.test/b"]);
      const gaps = await grants.gaps();
      expect(gaps).toHaveLength(1);
      expect(gaps[0]).toBeGreaterThanOrEqual(1000);
    } finally {
      await grants.drop();
      await a.close();
      await b.close();
    }
  });
});

describe.skipIf(!available)("the nativeDiscovery gate", () => {
  it("no row is off; off makes no call and marks the queued run refused", async () => {
    expect(await readNativeDiscovery(pg.ctx, OFF)).toBe("off");
    await icpAndRun(OFF, "run-off", "native:t");
    const net = network({});
    const error = await refusal(fetchPage(withHttp(pg.ctx, net.fetch), { companyId: OFF, sourceKey: "native:t", url: "https://site.test/", runId: "run-off" }));
    expect(error.code).toBe("gate_off");
    expect(net.calls).toEqual([]);
    expect(await runStatus("run-off")).toMatchObject({ status: "refused", error: expect.stringMatching(/off/) });
  });

  it("switching to off refuses every queued native run of that company, and nothing else", async () => {
    await icpAndRun(LIVE, "q-native", "native:companies-house");
    await icpAndRun(LIVE, "q-csv", "csv");
    await icpAndRun(LIVE, "done-native", "native:site", "done");
    await icpAndRun(FIX, "other-co", "native:site");
    expect(await setNativeDiscovery(pg.ctx, LIVE, "user:u", { mode: "off" })).toEqual({ mode: "off", refusedRuns: 1 });
    expect((await runStatus("q-native")).status).toBe("refused");
    expect((await runStatus("q-csv")).status).toBe("queued");
    expect((await runStatus("done-native")).status).toBe("done");
    expect((await runStatus("other-co")).status).toBe("queued");
    await expect(setNativeDiscovery(pg.ctx, LIVE, "user:u", { mode: "on" })).rejects.toThrow(/off, fixtures or live/);
    expect((await pg.client.query(`SELECT value, set_by FROM ${NAMESPACE}.company_settings WHERE company_id = $1`, [LIVE])).rows).toEqual([{ value: "off", set_by: "user:u" }]);
  });

  it("under VERCEL_ENV=production fixtures answers from the recorded fixtures with no call, while a live company (positive control) fetches", async () => {
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("NODE_ENV", "production");
    const net = network({ "https://acme-accounting.fixture.test/robots.txt": { status: 404 }, "https://acme-accounting.fixture.test/team": { body: "live team page" } });
    const ctx = withHttp(pg.ctx, net.fetch);
    const fixture = await fetchPage(ctx, { companyId: FIX, sourceKey: "native:site", url: "https://acme-accounting.fixture.test/about" });
    expect(fixture).toMatchObject({ mode: "fixtures", status: 200, url: "https://acme-accounting.fixture.test/team", hops: ["https://acme-accounting.fixture.test/about", "https://acme-accounting.fixture.test/team"] });
    expect(fixture.body).toMatch(/Jane Example/);
    // Fixture robots.txt disallows /private: refused even in fixtures.
    expect((await refusal(fetchPage(ctx, { companyId: FIX, sourceKey: "native:site", url: "https://acme-accounting.fixture.test/private/payroll" }))).code).toBe("robots");
    expect((await refusal(fetchPage(ctx, { companyId: FIX, sourceKey: "native:site", url: "https://unrecorded.fixture.test/" }))).code).toBe("no_fixture");
    // Fixtures write no robots cache and take no slot.
    expect((await pg.client.query(`SELECT 1 FROM ${NAMESPACE}.fetch_hosts`)).rowCount).toBe(0);
    expect(net.calls).toEqual([]);

    const fetched = await fetchPage(ctx, { companyId: LIVE, sourceKey: "native:site", url: "https://acme-accounting.fixture.test/team" });
    expect(fetched).toMatchObject({ mode: "live", status: 200, body: "live team page" });
    expect(net.calls).toEqual(["https://acme-accounting.fixture.test/robots.txt", "https://acme-accounting.fixture.test/team"]);
    expect(net.fetch.mock.calls[1]?.[1]).toMatchObject({ method: "GET", headers: { "user-agent": expect.stringMatching(/^PartnersInBizBot\//) } });
  }, 20_000);

  it("the source policy still applies: a company without a terms check is refused before any call", async () => {
    await setNativeDiscovery(pg.ctx, OFF, "user:u", { mode: "live" });
    const net = network({});
    expect((await refusal(fetchPage(withHttp(pg.ctx, net.fetch), { companyId: OFF, sourceKey: "native:site", url: "https://site.test/" }))).code).toBe("terms_unchecked");
    expect(net.calls).toEqual([]);
  });
});

describe.skipIf(!available)("robots.txt in live", () => {
  it("Disallow refuses with no page call; the file is cached and Crawl-delay sets the host interval", async () => {
    const net = network({ "https://polite.test/robots.txt": { body: "User-agent: *\nDisallow: /private\nCrawl-delay: 3\n" } });
    const ctx = withHttp(pg.ctx, net.fetch);
    expect((await refusal(fetchPage(ctx, live("https://polite.test/private/x")))).code).toBe("robots");
    expect(net.calls).toEqual(["https://polite.test/robots.txt"]);
    const row = (await pg.client.query(`SELECT robots_status, crawl_delay_ms FROM ${NAMESPACE}.fetch_hosts WHERE host = 'polite.test'`)).rows[0];
    expect(row).toEqual({ robots_status: 200, crawl_delay_ms: 3000 });
    // From the cache: no second robots fetch. Then an allowed page takes a slot of the 3 s Crawl-delay.
    expect((await refusal(fetchPage(ctx, live("https://polite.test/private/y")))).code).toBe("robots");
    await pg.client.query(`UPDATE ${NAMESPACE}.fetch_hosts SET next_allowed_at = now() WHERE host = 'polite.test'`);
    await fetchPage(ctx, live("https://polite.test/ok"));
    const wait = (await pg.client.query(`SELECT EXTRACT(EPOCH FROM (next_allowed_at - now())) * 1000 AS ms FROM ${NAMESPACE}.fetch_hosts WHERE host = 'polite.test'`)).rows[0] as { ms: string };
    expect(Number(wait.ms)).toBeGreaterThan(2500);
    expect(net.calls).toEqual(["https://polite.test/robots.txt", "https://polite.test/ok"]);
  });

  it("a 4xx robots file allows; a 5xx disallows (no page call)", async () => {
    const net = network({ "https://gone.test/robots.txt": { status: 410 }, "https://gone.test/": { body: "home" }, "https://down.test/robots.txt": { status: 503 } });
    const ctx = withHttp(pg.ctx, net.fetch);
    expect(await fetchPage(ctx, live("https://gone.test/"), { maxWaitMs: 3000 })).toMatchObject({ body: "home" });
    expect((await refusal(fetchPage(ctx, live("https://down.test/")))).code).toBe("robots");
    expect(net.calls).toEqual(["https://gone.test/robots.txt", "https://gone.test/", "https://down.test/robots.txt"]);
  }, 10_000);
});

describe.skipIf(!available)("redirects: at most 3, every hop checked", () => {
  const hosts = ["h1.test", "h2.test", "h3.test", "h4.test", "h5.test"];
  const chain = (n: number): Record<string, Page> => Object.fromEntries(hosts.slice(0, n).map((h, i) => [`https://${h}/`, i === n - 1 ? { body: `end ${h}` } : { status: 302, headers: { location: `https://${hosts[i + 1]}/` } }]));

  it("3 redirects are followed; a 4th is refused", async () => {
    await cachedRobots(hosts);
    const ok = network(chain(4));
    expect(await fetchPage(withHttp(pg.ctx, ok.fetch), live("https://h1.test/"))).toMatchObject({ body: "end h4.test", hops: hosts.slice(0, 4).map((h) => `https://${h}/`) });
    const tooMany = network(chain(5));
    expect((await refusal(fetchPage(withHttp(pg.ctx, tooMany.fetch), live("https://h1.test/"), { maxWaitMs: 3000 }))).code).toBe("too_many_redirects");
    expect(tooMany.calls).not.toContain("https://h5.test/");
  }, 15_000);

  it("an Authorization header (W2-08) goes to the first URL's host only: never to robots.txt, never across a redirect", async () => {
    await cachedRobots(["h1.test", "h2.test"]);
    const seen: Array<[string, string | null]> = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      seen.push([url, (init?.headers as Record<string, string>).authorization ?? null]);
      return url === "https://h1.test/" ? new Response("", { status: 302, headers: { location: "https://h2.test/" } }) : new Response("end");
    });
    await fetchPage(withHttp(pg.ctx, fetch), live("https://h1.test/", { authorization: "Basic a2V5Og==" }));
    expect(seen).toEqual([["https://h1.test/", "Basic a2V5Og=="], ["https://h2.test/", null]]);
  }, 15_000);

  it("an Authorization header is not sent after an https-to-http redirect on the same host, nor on a first http URL", async () => {
    await cachedRobots(["h1.test"]);
    const seen: Array<[string, string | null]> = [];
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      seen.push([url, (init?.headers as Record<string, string>).authorization ?? null]);
      return url === "https://h1.test/" ? new Response("", { status: 302, headers: { location: "http://h1.test/plain" } }) : new Response("end");
    });
    await fetchPage(withHttp(pg.ctx, fetch), live("https://h1.test/", { authorization: "Basic a2V5Og==" }), { maxWaitMs: 5000 });
    await pg.client.query(`UPDATE ${NAMESPACE}.fetch_hosts SET next_allowed_at = now() WHERE host = 'h1.test'`);
    await fetchPage(withHttp(pg.ctx, fetch), live("http://h1.test/again", { authorization: "Basic a2V5Og==" }), { maxWaitMs: 5000 });
    expect(seen).toEqual([["https://h1.test/", "Basic a2V5Og=="], ["http://h1.test/plain", null], ["http://h1.test/again", null]]);
  }, 15_000);

  it("a redirect to port 8080, to another scheme or to a refused source is refused before it is fetched", async () => {
    await cachedRobots(["start.test", "start2.test", "start3.test"]);
    const net = network({
      "https://start.test/": { status: 301, headers: { location: "http://evil.test:8080/admin" } },
      "https://start2.test/": { status: 302, headers: { location: "https://www.linkedin.com/in/someone" } },
      "https://start3.test/": { status: 302, headers: { location: "ftp://files.test/" } },
    });
    const ctx = withHttp(pg.ctx, net.fetch);
    expect((await refusal(fetchPage(ctx, live("https://start.test/")))).code).toBe("port");
    expect((await refusal(fetchPage(ctx, live("https://start2.test/")))).code).toBe("refused");
    expect((await refusal(fetchPage(ctx, live("https://start3.test/")))).code).toBe("scheme");
    expect((await refusal(fetchPage(ctx, live("https://site.test:8080/")))).code).toBe("port");
    expect(net.calls).toEqual(["https://start.test/", "https://start2.test/", "https://start3.test/"]);
  });

  it("robots.txt of the redirect target is checked too", async () => {
    await cachedRobots(["from.test"]);
    await cachedRobots(["to.test"], 200, "User-agent: *\nDisallow: /\n");
    const net = network({ "https://from.test/": { status: 307, headers: { location: "https://to.test/page" } } });
    expect((await refusal(fetchPage(withHttp(pg.ctx, net.fetch), live("https://from.test/")))).code).toBe("robots");
    expect(net.calls).toEqual(["https://from.test/"]);
  });
});

describe.skipIf(!available)("page size: 2 MB", () => {
  it("a Content-Length over 2 MB is dropped (pre-check); a body over 2 MB is dropped after it is read (post-check)", async () => {
    await cachedRobots(["big.test", "big2.test", "fits.test"]);
    const over = "x".repeat(MAX_PAGE_BYTES + 1);
    const net = network({
      "https://big.test/": { headers: { "content-length": String(3 * 1024 * 1024) }, body: "small actual body" },
      "https://big2.test/": { body: over },
      "https://fits.test/": { body: "x".repeat(MAX_PAGE_BYTES) },
    });
    const ctx = withHttp(pg.ctx, net.fetch);
    expect(await refusal(fetchPage(ctx, live("https://big.test/")))).toMatchObject({ code: "too_large", message: expect.stringMatching(/says it is/) });
    expect(await refusal(fetchPage(ctx, live("https://big2.test/")))).toMatchObject({ code: "too_large", message: expect.stringMatching(/after it was read/) });
    expect((await fetchPage(ctx, live("https://fits.test/"))).body).toHaveLength(MAX_PAGE_BYTES);
  });

  it("a host refusal (blocked address, timeout) is a refusal, not a crash", async () => {
    await cachedRobots(["blocked.test"]);
    const fetch = vi.fn(async () => {
      throw new Error("Request blocked: resolved address is in private/reserved ranges");
    });
    expect(await refusal(fetchPage(withHttp(pg.ctx, fetch), live("https://blocked.test/")))).toMatchObject({ code: "host_refused" });
  });
});

describe.skipIf(!available)("fail closed: each read or write the fetcher depends on throws, and nothing is fetched", () => {
  /** pg.ctx whose query or execute throws for SQL matching `pattern`. */
  const failing = (pattern: RegExp, on: "query" | "execute"): PluginContext => {
    const db = pg.ctx.db;
    const wrap = (fn: (sql: string, params?: unknown[]) => Promise<unknown>) => async (sql: string, params?: unknown[]) => {
      if (pattern.test(sql)) throw new Error("db down");
      return fn(sql, params);
    };
    return { ...pg.ctx, db: { ...db, [on]: wrap(db[on] as never) } } as unknown as PluginContext;
  };
  const cases: Array<[string, RegExp, "query" | "execute", string]> = [
    ["the nativeDiscovery read", /company_settings/, "query", "gate_unreadable"],
    ["the source policy read", /source_policies/, "query", "policy_unreadable"],
    ["the robots cache read", /robots_fetched_at\)\) \* 1000/, "query", "robots_unreadable"],
    ["the robots cache write", /robots_txt, robots_status, robots_fetched_at/, "execute", "robots_unreadable"],
    ["the host row insert", /INSERT INTO \S+\.fetch_hosts \(host\) VALUES/, "execute", "rate_unreadable"],
    ["the slot UPDATE", /SET next_allowed_at/, "execute", "rate_unreadable"],
  ];
  it.each(cases)("%s", async (_label, pattern, on, code) => {
    const net = network({ "https://fail.test/robots.txt": { status: 404 }, "https://fail.test/": { body: "home" } });
    const error = await refusal(fetchPage(withHttp(failing(pattern, on), net.fetch), live("https://fail.test/")));
    expect(error.code).toBe(code);
    expect(net.calls).not.toContain("https://fail.test/");
  });

  it("the slot wait read throws: refused", async () => {
    await cachedRobots(["wait.test"]);
    await pg.client.query(`UPDATE ${NAMESPACE}.fetch_hosts SET next_allowed_at = now() + interval '1 minute' WHERE host = 'wait.test'`);
    const net = network({});
    const error = await refusal(fetchPage(withHttp(failing(/AS wait_ms/, "query"), net.fetch), live("https://wait.test/")));
    expect(error.code).toBe("rate_unreadable");
    expect(net.calls).toEqual([]);
  });
});
