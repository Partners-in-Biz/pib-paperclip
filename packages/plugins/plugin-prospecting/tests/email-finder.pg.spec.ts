/**
 * W2-13 (PAR-21567): the email finder and the MillionVerifier verify client, on a real Postgres. Proof list of the ticket
 * (amended 22 Dec 2026): finding (listed first, else at most 3 patterns, provenance), attempts and the terminal outcome,
 * the freeze (finder between approve and promote, the promotion still binds), the re-judge as one conditional UPDATE,
 * the duplicate conflict, G4 (key, credits) and G5 (off, fixtures). Every fail-closed read is forced to throw.
 * Network: a fake transport only.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PluginContext, ToolRunContext } from "@paperclipai/plugin-sdk";
import { EMAIL_NOT_SENDABLE, judgeCandidate, readFilterFacts, writeRejudged } from "../src/filter.js";
import { emailPatterns, findEmails, nextAddress, runFinderTick, type ApprovalsRead, type FinderDeps } from "../src/email/finder.js";
import { creditPriceZarCents, fixtureAnswer, mapMillionVerifier, MV_SOURCE_KEY, type VerifyTransport } from "../src/email/verify-client.js";
import { personHash, tombstoneHash } from "../src/erase.js";
import { getIcp } from "../src/icps.js";
import { promoteTranche } from "../src/promote.js";
import { setSpendCap } from "../src/spend.js";
import { runProspectingTool } from "../src/tools.js";
import { trancheSnapshot } from "../src/tranche.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const NS = "plugin_prospecting_8ed884ee55";
const CO = "co-1";
const KEY = "mv-test-key-123";
const APPROVAL = "11111111-2222-3333-4444-555555555555";
let pg: PgHarness;
let icpId = "";
const run = (): ToolRunContext => ({ companyId: CO, agentId: "agent-1", runId: "run-1", projectId: "" }) as ToolRunContext;
const NONE: FinderDeps["approvals"] = async () => ({ ok: true, approvals: [] });

beforeAll(async () => { if (available) pg = await startPg(); }, 120_000);
afterAll(async () => { if (available) await pg?.stop(); });
beforeEach(async () => {
  if (!available) return;
  await pg.reset();
  icpId = ((await runProspectingTool(pg.ctx, "create-icp", { name: "Dentists", markets: ["GB"] }, run())).data as { icp: { id: string } }).icp.id;
});

const setMode = (mode: string) =>
  pg.client.query(`INSERT INTO ${NS}.company_settings (company_id, key, value, set_by) VALUES ($1, 'nativeDiscovery', $2::jsonb, 'user:u') ON CONFLICT (company_id, key) DO UPDATE SET value = EXCLUDED.value`, [CO, JSON.stringify(mode)]);

async function seed(over: { email?: string | null; name?: string; domain?: string; status?: string; icp?: string } = {}): Promise<string> {
  const id = randomUUID();
  await pg.client.query(
    `INSERT INTO ${NS}.candidates (id, company_id, icp_id, person_name, title, email, org_domain, country, entity_type, basis_proposed, fit, status, provenance)
     VALUES ($1, $2, $3, $4, 'Owner', $5, $6, 'GB', 'company', 'legitimate_interest', 70, $7, '{"url":"https://smile.test/team"}'::jsonb)`,
    [id, CO, over.icp ?? icpId, over.name ?? "Jane Doe", over.email === undefined ? null : over.email, over.domain ?? "verified.test", over.status ?? "accepted"],
  );
  return id;
}
const get = async (id: string) => (await pg.client.query(`SELECT * FROM ${NS}.candidates WHERE id = $1`, [id])).rows[0] as Record<string, any> | undefined;
const age = (id: string) => pg.client.query(`UPDATE ${NS}.candidates SET email_checked_at = now() - interval '2 hours' WHERE id = $1`, [id]);
const ledger = async () => (await pg.client.query(`SELECT source_key, status, reserved_cents, settled_cents FROM ${NS}.spend_ledger ORDER BY created_at`)).rows as Array<Record<string, unknown>>;

/** A ctx with config and secrets, as the host gives them. */
function liveCtx(config: Record<string, unknown>, opts: { secretThrows?: boolean; configThrows?: boolean } = {}): PluginContext {
  return {
    ...pg.ctx,
    config: { get: async () => { if (opts.configThrows) throw new Error("config down"); return config; } },
    secrets: { resolve: async () => { if (opts.secretThrows) throw new Error("vault down"); return KEY; } },
  } as unknown as PluginContext;
}
const LIVE_CONFIG = { millionVerifier: { apiKey: { type: "secret_ref", secretId: "s1" }, zarPerUsd: 18.5, fxDate: "2026-12-22" } };

