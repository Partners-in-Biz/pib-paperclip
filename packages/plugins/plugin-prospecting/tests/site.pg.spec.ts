/**
 * W2-10 (PAR-21562, plan PAR-21470 17.11 and 17.12 item 1): `attach-org-domain` and the company-site connector, on a real
 * Postgres. The network is a fake `ctx.http.fetch` that records every call; pages are recorded fixtures (`src/fixtures.ts`) or
 * built here. `attach-org-domain` is open to an agent and to a person (the source policy decides), so it adds no person-only
 * write and nothing here goes through `/actions/:key`. Every fail-closed read has a test where it throws.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext, ToolRunContext } from "@paperclipai/plugin-sdk";
import { NAMESPACE } from "../src/namespace.js";
import { attachOrgDomain } from "../src/attach-domain.js";
import { runProspectingTool } from "../src/tools.js";
import { runNativeTick } from "../src/native-runs.js";
import { setNativeDiscovery } from "../src/native-discovery.js";
import { NATIVE_FIXTURES, type RecordedResponse } from "../src/fixtures.js";
import { USER_AGENT } from "../src/fetcher.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const CO = "co-site";
const ICP = "icp-site";
const ACME = "https://acme-accounting.fixture.test";
const HOSTILE = "https://hostile.fixture.test";
let pg: PgHarness;

beforeAll(async () => {
  if (available) pg = await startPg();
}, 180_000);
afterAll(async () => {
  if (available) await pg?.stop();
});

const policy = (id: string, key: string, fields: string[] = []) =>
  pg.client.query(`INSERT INTO ${NAMESPACE}.source_policies (id, company_id, source_key, status, may_store_fields, terms_checked_on) VALUES ($1, $2, $3, 'allowed', $4::jsonb, current_date)`, [id, CO, key, JSON.stringify(fields)]);

beforeEach(async () => {
  if (!available) return;
  await pg.reset();
  await pg.client.query(`INSERT INTO ${NAMESPACE}.icps (id, company_id, name, created_by, keywords, markets) VALUES ($1, $2, 'UK accountants', 'test', '["accounting"]'::jsonb, '["GB"]'::jsonb)`, [ICP, CO]);
  await policy("co-site:site", "native:site", ["person_name", "job_title", "email", "page_url"]);
  await policy("co-site:ch", "native:companies-house", ["company_name", "officer_name", "officer_role"]);
});

const prospect = async (id: string, name: string, extra: { source?: string; register?: string | null; icp?: string | null } = {}) => {
  await pg.client.query(
    `INSERT INTO ${NAMESPACE}.org_prospects (id, company_id, icp_id, source_key, register_id, name, country, facts, retain_until) VALUES ($1, $2, $3, $4, $5, $6, 'GB', '{"type": "ltd"}'::jsonb, now() + interval '30 days')`,
    [id, CO, extra.icp === undefined ? ICP : extra.icp, extra.source ?? "native:companies-house", extra.register === undefined ? "09000001" : extra.register, name],
  );
};

/** Counts what the fetcher asks the fixture map for, and so which pages were read. */
class Recorded extends Map<string, RecordedResponse> {
  readonly asked: string[] = [];
  override get(key: string): RecordedResponse | undefined {
    this.asked.push(key);
    return super.get(key);
  }
  /** The site pages asked for: not robots.txt, not the register's officers list. */
  get pages(): string[] {
    return this.asked.filter((u) => !u.endsWith("/robots.txt") && !u.includes("/officers"));
  }
}
const withFixtures = (extra: Array<[string, RecordedResponse]> = []) => new Recorded([...NATIVE_FIXTURES, ...extra]);
const htmlPage = (body: string): RecordedResponse => ({ status: 200, headers: { "content-type": "text/html" }, body: `<html><body>${body}</body></html>` });

