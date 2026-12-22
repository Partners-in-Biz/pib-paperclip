/**
 * 001_prospecting.sql on a real Postgres through the host's SQL rules: the unique (icp_id, lower(email)) index, the
 * checks, no cost columns, and the receivers (CRM projection, suppression copy, erasure) writing these tables.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { HANDOFF_EVENTS, pluginEvent, registerCrmProjection } from "@partnersinbiz/pib-plugin-kit";
import { registerProspectingErasure, tombstoneHash } from "../src/erase.js";
import { NAMESPACE } from "../src/namespace.js";
import { registerSuppressionCopy } from "../src/suppressions.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
let pg: PgHarness;
const CO = "co-1";
const OTHER = "co-2";

beforeAll(async () => {
  if (!available) return;
  pg = await startPg();
  registerCrmProjection(pg.ctx, NAMESPACE, { companies: true, contacts: true, outreach: true });
  registerSuppressionCopy(pg.ctx);
  registerProspectingErasure(pg.ctx);
}, 120_000);

afterAll(async () => {
  if (available) await pg?.stop();
});

beforeEach(async () => {
  if (available) await pg.reset();
});

async function icp(id: string, companyId = CO) {
  await pg.client.query(`INSERT INTO ${NAMESPACE}.icps (id, company_id, name, created_by) VALUES ($1, $2, 'Accountants ZA', 'user-1')`, [id, companyId]);
}
async function candidate(id: string, icpId: string, email: string, companyId = CO) {
  await pg.client.query(`INSERT INTO ${NAMESPACE}.candidates (id, company_id, icp_id, email) VALUES ($1, $2, $3, $4)`, [id, companyId, icpId, email]);
}
const count = async (sql: string, values: unknown[] = []) => Number(((await pg.client.query(sql, values)).rows[0] as { n: string }).n);

describe.skipIf(!available)("001_prospecting on a real database", () => {
  it("unique (icp_id, lower(email)): the same address in another case is refused in one ICP and allowed in another", async () => {
    await icp("icp-a");
    await icp("icp-b");
    await candidate("c1", "icp-a", "Ann@Acme.test");
    await expect(candidate("c2", "icp-a", "ann@acme.TEST")).rejects.toThrow(/candidates_icp_email/);
    await candidate("c3", "icp-b", "ann@acme.test");
    expect(await count(`SELECT count(*) AS n FROM ${NAMESPACE}.candidates`)).toBe(2);
  });

  it("checks refuse a bad status, country, fit, adapter and email", async () => {
    await icp("icp-a");
    await expect(pg.client.query(`INSERT INTO ${NAMESPACE}.icps (id, company_id, name, status, created_by) VALUES ('x', $1, 'n', 'approved', 'u')`, [CO])).rejects.toThrow(/icps_status/);
    await expect(pg.client.query(`INSERT INTO ${NAMESPACE}.candidates (id, company_id, icp_id, email, country) VALUES ('x', $1, 'icp-a', 'a@b.test', 'za')`, [CO])).rejects.toThrow(/candidates_country/);
    await expect(pg.client.query(`INSERT INTO ${NAMESPACE}.candidates (id, company_id, icp_id, email, fit) VALUES ('x', $1, 'icp-a', 'a@b.test', 101)`, [CO])).rejects.toThrow(/candidates_fit/);
    await expect(pg.client.query(`INSERT INTO ${NAMESPACE}.candidates (id, company_id, icp_id, email) VALUES ('x', $1, 'icp-a', 'no-at-sign')`, [CO])).rejects.toThrow(/candidates_email/);
    await expect(pg.client.query(`INSERT INTO ${NAMESPACE}.source_runs (id, company_id, icp_id, adapter) VALUES ('r', $1, 'icp-a', 'apollo')`, [CO])).rejects.toThrow(/source_runs_adapter/);
    await pg.client.query(`INSERT INTO ${NAMESPACE}.source_runs (id, company_id, icp_id, adapter) VALUES ('r', $1, 'icp-a', 'provider:prospeo')`, [CO]);
  });

  it("carries spend only from migration 005 (W2-16): source_runs.cost_cents and cap_cents, and the ledger, counter and vendor tables", async () => {
    const cols = (await pg.client.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'source_runs'`, [NAMESPACE])).rows.map((r) => (r as { column_name: string }).column_name);
    expect(cols.filter((c) => /cost|cap/.test(c)).sort()).toEqual(["cap_cents", "cost_cents"]);
    const tables = (await pg.client.query(`SELECT table_name FROM information_schema.tables WHERE table_schema = $1 ORDER BY table_name`, [NAMESPACE])).rows.map((r) => (r as { table_name: string }).table_name);
    expect(tables).toEqual(["adapter_settings", "candidates", "company_settings", "crm_companies", "crm_contacts", "fetch_hosts", "icps", "org_prospects", "source_policies", "source_policy_audit", "source_runs", "spend_caps", "spend_ledger", "suppressed_addresses", "suppressed_domains", "tombstones"]);
  });

  it("005 checks: a settled amount above the reserve, a USD row with no rate, a bad status and an enabled vendor key that is not provider:* are refused", async () => {
    const row = (over: Record<string, unknown>) => {
      const r = { id: "l1", status: "reserved", reserved: 100, settled: null as number | null, currency: "ZAR", rate: null as string | null, date: null as string | null, ...over };
      return pg.client.query(
        `INSERT INTO ${NAMESPACE}.spend_ledger (id, company_id, kind, source_key, reserved_cents, settled_cents, status, price_currency, price_minor, fx_rate, fx_date, actor) VALUES ($1, $2, 'call', 'native:cipc', $3, $4, $5, $6, 100, $7, $8, 'user:u')`,
        [r.id, CO, r.reserved, r.settled, r.status, r.currency, r.rate, r.date],
      );
    };
    await expect(row({ status: "settled", settled: 101 })).rejects.toThrow(/spend_ledger_settle/);
    await expect(row({ status: "settled" })).rejects.toThrow(/spend_ledger_settle/);
    await expect(row({ settled: 50 })).rejects.toThrow(/spend_ledger_settle/);
    await expect(row({ currency: "USD" })).rejects.toThrow(/spend_ledger_currency/);
    await expect(row({ status: "pending" })).rejects.toThrow(/spend_ledger_status/);
    await row({ status: "settled", settled: 100 });
    await row({ id: "l2", currency: "USD", rate: "18.5", date: "2026-12-21" });
    await expect(pg.client.query(`INSERT INTO ${NAMESPACE}.spend_caps (company_id, cap_key, cap_cents) VALUES ($1, 'monthly', 1)`, [CO])).rejects.toThrow(/spend_caps_key/);
    await expect(pg.client.query(`INSERT INTO ${NAMESPACE}.adapter_settings (company_id, adapter_key, set_by) VALUES ($1, 'apollo', 'user:u')`, [CO])).rejects.toThrow(/adapter_settings_key/);
    const vendor = await pg.client.query(`INSERT INTO ${NAMESPACE}.adapter_settings (company_id, adapter_key, set_by) VALUES ($1, 'provider:prospeo', 'user:u') RETURNING enabled, cap_cents`, [CO]);
    expect(vendor.rows).toEqual([{ enabled: false, cap_cents: 0 }]);
  });

  it("keeps the CRM projection with the outreach facts", async () => {
    await pg.deliver("plugin.partnersinbiz.crm.contact.upserted", CO, {
      id: "ct-1", name: "Ann", emails: ["ann@acme.test"], phones: [], lifecycle: "customer", tags: [], accountIds: ["acc-1"], updatedAt: "2026-12-01T00:00:00Z",
      outreach: { country: "ZA", entityType: "company", lawfulBasis: null, basisSource: null, icpId: null },
    });
    await pg.deliver("plugin.partnersinbiz.crm.company.upserted", CO, { id: "acc-1", name: "Acme", domain: "acme.test", lifecycle: "customer", updatedAt: "2026-12-01T00:00:00Z" });
    const contact = (await pg.client.query(`SELECT company_id, account_ids, country FROM ${NAMESPACE}.crm_contacts`)).rows[0];
    expect(contact).toEqual({ company_id: CO, account_ids: ["acc-1"], country: "ZA" });
    expect(await count(`SELECT count(*) AS n FROM ${NAMESPACE}.crm_companies WHERE company_id = $1 AND domain = 'acme.test'`, [CO])).toBe(1);
  });

  it("copies contact.suppressed for every sender key under the event's company; a bounce is never loosened", async () => {
    const at = "2026-12-01T10:00:00Z";
    await pg.deliver(pluginEvent("partnersinbiz.campaigns", HANDOFF_EVENTS.contactSuppressed), CO, { email: " Bob@Globex.test ", reason: "unsubscribed", scope: "marketing", senderKey: "own", source: "x", at });
    await pg.deliver(pluginEvent("partnersinbiz.campaigns", HANDOFF_EVENTS.contactSuppressed), CO, { email: "bob@globex.test", reason: "unsubscribed", senderKey: "company:brand-1", at });
    await pg.deliver(pluginEvent("partnersinbiz.crm", HANDOFF_EVENTS.contactSuppressed), CO, { email: "cy@initech.test", reason: "bounced", at });
    await pg.deliver(pluginEvent("partnersinbiz.mailbox", HANDOFF_EVENTS.contactSuppressed), CO, { email: "cy@initech.test", reason: "complained", scope: "marketing", at });
    await pg.deliver(pluginEvent("partnersinbiz.campaigns", HANDOFF_EVENTS.contactSuppressed), OTHER, { email: "dee@umbrella.test", reason: "unsubscribed", at });
    await pg.deliver(pluginEvent("partnersinbiz.campaigns", HANDOFF_EVENTS.contactSuppressed), CO, { email: "not-an-address", reason: "unsubscribed", at });
    const rows = (await pg.client.query(`SELECT email, sender_key, scope, source FROM ${NAMESPACE}.suppressed_addresses WHERE company_id = $1 ORDER BY email, sender_key`, [CO])).rows;
    expect(rows).toEqual([
      { email: "bob@globex.test", sender_key: "company:brand-1", scope: "marketing", source: "partnersinbiz.campaigns" },
      { email: "bob@globex.test", sender_key: "own", scope: "marketing", source: "partnersinbiz.campaigns" },
      { email: "cy@initech.test", sender_key: "", scope: "all", source: "partnersinbiz.crm" },
    ]);
    expect(await count(`SELECT count(*) AS n FROM ${NAMESPACE}.suppressed_addresses WHERE company_id = $1`, [OTHER])).toBe(1);
  });

  it("copies a whole-domain suppression (empty email, kit 0.42.2) per sender key; a bad domain is dropped", async () => {
    const at = "2026-12-01T10:00:00Z";
    const ev = pluginEvent("partnersinbiz.campaigns", HANDOFF_EVENTS.contactSuppressed);
    await pg.deliver(ev, CO, { email: "", domain: "@Globex.TEST", reason: "manual", senderKey: "own", at });
    await pg.deliver(ev, CO, { email: "", domain: "globex.test", reason: "manual", senderKey: "own", at });
    await pg.deliver(ev, CO, { email: "", domain: "not a domain", reason: "manual", at });
    const rows = (await pg.client.query(`SELECT domain, sender_key, source FROM ${NAMESPACE}.suppressed_domains WHERE company_id = $1`, [CO])).rows;
    expect(rows).toEqual([{ domain: "globex.test", sender_key: "own", source: "partnersinbiz.campaigns" }]);
    expect(await count(`SELECT count(*) AS n FROM ${NAMESPACE}.suppressed_addresses`)).toBe(0);
    await expect(pg.client.query(`INSERT INTO ${NAMESPACE}.suppressed_domains (company_id, domain, reason, source, suppressed_at) VALUES ($1, 'Upper.test', 'x', 'y', now())`, [CO])).rejects.toThrow(/suppressed_domains_lower/);
  });

  it("erasure deletes the person's candidates in that company only, keeps a hash tombstone, and answers the CRM", async () => {
    await icp("icp-a");
    await icp("icp-b");
    await icp("icp-o", OTHER);
    await candidate("c1", "icp-a", "Ann@Acme.test");
    await candidate("c2", "icp-b", "ann@acme.test");
    await candidate("c3", "icp-a", "bob@globex.test");
    await candidate("c4", "icp-o", "ann@acme.test", OTHER);
    await pg.deliver(pluginEvent("partnersinbiz.campaigns", HANDOFF_EVENTS.contactSuppressed), CO, { email: "ann@acme.test", reason: "unsubscribed", at: "2026-12-01T10:00:00Z" });
    const request = { key: "erase:r1", requestId: "r1", subject: { email: "ANN@acme.test" }, scope: "all", reason: "data_subject_request", approvedByUserId: "owner-1", requestedAt: "2026-12-02T00:00:00Z", source: "partnersinbiz.crm" };
    await pg.deliver(pluginEvent("partnersinbiz.crm", HANDOFF_EVENTS.contactEraseRequested), CO, request);
    expect((await pg.client.query(`SELECT id FROM ${NAMESPACE}.candidates ORDER BY id`)).rows).toEqual([{ id: "c3" }, { id: "c4" }]);
    const tomb = (await pg.client.query(`SELECT company_id, kind, hash, reason FROM ${NAMESPACE}.tombstones`)).rows;
    expect(tomb).toEqual([{ company_id: CO, kind: "email", hash: tombstoneHash("ann@acme.test"), reason: "erased" }]);
    expect(JSON.stringify(tomb)).not.toContain("acme");
    expect(pg.emitted).toEqual([
      { name: HANDOFF_EVENTS.contactEraseCompleted, companyId: CO, payload: expect.objectContaining({ requestId: "r1", plugin: "partnersinbiz.prospecting", status: "erased", counts: { candidates: 2 }, retained: [expect.objectContaining({ what: "suppression" })] }) },
    ]);
    // A request without a person's approval erases nothing.
    await pg.deliver(pluginEvent("partnersinbiz.crm", HANDOFF_EVENTS.contactEraseRequested), CO, { ...request, key: "erase:r2", requestId: "r2", subject: { email: "bob@globex.test" }, approvedByUserId: "" });
    expect(await count(`SELECT count(*) AS n FROM ${NAMESPACE}.candidates WHERE id = 'c3'`)).toBe(1);
  });
});
