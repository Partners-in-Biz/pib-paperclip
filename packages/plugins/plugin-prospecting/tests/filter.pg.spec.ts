/** The filter chain (W1-18) on a real Postgres: the seed-200 proof, B3 (any sender), B4 (ZA signal), B6 (clients), S6 (fail closed), dedupe. */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PluginContext, ToolRunContext } from "@paperclipai/plugin-sdk";
import { HANDOFF_EVENTS, PIB_PLUGINS, pluginEvent } from "@partnersinbiz/pib-plugin-kit";
import { tombstoneHash } from "../src/erase.js";
import { filterCandidates } from "../src/filter.js";
import { getIcp } from "../src/icps.js";
import { registerSuppressionCopy } from "../src/suppressions.js";
import { runProspectingTool } from "../src/tools.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const NS = "plugin_prospecting_8ed884ee55";
const CO = "co-1";
let pg: PgHarness;
let icpId = "";
const run = (companyId = CO): ToolRunContext => ({ companyId, agentId: "agent-1", runId: "run-1", projectId: "" }) as ToolRunContext;

beforeAll(async () => {
  if (!available) return;
  pg = await startPg();
  registerSuppressionCopy(pg.ctx);
}, 120_000);
afterAll(async () => {
  if (available) await pg?.stop();
});
beforeEach(async () => {
  if (!available) return;
  await pg.reset();
  icpId = await newIcp("Pilot", []);
});

async function newIcp(name: string, markets: string[], companyId = CO): Promise<string> {
  const r = await runProspectingTool(pg.ctx, "create-icp", { name, markets }, run(companyId));
  return (r.data as { icp: { id: string } }).icp.id;
}

interface Seed { email: string; country?: string | null; entityType?: string; orgDomain?: string | null; name?: string; icp?: string; status?: string; createdAt?: string }
async function seed(rows: Seed[], companyId = CO): Promise<void> {
  for (const r of rows) {
    await pg.client.query(
      `INSERT INTO ${NS}.candidates (id, company_id, icp_id, person_name, title, email, org_domain, country, entity_type, provenance, status, excluded_reason, created_at)
       VALUES ($1, $2, $3, $4, 'Owner', $5, $6, $7, $8, '{"url":"https://x.test/"}'::jsonb, $9, $10, $11)`,
      [randomUUID(), companyId, r.icp ?? icpId, r.name ?? "Person", r.email, r.orgDomain ?? null, r.country === undefined ? "GB" : r.country, r.entityType ?? "company", r.status ?? "excluded", (r.status ?? "excluded") === "excluded" ? "unfiltered" : null, r.createdAt ?? new Date().toISOString()],
    );
  }
}
const crmContact = (c: { email: string; lifecycle: string | null; tags?: string[]; accountIds?: string[]; phones?: string[] }) =>
  pg.client.query(`INSERT INTO ${NS}.crm_contacts (id, company_id, name, emails, phones, lifecycle, tags, account_ids, updated_at) VALUES ($1, $2, 'C', $3, $4, $5, $6, $7, now())`,
    [randomUUID(), CO, [c.email], c.phones ?? [], c.lifecycle, c.tags ?? [], c.accountIds ?? []]);
const crmCompany = async (domain: string | null, lifecycle: string | null): Promise<string> => {
  const id = randomUUID();
  await pg.client.query(`INSERT INTO ${NS}.crm_companies (id, company_id, name, domain, lifecycle, updated_at) VALUES ($1, $2, 'Co', $3, $4, now())`, [id, CO, domain, lifecycle]);
  return id;
};
const rows = async (where = "true") => (await pg.client.query(`SELECT * FROM ${NS}.candidates WHERE ${where} ORDER BY email`)).rows as Array<Record<string, unknown>>;
const row = async (email: string) => (await rows(`lower(email) = '${email}'`))[0]!;
const filterIcp = async (id = icpId, ctx: PluginContext = pg.ctx) => filterCandidates(ctx, CO, (await getIcp(pg.ctx, CO, id))!);
const suppressedEvent = (payload: Record<string, unknown>) => pg.deliver(pluginEvent(PIB_PLUGINS.campaigns, HANDOFF_EVENTS.contactSuppressed), CO, payload);