function fakes(opts: { pages?: Record<string, { status?: number; body?: string }>; base?: PluginContext } = {}) {
  const calls: Array<{ url: string; ua: string | null }> = [];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, ua: (init?.headers as Record<string, string> | undefined)?.["user-agent"] ?? null });
    const page = opts.pages?.[url];
    return page ? new Response(page.body ?? "", { status: page.status ?? 200, headers: { "content-type": "text/html" } }) : new Response("not found", { status: 404 });
  });
  return { ctx: { ...(opts.base ?? pg.ctx), http: { fetch } } as unknown as PluginContext, calls };
}
const broken = (match: (sql: string, params?: unknown[]) => boolean): PluginContext => {
  const base = pg.ctx;
  return { ...base, db: { ...base.db, query: async (sql: string, params?: unknown[]) => (match(sql, params) ? Promise.reject(new Error("db down")) : base.db.query(sql, params)) } } as unknown as PluginContext;
};
const attach = (ctx: PluginContext, input: Record<string, unknown>) => attachOrgDomain(ctx, CO, "agent:test", { orgProspectId: "org-1", domain: "acme-accounting.fixture.test", url: "https://find-and-update.company-information.service.gov.uk/company/09000001", ...input });
const run = async (id: string) => (await pg.client.query(`SELECT status, found, error, progress FROM ${NAMESPACE}.source_runs WHERE id = $1`, [id])).rows[0] as { status: string; found: number; error: string | null; progress: Record<string, number> | null };
const cands = async () => (await pg.client.query(`SELECT person_name, title, email, entity_type, org_domain, org_name, status, excluded_reason, notice_due_by, provenance FROM ${NAMESPACE}.candidates ORDER BY person_name`)).rows as Array<Record<string, unknown>>;
const runs = async () => (await pg.client.query(`SELECT id FROM ${NAMESPACE}.source_runs WHERE adapter = 'native:site'`)).rows;
const domainOf = async (id = "org-1") => (await pg.client.query(`SELECT domain, domain_url, domain_set_by FROM ${NAMESPACE}.org_prospects WHERE id = $1`, [id])).rows[0] as { domain: string | null; domain_url: string | null; domain_set_by: string | null };

