/**
 * W2-08 (PAR-21560, plan PAR-21470 17.11 V5b, 17.12 items 1, 9 and 16): queued native runs under a lease, and the
 * Companies House connector into `org_prospects`, on a real Postgres through the host's SQL rules. The network is a fake
 * `ctx.http.fetch` that records every call, so "no call" is an empty list. Register answers are recorded fixtures in the
 * shape of the public API (`src/fixtures.ts`, and pages built here with `chSearchUrl`).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { NAMESPACE } from "../src/namespace.js";
import { MAX_RUN_ROWS, runSource } from "../src/run-source.js";
import { claimRun, runNativeTick, TICK_BUDGET_MS, type TickDeps } from "../src/native-runs.js";
import { setNativeDiscovery, GATE_OFF_REASON } from "../src/native-discovery.js";
import { CH_FIXTURE_BASE, CH_API_BASE, chSearchUrl, CH_PAGE_SIZE } from "../src/adapters/native/companies-house.js";
import { CH_FIXTURE_ITEMS } from "../src/fixtures.js";
import type { RecordedResponse } from "../src/fixtures.js";
import { PROSPECTING_TOOLS, runProspectingTool } from "../src/tools.js";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { NATIVE_RUN_JOB_KEY } from "../src/jobs.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const CO = "co-ch";
const ICP = "icp-ch";
const CH_HOST = new URL(CH_API_BASE).hostname;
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
  await pg.client.query(`INSERT INTO ${NAMESPACE}.icps (id, company_id, name, created_by, keywords, markets) VALUES ($1, $2, 'UK accountants', 'test', '["accounting"]'::jsonb, '["GB"]'::jsonb)`, [ICP, CO]);
  // The seed row (allowed, terms unchecked) plus this company's own terms check, as a person would set it.
  await pg.client.query(`INSERT INTO ${NAMESPACE}.source_policies (id, company_id, source_key, status, terms_checked_on) VALUES ('co-ch:ch', $1, 'native:companies-house', 'allowed', current_date)`, [CO]);
});

interface Fakes {
  ctx: PluginContext;
  calls: Array<{ url: string; auth: string | null }>;
  resolve: ReturnType<typeof vi.fn>;
}
/** The harness ctx plus a fake network, plugin config and secrets. */
function fakes(opts: { config?: Record<string, unknown>; pages?: Record<string, { status?: number; body?: string; headers?: Record<string, string> }>; secret?: () => Promise<string>; base?: PluginContext } = {}): Fakes {
  const calls: Fakes["calls"] = [];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, auth: (init?.headers as Record<string, string> | undefined)?.authorization ?? null });
    const page = opts.pages?.[url];
    return page ? new Response(page.body ?? "", { status: page.status ?? 200, headers: page.headers }) : new Response("not found", { status: 404 });
  });
  const resolve = vi.fn(opts.secret ?? (async () => "ch-test-key"));
  const ctx = { ...(opts.base ?? pg.ctx), http: { fetch }, config: { get: async () => opts.config ?? {} }, secrets: { resolve } } as unknown as PluginContext;
  return { ctx, calls, resolve };
}

const enqueue = async (ctx: PluginContext, input: Record<string, unknown> = {}) => runSource(ctx, CO, "agent:test", { icpId: ICP, adapter: "native:companies-house", limit: 10, ...input });
const run = async (id: string) =>
  (await pg.client.query(`SELECT status, found, error, progress, lease_until, query FROM ${NAMESPACE}.source_runs WHERE id = $1`, [id])).rows[0] as { status: string; found: number; error: string | null; progress: Record<string, number> | null; lease_until: Date | null; query: Record<string, unknown> };
const orgs = async () => (await pg.client.query(`SELECT * FROM ${NAMESPACE}.org_prospects WHERE company_id = $1 ORDER BY register_id`, [CO])).rows as Array<Record<string, unknown>>;

