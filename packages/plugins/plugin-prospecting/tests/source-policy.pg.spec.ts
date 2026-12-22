/**
 * G1 (W2-06, PAR-21557): the source policy on a real Postgres through the host's SQL rules. Default deny: an unknown source,
 * a `refused` source and terms older than 180 days are refused; a company row only narrows a global row; a failed read throws
 * at every call site; the seed rows are in; one audit row per write. The real-route proof (session user allowed, agent key and
 * run JWT refused) is `server/src/__tests__/prospecting-source-policy-real-route.test.ts`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { createTestHarness, type TestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import { NAMESPACE } from "../src/namespace.js";
import { assertSourceAllowed, checkSourcePolicy, listSourcePolicies, PolicyWriteError, resolvePolicy, setSourcePolicy, SourceRefusedError, TERMS_MAX_AGE_DAYS, type PolicyRow } from "../src/policy.js";
import plugin from "../src/worker.js";
import { runProspectingTool } from "../src/tools.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const NOW = new Date("2026-12-20T10:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000).toISOString().slice(0, 10);
const row = (over: Partial<PolicyRow> = {}): PolicyRow => ({ id: "g", company_id: null, source_key: "native:x", status: "allowed", min_interval_ms: 1000, max_pages: 6, may_store_fields: ["a", "b"], terms_checked_on: daysAgo(10), checked_by: "t", notes: null, ...over });

describe("resolvePolicy (pure)", () => {
  it("an unknown source (no global row) is refused, even with a company row", () => {
    expect(resolvePolicy("native:x", null, null, NOW)).toMatchObject({ allowed: false, code: "unknown_source" });
    expect(resolvePolicy("native:x", null, row({ company_id: "co", status: "allowed" }), NOW)).toMatchObject({ allowed: false, code: "unknown_source" });
  });
  it("a refused source is refused, and a company allowed row cannot widen it", () => {
    expect(resolvePolicy("native:x", row({ status: "refused" }), null, NOW)).toMatchObject({ allowed: false, code: "refused" });
    expect(resolvePolicy("native:x", row({ status: "refused" }), row({ company_id: "co", status: "allowed" }), NOW)).toMatchObject({ allowed: false, status: "refused" });
    expect(resolvePolicy("native:x", row({ status: "limited" }), row({ company_id: "co", status: "allowed" }), NOW)).toMatchObject({ allowed: true, status: "limited" });
  });
  it("a company row narrows: refused, longer interval, fewer pages, fewer fields", () => {
    expect(resolvePolicy("native:x", row(), row({ company_id: "co", status: "refused" }), NOW)).toMatchObject({ allowed: false, code: "refused" });
    expect(resolvePolicy("native:x", row(), row({ company_id: "co", min_interval_ms: 500, max_pages: 20, may_store_fields: ["a", "z"], terms_checked_on: null }), NOW)).toMatchObject({ allowed: true, minIntervalMs: 1000, maxPages: 6, mayStoreFields: ["a"] });
    expect(resolvePolicy("native:x", row(), row({ company_id: "co", min_interval_ms: 9000, max_pages: 2, may_store_fields: ["b"] }), NOW)).toMatchObject({ minIntervalMs: 9000, maxPages: 2, mayStoreFields: ["b"] });
  });
  it("terms older than 180 days, missing or in the future are refused; 180 days exactly passes", () => {
    expect(TERMS_MAX_AGE_DAYS).toBe(180);
    expect(resolvePolicy("native:x", row({ terms_checked_on: daysAgo(180) }), null, NOW)).toMatchObject({ allowed: true, termsAgeDays: 180 });
    expect(resolvePolicy("native:x", row({ terms_checked_on: daysAgo(181) }), null, NOW)).toMatchObject({ allowed: false, code: "terms_stale" });
    expect(resolvePolicy("native:x", row({ terms_checked_on: null }), null, NOW)).toMatchObject({ allowed: false, code: "terms_unchecked" });
    expect(resolvePolicy("native:x", row({ terms_checked_on: daysAgo(-3) }), null, NOW)).toMatchObject({ allowed: false, code: "terms_unchecked" });
    // A company re-check beats a stale global date.
    expect(resolvePolicy("native:x", row({ terms_checked_on: daysAgo(400) }), row({ company_id: "co", terms_checked_on: daysAgo(1) }), NOW)).toMatchObject({ allowed: true });
  });
});

const available = await embeddedAvailable();
const CO = "co-1";
const OTHER = "co-2";
let pg: PgHarness;
let harness: TestHarness;

beforeAll(async () => {
  if (!available) return;
  pg = await startPg();
  harness = createTestHarness({ manifest });
  (harness.ctx as unknown as { db: unknown }).db = pg.ctx.db;
  await plugin.definition.setup(harness.ctx as PluginContext);
}, 180_000);
afterAll(async () => {
  if (available) await pg?.stop();
});
beforeEach(async () => {
  if (available) await pg.reset();
});

const ctx = () => pg.ctx as PluginContext;
const global = (key: string, status: string, extra = "") => pg.client.query(`INSERT INTO ${NAMESPACE}.source_policies (id, company_id, source_key, status, terms_checked_on, may_store_fields, min_interval_ms, max_pages${extra ? ", " + extra.split("=")[0] : ""}) VALUES ($1, NULL, $2, $3, current_date - 10, '["a","b"]'::jsonb, 1000, 6${extra ? ", " + extra.split("=")[1] : ""})`, [`g-${key}`, key, status]);
/** A db whose reads fail: the policy must refuse at every call site. */
const brokenCtx = (): PluginContext => ({ ...pg.ctx, db: { ...pg.ctx.db, query: async () => { throw new Error("db down"); } } }) as unknown as PluginContext;