describe.skipIf(!available)("seed 200 (B3, B4, B6)", () => {
  it("20 suppressed, 10 customers, 10 tombstoned, 10 wrong country: exactly 150 survive, each excluded row has its reason", async () => {
    const plan: Array<{ email: string; seed: Seed; expect: string }> = [];
    const add = (expect: string, s: Seed) => plan.push({ email: s.email, seed: s, expect });
    // 150 lawful people: GB companies, US, and ZA (consent-request route).
    for (let i = 0; i < 70; i++) add("legitimate_interest", { email: `gb${i}@gb${i}.test`, country: "GB" });
    for (let i = 0; i < 40; i++) add("legitimate_interest", { email: `us${i}@us${i}.test`, country: "US", entityType: "unknown" });
    for (let i = 0; i < 40; i++) add("consent_request", { email: `za${i}@za${i}.co.za`, country: "ZA" });
    // 20 suppressed: 15 addresses under three different sender keys, 5 under a domain row.
    for (let i = 0; i < 15; i++) {
      add("suppressed", { email: `sup${i}@sup${i}.test` });
      await suppressedEvent({ email: `SUP${i}@sup${i}.test`, reason: "unsubscribed", senderKey: ["sender-a", "sender-b", ""][i % 3] });
    }
    await suppressedEvent({ email: "", domain: "ahslaw.test", reason: "manual", senderKey: "sender-a" });
    for (let i = 0; i < 5; i++) add("domain_suppressed", { email: `p${i}@${i % 2 ? "mail." : ""}ahslaw.test` });
    // 10 customers: 5 CRM contacts with lifecycle customer, 5 people at a customer company's domain.
    for (let i = 0; i < 5; i++) {
      add("client", { email: `cust${i}@cust${i}.test` });
      await crmContact({ email: `cust${i}@cust${i}.test`, lifecycle: "customer" });
    }
    await crmCompany("https://www.client-co.test/", "customer");
    for (let i = 0; i < 5; i++) add("client", { email: `staff${i}@gmail.com`, orgDomain: "client-co.test" });
    // 10 tombstoned: 8 by address, 2 by domain.
    for (let i = 0; i < 10; i++) add("tombstoned", { email: `gone${i}@gone${i}.test`, name: "Erased Person" });
    for (let i = 0; i < 8; i++) await pg.client.query(`INSERT INTO ${NS}.tombstones (company_id, kind, hash, reason) VALUES ($1, 'email', $2, 'erased')`, [CO, tombstoneHash(`gone${i}@gone${i}.test`)]);
    for (const d of ["gone8.test", "gone9.test"]) await pg.client.query(`INSERT INTO ${NS}.tombstones (company_id, kind, hash, reason) VALUES ($1, 'domain', $2, 'rejected')`, [CO, tombstoneHash(d)]);
    // 10 wrong country: DE is hard-blocked.
    for (let i = 0; i < 10; i++) add("country_blocked", { email: `de${i}@de${i}.test`, country: "DE" });

    expect(plan).toHaveLength(200);
    await seed(plan.map((p) => p.seed));
    const summary = await filterIcp();
    expect(summary).toEqual({ checked: 200, kept: 150, excluded: { suppressed: 15, domain_suppressed: 5, client: 10, tombstoned: 10, country_blocked: 10 } });

    const stored = new Map((await rows()).map((r) => [String(r.email), r]));
    for (const p of plan) {
      const r = stored.get(p.email)!;
      if (p.expect === "legitimate_interest" || p.expect === "consent_request") expect(r, p.email).toMatchObject({ status: "new", excluded_reason: null, basis_proposed: p.expect });
      else expect(r, p.email).toMatchObject({ status: "excluded", excluded_reason: p.expect, basis_proposed: "none" });
    }
    expect([...stored.values()].filter((r) => r.status === "new")).toHaveLength(150);
    // A tombstoned person is not kept by name.
    expect(stored.get("gone0@gone0.test")).toMatchObject({ person_name: null, title: null });
    // A second run changes nothing: the same 150 survive.
    expect(await filterIcp()).toEqual({ checked: 150, kept: 150, excluded: {} });
  });
});