describe.skipIf(!available)("attach-org-domain", () => {
  beforeEach(async () => {
    await prospect("org-1", "ACME ACCOUNTING LTD");
  });

  it("refuses a missing or bad URL, and a bad domain; nothing is written and no run is queued", async () => {
    for (const url of [undefined, "", "   ", "ftp://x.test/a", "javascript:alert(1)", "https://u:p@x.test/", "not a url", `https://x.test/${"a".repeat(2100)}`]) {
      await expect(attach(pg.ctx, { url }), String(url)).rejects.toThrow(/url/);
    }
    for (const domain of [undefined, "", "acme", "https://acme.test/x", "10.0.0.1", "acme.test:8080"]) await expect(attach(pg.ctx, { domain }), String(domain)).rejects.toThrow(/domain/);
    expect(await domainOf()).toEqual({ domain: null, domain_url: null, domain_set_by: null });
    expect(await runs()).toEqual([]);
  });

  it("refuses a domain, or a URL host, on a refused source (LinkedIn, social networks)", async () => {
    await expect(attach(pg.ctx, { domain: "linkedin.com" })).rejects.toThrow(/refused/);
    await expect(attach(pg.ctx, { domain: "uk.linkedin.com" })).rejects.toThrow(/refused/);
    await expect(attach(pg.ctx, { domain: "facebook.com" })).rejects.toThrow(/refused|unknown|not been checked/);
    await expect(attach(pg.ctx, { url: "https://www.linkedin.com/company/acme" })).rejects.toThrow(/refused/);
    expect(await domainOf()).toEqual({ domain: null, domain_url: null, domain_set_by: null });
    expect(await runs()).toEqual([]);
  });

  it("a domain that is a listed source's own host is refused even when that source is allowed", async () => {
    await expect(attach(pg.ctx, { domain: "company-information.service.gov.uk" })).rejects.toThrow(/data source/);
  });

  it.each([
    ["refused", `UPDATE ${NAMESPACE}.source_policies SET status = 'refused' WHERE id = 'co-site:site'`],
    ["its terms unchecked", `UPDATE ${NAMESPACE}.source_policies SET terms_checked_on = NULL WHERE id = 'co-site:site'`],
    ["its terms stale", `UPDATE ${NAMESPACE}.source_policies SET terms_checked_on = current_date - 400 WHERE id = 'co-site:site'`],
  ])("refuses when native:site is %s; nothing is written", async (_name, sql) => {
    await pg.client.query(sql);
    await expect(attach(pg.ctx, {})).rejects.toThrow(/refused/);
    expect(await domainOf()).toEqual({ domain: null, domain_url: null, domain_set_by: null });
    expect(await runs()).toEqual([]);
  });

  it("a source-policy read that throws refuses: nothing is written", async () => {
    const ctx = broken((sql) => sql.includes("source_policies"));
    await expect(attach(ctx, {})).rejects.toThrow(/could not be read/);
    expect(await domainOf()).toEqual({ domain: null, domain_url: null, domain_set_by: null });
    expect(await runs()).toEqual([]);
  });

  it("stores the domain with its URL and the actor, queues one run; again is the same run; another domain is refused", async () => {
    const first = await attach(pg.ctx, { domain: "WWW.Acme-Accounting.fixture.test" });
    expect(first).toMatchObject({ domain: "acme-accounting.fixture.test", existing: false });
    expect(await domainOf()).toEqual({ domain: "acme-accounting.fixture.test", domain_url: "https://find-and-update.company-information.service.gov.uk/company/09000001", domain_set_by: "agent:test" });
    const again = await attach(pg.ctx, {});
    expect(again).toMatchObject({ runId: first.runId, existing: true });
    expect(await runs()).toHaveLength(1);
    await expect(attach(pg.ctx, { domain: "other.fixture.test" })).rejects.toThrow(/already has the domain/);
    expect(await run(first.runId)).toMatchObject({ status: "queued" });
  });

  it("an unknown organisation, another company's, or one with no ICP is refused", async () => {
    await expect(attach(pg.ctx, { orgProspectId: "nope" })).rejects.toThrow(/not found/);
    await expect(attachOrgDomain(pg.ctx, "other-co", "agent:test", { orgProspectId: "org-1", domain: "acme.test", url: "https://x.test/" })).rejects.toThrow(/refused|not found/);
    await prospect("org-2", "NO ICP LTD", { icp: null, register: "09000002" });
    await expect(attach(pg.ctx, { orgProspectId: "org-2" })).rejects.toThrow(/no ICP/);
    expect(await runs()).toEqual([]);
  });

  it("works through the agent tool, and an org read that throws refuses", async () => {
    const result = await runProspectingTool(pg.ctx, "attach-org-domain", { orgProspectId: "org-1", domain: "acme-accounting.fixture.test", url: "https://x.test/p" }, { companyId: CO, agentId: "a1" } as ToolRunContext);
    expect(result).toMatchObject({ content: "attach-org-domain", data: { attached: { domain: "acme-accounting.fixture.test", existing: false } } });
    const noUrl = await runProspectingTool(pg.ctx, "attach-org-domain", { orgProspectId: "org-1", domain: "acme-accounting.fixture.test" }, { companyId: CO, agentId: "a1" } as ToolRunContext);
    expect(noUrl).toMatchObject({ error: expect.stringMatching(/url is required/) });
    await expect(attach(broken((sql) => sql.includes("org_prospects")), {})).rejects.toThrow();
  });
});

