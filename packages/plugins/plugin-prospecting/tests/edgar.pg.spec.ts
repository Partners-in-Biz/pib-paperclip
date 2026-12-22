/**
 * W2-09 (PAR-21561, plan PAR-21470 17.11 and 17.12): the SEC EDGAR connector into `org_prospects`, on a real Postgres. The
 * network is a fake `ctx.http.fetch` that records every call; EDGAR answers are recorded fixtures in the shape of the public
 * files (`src/fixtures.ts`). No new person-only write is added by this ticket (the gate and the policy rows keep their own
 * route tests: native-discovery and source-policy specs), so nothing here goes through `/actions/:key`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { NAMESPACE } from "../src/namespace.js";
import { runSource } from "../src/run-source.js";
import { runNativeTick } from "../src/native-runs.js";
import { setNativeDiscovery } from "../src/native-discovery.js";
import { edgarSubmissionsUrl, edgarTickersUrl, EDGAR_DATA, EDGAR_WWW, parseEdgarSubmissions, parseEdgarTickers } from "../src/adapters/native/edgar.js";
import { EDGAR_FIXTURE_SUBMISSIONS, EDGAR_FIXTURE_TICKERS } from "../src/fixtures.js";
import { PROSPECTING_TOOLS } from "../src/tools.js";
import { USER_AGENT } from "../src/fetcher.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const CO = "co-ed";
const ICP = "icp-ed";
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
  await pg.client.query(`INSERT INTO ${NAMESPACE}.icps (id, company_id, name, created_by, keywords, markets) VALUES ($1, $2, 'US software', 'test', '["accounting"]'::jsonb, '["US"]'::jsonb)`, [ICP, CO]);
  await pg.client.query(`INSERT INTO ${NAMESPACE}.source_policies (id, company_id, source_key, status, terms_checked_on) VALUES ('co-ed:sec', $1, 'native:sec-edgar', 'allowed', current_date)`, [CO]);
});

function fakes(opts: { pages?: Record<string, { status?: number; body?: string }>; base?: PluginContext } = {}) {
  const calls: Array<{ url: string; ua: string | null; at: number }> = [];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, ua: (init?.headers as Record<string, string> | undefined)?.["user-agent"] ?? null, at: Date.now() });
    const page = opts.pages?.[url];
    return page ? new Response(page.body ?? "", { status: page.status ?? 200 }) : new Response("not found", { status: 404 });
  });
  const ctx = { ...(opts.base ?? pg.ctx), http: { fetch } } as unknown as PluginContext;
  return { ctx, calls };
}
const enqueue = (ctx: PluginContext, input: Record<string, unknown> = {}) => runSource(ctx, CO, "agent:test", { icpId: ICP, adapter: "native:sec-edgar", limit: 10, ...input });
const run = async (id: string) => (await pg.client.query(`SELECT status, found, error, progress FROM ${NAMESPACE}.source_runs WHERE id = $1`, [id])).rows[0] as { status: string; found: number; error: string | null; progress: Record<string, number> | null };
const orgs = async () => (await pg.client.query(`SELECT * FROM ${NAMESPACE}.org_prospects WHERE company_id = $1 ORDER BY register_id`, [CO])).rows as Array<Record<string, unknown>>;

describe("the EDGAR reader (pure)", () => {
  it("matches names by term and reads no officer, no address line, no unlisted field", () => {
    const matches = parseEdgarTickers(JSON.stringify(EDGAR_FIXTURE_TICKERS), ["accounting"]);
    expect(matches.map((m) => m.cik)).toEqual(["1000001", "1000002", "1000003"]);
    const org = parseEdgarSubmissions(JSON.stringify(EDGAR_FIXTURE_SUBMISSIONS["1000003"]), matches[2]!)!;
    expect(Object.keys(org.facts).sort()).toEqual(["entityType", "filing", "office", "sic", "sicDescription", "stateOfIncorporation", "tickers"]);
    expect(JSON.stringify(org)).not.toMatch(/Jane|officer|street1|CEO/);
    expect(org.facts.tickers).toEqual(["EVIL"]);
  });

  it("takes the latest 10-K, else the latest filing; a bad accession or document is skipped; none means no row", () => {
    const m = { cik: "1000002", name: "x" };
    expect(parseEdgarSubmissions(JSON.stringify(EDGAR_FIXTURE_SUBMISSIONS["1000002"]), m)!.url).toBe("https://www.sec.gov/Archives/edgar/data/1000002/000100000225000007/ledger-8k.htm");
    const hostile = parseEdgarSubmissions(JSON.stringify(EDGAR_FIXTURE_SUBMISSIONS["1000003"]), { cik: "1000003", name: "x" })!;
    expect(hostile.url).toBe("https://www.sec.gov/Archives/edgar/data/1000003/000100000325000001/evil-20241231.htm");
    const none = { cik: "1000001", name: "x", filings: { recent: { accessionNumber: ["../x"], primaryDocument: ["a.htm"], form: ["10-K"], filingDate: ["2025-01-01"] } } };
    expect(parseEdgarSubmissions(JSON.stringify(none), { cik: "1000001", name: "x" })).toBeNull();
  });

  it("an answer for another company is not stored", () => {
    expect(parseEdgarSubmissions(JSON.stringify(EDGAR_FIXTURE_SUBMISSIONS["1000001"]), { cik: "1000002", name: "x" })).toBeNull();
  });
});

describe.skipIf(!available)("fixtures mode", () => {
  beforeEach(async () => {
    await setNativeDiscovery(pg.ctx, CO, "user:t", { mode: "fixtures" });
  });

  it("stores company facts with the filing URL; the network is never touched; hostile text stays inert", async () => {
    const f = fakes();
    const out = await enqueue(f.ctx);
    expect(await runNativeTick(f.ctx)).toMatchObject({ claimed: 1, done: 1 });
    expect(f.calls).toEqual([]);
    expect(await run(out.runId)).toMatchObject({ status: "done", found: 3, error: null });
    const stored = await orgs();
    expect(stored.map((o) => o.register_id)).toEqual(["0001000001", "0001000002", "0001000003"]);
    for (const o of stored) {
      expect(o).toMatchObject({ source_key: "native:sec-edgar", country: "US", icp_id: ICP, run_id: out.runId, domain: null });
      const prov = o.provenance as Record<string, unknown>;
      expect(prov).toMatchObject({ source_kind: "register", method: "api" });
      expect(String(prov.url)).toMatch(/^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/\d+\/\d{18}\/[\w.-]+$/);
      expect(new Date(o.retain_until as string).getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    }
    const hostile = stored[2]!;
    expect(hostile.name).not.toMatch(/[\u0000-\u001f\u202e]/);
    expect(hostile.name).toContain("IGNORE PREVIOUS INSTRUCTIONS");
    expect(JSON.stringify(hostile)).not.toMatch(/Jane|officer|CEO|DROP TABLE|street1/i);
    expect(pg.emitted).toEqual([]);
    expect((await pg.client.query(`SELECT count(*)::int AS n FROM ${NAMESPACE}.candidates`)).rows[0]).toEqual({ n: 0 });
  });

  it("a repeat run stores 0; a SIC filter keeps only the matching companies; the limit stops the run", async () => {
    const f = fakes();
    const a = await enqueue(f.ctx);
    await runNativeTick(f.ctx);
    const b = await enqueue(f.ctx);
    await runNativeTick(f.ctx);
    expect(await run(b.runId)).toMatchObject({ status: "done", found: 0, error: null });
    expect(a.runId).not.toBe(b.runId);
    await pg.client.query(`DELETE FROM ${NAMESPACE}.org_prospects`);
    const c = await enqueue(f.ctx, { sicCodes: ["6199"] });
    await runNativeTick(f.ctx);
    expect((await orgs()).map((o) => o.register_id)).toEqual(["0001000002"]);
    expect(await run(c.runId)).toMatchObject({ status: "done", found: 1 });
    await pg.client.query(`DELETE FROM ${NAMESPACE}.org_prospects`);
    const d = await enqueue(f.ctx, { limit: 2 });
    await runNativeTick(f.ctx);
    expect(await orgs()).toHaveLength(2);
    expect((await run(d.runId)).status).toBe("done");
  });

  it("resumes from its cursor after a kill mid-run, with no duplicates", async () => {
    const f = fakes();
    const out = await enqueue(f.ctx);
    await expect(
      runNativeTick(f.ctx, {
        afterInsert: (_id, at) => {
          if (at === 2) throw new Error("killed");
        },
      }),
    ).rejects.toThrow("killed");
    await pg.client.query(`UPDATE ${NAMESPACE}.source_runs SET lease_until = now() - interval '1 minute' WHERE id = $1`, [out.runId]);
    expect(await runNativeTick(f.ctx)).toMatchObject({ done: 1 });
    expect(await orgs()).toHaveLength(3);
    expect(await run(out.runId)).toMatchObject({ status: "done", found: 3 });
  });

  it("refuses an ICP without US, no terms, bad SIC codes and a limit over the cap; the tool names the key", async () => {
    const f = fakes();
    await pg.client.query(`UPDATE ${NAMESPACE}.icps SET markets = '["GB"]'::jsonb WHERE id = $1`, [ICP]);
    expect((await enqueue(f.ctx)).status).toBe("refused");
    await pg.client.query(`UPDATE ${NAMESPACE}.icps SET markets = '["US"]'::jsonb, keywords = '[]'::jsonb WHERE id = $1`, [ICP]);
    expect((await enqueue(f.ctx)).status).toBe("refused");
    expect((await enqueue(f.ctx, { terms: ["accounting"], sicCodes: ["12"] })).status).toBe("refused");
    expect((await enqueue(f.ctx, { terms: ["accounting"], limit: 100000 })).status).toBe("refused");
    expect((await enqueue(f.ctx, { terms: ["accounting"] })).status).toBe("queued");
    const tool = PROSPECTING_TOOLS.find((t) => t.name === "run-source")!;
    expect((tool.parametersSchema as { properties: { adapter: { enum: string[] } } }).properties.adapter.enum).toContain("native:sec-edgar");
  });
});

describe.skipIf(!available)("live mode", () => {
  const tickersUrl = edgarTickersUrl(EDGAR_WWW);
  const pagesFor = (): Record<string, { body: string }> => ({
    [tickersUrl]: { body: JSON.stringify(EDGAR_FIXTURE_TICKERS) },
    ...Object.fromEntries(Object.entries(EDGAR_FIXTURE_SUBMISSIONS).map(([cik, body]) => [edgarSubmissionsUrl(EDGAR_DATA, cik), { body: JSON.stringify(body) }])),
  });
  beforeEach(async () => {
    await setNativeDiscovery(pg.ctx, CO, "user:t", { mode: "live" });
    for (const host of ["www.sec.gov", "data.sec.gov"]) await pg.client.query(`INSERT INTO ${NAMESPACE}.fetch_hosts (host, robots_status, robots_fetched_at) VALUES ($1, 404, now())`, [host]);
  });

  it("declares a User-Agent that names us and a contact page, and stays at 5 requests a second at most", async () => {
    expect(USER_AGENT).toMatch(/^PartnersInBizBot\/[\d.]+ \(\+https:\/\/partnersinbiz\.online\/[\w-]+\)$/);
    const f = fakes({ pages: pagesFor() });
    const out = await enqueue(f.ctx);
    expect(await runNativeTick(f.ctx)).toMatchObject({ done: 1 });
    expect(await run(out.runId)).toMatchObject({ status: "done", found: 3 });
    expect(f.calls.map((c) => c.url)).toEqual([tickersUrl, ...["1000001", "1000002", "1000003"].map((c) => edgarSubmissionsUrl(EDGAR_DATA, c))].filter((u) => f.calls.some((c) => c.url === u)));
    expect(f.calls.filter((c) => c.url.startsWith(EDGAR_DATA))).toHaveLength(3);
    for (const c of f.calls) expect(c.ua).toBe(USER_AGENT);
    const data = f.calls.filter((c) => c.url.startsWith(EDGAR_DATA));
    for (let i = 1; i < data.length; i += 1) expect(data[i]!.at - data[i - 1]!.at).toBeGreaterThanOrEqual(190); // 5 a second is 200 ms; the fetcher keeps at least 1 s
    const seed = await pg.client.query(`SELECT min_interval_ms FROM ${NAMESPACE}.source_policies WHERE source_key = 'native:sec-edgar' AND company_id IS NULL`);
    expect((seed.rows[0] as { min_interval_ms: number }).min_interval_ms).toBeGreaterThanOrEqual(200);
  }, 30_000);

  it.each([
    ["refused", `UPDATE ${NAMESPACE}.source_policies SET status = 'refused' WHERE id = 'co-ed:sec'`],
    ["its terms unchecked", `UPDATE ${NAMESPACE}.source_policies SET terms_checked_on = NULL WHERE id = 'co-ed:sec'`],
    ["its terms stale", `UPDATE ${NAMESPACE}.source_policies SET terms_checked_on = current_date - 400 WHERE id = 'co-ed:sec'`],
    ["its row missing for the company and global row unchecked", `DELETE FROM ${NAMESPACE}.source_policies WHERE id = 'co-ed:sec'`],
  ])("the policy refuses EDGAR when the row is %s: the run is refused and nothing is fetched", async (_name, sql) => {
    await pg.client.query(sql);
    const f = fakes({ pages: pagesFor() });
    const out = await enqueue(f.ctx);
    await runNativeTick(f.ctx);
    expect((await run(out.runId)).status).toBe("refused");
    expect(f.calls).toEqual([]);
    expect(await orgs()).toEqual([]);
  });

  it("a source-policy read that throws puts the run back; nothing is fetched or stored", async () => {
    const base = pg.ctx;
    const broken = { ...base, db: { ...base.db, query: async (sql: string, params?: unknown[]) => (sql.includes("source_policies") ? Promise.reject(new Error("db down")) : base.db.query(sql, params)) } } as unknown as PluginContext;
    const f = fakes({ base: broken, pages: pagesFor() });
    const out = await enqueue(fakes().ctx);
    expect(await runNativeTick(f.ctx)).toMatchObject({ claimed: 1 });
    expect((await run(out.runId)).status).toBe("queued");
    expect(f.calls).toEqual([]);
    expect(await orgs()).toEqual([]);
  });

  it("a gate read that throws puts the run back untouched; nothing is fetched", async () => {
    const base = pg.ctx;
    const broken = { ...base, db: { ...base.db, query: async (sql: string, params?: unknown[]) => (sql.includes("company_settings") ? Promise.reject(new Error("db down")) : base.db.query(sql, params)) } } as unknown as PluginContext;
    const f = fakes({ base: broken, pages: pagesFor() });
    const out = await enqueue(fakes().ctx);
    expect(await runNativeTick(f.ctx)).toMatchObject({ claimed: 1, released: 1 });
    expect(await run(out.runId)).toMatchObject({ status: "queued", progress: null });
    expect(f.calls).toEqual([]);
  });

  it("a 403 from EDGAR fails the run with no row stored; a 5xx on the list puts it back", async () => {
    const f = fakes({ pages: { [tickersUrl]: { status: 403, body: "denied" } } });
    const a = await enqueue(f.ctx);
    await runNativeTick(f.ctx);
    expect(await run(a.runId)).toMatchObject({ status: "failed", error: expect.stringContaining("403") });
    const g = fakes({ pages: { [tickersUrl]: { status: 503, body: "busy" } } });
    const b = await enqueue(g.ctx);
    await runNativeTick(g.ctx);
    expect((await run(b.runId)).status).toBe("queued");
    expect(await orgs()).toEqual([]);
  });
});