/** A fake MillionVerifier: credits and one result per address domain. Records every URL. */
function fakeMv(opts: { credits?: number | "fail" | 500; result?: (email: string) => Record<string, unknown> | "throw" | 503 } = {}) {
  const urls: string[] = [];
  const transport: VerifyTransport = async (url) => {
    urls.push(url);
    const u = new URL(url);
    if (u.pathname.endsWith("/credits")) {
      if (opts.credits === "fail") throw new Error(`connect ECONNREFUSED ${url}`);
      if (opts.credits === 500) return { status: 500, text: async () => "" };
      return { status: 200, text: async () => JSON.stringify({ credits: opts.credits ?? 9999 }) };
    }
    const email = u.searchParams.get("email") ?? "";
    const r = opts.result ? opts.result(email) : { result: "ok", quality: "good", role: false, free: false, subresult: "ok", error: "" };
    if (r === "throw") throw new Error("socket hang up");
    if (r === 503) return { status: 503, text: async () => "" };
    return { status: 200, text: async () => JSON.stringify({ email, ...r }) };
  };
  return { urls, transport, verifyCalls: () => urls.filter((x) => !new URL(x).pathname.endsWith("/credits")).length };
}

describe("pure parts", () => {
  it("patterns: first.last, first, flast; at most 3; honorifics and accents dropped; none without a domain", () => {
    expect(emailPatterns("Dr. José van der Berg", "https://www.Smile.test/")).toEqual([
      { pattern: "first.last", address: "jose.berg@smile.test" },
      { pattern: "first", address: "jose@smile.test" },
      { pattern: "flast", address: "jberg@smile.test" },
    ]);
    expect(emailPatterns("Cher", "smile.test")).toEqual([{ pattern: "first", address: "cher@smile.test" }]);
    expect(emailPatterns("Jane Doe", null)).toEqual([]);
  });

  it("the listed address first, every attempt; else the pattern of the attempt", () => {
    expect(nextAddress({ email: "Jane@Smile.test", person_name: "Jane Doe", org_domain: "smile.test", email_attempts: 2, page: "https://smile.test/team" })).toEqual({ method: "listed", address: "jane@smile.test", page: "https://smile.test/team" });
    expect(nextAddress({ email: null, person_name: "Jane Doe", org_domain: "smile.test", email_attempts: 1, page: null })).toEqual({ method: "pattern", address: "jane@smile.test", pattern: "first" });
    expect(nextAddress({ email: null, person_name: "Jane Doe", org_domain: "smile.test", email_attempts: 3, page: null })).toBeNull();
  });

  it("MillionVerifier mapping: ok, catch_all, unknown, invalid, disposable; error or non-200 is not charged", () => {
    expect(mapMillionVerifier(200, JSON.stringify({ result: "ok", quality: "good", role: true, free: false, subresult: "ok", error: "" }))).toEqual({ status: "verified", charged: true, fields: { result: "ok", quality: "good", role: true, free: false, subresult: "ok" } });
    expect(mapMillionVerifier(200, JSON.stringify({ result: "catch_all" })).status).toBe("catch_all");
    expect(mapMillionVerifier(200, JSON.stringify({ result: "unknown" })).status).toBe("unknown");
    expect(mapMillionVerifier(200, JSON.stringify({ result: "invalid" })).status).toBe("invalid");
    expect(mapMillionVerifier(200, JSON.stringify({ result: "disposable" })).status).toBe("invalid");
    expect(mapMillionVerifier(200, JSON.stringify({ result: "", error: "Insufficient credits" }))).toEqual({ status: "error", charged: false, fields: {} });
    expect(mapMillionVerifier(503, "")).toEqual({ status: "error", charged: false, fields: {} });
    expect(mapMillionVerifier(200, "<html>")).toEqual({ status: "error", charged: false, fields: {} });
  });

  it("a credit is priced in gross ZAR cents at the day's rate; fixtures answer per domain", () => {
    expect(creditPriceZarCents(18.5)).toBe(8); // 0.37 x 18.5 x 1.1 = 7.53
    expect(fixtureAnswer("a@verified.test")).toBe("verified");
    expect(fixtureAnswer("a@catchall.test")).toBe("catch_all");
    expect(fixtureAnswer("a@unknown.test")).toBe("unknown");
    expect(fixtureAnswer("a@other.test")).toBe("invalid");
  });
});