describe.skipIf(!available)("B3: suppression under any sender key", () => {
  it("unsubscribed under sender A, then sourced for sender B: excluded at the run", async () => {
    await suppressedEvent({ email: "ann@acme.test", reason: "unsubscribed", senderKey: "sender-a" });
    const r = await runProspectingTool(pg.ctx, "add-candidates", { icpId, candidates: [
      { email: "Ann@Acme.test", url: "https://acme.test/team", country: "GB", entityType: "company" },
      { email: "bob@acme.test", url: "https://acme.test/team", country: "GB", entityType: "company" },
    ] }, run());
    expect((r.data as { run: { filter: unknown } }).run.filter).toEqual({ checked: 2, kept: 1, excluded: { suppressed: 1 } });
    expect(await row("ann@acme.test")).toMatchObject({ status: "excluded", excluded_reason: "suppressed" });
    expect(await row("bob@acme.test")).toMatchObject({ status: "new", basis_proposed: "legitimate_interest" });
    // A suppression that arrives later is caught by the next filter run, before scoring.
    await suppressedEvent({ email: "bob@acme.test", reason: "bounced", senderKey: "sender-c" });
    expect(await runProspectingTool(pg.ctx, "filter-candidates", { icpId }, run())).toMatchObject({ data: { filter: { checked: 1, kept: 0, excluded: { suppressed: 1 } } } });
  });

  it("a domain row covers subdomains and the company domain, under any sender", async () => {
    await suppressedEvent({ email: "", domain: "@AHSLaw.co.za", senderKey: "sender-b" });
    await seed([
      { email: "x@mail.ahslaw.co.za", country: "ZA" },
      { email: "y@gmail.com", orgDomain: "https://ahslaw.co.za/about", country: "ZA" },
      { email: "z@notahslaw.co.za", country: "ZA" },
    ]);
    await filterIcp();
    expect((await rows()).map((r) => [r.email, r.excluded_reason])).toEqual([["x@mail.ahslaw.co.za", "domain_suppressed"], ["y@gmail.com", "domain_suppressed"], ["z@notahslaw.co.za", null]]);
  });
});

describe.skipIf(!available)("B4: a ZA signal gets ZA rules", () => {
  it("GB-declared .co.za gets the consent-request route, and an ICP for GB only leaves it out", async () => {
    await seed([
      { email: "gb@firm.co.za", country: "GB" },
      { email: "gb2@firm.test", orgDomain: "firm.co.za", country: "GB", entityType: "sole_trader" },
      { email: "gb3@plain.test", country: "GB", entityType: "unknown" },
      { email: "nobody@plain2.test", country: null },
    ]);
    await filterIcp();
    // A sole trader in GB would be out; with a ZA signal the ZA rule (consent request) applies instead.
    expect(await row("gb@firm.co.za")).toMatchObject({ status: "new", basis_proposed: "consent_request", country: "GB" });
    expect(await row("gb2@firm.test")).toMatchObject({ status: "new", basis_proposed: "consent_request" });
    expect(await row("gb3@plain.test")).toMatchObject({ status: "excluded", excluded_reason: "entity_type" });
    expect(await row("nobody@plain2.test")).toMatchObject({ status: "excluded", excluded_reason: "unknown_country" });

    const gbOnly = await newIcp("GB only", ["GB"]);
    await seed([{ email: "other@firm2.co.za", country: "GB", icp: gbOnly }, { email: "uk@uk.test", country: "GB", icp: gbOnly }, { email: "us@us.test", country: "US", icp: gbOnly }]);
    expect(await filterIcp(gbOnly)).toEqual({ checked: 3, kept: 1, excluded: { country_not_targeted: 2 } });
  });

  it("a +27 phone on a matching CRM lead is a ZA signal; consent is never proposed", async () => {
    await crmContact({ email: "lead@us-firm.test", lifecycle: "lead", phones: ["+27 82 000 0000"] });
    await seed([{ email: "lead@us-firm.test", country: "US" }]);
    await filterIcp();
    expect(await row("lead@us-firm.test")).toMatchObject({ status: "new", basis_proposed: "consent_request" });
    expect((await rows()).some((r) => r.basis_proposed === "consent")).toBe(false);
  });
});