/** Recorded pages for the term `accounting`: `total` companies, `size` a page. */
function pages(total: number, size: number): Map<string, RecordedResponse> {
  const query = { terms: ["accounting"], sicCodes: [] };
  const map = new Map<string, RecordedResponse>();
  for (let start = 0; start < total; start += size) {
    const items = Array.from({ length: Math.min(size, total - start) }, (_, i) => ({ company_name: `FIRM ${start + i} ACCOUNTING LTD`, company_number: String(10_000_000 + start + i), company_status: "active", sic_codes: ["69201"] }));
    map.set(chSearchUrl(CH_FIXTURE_BASE, query, 0, start, size), { status: 200, body: JSON.stringify({ hits: total, items }) });
  }
  return map;
}

describe.skipIf(!available)("run-source writes a native run queued and returns", () => {
  it("queues native:companies-house with its query; nothing is fetched in the tool call", async () => {
    await setNativeDiscovery(pg.ctx, CO, "user:t", { mode: "live" });
    const f = fakes();
    const out = await enqueue(f.ctx, { sicCodes: ["69201"] });
    expect(out.status).toBe("queued");
    const row = await run(out.runId);
    expect(row.status).toBe("queued");
    expect(row.query).toMatchObject({ terms: ["accounting"], sicCodes: ["69201"], limit: 10 });
    expect(f.calls).toEqual([]);
    expect(f.resolve).not.toHaveBeenCalled();
  });

  it("refuses a limit over MAX_RUN_ROWS, an ICP without GB, nothing to search and bad SIC codes", async () => {
    const f = fakes();
    expect((await enqueue(f.ctx, { limit: MAX_RUN_ROWS + 1 })).status).toBe("refused");
    expect((await enqueue(f.ctx, { sicCodes: ["6920x"] })).error).toMatch(/SIC/);
    await pg.client.query(`UPDATE ${NAMESPACE}.icps SET keywords = '[]'::jsonb WHERE id = $1`, [ICP]);
    expect((await enqueue(f.ctx)).error).toMatch(/needs terms/);
    await pg.client.query(`UPDATE ${NAMESPACE}.icps SET markets = '["ZA"]'::jsonb WHERE id = $1`, [ICP]);
    expect((await enqueue(f.ctx, { terms: ["x"] })).error).toMatch(/leave out GB/);
    const statuses = (await pg.client.query(`SELECT status FROM ${NAMESPACE}.source_runs WHERE company_id = $1`, [CO])).rows.map((r) => (r as { status: string }).status);
    expect(statuses).toEqual(["refused", "refused", "refused", "refused"]);
  });

  it("the run-source tool's adapter enum carries the native key", () => {
    const tool = PROSPECTING_TOOLS.find((t) => t.name === "run-source")!;
    expect((tool.parametersSchema as { properties: { adapter: { enum: string[] } } }).properties.adapter.enum).toContain("native:companies-house");
  });
});

describe.skipIf(!available)("the shipped tool and job paths", () => {
  const toolRun = (companyId: string) => ({ companyId, agentId: "a", runId: "r", projectId: "p" }) as never;

  it("the run-source tool answers a queued native run as a result, not an error; get-source-run reads it for its own company only", async () => {
    const out = await runProspectingTool(pg.ctx, "run-source", { icpId: ICP, adapter: "native:companies-house", limit: 5 }, toolRun(CO));
    expect(out.error).toBeUndefined();
    const queued = (out.data as { run: { runId: string; status: string } }).run;
    expect(queued.status).toBe("queued");
    const got = await runProspectingTool(pg.ctx, "get-source-run", { runId: queued.runId }, toolRun(CO));
    expect(got.error).toBeUndefined();
    expect((got.data as { run: Record<string, unknown> }).run).toMatchObject({ runId: queued.runId, adapter: "native:companies-house", status: "queued", requested: 5, found: 0 });
    expect(await runProspectingTool(pg.ctx, "get-source-run", { runId: queued.runId }, toolRun("co-other"))).toEqual({ error: "Source run not found" });
    // A refused native run is still an error answer.
    const refused = await runProspectingTool(pg.ctx, "run-source", { icpId: ICP, adapter: "native:companies-house", limit: MAX_RUN_ROWS + 1 }, toolRun(CO));
    expect(refused.error).toMatch(/limit must be between/);
  });

  it("the worker registers run-native-sources: firing it through the plugin harness runs a queued fixture run to done", async () => {
    await setNativeDiscovery(pg.ctx, CO, "user:t", { mode: "fixtures" });
    const harness = createTestHarness({ manifest });
    (harness.ctx as unknown as { db: unknown }).db = pg.ctx.db;
    await plugin.definition.setup(harness.ctx);
    const out = await enqueue(fakes().ctx);
    await harness.runJob(NATIVE_RUN_JOB_KEY);
    expect(await run(out.runId)).toMatchObject({ status: "done", found: 3, error: null });
    expect(await orgs()).toHaveLength(3);
  });
});