describe.skipIf(!available)("the finder (G5 fixtures and off)", () => {
  it("G5 off: nothing is called and no row changes", async () => {
    const id = await seed();
    const mv = fakeMv();
    const s = await findEmails(liveCtx(LIVE_CONFIG), CO, { approvals: NONE, transport: mv.transport });
    expect(s.refused).toMatch(/off/);
    expect(mv.urls).toEqual([]);
    expect(await get(id)).toMatchObject({ email: null, email_attempts: 0, email_checked_at: null, status: "accepted" });
  });

  it("G5 gate read throws: refused, nothing called", async () => {
    await seed();
    const mv = fakeMv();
    const ctx = { ...liveCtx(LIVE_CONFIG), db: { ...pg.ctx.db, query: async (sql: string, p?: unknown[]) => { if (sql.includes("company_settings")) throw new Error("db down"); return pg.ctx.db.query(sql, p); } } } as unknown as PluginContext;
    expect((await findEmails(ctx, CO, { approvals: NONE, transport: mv.transport })).refused).toMatch(/could not be read/);
    expect(mv.urls).toEqual([]);
  });

  it("fixtures: a pattern verified at verified.test is written with provenance; no spend", async () => {
    await setMode("fixtures");
    const id = await seed();
    const s = await findEmails(pg.ctx, CO, { approvals: NONE });
    expect(s).toMatchObject({ checked: 1, verified: 1 });
    const r = (await get(id))!;
    expect(r).toMatchObject({ email: "jane.doe@verified.test", email_status: "verified", email_outcome: "verified", email_attempts: 1, status: "accepted", basis_proposed: "legitimate_interest" });
    expect(r.email_checked_at).not.toBeNull();
    expect(r.provenance.email_check).toMatchObject({ method: "pattern", pattern: "first.last", verifier: "fixtures", status: "verified", attempt: 1 });
    expect(Date.parse(r.provenance.email_check.probed_at)).not.toBeNaN();
    expect(r.provenance.url).toBe("https://smile.test/team");
    expect(await ledger()).toEqual([]);
  });

  it("the listed address is checked first, with its page", async () => {
    await setMode("fixtures");
    const id = await seed({ email: "Jane@Verified.test" });
    await findEmails(pg.ctx, CO, { approvals: NONE });
    const r = (await get(id))!;
    expect(r).toMatchObject({ email: "jane@verified.test", email_outcome: "verified" });
    expect(r.provenance.email_check).toMatchObject({ method: "listed", page: "https://smile.test/team", verifier: "fixtures" });
  });

  it("unknown three times: attempts 1, 2, 3, then not_sendable and excluded email_not_sendable; the wait is kept", async () => {
    await setMode("fixtures");
    const id = await seed({ domain: "unknown.test" });
    await findEmails(pg.ctx, CO, { approvals: NONE });
    expect(await get(id)).toMatchObject({ email_attempts: 1, email_outcome: "pending", status: "accepted" });
    expect((await findEmails(pg.ctx, CO, { approvals: NONE })).checked).toBe(0); // within RETRY_MINUTES
    await age(id);
    await findEmails(pg.ctx, CO, { approvals: NONE });
    expect((await get(id))!.provenance.email_check).toMatchObject({ pattern: "first", attempt: 2 });
    await age(id);
    const s = await findEmails(pg.ctx, CO, { approvals: NONE });
    expect(s.notSendable).toBe(1);
    expect(await get(id)).toMatchObject({ email: null, email_attempts: 3, email_outcome: "not_sendable", status: "excluded", excluded_reason: EMAIL_NOT_SENDABLE, basis_proposed: "none" });
  });

  it("catch_all is terminal at once; an invalid listed address too; an invalid pattern moves to the next", async () => {
    await setMode("fixtures");
    const catchAll = await seed({ domain: "catchall.test" });
    const listed = await seed({ name: "Ann Lee", email: "ann@nope.test", domain: "nope.test" });
    const guess = await seed({ name: "Bob Ray", domain: "nope.test" });
    const single = await seed({ name: "Cher", domain: "nope.test" });
    await findEmails(pg.ctx, CO, { approvals: NONE });
    expect(await get(catchAll)).toMatchObject({ email_attempts: 1, email_outcome: "not_sendable", status: "excluded", excluded_reason: EMAIL_NOT_SENDABLE });
    expect(await get(listed)).toMatchObject({ email_attempts: 1, email_outcome: "not_sendable", status: "excluded", excluded_reason: EMAIL_NOT_SENDABLE });
    expect(await get(guess)).toMatchObject({ email_attempts: 1, email_outcome: "pending", status: "accepted" });
    expect(await get(single)).toMatchObject({ email_attempts: 1, email_outcome: "not_sendable", status: "excluded" }); // no pattern left
  });

  it("re-judge: a tombstoned address deletes the no-email row; a suppressed one and a client are excluded, the address not kept", async () => {
    await setMode("fixtures");
    const gone = await seed({ name: "Gone Person" });
    const opted = await seed({ name: "Opt Out" });
    const client = await seed({ name: "Kay Client" });
    await pg.client.query(`INSERT INTO ${NS}.tombstones (company_id, kind, hash, reason) VALUES ($1, 'email', $2, 'erased')`, [CO, tombstoneHash("gone.person@verified.test")]);
    await pg.client.query(`INSERT INTO ${NS}.suppressed_addresses (company_id, email, sender_key, reason, source, suppressed_at) VALUES ($1, 'opt.out@verified.test', 'own', 'unsubscribe', 'campaigns', now())`, [CO]);
    await pg.client.query(`INSERT INTO ${NS}.crm_contacts (id, company_id, name, emails, phones, lifecycle, tags, account_ids, updated_at) VALUES ($1, $2, 'C', $3, '{}', 'client', '{}', '{}', now())`, [randomUUID(), CO, ["kay.client@verified.test"]]);
    const s = await findEmails(pg.ctx, CO, { approvals: NONE });
    expect(s.excluded).toEqual({ tombstoned: 1, suppressed: 1, client: 1 });
    expect(await get(gone)).toBeUndefined();
    expect(await get(opted)).toMatchObject({ status: "excluded", excluded_reason: "suppressed", email: null, email_attempts: 0 }); // no call, so no attempt
    expect(await get(client)).toMatchObject({ status: "excluded", excluded_reason: "client", email: null });
  });

  it("a candidates_icp_email conflict excludes the row as duplicate and does not throw", async () => {
    await setMode("fixtures");
    await seed({ name: "Other", email: "jane.doe@verified.test", status: "scored" });
    const id = await seed();
    const s = await findEmails(pg.ctx, CO, { approvals: NONE });
    expect(s.excluded).toEqual({ duplicate: 1 });
    expect(await get(id)).toMatchObject({ status: "excluded", excluded_reason: "duplicate", email: null, email_attempts: 1 });
  });

  it("the re-judge write is conditional on status accepted and email_attempts = n", async () => {
    const id = await seed();
    const icp = (await getIcp(pg.ctx, CO, icpId))!;
    const c = { id, icpId, email: "jane.doe@verified.test", personName: "Jane Doe", orgDomain: "verified.test", country: "GB", entityType: "company", createdAt: new Date().toISOString() };
    const outcome = judgeCandidate(c, icp, await readFilterFacts(pg.ctx, CO, icpId, [c]));
    expect(outcome).toEqual({ keep: true, basis: "legitimate_interest" });
    await pg.client.query(`UPDATE ${NS}.candidates SET email_attempts = 1 WHERE id = $1`, [id]); // another run counted meanwhile
    expect(await writeRejudged(pg.ctx, CO, { id, email: null }, 0, c.email, outcome, {})).toBe("moved");
    await pg.client.query(`UPDATE ${NS}.candidates SET status = 'rejected' WHERE id = $1`, [id]); // a person rejected it
    expect(await writeRejudged(pg.ctx, CO, { id, email: null }, 1, c.email, outcome, {})).toBe("moved");
    expect(await get(id)).toMatchObject({ email: null, status: "rejected", email_attempts: 1 });
  });

  it("fixtures: a row whose address is not under .test is left untouched, and does not fill the batch", async () => {
    await setMode("fixtures");
    const real = [
      await seed({ name: "Real Owner", email: "owner@realpractice.co.za", domain: "realpractice.co.za" }),
      await seed({ name: "Real Guess", domain: "realpractice.co.za" }),
      await seed({ name: "Near Miss", domain: "contest" }),
      await seed({ name: "Path Trick", domain: "https://real.co.za/x.test" }),
      await seed({ name: "Listed Real", email: "real@practice.co.za", domain: "verified.test" }),
    ];
    const before = await Promise.all(real.map(get));
    const fixture = await seed({ domain: "https://www.Verified.test/team" });
    expect(await findEmails(pg.ctx, CO, { approvals: NONE, batch: 1 })).toMatchObject({ checked: 1, verified: 1 });
    expect(await get(fixture)).toMatchObject({ email: "jane.doe@verified.test" });
    expect(await findEmails(pg.ctx, CO, { approvals: NONE })).toMatchObject({ checked: 0, notSendable: 0, excluded: {} });
    expect(await Promise.all(real.map(get))).toEqual(before);
    expect(before[0]).toMatchObject({ status: "accepted", email_attempts: 0, email_outcome: null });
  });

  it("fixtures switched on after the rows were read: a real address is still not answered", async () => {
    await setMode("live");
    const id = await seed({ email: "owner@realpractice.co.za" });
    let reads = 0;
    const ctx = { ...pg.ctx, db: { ...pg.ctx.db, query: async (sql: string, p?: unknown[]) => { if (sql.includes("company_settings") && ++reads === 2) await setMode("fixtures"); return pg.ctx.db.query(sql, p); } } } as unknown as PluginContext;
    expect(await findEmails(ctx, CO, { approvals: NONE })).toMatchObject({ checked: 0 });
    expect(reads).toBe(2);
    expect(await get(id)).toMatchObject({ status: "accepted", email_attempts: 0 });
  });

  it("the job: one company that throws does not stop the next one", async () => {
    await setMode("fixtures");
    const other = await seed({ name: "Other Person" });
    const id = await seed();
    const approvals: FinderDeps["approvals"] = async () => ({ ok: true, approvals: [] });
    await pg.client.query(`INSERT INTO ${NS}.icps SELECT (jsonb_populate_record(i, '{"id":"icp-co0","company_id":"co-0"}'::jsonb)).* FROM ${NS}.icps i`);
    await pg.client.query(`UPDATE ${NS}.candidates SET company_id = 'co-0', icp_id = 'icp-co0' WHERE id = $1`, [other]);
    await pg.client.query(`INSERT INTO ${NS}.company_settings (company_id, key, value, set_by) VALUES ('co-0', 'nativeDiscovery', '"fixtures"'::jsonb, 'user:u')`);
    const ctx = { ...pg.ctx, db: { ...pg.ctx.db, execute: async (sql: string, p?: unknown[]) => { if (p?.[0] === "co-0") throw new Error("db down"); return pg.ctx.db.execute(sql, p); } } } as unknown as PluginContext;
    expect(await runFinderTick(ctx, { approvals })).toMatchObject({ companies: 2, refused: 1, verified: 1 });
    expect(await get(id)).toMatchObject({ email_outcome: "verified" });
  });

  it("a failed filter read leaves the row for later and calls nothing", async () => {
    await setMode("fixtures");
    for (const needle of [`${NS}.tombstones`, `${NS}.suppressed_addresses`, `${NS}.suppressed_domains`, `${NS}.crm_contacts`, "icp_id <> $2", `${NS}.icps`]) {
      await pg.reset();
      icpId = ((await runProspectingTool(pg.ctx, "create-icp", { name: "Dentists", markets: ["GB"] }, run())).data as { icp: { id: string } }).icp.id;
      await setMode("fixtures");
      const id = await seed();
      const ctx = { ...pg.ctx, db: { ...pg.ctx.db, query: async (sql: string, p?: unknown[]) => { if (sql.includes(needle) && !sql.includes("email_checked_at")) throw new Error("db down"); return pg.ctx.db.query(sql, p); } } } as unknown as PluginContext;
      const s = await findEmails(ctx, CO, { approvals: NONE });
      expect(s, needle).toMatchObject({ checked: 0, later: 1 });
      expect(await get(id), needle).toMatchObject({ email: null, email_attempts: 0, status: "accepted" });
    }
  });

  it("the accepted-row read throws: refused, nothing called", async () => {
    await setMode("fixtures");
    await seed();
    const ctx = { ...pg.ctx, db: { ...pg.ctx.db, query: async (sql: string, p?: unknown[]) => { if (sql.includes("email_checked_at")) throw new Error("db down"); return pg.ctx.db.query(sql, p); } } } as unknown as PluginContext;
    expect((await findEmails(ctx, CO, { approvals: NONE })).refused).toMatch(/accepted rows could not be read/);
  });
});