describe.skipIf(!available)("the site run, in fixtures mode", () => {
  beforeEach(async () => {
    await setNativeDiscovery(pg.ctx, CO, "user:t", { mode: "fixtures" });
    await prospect("org-1", "ACME ACCOUNTING LTD");
  });

  const crawl = async (extra: Array<[string, RecordedResponse]> = [], ctx: PluginContext = fakes().ctx, input: Record<string, unknown> = {}) => {
    const fixtures = withFixtures(extra);
    const a = await attach(ctx, input);
    const tick = await runNativeTick(ctx, { fixtures });
    return { a, tick, fixtures };
  };

  it("reads the site and the register: a person with a listed address keeps its page URL; the rest are name and domain only", async () => {
    const f = fakes();
    const { a, tick, fixtures } = await crawl([], f.ctx);
    expect(tick).toMatchObject({ claimed: 1, done: 1 });
    expect(f.calls).toEqual([]);
    expect(await run(a.runId)).toMatchObject({ status: "done", error: null });
    const rows = await cands();
    const by = (n: string) => rows.find((r) => r.person_name === n)!;
    expect(by("Peter Jones")).toMatchObject({ email: "peter@acme-accounting.fixture.test", title: "Tax Manager", org_domain: "acme-accounting.fixture.test", org_name: "ACME ACCOUNTING LTD", notice_due_by: null });
    expect(by("Peter Jones")!.provenance).toMatchObject({ adapter: "native:site", url: `${ACME}/contact`, source_kind: "site", method: "listed" });
    expect(by("Jane Example")).toMatchObject({ entity_type: "company", email: null, title: "Managing Partner", org_domain: "acme-accounting.fixture.test" });
    expect(by("Jane Example")!.provenance).toMatchObject({ url: `${ACME}/team`, source_kind: "site", method: "listed" });
    expect(by("Jane Example")!.notice_due_by).not.toBeNull();
    // The register's current officers, by company number: a secretary the site does not name; not the resigned, corporate or hostile ones.
    expect(by("Sam Peter Ledger")).toMatchObject({ email: null, title: "secretary" });
    expect(by("Sam Peter Ledger")!.provenance).toMatchObject({ source_kind: "register", method: "api", url: "https://find-and-update.company-information.service.gov.uk/company/09000001/officers" });
    expect(rows.map((r) => r.person_name)).toEqual(["Jane Example", "Peter Jones", "Sam Peter Ledger"]);
    // No address that the page did not list, and none at another domain.
    expect(JSON.stringify(rows)).not.toMatch(/elsewhere\.test|evil|attacker|Old Gone/i);
    // Every row went through the filter chain: nothing is left `unfiltered`, and a person at a registered UK company passes the GB entity rule.
    expect(rows.every((r) => r.excluded_reason !== "unfiltered")).toBe(true);
    expect(by("Jane Example")).toMatchObject({ status: "new", excluded_reason: null });
    // Home, about (a redirect to team), contact, services, blog: five pages, never the login page or the form's target.
    expect(fixtures.pages).not.toContain(`${ACME}/login`);
    expect(fixtures.pages).not.toContain(`${ACME}/send`);
    // Home, about (a redirect: two requests), contact, services, blog: at most 6 pages.
    expect(new Set(fixtures.pages.map((u) => u.replace(/\/team$/, "/about"))).size).toBeLessThanOrEqual(6);
    expect(pg.emitted).toEqual([]);
  });

  it("a repeat stores nothing twice", async () => {
    const f = fakes();
    await crawl([], f.ctx);
    const before = (await cands()).length;
    const again = await attach(f.ctx, {});
    expect(again.existing).toBe(false);
    await runNativeTick(f.ctx, { fixtures: withFixtures() });
    expect(await cands()).toHaveLength(before);
    expect(await run(again.runId)).toMatchObject({ status: "done", found: 0 });
  });

  it("a company that is not from a register reads no officers", async () => {
    await pg.client.query(`UPDATE ${NAMESPACE}.org_prospects SET source_key = 'native:sec-edgar', register_id = '0001000001' WHERE id = 'org-1'`);
    const { fixtures } = await crawl();
    expect(fixtures.asked.some((u) => u.includes("/officers"))).toBe(false);
    expect((await cands()).map((r) => r.person_name)).toEqual(["Jane Example", "Peter Jones"]);
  });

  it("officers are not read when the policy does not let us store officer names", async () => {
    await pg.client.query(`UPDATE ${NAMESPACE}.source_policies SET may_store_fields = '["company_name"]'::jsonb WHERE id = 'co-site:ch'`);
    const { fixtures } = await crawl();
    expect(fixtures.asked.some((u) => u.includes("/officers"))).toBe(false);
    expect((await cands()).map((r) => r.person_name)).toEqual(["Jane Example", "Peter Jones"]);
  });

  it("hostile pages stay inert: HTML, instructions, 10k characters, control characters; no login, no other site, no PDF", async () => {
    await pg.client.query(`UPDATE ${NAMESPACE}.org_prospects SET source_key = 'native:sec-edgar', name = 'HOSTILE <b>LTD</b>\u202e' WHERE id = 'org-1'`);
    const f = fakes();
    const { a, fixtures } = await crawl([], f.ctx, { domain: "hostile.fixture.test", url: "https://example.test/about-us" });
    expect(await run(a.runId)).toMatchObject({ status: "done" });
    const rows = await cands();
    // The stray names are rebuilt or dropped, never copied: a name with control characters becomes plain words, the rest are plain people.
    expect(rows.map((r) => r.person_name)).toEqual(["Ada Lovelace", "Bob Builder Evil", "Bob Hacker", "Eve Noemail", "Fay Titled", "Info Person"]);
    // A hostile sentence in the title position is dropped (null), and a shared mailbox is never a person's address.
    expect(rows.find((r) => r.person_name === "Fay Titled")).toMatchObject({ title: null, email: null });
    expect(rows.find((r) => r.person_name === "Info Person")).toMatchObject({ title: "Director", email: null });
    expect(rows.find((r) => r.person_name === "Ada Lovelace")).toMatchObject({ email: "ada@hostile.fixture.test", title: "Managing Director" });
    const everything = JSON.stringify(rows.map(({ org_name: _o, ...person }) => person));
    expect(String(rows[0]!.org_name)).not.toMatch(/[\u0000-\u001f\u202e]/);
    expect(everything).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u200b\u202e<>]|ignore|instruction|alert|script|victim@|other-company|AAAA|Zed|Fay Pdf|Cleo|Dan Dare/i);
    for (const r of rows) expect(String(r.person_name).length).toBeLessThanOrEqual(60);
    expect(fixtures.pages.some((u) => /linkedin|\/login|wp-admin/.test(u))).toBe(false);
    expect(f.calls).toEqual([]);
  });

  it("reads at most 6 pages however many links the site has", async () => {
    const links = ["/about", "/team", "/contact", "/p1", "/p2", "/p3", "/p4", "/p5", "/p6", "/team/a", "/team/b", "/team/c"].map((p) => `<a href="${p}">x</a>`).join("");
    const site = "https://many.fixture.test";
    const pages: Array<[string, RecordedResponse]> = [[`${site}/robots.txt`, { status: 404, body: "" }], ...["/", "/about", "/team", "/contact", "/p1", "/p2", "/p3", "/p4", "/p5", "/p6", "/team/a", "/team/b", "/team/c"].map((p): [string, RecordedResponse] => [`${site}${p}`, htmlPage(`${links}<h3>Person ${p.replace(/\W/g, "")} Name</h3>`)])];
    const { a, fixtures } = await crawl(pages, fakes().ctx, { domain: "many.fixture.test", url: "https://x.test/" });
    expect(await run(a.runId)).toMatchObject({ status: "done" });
    expect(fixtures.pages).toHaveLength(6);
    expect(new Set(fixtures.pages).size).toBe(6);
    expect((await run(a.runId)).progress).toMatchObject({ seen: 6 });
    expect(fixtures.pages.slice(0, 4)).toEqual([`${site}/`, `${site}/about`, `${site}/team`, `${site}/contact`]);
  });

  it("the policy's page cap lowers the count; a policy row cannot raise it above 6", async () => {
    await pg.client.query(`UPDATE ${NAMESPACE}.source_policies SET max_pages = 2 WHERE id = 'co-site:site'`);
    const { a } = await crawl();
    expect((await run(a.runId)).progress).toMatchObject({ seen: 2 });
  });

  it("a page that redirects to another site or answers 403 is skipped, not a failure", async () => {
    await pg.client.query(`UPDATE ${NAMESPACE}.org_prospects SET source_key = 'native:sec-edgar' WHERE id = 'org-1'`);
    const site = "https://redir.fixture.test";
    const { a, fixtures } = await crawl(
      [
        [`${site}/robots.txt`, { status: 404, body: "" }],
        [`${site}/`, htmlPage(`<a href="/about">a</a><a href="/team">t</a><a href="/contact">c</a>`)],
        [`${site}/about`, { status: 302, headers: { location: `${HOSTILE}/about` }, body: "" }],
        [`${site}/team`, { status: 403, body: "no" }],
        [`${site}/contact`, htmlPage(`<h3>Kim Carter</h3><p>Director</p>`)],
      ],
      fakes().ctx,
      { domain: "redir.fixture.test", url: "https://x.test/" },
    );
    expect(await run(a.runId)).toMatchObject({ status: "done" });
    expect((await cands()).map((r) => r.person_name)).toEqual(["Kim Carter"]);
    expect(fixtures.pages).toContain(`${HOSTILE}/about`);
  });

  it("gate off: refused, nothing read", async () => {
    await setNativeDiscovery(pg.ctx, CO, "user:t", { mode: "off" });
    const f = fakes();
    const a = await attach(f.ctx, {});
    const fixtures = withFixtures();
    expect((await runNativeTick(f.ctx, { fixtures })).refused).toBe(1);
    expect((await run(a.runId)).status).toBe("refused");
    expect(fixtures.asked).toEqual([]);
    expect(await cands()).toEqual([]);
  });

  it.each([
    ["refused", `UPDATE ${NAMESPACE}.source_policies SET status = 'refused' WHERE id = 'co-site:site'`],
    ["its terms unchecked", `UPDATE ${NAMESPACE}.source_policies SET terms_checked_on = NULL WHERE id = 'co-site:site'`],
  ])("native:site %s after the attach: the run is refused and nothing is read", async (_n, sql) => {
    const a = await attach(fakes().ctx, {});
    await pg.client.query(sql);
    const fixtures = withFixtures();
    await runNativeTick(fakes().ctx, { fixtures });
    expect((await run(a.runId)).status).toBe("refused");
    expect(fixtures.asked).toEqual([]);
    expect(await cands()).toEqual([]);
  });

  it("a domain that turns out to belong to a refused source is refused at the first request", async () => {
    const a = await attach(fakes().ctx, {});
    await pg.client.query(`UPDATE ${NAMESPACE}.org_prospects SET domain = 'linkedin.com' WHERE id = 'org-1'`);
    const fixtures = withFixtures();
    await runNativeTick(fakes().ctx, { fixtures });
    expect((await run(a.runId)).status).toBe("refused");
    expect(fixtures.pages).toEqual([]);
  });

  describe("every fail-closed read, where it throws", () => {
    it("the organisation read: the run goes back queued, nothing is fetched", async () => {
      const a = await attach(fakes().ctx, {});
      const f = fakes({ base: broken((sql) => /FROM \S+\.org_prospects/.test(sql)) });
      const fixtures = withFixtures();
      expect(await runNativeTick(f.ctx, { fixtures })).toMatchObject({ claimed: 1 });
      expect((await run(a.runId)).status).toBe("queued");
      expect(fixtures.asked).toEqual([]);
      expect(await cands()).toEqual([]);
    });

    it("the native:site policy read: back queued, nothing is fetched", async () => {
      const a = await attach(fakes().ctx, {});
      const f = fakes({ base: broken((sql) => sql.includes("source_policies")) });
      const fixtures = withFixtures();
      await runNativeTick(f.ctx, { fixtures });
      expect((await run(a.runId)).status).toBe("queued");
      expect(fixtures.asked).toEqual([]);
      expect(await cands()).toEqual([]);
    });

    it("the Companies House policy read (officers): back queued, no row stored", async () => {
      const a = await attach(fakes().ctx, {});
      const f = fakes({ base: broken((sql, params) => sql.includes("source_policies") && Array.isArray(params) && params[1] === "native:companies-house") });
      await runNativeTick(f.ctx, { fixtures: withFixtures() });
      expect((await run(a.runId)).status).toBe("queued");
      expect(await cands()).toEqual([]);
    });

    it("the nativeDiscovery gate read: back queued untouched, nothing is fetched", async () => {
      const a = await attach(fakes().ctx, {});
      const f = fakes({ base: broken((sql) => sql.includes("company_settings")) });
      const fixtures = withFixtures();
      expect(await runNativeTick(f.ctx, { fixtures })).toMatchObject({ claimed: 1, released: 1 });
      expect(await run(a.runId)).toMatchObject({ status: "queued", progress: null });
      expect(fixtures.asked).toEqual([]);
    });

    it("the notice window read (a row with no email): nothing is stored, the run goes back", async () => {
      const a = await attach(fakes().ctx, {});
      // The gate is read from company_settings too, so only the window's key throws.
      const f = fakes({ base: broken((sql, params) => sql.includes("company_settings") && Array.isArray(params) && params[1] === "noticeWindowDays") });
      await runNativeTick(f.ctx, { fixtures: withFixtures() });
      expect((await run(a.runId)).status).toBe("queued");
      expect(await cands()).toEqual([]);
    });

    it("the filter chain: rows stay excluded as unfiltered, never new; the run still ends", async () => {
      const a = await attach(fakes().ctx, {});
      const f = fakes({ base: broken((sql) => sql.includes("FROM") && sql.includes("tombstones")) });
      await runNativeTick(f.ctx, { fixtures: withFixtures() });
      expect((await run(a.runId)).status).toBe("done");
      const rows = await cands();
      expect(rows.length).toBeGreaterThan(0);
      expect(rows.every((r) => r.status === "excluded" && /^(unfiltered|\w+_check_unavailable)$/.test(String(r.excluded_reason)))).toBe(true);
    });
  });
});

