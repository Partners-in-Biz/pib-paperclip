/**
 * 028 (outbound wave 1, PAR-20819): outreach_rules, outreach_audit, suppressed_domains, and nullable columns on
 * campaigns and crm_contacts. The plugin-campaigns 0.35.2 campaign, step and suppression inserts and the kit 0.40.1
 * CRM projection upserts (copied here as they shipped) must still run against the new schema, so a rollback to 0.35.2
 * needs no SQL (N1).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { registerCrmProjection } from "@partnersinbiz/pib-plugin-kit";
import { getCampaign, insertCampaign, mapContactBasis, mapOutreachAudit, mapOutreachRule, mapSuppressedDomain, type ContactBasisRow, type OutreachAuditRow, type OutreachRuleRow, type SuppressedDomainRow } from "../src/db.js";
import { createCampaign } from "../src/domain.js";
import { NAMESPACE } from "../src/namespace.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";
import { splitSqlStatements, validateMigrationStatement } from "./helpers/sql-guard.js";

const available = await embeddedAvailable();
const FILE = readFileSync(join(import.meta.dirname, "../migrations/028_campaigns.sql"), "utf8");
const N = NAMESPACE;
const CO = "11111111-1111-4111-8111-111111111111";

/** plugin-campaigns 0.35.2 `insertCampaign`, `insertStep` and `addSuppression`, as they shipped. */
const OLD = {
  campaign: `INSERT INTO ${N}.campaigns
      (id, company_id, name, description, status, from_name, from_local, reply_to, audience_tags, start_at, end_at, approval_issue_id, winner_variant,
       client_kind, client_ref, client_name, audience_mode, delivery, owner_user_id, owner_agent_id, feed_url, feed_category, feed_item_keys, autopilot_mode)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23::jsonb, $24)`,
  step: (live: boolean) => `INSERT INTO ${N}.campaign_steps
      (id, company_id, campaign_id, position, delay_days, subject, body, html_body, variant, channel, template_ref, template_vars, live_from)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, ${live ? "now()" : "NULL"})`,
  suppression: `INSERT INTO ${N}.suppressions (company_id, email, reason, scope, source, contact_id, campaign_id, sender_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (company_id, email, sender_key) DO NOTHING`,
  widen: `UPDATE ${N}.suppressions SET scope = 'all', updated_at = now() WHERE company_id = $1 AND email = $2 AND scope = 'marketing'`,
};

/** kit 0.40.1 `registerCrmProjection` contact upsert, as it shipped (`textArrayParam` inlined). */
const arr = (n: number) => `ARRAY(SELECT jsonb_array_elements_text($${n}::jsonb))`;
const OLD_CONTACT_UPSERT = `INSERT INTO ${N}.crm_contacts (id, company_id, name, emails, phones, lifecycle, tags, account_ids, updated_at, deleted)
         VALUES ($1, $2, $3, ${arr(4)}, ${arr(5)}, $6, ${arr(7)}, ${arr(8)}, $9, false)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, emails = EXCLUDED.emails, phones = EXCLUDED.phones,
           lifecycle = EXCLUDED.lifecycle, tags = EXCLUDED.tags, account_ids = EXCLUDED.account_ids,
           updated_at = EXCLUDED.updated_at, deleted = false
         WHERE ${N}.crm_contacts.updated_at <= EXCLUDED.updated_at`;