describe.skipIf(!available)("source policy on a real database", () => {
  it("migration 004 seeds the 17.2 rows: until-read sources are refused, and nothing is usable before a person checks the terms", async () => {
    const rows = (await pg.client.query(`SELECT source_key, status, terms_checked_on FROM ${NAMESPACE}.source_policies WHERE company_id IS NULL`)).rows as Array<{ source_key: string; status: string; terms_checked_on: string | null }>;
    const by = Object.fromEntries(rows.map((r) => [r.source_key, r.status]));
    for (const key of ["native:yellow-pages-za", "native:sacci", "native:cape-chamber", "native:ecsa", "native:jcci", "native:serper", "native:cipc-api", "native:linkedin", "native:social-network", "native:bing", "native:brabys"]) expect(by[key], key).toBe("refused");
    expect(by["native:companies-house"]).toBe("allowed");
    expect(by["native:site"]).toBe("limited");
    expect(rows.every((r) => r.terms_checked_on === null)).toBe(true);
    for (const key of Object.keys(by)) await expect(assertSourceAllowed(ctx(), CO, key)).rejects.toBeInstanceOf(SourceRefusedError);
  });

  it("default deny: unknown, refused and bad keys are refused; an allowed source passes", async () => {
    await global("native:ok", "allowed");
    await global("native:no", "refused");
    expect(await assertSourceAllowed(ctx(), CO, "native:ok")).toMatchObject({ allowed: true, status: "allowed" });
    await expect(assertSourceAllowed(ctx(), CO, "native:never-heard-of")).rejects.toMatchObject({ code: "unknown_source" });
    await expect(assertSourceAllowed(ctx(), CO, "native:no")).rejects.toMatchObject({ code: "refused" });
    await expect(assertSourceAllowed(ctx(), CO, "x'; drop table")).rejects.toMatchObject({ code: "unknown_source" });
    await expect(assertSourceAllowed(ctx(), CO, undefined)).rejects.toBeInstanceOf(SourceRefusedError);
  });

  it("terms_checked_on older than 180 days is refused", async () => {
    await pg.client.query(`INSERT INTO ${NAMESPACE}.source_policies (id, source_key, status, terms_checked_on) VALUES ('g1', 'native:old', 'allowed', current_date - 181), ('g2', 'native:edge', 'allowed', current_date - 180)`);
    await expect(assertSourceAllowed(ctx(), CO, "native:old")).rejects.toMatchObject({ code: "terms_stale" });
    expect(await assertSourceAllowed(ctx(), CO, "native:edge")).toMatchObject({ allowed: true });
  });

  it("a company row only narrows: it can refuse, and it cannot widen, add a source, loosen the interval or add fields", async () => {
    await global("native:lim", "limited");
    await global("native:ref", "refused");
    const set = (input: Record<string, unknown>) => setSourcePolicy(ctx(), CO, "user:u1", input, new Date());
    await expect(set({ sourceKey: "native:ref", status: "allowed" })).rejects.toBeInstanceOf(PolicyWriteError);
    await expect(set({ sourceKey: "native:lim", status: "allowed" })).rejects.toThrow(/only narrow/);
    await expect(set({ sourceKey: "native:new", status: "refused" })).rejects.toThrow(/cannot add a source/);
    await expect(set({ sourceKey: "native:lim", status: "limited", minIntervalMs: 10 })).rejects.toThrow(/below the global/);
    await expect(set({ sourceKey: "native:lim", status: "limited", maxPages: 99 })).rejects.toThrow(/above the global/);
    await expect(set({ sourceKey: "native:lim", status: "limited", mayStoreFields: ["a", "secret"] })).rejects.toThrow(/cannot add secret/);
    await expect(set({ sourceKey: "native:lim", status: "maybe" })).rejects.toThrow(/status must be/);
    await expect(set({ sourceKey: "native:lim", status: "limited", termsCheckedOn: "2999-01-01" })).rejects.toThrow(/termsCheckedOn/);
    expect((await pg.client.query(`SELECT 1 FROM ${NAMESPACE}.source_policies WHERE company_id IS NOT NULL`)).rowCount).toBe(0);
    expect((await pg.client.query(`SELECT 1 FROM ${NAMESPACE}.source_policy_audit`)).rowCount).toBe(0);

    const narrowed = await set({ sourceKey: "native:lim", status: "limited", minIntervalMs: 5000, maxPages: 2, mayStoreFields: ["a"] });
    expect(narrowed.policy).toMatchObject({ allowed: true, minIntervalMs: 5000, maxPages: 2, mayStoreFields: ["a"], hasCompanyRow: true });
    // The other company still sees the global row.
    expect(await checkSourcePolicy(ctx(), OTHER, "native:lim")).toMatchObject({ minIntervalMs: 1000, maxPages: 6, hasCompanyRow: false });
    // Refusing it (a second write replaces the row, one row per scope and source).
    expect((await set({ sourceKey: "native:lim", status: "refused" })).policy).toMatchObject({ allowed: false, code: "refused" });
    expect((await pg.client.query(`SELECT 1 FROM ${NAMESPACE}.source_policies WHERE company_id = $1 AND source_key = 'native:lim'`, [CO])).rowCount).toBe(1);
    // The global row is untouched.
    expect((await pg.client.query(`SELECT status FROM ${NAMESPACE}.source_policies WHERE company_id IS NULL AND source_key = 'native:lim'`)).rows).toEqual([{ status: "limited" }]);
  });

  it("one audit row per write, with the row before and after", async () => {
    await global("native:lim", "limited");
    await setSourcePolicy(ctx(), CO, "user:u1", { sourceKey: "native:lim", status: "limited", maxPages: 3 });
    await setSourcePolicy(ctx(), CO, "user:u2", { sourceKey: "native:lim", status: "refused", notes: "terms changed" });
    const audit = (await pg.client.query(`SELECT actor, before, after FROM ${NAMESPACE}.source_policy_audit WHERE company_id = $1 ORDER BY at, actor`, [CO])).rows as Array<{ actor: string; before: Record<string, unknown> | null; after: Record<string, unknown> }>;
    expect(audit).toHaveLength(2);
    expect(audit[0]).toMatchObject({ actor: "user:u1", before: null, after: { status: "limited", maxPages: 3 } });
    expect(audit[1]).toMatchObject({ actor: "user:u2", before: { status: "limited", maxPages: 3 }, after: { status: "refused", notes: "terms changed" } });
  });

  it("a company can re-check its own terms date; a stale global date then passes only for that company", async () => {
    await pg.client.query(`INSERT INTO ${NAMESPACE}.source_policies (id, source_key, status, terms_checked_on) VALUES ('g1', 'native:old', 'allowed', current_date - 400)`);
    await expect(assertSourceAllowed(ctx(), CO, "native:old")).rejects.toMatchObject({ code: "terms_stale" });
    await setSourcePolicy(ctx(), CO, "user:u1", { sourceKey: "native:old", status: "allowed", termsCheckedOn: new Date().toISOString().slice(0, 10) });
    expect(await assertSourceAllowed(ctx(), CO, "native:old")).toMatchObject({ allowed: true });
    await expect(assertSourceAllowed(ctx(), OTHER, "native:old")).rejects.toMatchObject({ code: "terms_stale" });
  });

  it("the policy read throws, so refused, at every call site (mutation: each site forced to throw)", async () => {
    await global("native:ok", "allowed");
    const broken = brokenCtx();
    await expect(assertSourceAllowed(broken, CO, "native:ok")).rejects.toMatchObject({ code: "policy_unreadable" });
    await expect(checkSourcePolicy(broken, CO, "native:ok")).rejects.toMatchObject({ code: "policy_unreadable" });
    await expect(listSourcePolicies(broken, CO)).rejects.toMatchObject({ code: "policy_unreadable" });
    await expect(setSourcePolicy(broken, CO, "user:u1", { sourceKey: "native:ok", status: "refused" })).rejects.toBeInstanceOf(PolicyWriteError);
    // The agent tool answers an error, never an empty list.
    const tool = await runProspectingTool(broken, "list-source-policies", {}, { companyId: CO, agentId: "a", runId: "r", projectId: "p" } as never);
    expect(tool).toMatchObject({ error: expect.stringMatching(/refused/) });
    expect(tool).not.toHaveProperty("data");
    expect((await pg.client.query(`SELECT 1 FROM ${NAMESPACE}.source_policy_audit`)).rowCount).toBe(0);
  });

  it("list-source-policies lists every source with its effective policy and the age of the terms", async () => {
    await global("native:ok", "allowed");
    await setSourcePolicy(ctx(), CO, "user:u1", { sourceKey: "native:ok", status: "limited" });
    const out = await runProspectingTool(ctx(), "list-source-policies", {}, { companyId: CO, agentId: "a", runId: "r", projectId: "p" } as never);
    const policies = (out.data as { policies: Array<{ sourceKey: string; status: string; termsAgeDays: number | null; allowed: boolean }> }).policies;
    expect(policies.find((p) => p.sourceKey === "native:ok")).toMatchObject({ status: "limited", allowed: true, termsAgeDays: 10 });
    expect(policies.length).toBeGreaterThan(20);
  });

  it("no tool or action can write a policy for an agent: the set action refuses an agent actor and writes nothing", async () => {
    await global("native:lim", "limited");
    const agent = { companyId: CO, actor: { type: "agent" as const, agentId: "a1", userId: null, onBehalfOfUserId: "u1" } };
    await expect(harness.performAction("prospecting.set-source-policy", { sourceKey: "native:lim", status: "refused" }, agent as never)).resolves.toMatchObject({ ok: false });
    expect((await pg.client.query(`SELECT 1 FROM ${NAMESPACE}.source_policies WHERE company_id IS NOT NULL`)).rowCount).toBe(0);
  });
});