describe.skipIf(!available)("the freeze", () => {
  const pending: FinderDeps["approvals"] = async () => ({ ok: true, approvals: [{ icpId, approvalId: APPROVAL }] });

  it("skips an ICP with a pending approval and works on the others", async () => {
    await setMode("fixtures");
    const frozen = await seed();
    const otherIcp = ((await runProspectingTool(pg.ctx, "create-icp", { name: "Vets", markets: ["GB"] }, run())).data as { icp: { id: string } }).icp.id;
    const open = await seed({ icp: otherIcp });
    const s = await findEmails(pg.ctx, CO, { approvals: pending });
    expect(s).toMatchObject({ frozen: 1, verified: 1 });
    expect(await get(frozen)).toMatchObject({ email: null, email_attempts: 0 });
    expect(await get(open)).toMatchObject({ email: "jane.doe@verified.test" });
  });

  it("the approvals read fails, or the promotion read throws: the company is skipped", async () => {
    await setMode("fixtures");
    const id = await seed();
    const failed: FinderDeps["approvals"] = async (): Promise<ApprovalsRead> => ({ ok: false, reason: "no_ack" });
    expect((await findEmails(pg.ctx, CO, { approvals: failed })).refused).toMatch(/no_ack/);
    expect((await findEmails(pg.ctx, CO, { approvals: async () => { throw new Error("emit failed"); } })).refused).toMatch(/emit failed/);
    const ctx = { ...pg.ctx, db: { ...pg.ctx.db, query: async (sql: string, p?: unknown[]) => { if (sql.includes("DISTINCT promotion_approval")) throw new Error("db down"); return pg.ctx.db.query(sql, p); } } } as unknown as PluginContext;
    expect((await findEmails(ctx, CO, { approvals: pending })).refused).toMatch(/promotion read failed/);
    // Without a Campaigns client registered (no setup), the default read is a refusal too.
    expect((await findEmails(pg.ctx, CO)).refused).toMatch(/could not be read from Campaigns/);
    expect(await get(id)).toMatchObject({ email: null, email_attempts: 0 });
  });

  it("pg: the finder runs between approve and promote, and the promotion still binds; without the freeze it would not", async () => {
    await setMode("fixtures");
    const a = await seed({ name: "Ann Lee", email: "ann@verified.test" });
    const b = await seed({ name: "Bob Ray", email: "bob@verified.test" });
    // Checked before approval: only verified rows are in a tranche (G2, W2-14). Then one more is accepted.
    expect(await findEmails(pg.ctx, CO, { approvals: NONE })).toMatchObject({ verified: 2 });
    const noEmail = await seed({ name: "Jane Doe" });
    const approved = (await trancheSnapshot(pg.ctx, CO, icpId))!.tranche.hash;
    // Approved; the finder runs before promotion. The ICP is frozen: not one row of it changes.
    const s = await findEmails(pg.ctx, CO, { approvals: pending });
    expect(s).toMatchObject({ frozen: 1, checked: 0 });
    const promotion = await promoteTranche(pg.ctx, CO, { icpId, approvalId: APPROVAL, trancheHash: approved });
    expect(promotion.total).toBe(2);
    expect((await get(a))!.status).toBe("promoting");
    expect((await get(b))!.status).toBe("promoting");
    expect(await get(noEmail)).toMatchObject({ status: "accepted", email: null });
    // Bound now: the ICP thaws and the finder reaches the row promotion left accepted.
    expect(await findEmails(pg.ctx, CO, { approvals: pending })).toMatchObject({ frozen: 0, verified: 1 });

    // Negative control: the same story without the freeze changes the tranche, and promotion refuses.
    await pg.client.query(`UPDATE ${NS}.candidates SET status = 'accepted', promotion_approval = NULL, promotion_key = NULL, email = NULL, email_status = 'unknown', email_outcome = NULL, email_attempts = 0, email_checked_at = NULL WHERE id = $1`, [noEmail]);
    await pg.client.query(`UPDATE ${NS}.candidates SET status = 'accepted', promotion_approval = NULL, promotion_key = NULL WHERE id = ANY($1)`, [[a, b]]);
    await findEmails(pg.ctx, CO, { approvals: NONE });
    await expect(promoteTranche(pg.ctx, CO, { icpId, approvalId: "other-approval", trancheHash: approved })).rejects.toThrow("tranche_changed");
  });
});