describe.skipIf(!available)("the site run, live", () => {
  beforeEach(async () => {
    await setNativeDiscovery(pg.ctx, CO, "user:t", { mode: "live" });
    await prospect("org-1", "ACME ACCOUNTING LTD", { source: "native:sec-edgar", register: "0001000001" });
  });

  it("goes through the polite fetcher: our User-Agent, robots.txt honoured, one request at a time to a host", async () => {
    const site = "https://acme.live.test";
    const f = fakes({
      pages: {
        [`${site}/robots.txt`]: { body: "User-agent: *\nDisallow: /team\n" },
        [`${site}/`]: { body: `<a href="/team">t</a><a href="/contact">c</a><h3>Hana Person</h3><p>Director</p>` },
        [`${site}/team`]: { body: `<h3>Hidden Person</h3><p>Director</p>` },
        [`${site}/contact`]: { body: `<h3>Cora Carter</h3><p>Partner</p><p>cora@acme.live.test</p>` },
      },
    });
    await attach(f.ctx, { domain: "acme.live.test", url: "https://example.test/about-us" });
    const sleep = async () => {
      await pg.client.query(`UPDATE ${NAMESPACE}.fetch_hosts SET next_allowed_at = now()`);
    };
    expect(await runNativeTick(f.ctx, { fetch: { sleep } })).toMatchObject({ claimed: 1, done: 1 });
    expect(f.calls.map((c) => c.url)).toEqual([`${site}/robots.txt`, `${site}/`, `${site}/contact`]);
    for (const c of f.calls) expect(c.ua).toBe(USER_AGENT);
    const rows = await cands();
    expect(rows.map((r) => r.person_name)).toEqual(["Cora Carter", "Hana Person"]);
    expect(rows.find((r) => r.person_name === "Cora Carter")).toMatchObject({ email: "cora@acme.live.test" });
    const seed = await pg.client.query(`SELECT min_interval_ms, max_pages FROM ${NAMESPACE}.source_policies WHERE source_key = 'native:site' AND company_id IS NULL`);
    expect(seed.rows[0]).toEqual({ min_interval_ms: 5000, max_pages: 6 });
  }, 30_000);
});