describe.skipIf(!available)("B6: clients and their companies", () => {
  it("former customer, contact at a churned company, partner and people at a client domain are out; a lead is in", async () => {
    const churned = await crmCompany("oldclient.test", "churned");
    const leadCo = await crmCompany("leadco.test", "lead");
    await crmContact({ email: "former@x1.test", lifecycle: "churned" });
    await crmContact({ email: "atchurned@x2.test", lifecycle: "lead", accountIds: [churned] });
    await crmContact({ email: "partner@x3.test", lifecycle: "prospect", tags: ["Partner"] });
    await crmContact({ email: "nolife@x4.test", lifecycle: null });
    await crmContact({ email: "lead@leadco.test", lifecycle: "lead", accountIds: [leadCo] });
    await seed([
      { email: "former@x1.test" }, { email: "atchurned@x2.test" }, { email: "partner@x3.test" }, { email: "nolife@x4.test" },
      { email: "new@oldclient.test" }, { email: "lead@leadco.test" }, { email: "someone@gmail.com", country: "US" },
    ]);
    const s = await filterIcp();
    expect(s).toEqual({ checked: 7, kept: 2, excluded: { client: 5 } });
    expect((await rows("status = 'new'")).map((r) => r.email)).toEqual(["lead@leadco.test", "someone@gmail.com"]);
  });
});

describe.skipIf(!available)("S6: a failed read fails closed, and the next run retries", () => {
  const failing = (needle: string): PluginContext => ({
    ...pg.ctx,
    db: { ...pg.ctx.db, query: async (sql: string, params?: unknown[]) => { if (sql.includes(needle)) throw new Error("db down"); return pg.ctx.db.query(sql, params); } },
  }) as unknown as PluginContext;

  it("a failed projection read excludes the batch with client_check_unavailable", async () => {
    await seed([{ email: "a@a.test" }, { email: "b@b.test" }, { email: "c@c.test", status: "new" }]);
    expect(await filterIcp(icpId, failing("crm_contacts"))).toEqual({ checked: 3, kept: 0, excluded: { client_check_unavailable: 3 } });
    expect((await rows()).every((r) => r.status === "excluded" && r.excluded_reason === "client_check_unavailable")).toBe(true);
    expect(await filterIcp()).toEqual({ checked: 3, kept: 3, excluded: {} });
  });

  it("a failed suppression or dedupe read holds the batch out too", async () => {
    await seed([{ email: "a@a.test" }]);
    expect((await filterIcp(icpId, failing("suppressed_addresses"))).excluded).toEqual({ suppression_check_unavailable: 1 });
    expect((await filterIcp(icpId, failing("icp_id <>"))).excluded).toEqual({ dedupe_check_unavailable: 1 });
    expect((await filterIcp()).kept).toBe(1);
  });
});

describe.skipIf(!available)("dedupe and rows that moved on", () => {
  it("the same address live in another ICP: the older row wins; scored, rejected and other companies' rows are untouched", async () => {
    const second = await newIcp("Second", []);
    await seed([{ email: "dup@d.test", status: "new", createdAt: "2026-01-01T00:00:00Z" }]);
    await seed([{ email: "dup@d.test", icp: second }, { email: "scored@d.test", icp: second, status: "scored" }]);
    expect(await filterIcp(second)).toEqual({ checked: 1, kept: 0, excluded: { duplicate: 1 } });
    expect(await filterIcp()).toEqual({ checked: 1, kept: 1, excluded: {} });
    expect((await rows("status = 'scored'"))).toHaveLength(1);
    // Another company's suppression never reaches this company.
    await pg.deliver(pluginEvent(PIB_PLUGINS.campaigns, HANDOFF_EVENTS.contactSuppressed), "co-2", { email: "dup@d.test", reason: "unsubscribed" });
    expect((await filterIcp()).kept).toBe(1);
  });
});