describe.skipIf(!available)("live: MillionVerifier behind G4 and the spend ledger (fake transport)", () => {
  beforeEach(async () => {
    if (!available) return;
    await setMode("live");
    await setSpendCap(pg.ctx, CO, "user:owner", { capCents: 95_000 });
  });

  it("verified: one credit reserved and settled, provenance names millionverifier; the key is only in the URL", async () => {
    const id = await seed();
    const mv = fakeMv();
    const s = await findEmails(liveCtx(LIVE_CONFIG), CO, { approvals: NONE, transport: mv.transport });
    expect(s).toMatchObject({ verified: 1 });
    expect(mv.urls[0]).toBe(`https://api.millionverifier.com/api/v3/credits?api=${KEY}`);
    expect(mv.urls[1]).toBe(`https://api.millionverifier.com/api/v3/?api=${KEY}&email=jane.doe%40verified.test&timeout=20`);
    expect(await ledger()).toEqual([{ source_key: MV_SOURCE_KEY, status: "settled", reserved_cents: 8, settled_cents: 8 }]);
    expect((await get(id))!.provenance.email_check).toEqual(expect.objectContaining({ verifier: "millionverifier", result: "ok", quality: "good", role: false, free: false, subresult: "ok" }));
    expect(JSON.stringify(await get(id))).not.toContain(KEY);
  });

  it("an address or person the rules exclude is never sent to the verifier: 0 calls, 0 ledger rows, no attempt", async () => {
    const rows: Array<[string, string, string]> = []; // id, reason, listed or pattern
    for (const listed of [true, false]) {
      const kind = listed ? "listed" : "pattern";
      const add = async (who: string, domain: string, reason: string) => rows.push([await seed({ name: `${who} ${kind}`, email: listed ? `${who}.${kind}@${domain}` : null, domain }), reason, kind]);
      await add("tomb", "smile.test", "tombstoned");
      await add("opted", "smile.test", "suppressed");
      await add("domain", "blocked.test", "domain_suppressed");
      await add("client", "smile.test", "client");
      await pg.client.query(`INSERT INTO ${NS}.tombstones (company_id, kind, hash, reason) VALUES ($1, 'email', $2, 'erased')`, [CO, tombstoneHash(`tomb.${kind}@smile.test`)]);
      await pg.client.query(`INSERT INTO ${NS}.suppressed_addresses (company_id, email, sender_key, reason, source, suppressed_at) VALUES ($1, $2, 'own', 'unsubscribe', 'campaigns', now())`, [CO, `opted.${kind}@smile.test`]);
      await pg.client.query(`INSERT INTO ${NS}.crm_contacts (id, company_id, name, emails, phones, lifecycle, tags, account_ids, updated_at) VALUES ($1, $2, 'C', $3, '{}', 'customer', '{}', '{}', now())`, [randomUUID(), CO, [`client.${kind}@smile.test`]]);
    }
    await pg.client.query(`INSERT INTO ${NS}.suppressed_domains (company_id, domain, sender_key, reason, source, suppressed_at) VALUES ($1, 'blocked.test', 'own', 'manual', 'campaigns', now())`, [CO]);
    const mv = fakeMv({ result: () => ({ result: "unknown" }) });
    const s = await findEmails(liveCtx(LIVE_CONFIG), CO, { approvals: NONE, transport: mv.transport });
    expect(s).toMatchObject({ checked: 0, excluded: { tombstoned: 2, suppressed: 2, domain_suppressed: 2, client: 2 } });
    expect(mv.verifyCalls()).toBe(0);
    expect(await ledger()).toEqual([]);
    for (const [id, reason, kind] of rows) {
      const r = await get(id);
      if (reason === "tombstoned" && kind === "pattern") expect(r).toBeUndefined();
      else expect(r, `${kind} ${reason}`).toMatchObject({ status: "excluded", excluded_reason: reason, email_attempts: 0 });
      if (reason === "tombstoned" && r) expect(r).toMatchObject({ person_name: null, title: null });
    }
  });

  it("a person tombstone deletes the no-email row before any call", async () => {
    const id = await seed({ domain: "smile.test" });
    await pg.client.query(`INSERT INTO ${NS}.tombstones (company_id, kind, hash, reason) VALUES ($1, 'person', $2, 'purged')`, [CO, personHash("Jane Doe", "smile.test")]);
    const mv = fakeMv();
    expect(await findEmails(liveCtx(LIVE_CONFIG), CO, { approvals: NONE, transport: mv.transport })).toMatchObject({ checked: 0, excluded: { tombstoned: 1 } });
    expect(mv.verifyCalls()).toBe(0);
    expect(await ledger()).toEqual([]);
    expect(await get(id)).toBeUndefined();
  });

  it("an error answer or a non-200 is released and is not an attempt; a transport throw is settled (over-count) and not an attempt", async () => {
    const id = await seed();
    let answer: Record<string, unknown> | "throw" | 503 = { result: "", error: "Insufficient credits" };
    const mv = fakeMv({ result: () => answer });
    await findEmails(liveCtx(LIVE_CONFIG), CO, { approvals: NONE, transport: mv.transport });
    expect(await get(id)).toMatchObject({ email_attempts: 0, status: "accepted" });
    await age(id);
    answer = 503;
    await findEmails(liveCtx(LIVE_CONFIG), CO, { approvals: NONE, transport: mv.transport });
    await age(id);
    answer = "throw";
    await findEmails(liveCtx(LIVE_CONFIG), CO, { approvals: NONE, transport: mv.transport });
    expect(await get(id)).toMatchObject({ email_attempts: 0, status: "accepted" });
    expect((await ledger()).map((l) => l.status)).toEqual(["released", "released", "settled"]);
  });

  it("G4: a missing key, a text key, a failed config or secret read, no rate, a failed credits read or 0 credits refuse; nothing is verified", async () => {
    const id = await seed();
    const cases: Array<[string, PluginContext, ReturnType<typeof fakeMv>, RegExp]> = [
      ["no key", liveCtx({ millionVerifier: { zarPerUsd: 18.5, fxDate: "2026-12-22" } }), fakeMv(), /not set/],
      ["text key", liveCtx({ millionVerifier: { apiKey: KEY, zarPerUsd: 18.5, fxDate: "2026-12-22" } }), fakeMv(), /secret ref/],
      ["config throws", liveCtx(LIVE_CONFIG, { configThrows: true }), fakeMv(), /settings could not be read/],
      ["secret throws", liveCtx(LIVE_CONFIG, { secretThrows: true }), fakeMv(), /secret could not be read/],
      ["no rate", liveCtx({ millionVerifier: { apiKey: LIVE_CONFIG.millionVerifier.apiKey } }), fakeMv(), /rate is not set/],
      ["credits throw", liveCtx(LIVE_CONFIG), fakeMv({ credits: "fail" }), /credits read failed/],
      ["credits 500", liveCtx(LIVE_CONFIG), fakeMv({ credits: 500 }), /credits read failed/],
      ["0 credits", liveCtx(LIVE_CONFIG), fakeMv({ credits: 0 }), /0 credits/],
    ];
    for (const [name, ctx, mv, why] of cases) {
      const s = await findEmails(ctx, CO, { approvals: NONE, transport: mv.transport });
      expect(s.refused, name).toMatch(why);
      expect(s.refused, name).not.toContain(KEY);
      expect(mv.verifyCalls(), name).toBe(0);
    }
    expect(await get(id)).toMatchObject({ email_attempts: 0, email_checked_at: null });
    expect(await ledger()).toEqual([]);
  });

  it("the pilot cap refuses the call before it is made; a cap read that throws refuses too", async () => {
    await seed();
    await setSpendCap(pg.ctx, CO, "user:owner", { capCents: 0 });
    const mv = fakeMv();
    expect((await findEmails(liveCtx(LIVE_CONFIG), CO, { approvals: NONE, transport: mv.transport })).refused).toMatch(/spend cap/);
    expect(mv.verifyCalls()).toBe(0);
    expect((await ledger()).map((l) => l.status)).toEqual(["refused"]);
    await setSpendCap(pg.ctx, CO, "user:owner", { capCents: 95_000 });
    const base = liveCtx(LIVE_CONFIG);
    const ctx = { ...base, db: { ...pg.ctx.db, execute: async (sql: string, p?: unknown[]) => { if (sql.includes("INSERT INTO") && sql.includes("spend_ledger")) throw new Error("db down"); return pg.ctx.db.execute(sql, p); } } } as unknown as PluginContext;
    expect((await findEmails(ctx, CO, { approvals: NONE, transport: mv.transport })).refused).toMatch(/db down/);
    expect(mv.verifyCalls()).toBe(0);
  });
});