describe("028_campaigns.sql", () => {
  it("passes the host migration guard, is additive only, names the rollback and has no quotes in comments", () => {
    for (const statement of splitSqlStatements(FILE)) {
      expect(() => validateMigrationStatement(statement, NAMESPACE), statement.slice(0, 80)).not.toThrow();
    }
    const comments = FILE.split("\n").filter((l) => l.trim().startsWith("--"));
    for (const line of comments) expect(line).not.toMatch(/['"]/);
    expect(comments.some((l) => /^-- Rollback: /.test(l))).toBe(true);
    const sql = FILE.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
    expect(sql).not.toMatch(/\b(delete|drop|update|insert|rename)\b/i);
    expect(sql).not.toMatch(/\b(spend|cost)\b/i);
    // Every new column on an existing table is nullable with no default, so old inserts that do not name it still run.
    for (const add of sql.match(/ADD COLUMN [^,;]+/g) ?? []) expect(add).not.toMatch(/NOT NULL|DEFAULT/);
  });
});

describe.skipIf(!available)("wave 1 schema (postgres)", () => {
  let h: PgHarness;
  beforeAll(async () => {
    h = await startPg();
  }, 60_000);
  afterAll(async () => {
    await h?.stop();
  });
  beforeEach(async () => {
    await h.reset();
  });
  const q = (sql: string, params: unknown[] = []) => h.client.query(sql, params);
  /** Runs a statement the way the host does from ctx.db.execute (guard, parameter binding). */
  const exec = (sql: string, params: unknown[]) => h.ctx.db.execute(sql, params);

  it("applies over the previous head (001-027) with seeded rows and leaves them alone", async () => {
    // Back to 027: drop what 028 adds, seed, then apply 028.
    await q(`DROP TABLE ${N}.outreach_rules, ${N}.outreach_audit, ${N}.suppressed_domains`);
    await q(`ALTER TABLE ${N}.campaigns DROP COLUMN icp_id, DROP COLUMN pool_policy, DROP COLUMN li_assessment, DROP COLUMN icp_snapshot`);
    await q(`ALTER TABLE ${N}.crm_contacts DROP COLUMN country, DROP COLUMN entity_type, DROP COLUMN lawful_basis, DROP COLUMN basis_source, DROP COLUMN icp_id`);
    await q(`INSERT INTO ${N}.campaigns (id, company_id, name, status) VALUES ('cmp1', $1, 'Spring', 'active')`, [CO]);
    await q(`INSERT INTO ${N}.crm_contacts (id, company_id, name, updated_at) VALUES ('p1', $1, 'Ann', now())`, [CO]);
    await q(FILE);
    expect((await q(`SELECT name, status, icp_id, pool_policy, li_assessment, icp_snapshot FROM ${N}.campaigns WHERE id = 'cmp1'`)).rows).toEqual([
      { name: "Spring", status: "active", icp_id: null, pool_policy: null, li_assessment: null, icp_snapshot: null },
    ]);
    expect((await q(`SELECT name, country, entity_type, lawful_basis, basis_source, icp_id FROM ${N}.crm_contacts WHERE id = 'p1'`)).rows).toEqual([
      { name: "Ann", country: null, entity_type: null, lawful_basis: null, basis_source: null, icp_id: null },
    ]);
    await q(`DELETE FROM ${N}.campaigns WHERE id = 'cmp1'`);
    await q(`DELETE FROM ${N}.crm_contacts WHERE id = 'p1'`);
  });

  it("0.35.2 campaign, step and suppression inserts run against the new schema; the new columns stay null", async () => {
    const values = [
      "c-old", CO, "Old", "", "draft", "Team", "hello", null, JSON.stringify(["lead"]), null, null, null, null,
      "company", "acme", "Acme", "tags", "issue", null, null, null, null, null, "safe",
    ];
    await exec(OLD.campaign, values);
    await exec(OLD.step(false), ["s-a", CO, "c-old", 1, 0, "Hi", "Body", null, "a", "email", null, JSON.stringify([])]);
    await exec(OLD.step(true), ["s-b", CO, "c-old", 1, 0, "Hi B", "Body B", null, "b", "email", null, JSON.stringify([])]);
    await exec(OLD.suppression, [CO, "eve@gone.test", "unsubscribe", "marketing", "test", null, "c-old", "company:acme"]);
    await exec(OLD.suppression, [CO, "bob@gone.test", "bounce", "all", "test", null, null, ""]);
    await exec(OLD.widen, [CO, "eve@gone.test"]);

    expect((await q(`SELECT icp_id, pool_policy, li_assessment, icp_snapshot FROM ${N}.campaigns WHERE id = 'c-old'`)).rows).toEqual([
      { icp_id: null, pool_policy: null, li_assessment: null, icp_snapshot: null },
    ]);
    expect((await q(`SELECT id FROM ${N}.campaign_steps WHERE campaign_id = 'c-old' ORDER BY variant`)).rows).toEqual([{ id: "s-a" }, { id: "s-b" }]);
    expect((await q(`SELECT email, scope FROM ${N}.suppressions ORDER BY email`)).rows).toEqual([
      { email: "bob@gone.test", scope: "all" },
      { email: "eve@gone.test", scope: "all" },
    ]);
    // The new read maps the old row with the new fields null.
    expect(await getCampaign(h.ctx, "c-old")).toMatchObject({ id: "c-old", name: "Old", icpId: null, poolPolicy: null, liAssessment: null, icpSnapshot: null });
  });

  it("the current insertCampaign still runs and the read maps the wave 1 columns once set", async () => {
    const draft = createCampaign({ id: "c-new", companyId: CO, name: "New" });
    await insertCampaign(h.ctx, draft);
    await q(`UPDATE ${N}.campaigns SET icp_id = 'icp1', pool_policy = $1::jsonb, li_assessment = 'lia-1', icp_snapshot = $2::jsonb WHERE id = 'c-new'`, [
      JSON.stringify({ max: 50 }),
      JSON.stringify({ industry: "logistics" }),
    ]);
    expect(await getCampaign(h.ctx, "c-new")).toMatchObject({ icpId: "icp1", poolPolicy: { max: 50 }, liAssessment: "lia-1", icpSnapshot: { industry: "logistics" } });
  });

  it("kit 0.40.1 contact upsert runs as shipped, and the real projection handlers write and leave the new columns alone", async () => {
    await exec(OLD_CONTACT_UPSERT, ["p-old", CO, "Ann", JSON.stringify(["ann@a.test"]), "[]", "lead", "[]", "[]", "2026-12-01T00:00:00Z"]);
    await q(`UPDATE ${N}.crm_contacts SET country = 'ZA', entity_type = 'company', lawful_basis = 'legitimate_interest', basis_source = 'import', icp_id = 'icp1' WHERE id = 'p-old'`);
    // A later upsert (update path) keeps the wave 1 columns: it neither names nor resets them.
    await exec(OLD_CONTACT_UPSERT, ["p-old", CO, "Ann B", JSON.stringify(["ann@a.test"]), "[]", "customer", "[]", "[]", "2026-12-02T00:00:00Z"]);

    const handlers = new Map<string, (event: unknown) => Promise<void>>();
    const ctx = { ...h.ctx, events: { on: (name: string, fn: (event: unknown) => Promise<void>) => handlers.set(name, fn) } } as unknown as PluginContext;
    registerCrmProjection(ctx, N, { companies: true, contacts: true, companyManagers: true, companyServices: true });
    const on = (suffix: string) => [...handlers.entries()].find(([name]) => name.endsWith(suffix))![1];
    await on(".contact.upserted")({ companyId: CO, payload: { id: "p-new", name: "Cat", emails: ["cat@c.test"], phones: [], lifecycle: "lead", tags: ["x"], accountIds: ["acme"], updatedAt: "2026-12-03T00:00:00Z" } });
    await on(".company.upserted")({ companyId: CO, payload: { id: "acme", name: "Acme", domain: "acme.test", lifecycle: "client", updatedAt: "2026-12-03T00:00:00Z", services: ["campaigns"] } });

    const rows = (await q(`SELECT id, name, lifecycle, country, entity_type, lawful_basis, basis_source, icp_id FROM ${N}.crm_contacts ORDER BY id`)).rows as Array<ContactBasisRow & { id: string; name: string; lifecycle: string }>;
    expect(rows).toEqual([
      { id: "p-new", name: "Cat", lifecycle: "lead", country: null, entity_type: null, lawful_basis: null, basis_source: null, icp_id: null },
      { id: "p-old", name: "Ann B", lifecycle: "customer", country: "ZA", entity_type: "company", lawful_basis: "legitimate_interest", basis_source: "import", icp_id: "icp1" },
    ]);
    expect(mapContactBasis(rows[1]!)).toEqual({ country: "ZA", entityType: "company", lawfulBasis: "legitimate_interest", basisSource: "import", icpId: "icp1" });
    expect((await q(`SELECT name, services FROM ${N}.crm_companies WHERE id = 'acme'`)).rows).toEqual([{ name: "Acme", services: ["campaigns"] }]);
  });

  it("with outreach on (PAR-20821) the projection writes the five facts, clears them on null, and keeps them for an older CRM", async () => {
    const handlers = new Map<string, (event: unknown) => Promise<void>>();
    const ctx = { ...h.ctx, events: { on: (name: string, fn: (event: unknown) => Promise<void>) => handlers.set(name, fn) } } as unknown as PluginContext;
    registerCrmProjection(ctx, N, { companies: true, contacts: true, companyManagers: true, companyServices: true, outreach: true });
    const upsert = [...handlers.entries()].find(([name]) => name.endsWith(".contact.upserted"))![1];
    const contact = (updatedAt: string, extra: Record<string, unknown>) =>
      upsert({ companyId: CO, payload: { id: "p-out", name: "Dee", emails: ["dee@d.test"], phones: [], lifecycle: "lead", tags: [], accountIds: [], updatedAt, ...extra } });
    const facts = async () =>
      (await q(`SELECT country, entity_type, lawful_basis, basis_source, icp_id FROM ${N}.crm_contacts WHERE id = 'p-out'`)).rows[0] as ContactBasisRow;

    await contact("2026-12-04T00:00:00Z", { outreach: { country: "gb", entityType: "sole_trader", lawfulBasis: "consent", basisSource: "expo", icpId: "icp2" } });
    expect(mapContactBasis(await facts())).toEqual({ country: "GB", entityType: "sole_trader", lawfulBasis: "consent", basisSource: "expo", icpId: "icp2" });
    // A CRM older than 0.65.0 sends no `outreach`: the facts stay.
    await contact("2026-12-05T00:00:00Z", {});
    expect((await facts()).country).toBe("GB");
    // An older event never overwrites a newer row.
    await contact("2026-12-01T00:00:00Z", { outreach: { country: "ZA" } });
    expect((await facts()).country).toBe("GB");
    await contact("2026-12-06T00:00:00Z", { outreach: null });
    expect(await facts()).toEqual({ country: null, entity_type: null, lawful_basis: null, basis_source: null, icp_id: null });
  });

  it("with companyCountry on (030, PAR-20856) the projection writes the country, keeps it for an older CRM, clears it on null", async () => {
    const handlers = new Map<string, (event: unknown) => Promise<void>>();
    const ctx = { ...h.ctx, events: { on: (name: string, fn: (event: unknown) => Promise<void>) => handlers.set(name, fn) } } as unknown as PluginContext;
    registerCrmProjection(ctx, N, { companies: true, contacts: true, companyManagers: true, companyServices: true, outreach: true, companyCountry: true });
    const upsert = [...handlers.entries()].find(([name]) => name.endsWith(".company.upserted"))![1];
    const company = (updatedAt: string, extra: Record<string, unknown>) =>
      upsert({ companyId: CO, payload: { id: "co-country", name: "Za Co", domain: "zaco.example", lifecycle: "prospect", updatedAt, ...extra } });
    const country = async () => ((await q(`SELECT country FROM ${N}.crm_companies WHERE id = 'co-country'`)).rows[0] as { country: string | null }).country;

    await company("2026-12-04T00:00:00Z", { country: "za" });
    expect(await country()).toBe("ZA");
    // A CRM older than 0.67.0 sends no `country`: it stays.
    await company("2026-12-05T00:00:00Z", {});
    expect(await country()).toBe("ZA");
    // An older event never overwrites a newer row.
    await company("2026-12-01T00:00:00Z", { country: "GB" });
    expect(await country()).toBe("ZA");
    await company("2026-12-06T00:00:00Z", { country: null });
    expect(await country()).toBeNull();
  });

  it("outreach_rules: one row per company and country, the regime check holds, and the mapper reads it", async () => {
    const add = (country: string, regime: string) =>
      exec(`INSERT INTO ${N}.outreach_rules (company_id, country, regime, notes, updated_by) VALUES ($1, $2, $3, $4, $5)`, [CO, country, regime, null, "user:peet"]);
    await add("ZA", "opt_out");
    await expect(add("ZA", "blocked")).rejects.toThrow(/outreach_rules_pkey|duplicate/);
    await expect(add("DE", "maybe")).rejects.toThrow(/outreach_rules_regime/);
    await expect(add("de", "blocked")).rejects.toThrow(/outreach_rules_country/);
    const rows = (await h.ctx.db.query<OutreachRuleRow>(`SELECT company_id, country, regime, notes, updated_by, updated_at FROM ${N}.outreach_rules WHERE company_id = $1`, [CO]));
    expect(rows.map(mapOutreachRule)).toEqual([{ companyId: CO, country: "ZA", regime: "opt_out", notes: null, updatedBy: "user:peet", updatedAt: expect.any(String) }]);
    expect(mapOutreachRule({ ...rows[0]!, regime: "unknown" }).regime).toBe("blocked");
  });

  it("outreach_audit: the direction check holds and the mapper reads the change", async () => {
    const add = (id: string, direction: string) =>
      exec(`INSERT INTO ${N}.outreach_audit (id, company_id, actor, change, direction, ask_ref, status) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)`, [
        id, CO, "agent:a1", JSON.stringify({ country: "ZA", from: "opt_out", to: "blocked" }), direction, null, "applied",
      ]);
    await add("a1", "tighten");
    await expect(add("a2", "sideways")).rejects.toThrow(/outreach_audit_direction/);
    const rows = await h.ctx.db.query<OutreachAuditRow>(`SELECT id, company_id, actor, change, direction, ask_ref, status, at FROM ${N}.outreach_audit WHERE company_id = $1`, [CO]);
    expect(rows.map(mapOutreachAudit)).toEqual([
      { id: "a1", companyId: CO, actor: "agent:a1", change: { country: "ZA", from: "opt_out", to: "blocked" }, direction: "tighten", askRef: null, status: "applied", at: expect.any(String) },
    ]);
  });

  it("suppressed_domains: sender_key defaults to every sender, one row per domain and sender, lower case only", async () => {
    const add = (domain: string, senderKey?: string) =>
      senderKey === undefined
        ? exec(`INSERT INTO ${N}.suppressed_domains (company_id, domain, reason, source, created_by) VALUES ($1, $2, $3, $4, $5)`, [CO, domain, "competitor", "manual", "user:peet"])
        : exec(`INSERT INTO ${N}.suppressed_domains (company_id, domain, sender_key, reason, source, created_by) VALUES ($1, $2, $3, $4, $5, $6)`, [CO, domain, senderKey, "client", "manual", null]);
    await add("rival.test");
    await add("rival.test", "company:acme");
    await expect(add("rival.test")).rejects.toThrow(/suppressed_domains_pkey|duplicate/);
    await expect(add("Rival.test", "own")).rejects.toThrow(/suppressed_domains_lower/);
    const rows = await h.ctx.db.query<SuppressedDomainRow>(`SELECT company_id, domain, sender_key, reason, source, created_by, created_at FROM ${N}.suppressed_domains WHERE company_id = $1 ORDER BY sender_key`, [CO]);
    expect(rows.map(mapSuppressedDomain)).toEqual([
      { companyId: CO, domain: "rival.test", senderKey: "", reason: "competitor", source: "manual", createdBy: "user:peet", createdAt: expect.any(String) },
      { companyId: CO, domain: "rival.test", senderKey: "company:acme", reason: "client", source: "manual", createdBy: null, createdAt: expect.any(String) },
    ]);
  });
});