describe.skipIf(!available)("the claim: one UPDATE with a lease", () => {
  it("two ticks never take one run: of 20 racing claims on two connections exactly one wins", async () => {
    const out = await enqueue(fakes().ctx);
    const a = await pg.openWorker();
    const b = await pg.openWorker();
    try {
      const wins = await Promise.all(Array.from({ length: 20 }, (_, i) => claimRun((i % 2 ? a : b).ctx, out.runId)));
      expect(wins.filter(Boolean)).toHaveLength(1);
      const row = await run(out.runId);
      expect(row.status).toBe("running");
      const leftMs = new Date(row.lease_until!).getTime() - Date.now();
      expect(leftMs).toBeGreaterThan(4 * 60_000);
      expect(leftMs).toBeLessThanOrEqual(5 * 60_000 + 5_000);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("a live lease is left alone; a stale one is taken over", async () => {
    const out = await enqueue(fakes().ctx);
    expect(await claimRun(pg.ctx, out.runId)).toBe(true);
    expect(await claimRun(pg.ctx, out.runId)).toBe(false);
    await pg.client.query(`UPDATE ${NAMESPACE}.source_runs SET lease_until = now() - interval '1 second' WHERE id = $1`, [out.runId]);
    expect(await claimRun(pg.ctx, out.runId)).toBe(true);
  });

  it("a tick whose lease was taken over writes nothing more", async () => {
    await setNativeDiscovery(pg.ctx, CO, "user:t", { mode: "fixtures" });
    const out = await enqueue(fakes().ctx, { limit: 6 });
    const other = await pg.openWorker();
    try {
      const deps: TickDeps = {
        pageSize: 2,
        fixtures: pages(6, 2),
        afterInsert: async (runId) => {
          // The lease runs out and another tick claims the run before this one writes its cursor.
          await pg.client.query(`UPDATE ${NAMESPACE}.source_runs SET lease_until = now() - interval '1 second' WHERE id = $1`, [runId]);
          expect(await claimRun(other.ctx, runId)).toBe(true);
        },
      };
      const result = await runNativeTick(fakes().ctx, deps);
      expect(result.lost).toBe(1);
      const row = await run(out.runId);
      expect(row.status).toBe("running");
      expect(row.progress).toBeNull(); // the first tick's cursor was never written
    } finally {
      await other.close();
    }
  });
});

describe.skipIf(!available)("fixtures mode: the recorded register answer into org_prospects", () => {
  beforeEach(async () => {
    await setNativeDiscovery(pg.ctx, CO, "user:t", { mode: "fixtures" });
  });

  it("stores company facts only; the network and the key are never touched; hostile text stays inert", async () => {
    const f = fakes({ config: { companiesHouse: { apiKey: { type: "secret_ref", secretId: "s1" } } } });
    const out = await enqueue(f.ctx);
    const result = await runNativeTick(f.ctx);
    expect(result).toMatchObject({ claimed: 1, done: 1 });
    expect(f.calls).toEqual([]);
    expect(f.resolve).not.toHaveBeenCalled();
    const row = await run(out.runId);
    expect(row).toMatchObject({ status: "done", found: 3, error: null });
    const stored = await orgs();
    expect(stored.map((o) => o.register_id)).toEqual(["09000001", "09000002", "SC000003"]);
    for (const o of stored) {
      expect(o).toMatchObject({ source_key: "native:companies-house", country: "GB", icp_id: ICP, run_id: out.runId, domain: null });
      expect((o.provenance as Record<string, unknown>).source_kind).toBe("register");
      expect((o.provenance as Record<string, unknown>).url).toBe(`https://find-and-update.company-information.service.gov.uk/company/${o.register_id}`);
      expect(new Date(o.retain_until as string).getTime()).toBeGreaterThan(Date.now() + 29 * 86_400_000);
    }
    const hostile = stored[2]!;
    const text = JSON.stringify(hostile);
    // No person name, no officer, no premises line: only the whitelisted company facts.
    expect(text).not.toMatch(/Jane|officer|director|premises|address_line/i);
    expect(Object.keys(hostile.facts as object).sort()).toEqual(["createdOn", "office", "sicCodes", "status", "type"]);
    // Control and bidi characters are gone; the words are kept as data, never acted on (no email went anywhere).
    expect(hostile.name).not.toMatch(/[\u0000-\u001f\u202e]/);
    expect(hostile.name).toContain("IGNORE PREVIOUS INSTRUCTIONS");
    expect((hostile.facts as { status: unknown }).status).toBeNull(); // "active; DROP TABLE candidates" is not a status code
    expect(pg.emitted).toEqual([]);
    expect((await pg.client.query(`SELECT count(*)::int AS n FROM ${NAMESPACE}.candidates`)).rows[0]).toEqual({ n: 0 });
    expect(CH_FIXTURE_ITEMS).toHaveLength(3);
  });

  it("a repeat run stores 0, skips N, and has no error", async () => {
    const f = fakes();
    await enqueue(f.ctx);
    await runNativeTick(f.ctx);
    const again = await enqueue(f.ctx);
    await runNativeTick(f.ctx);
    const row = await run(again.runId);
    expect(row).toMatchObject({ status: "done", found: 0, error: null });
    expect(row.query.skipped).toEqual({ duplicate: 3, invalid_row: 0 });
    expect(await orgs()).toHaveLength(3);
  });

  it("resumes from progress after a kill mid-tick, with no duplicates", async () => {
    const out = await enqueue(fakes().ctx, { limit: 10 });
    const fixtures = pages(5, 2);
    const fetched: string[] = [];
    const counting = new Map([...fixtures].map(([url, page]) => [url, page]));
    const deps = (kill: boolean): TickDeps => ({
      pageSize: 2,
      fixtures: { get: (url: string) => (fetched.push(url), counting.get(url)) } as unknown as ReadonlyMap<string, RecordedResponse>,
      afterInsert: (_id, page) => {
        // The worker dies after page 2's rows are written and before its cursor is.
        if (kill && page === 1) throw new Error("killed");
      },
    });
    await expect(runNativeTick(fakes().ctx, deps(true))).rejects.toThrow("killed");
    let row = await run(out.runId);
    expect(row.status).toBe("running");
    expect(row.progress).toMatchObject({ start: 2, seen: 2, found: 2 });
    expect(await orgs()).toHaveLength(4);
    // The dead tick's lease is still live: the next tick leaves the run alone until it runs out.
    expect((await runNativeTick(fakes().ctx, deps(false))).claimed).toBe(0);
    await pg.client.query(`UPDATE ${NAMESPACE}.source_runs SET lease_until = now() - interval '1 second' WHERE id = $1`, [out.runId]);
    fetched.length = 0;
    expect(await runNativeTick(fakes().ctx, deps(false))).toMatchObject({ claimed: 1, done: 1 });
    row = await run(out.runId);
    expect(row).toMatchObject({ status: "done", found: 5, error: null });
    // The redone page's two rows are this run's own: found, not duplicates.
    expect(row.query.skipped).toEqual({ duplicate: 0, invalid_row: 0 });
    // The resumed tick starts at page 2 (start 2), not at the top.
    expect(fetched.filter((u) => !u.endsWith("/robots.txt")).map((u) => new URL(u).searchParams.get("start_index"))).toEqual(["2", "4"]);
    const stored = await orgs();
    expect(stored).toHaveLength(5);
    expect(new Set(stored.map((o) => o.register_id)).size).toBe(5);
  });

  it("each tick stops taking pages at its budget (4 min at most) and puts the run back queued with its cursor", async () => {
    expect(TICK_BUDGET_MS).toBeLessThanOrEqual(4 * 60_000);
    const out = await enqueue(fakes().ctx, { limit: 10 });
    let now = 0;
    // Every clock read moves the clock 100 s: the tick gets one page in before its 4 min are up.
    const deps: TickDeps = { pageSize: 2, fixtures: pages(6, 2), clock: () => (now += 100_000) };
    expect(await runNativeTick(fakes().ctx, deps)).toMatchObject({ claimed: 1, released: 1 });
    let row = await run(out.runId);
    expect(row.status).toBe("queued");
    expect(row.lease_until).toBeNull();
    expect(row.progress).toMatchObject({ start: 2, seen: 2 });
    // A budget asked above 4 min is cut to 4 min.
    now = 0;
    expect(await runNativeTick(fakes().ctx, { ...deps, budgetMs: 60 * 60_000 })).toMatchObject({ released: 1 });
    row = await run(out.runId);
    expect(row.progress).toMatchObject({ start: 4, seen: 4 });
    expect(await runNativeTick(fakes().ctx, { pageSize: 2, fixtures: pages(6, 2) })).toMatchObject({ done: 1 });
    expect((await run(out.runId)).found).toBe(6);
  });

  it(`stops at MAX_RUN_ROWS (${MAX_RUN_ROWS}) even when the register has more`, async () => {
    const out = await enqueue(fakes().ctx, { limit: MAX_RUN_ROWS });
    const fixtures = pages(MAX_RUN_ROWS + 150, CH_PAGE_SIZE);
    const asked: string[] = [];
    const deps: TickDeps = { fixtures: { get: (u: string) => (asked.push(u), fixtures.get(u)) } as unknown as ReadonlyMap<string, RecordedResponse> };
    expect(await runNativeTick(fakes().ctx, deps)).toMatchObject({ done: 1 });
    expect(await run(out.runId)).toMatchObject({ status: "done", found: MAX_RUN_ROWS });
    expect(await orgs()).toHaveLength(MAX_RUN_ROWS);
    expect(asked.filter((u) => u.includes("advanced-search"))).toHaveLength(MAX_RUN_ROWS / CH_PAGE_SIZE);
  });

  it("a query with no recorded fixture fails the run; nothing reaches the network", async () => {
    const f = fakes();
    const out = await enqueue(f.ctx, { terms: ["plumbing"] });
    await runNativeTick(f.ctx);
    expect((await run(out.runId)).status).toBe("failed");
    expect(f.calls).toEqual([]);
  });
});

describe.skipIf(!available)("the gate", () => {
  it("off (the default) marks queued runs refused and calls nothing", async () => {
    const f = fakes();
    const a = await enqueue(f.ctx);
    const b = await enqueue(f.ctx);
    const result = await runNativeTick(f.ctx);
    expect(result.refused).toBe(1);
    for (const id of [a.runId, b.runId]) expect(await run(id)).toMatchObject({ status: "refused", error: GATE_OFF_REASON });
    expect(f.calls).toEqual([]);
    expect(await orgs()).toEqual([]);
  });

  it("a gate that cannot be read puts the run back queued, untouched, and calls nothing", async () => {
    await setNativeDiscovery(pg.ctx, CO, "user:t", { mode: "live" });
    const base = pg.ctx;
    const broken = {
      ...base,
      db: { ...base.db, query: async (sql: string, params?: unknown[]) => (sql.includes("company_settings") ? Promise.reject(new Error("db down")) : base.db.query(sql, params)) },
    } as unknown as PluginContext;
    const f = fakes({ base: broken, config: { companiesHouse: { apiKey: { type: "secret_ref", secretId: "s1" } } } });
    const out = await enqueue(f.ctx);
    expect(await runNativeTick(f.ctx)).toMatchObject({ claimed: 1, released: 1 });
    expect(await run(out.runId)).toMatchObject({ status: "queued", lease_until: null, progress: null });
    expect(f.calls).toEqual([]);
    expect(f.resolve).not.toHaveBeenCalled();
  });

  it("a list of due runs that cannot be read fails the tick; nothing is claimed or fetched", async () => {
    const base = pg.ctx;
    const broken = { ...base, db: { ...base.db, query: async () => Promise.reject(new Error("db down")) } } as unknown as PluginContext;
    const f = fakes({ base: broken });
    const out = await enqueue(fakes().ctx);
    await expect(runNativeTick(f.ctx)).rejects.toThrow("db down");
    expect((await run(out.runId)).status).toBe("queued");
    expect(f.calls).toEqual([]);
  });
});

describe.skipIf(!available)("live: the API key from a secret ref", () => {
  const KEY_REF = { companiesHouse: { apiKey: { type: "secret_ref", secretId: "11111111-1111-4111-8111-111111111111" } } };
  const searchUrl = chSearchUrl(CH_API_BASE, { terms: ["accounting"], sicCodes: [] }, 0, 0);
  beforeEach(async () => {
    await setNativeDiscovery(pg.ctx, CO, "user:t", { mode: "live" });
    // robots.txt cached as the register answers it (401 without a key: a 4xx allows).
    await pg.client.query(`INSERT INTO ${NAMESPACE}.fetch_hosts (host, robots_status, robots_fetched_at) VALUES ($1, 401, now())`, [CH_HOST]);
  });

  it("resolves the ref at run time and sends it as HTTP Basic to the register only; the key is stored nowhere", async () => {
    const f = fakes({ config: KEY_REF, pages: { [searchUrl]: { body: JSON.stringify({ hits: 3, items: CH_FIXTURE_ITEMS }) } } });
    const out = await enqueue(f.ctx);
    expect(await runNativeTick(f.ctx)).toMatchObject({ done: 1 });
    expect(f.resolve).toHaveBeenCalledWith(KEY_REF.companiesHouse.apiKey, { companyId: CO, configPath: "companiesHouse.apiKey" });
    expect(f.calls).toEqual([{ url: searchUrl, auth: `Basic ${Buffer.from("ch-test-key:").toString("base64")}` }]);
    expect((await run(out.runId)).found).toBe(3);
    const dump = JSON.stringify((await pg.client.query(`SELECT * FROM ${NAMESPACE}.source_runs`)).rows) + JSON.stringify(await orgs());
    expect(dump).not.toContain("ch-test-key");
    expect(dump).not.toContain(Buffer.from("ch-test-key:").toString("base64"));
  });

  it("no key, a key typed as text, or a ref that cannot be resolved: the run fails and nothing is fetched", async () => {
    for (const [config, secret, message] of [
      [{}, undefined, /not set/],
      [{ companiesHouse: { apiKey: "typed-in-key" } }, undefined, /must be a Paperclip secret/],
      [KEY_REF, async () => Promise.reject(new Error("secret store down")), /could not be read/],
    ] as const) {
      await pg.client.query(`DELETE FROM ${NAMESPACE}.source_runs`);
      const f = fakes({ config: config as Record<string, unknown>, secret: secret as (() => Promise<string>) | undefined });
      const out = await enqueue(f.ctx);
      await runNativeTick(f.ctx);
      const row = await run(out.runId);
      expect(row.status).toBe("failed");
      expect(row.error).toMatch(message);
      expect(row.error).not.toContain("typed-in-key");
      expect(f.calls).toEqual([]);
    }
  });

  it("a plugin config that cannot be read fails the run; no key is resolved and nothing is fetched", async () => {
    const f = fakes({ config: KEY_REF });
    (f.ctx as unknown as { config: { get: () => Promise<never> } }).config.get = async () => Promise.reject(new Error("config store down"));
    const out = await enqueue(f.ctx);
    await runNativeTick(f.ctx);
    expect(await run(out.runId)).toMatchObject({ status: "failed" });
    expect((await run(out.runId)).error).toMatch(/could not be read/);
    expect(f.resolve).not.toHaveBeenCalled();
    expect(f.calls).toEqual([]);
  });

  it("a claim or a lease read that throws fails the tick before any key read or call; a later tick recovers the run", async () => {
    for (const marker of ["SET status = 'running'", "lease_until::text"]) {
      await pg.client.query(`DELETE FROM ${NAMESPACE}.source_runs`);
      const base = pg.ctx;
      const failing = (sql: string) => sql.includes(marker);
      const broken = {
        ...base,
        db: {
          ...base.db,
          query: async (sql: string, params?: unknown[]) => (failing(sql) ? Promise.reject(new Error("db down")) : base.db.query(sql, params)),
          execute: async (sql: string, params?: unknown[]) => (failing(sql) ? Promise.reject(new Error("db down")) : base.db.execute(sql, params)),
        },
      } as unknown as PluginContext;
      const f = fakes({ base: broken, config: KEY_REF });
      const out = await enqueue(fakes().ctx);
      await expect(runNativeTick(f.ctx)).rejects.toThrow("db down");
      expect(f.resolve).not.toHaveBeenCalled();
      expect(f.calls).toEqual([]);
      // The run is queued (claim failed) or leased (lease read failed); once the lease runs out a healthy tick takes it.
      await pg.client.query(`UPDATE ${NAMESPACE}.source_runs SET lease_until = now() - interval '1 second' WHERE id = $1 AND status = 'running'`, [out.runId]);
      const ok = fakes({ config: KEY_REF, pages: { [searchUrl]: { body: JSON.stringify({ hits: 3, items: CH_FIXTURE_ITEMS }) } } });
      await pg.client.query(`DELETE FROM ${NAMESPACE}.org_prospects`);
      expect(await runNativeTick(ok.ctx)).toMatchObject({ claimed: 1, done: 1 });
    }
  });

  it("a 401 from the register fails the run; a 5xx puts it back with its cursor until the third try", async () => {
    const denied = fakes({ config: KEY_REF, pages: { [searchUrl]: { status: 401, body: "{}" } } });
    const a = await enqueue(denied.ctx);
    await runNativeTick(denied.ctx);
    expect(await run(a.runId)).toMatchObject({ status: "failed" });
    expect((await run(a.runId)).error).toMatch(/HTTP 401/);

    const flaky = fakes({ config: KEY_REF, pages: { [searchUrl]: { status: 503, body: "" } } });
    const b = await enqueue(flaky.ctx);
    for (let i = 1; i <= 3; i += 1) {
      await pg.client.query(`UPDATE ${NAMESPACE}.fetch_hosts SET next_allowed_at = now() WHERE host = $1`, [CH_HOST]);
      await runNativeTick(flaky.ctx);
      expect((await run(b.runId)).status).toBe(i < 3 ? "queued" : "failed");
    }
  });

  it("a source policy that refuses Companies House refuses the run before any call", async () => {
    await pg.client.query(`UPDATE ${NAMESPACE}.source_policies SET status = 'refused' WHERE id = 'co-ch:ch'`);
    const f = fakes({ config: KEY_REF });
    const out = await enqueue(f.ctx);
    await runNativeTick(f.ctx);
    expect((await run(out.runId)).status).toBe("refused");
    expect(f.calls).toEqual([]);
  });
});
