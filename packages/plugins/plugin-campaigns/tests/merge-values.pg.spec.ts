/**
 * Migration 024 (campaign_merge_values, PAR-15826 plan rev 2 AC 1, 8b, 10) on a real Postgres with every migration:
 * the multi-row upsert and its ON CONFLICT, replace (upsert, then delete the rows not in the set), the company scoping,
 * erasure and export, the previous version's statements, and the pre-release query T2 runs before the deploy.
 *
 * CI sets CAMPAIGNS_REQUIRE_PG (pib-plugins-ci.yml), so this file fails there instead of skipping without Postgres.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { campaignMergeValues, deleteMergeValues, deleteMergeValuesNotIn, getCampaign, insertCampaign, listSteps, mergeValueRows, mergeValuesForEmail, upsertMergeValues } from "../src/db.js";
import { createCampaign } from "../src/domain.js";
import { rowsHash } from "../src/merge.js";
import { NAMESPACE } from "../src/namespace.js";
import { eraseSubject, exportSubject } from "../src/privacy.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const CO = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

/** The read-only query T2 runs on the live namespace before the deploy: active or paused campaigns whose steps hold a token that is not a built-in field. Pinned here against the real tables. */
export const PRE_RELEASE_QUERY = `SELECT c.company_id, c.id, c.name, c.status, s.position, s.variant, m[1] AS token
FROM ${NAMESPACE}.campaigns c
JOIN ${NAMESPACE}.campaign_steps s ON s.campaign_id = c.id
CROSS JOIN LATERAL regexp_matches(coalesce(s.subject, '') || ' ' || coalesce(s.body, '') || ' ' || coalesce(s.html_body, '') || ' ' || coalesce(s.template_vars::text, ''), '\\{\\{\\s*([A-Za-z][A-Za-z0-9_]*)', 'g') AS m
WHERE c.status IN ('active', 'paused')
  AND lower(m[1]) NOT IN ('first_name', 'last_name', 'name', 'company', 'email', 'unsubscribe_url')
ORDER BY c.company_id, c.id, s.position, s.variant`;

describe("CI runs this file", () => {
  it.runIf(Boolean(process.env.CAMPAIGNS_REQUIRE_PG))("has embedded Postgres when it is required", () => expect(available).toBe(true));
});

describe.skipIf(!available)("campaign_merge_values (postgres)", () => {
  let h: PgHarness;
  let ctx: PluginContext;

  beforeAll(async () => {
    h = await startPg();
    ctx = h.ctx;
  }, 60_000);
  afterAll(async () => {
    await h?.stop();
  });
  beforeEach(async () => {
    await h.reset();
    for (const [id, company, status] of [["camp-a", CO, "draft"], ["camp-b", CO, "active"], ["camp-x", OTHER, "draft"]] as const) {
      await q(`INSERT INTO ${NAMESPACE}.campaigns (id, company_id, name, status) VALUES ($1, $2, $1, $3)`, [id, company, status]);
    }
  });

  const q = (sql: string, params: unknown[] = []) => h.client.query(sql, params);
  const all = async () => (await q(`SELECT company_id, campaign_id, field_key, email, value, set_by FROM ${NAMESPACE}.campaign_merge_values ORDER BY campaign_id, field_key, email`)).rows as Array<Record<string, string>>;
  const put = (campaignId: string, rows: Array<{ email: string; value: string }>, companyId = CO) => upsertMergeValues(ctx, { companyId, campaignId, field: "offer_code", rows, setBy: "agent:a1" });

  it("upserts many rows in one statement and updates only the values that changed", async () => {
    expect(await put("camp-a", [{ email: "ada@acme.test", value: "SCHTEST01" }, { email: "bob@beta.test", value: "SCHTEST02" }])).toBe(2);
    expect(await put("camp-a", [{ email: "ada@acme.test", value: "SCHTEST01" }, { email: "bob@beta.test", value: "SCHTEST09" }, { email: "uma@x.test", value: "SCHTEST03" }])).toBe(2);
    expect(await all()).toEqual([
      { company_id: CO, campaign_id: "camp-a", field_key: "offer_code", email: "ada@acme.test", value: "SCHTEST01", set_by: "agent:a1" },
      { company_id: CO, campaign_id: "camp-a", field_key: "offer_code", email: "bob@beta.test", value: "SCHTEST09", set_by: "agent:a1" },
      { company_id: CO, campaign_id: "camp-a", field_key: "offer_code", email: "uma@x.test", value: "SCHTEST03", set_by: "agent:a1" },
    ]);
    expect(await mergeValuesForEmail(ctx, CO, "camp-a", "Ada@Acme.test")).toEqual({ offer_code: "SCHTEST01" });
    expect([...(await campaignMergeValues(ctx, CO, "camp-a")).get("offer_code")!.keys()]).toEqual(["ada@acme.test", "bob@beta.test", "uma@x.test"]);
  });

  it("replace: upsert first, then delete the rows not in the set; remove deletes named emails", async () => {
    await put("camp-a", [{ email: "ada@acme.test", value: "A1" }, { email: "bob@beta.test", value: "B1" }]);
    await put("camp-b", [{ email: "ada@acme.test", value: "OTHER-CAMPAIGN" }]);
    // The state between the two statements has the old and the new rows, never none.
    await put("camp-a", [{ email: "uma@x.test", value: "U1" }]);
    expect((await mergeValueRows(ctx, CO, "camp-a")).map((row) => row.email)).toEqual(["ada@acme.test", "bob@beta.test", "uma@x.test"]);
    expect(await deleteMergeValuesNotIn(ctx, CO, "camp-a", "offer_code", ["uma@x.test"])).toBe(2);
    expect(await mergeValueRows(ctx, CO, "camp-a")).toEqual([{ field_key: "offer_code", email: "uma@x.test", value: "U1" }]);
    expect(await deleteMergeValues(ctx, CO, "camp-a", "offer_code", ["uma@x.test"])).toBe(1);
    expect(await mergeValueRows(ctx, CO, "camp-a")).toEqual([]);
    // The other campaign is untouched, and an empty set removes every row of the field.
    expect(await mergeValueRows(ctx, CO, "camp-b")).toHaveLength(1);
    expect(await deleteMergeValuesNotIn(ctx, CO, "camp-b", "offer_code", [])).toBe(1);
    expect(rowsHash([])).toMatch(/^[0-9a-f]{64}$/);
  });

  it("keeps companies apart: another company reads, changes and deletes nothing of this one", async () => {
    await put("camp-a", [{ email: "ada@acme.test", value: "A1" }]);
    expect(await mergeValueRows(ctx, OTHER, "camp-a")).toEqual([]);
    expect(await mergeValuesForEmail(ctx, OTHER, "camp-a", "ada@acme.test")).toEqual({});
    expect(await deleteMergeValuesNotIn(ctx, OTHER, "camp-a", "offer_code", [])).toBe(0);
    expect(await deleteMergeValues(ctx, OTHER, "camp-a", "offer_code", ["ada@acme.test"])).toBe(0);
    expect(await mergeValueRows(ctx, CO, "camp-a")).toHaveLength(1);
  });

  it("the table refuses a bad key, an empty or long value, and a campaign that does not exist", async () => {
    const insert = (field: string, value: string, campaignId = "camp-a") =>
      q(`INSERT INTO ${NAMESPACE}.campaign_merge_values (company_id, campaign_id, field_key, email, value) VALUES ($1, $2, $3, 'a@x.test', $4)`, [CO, campaignId, field, value]);
    await expect(insert("Offer", "A1")).rejects.toThrow(/campaign_merge_values_key/);
    await expect(insert("offer_code", "")).rejects.toThrow(/campaign_merge_values_value/);
    await expect(insert("offer_code", "x".repeat(201))).rejects.toThrow(/campaign_merge_values_value/);
    await expect(insert("offer_code", "A1", "nope")).rejects.toThrow(/foreign key/);
  });

  it("erasure deletes the person's values in every campaign of the company (counted); export lists them", async () => {
    await put("camp-a", [{ email: "ada@acme.test", value: "A1" }, { email: "bob@beta.test", value: "B1" }]);
    await put("camp-b", [{ email: "ada@acme.test", value: "A2" }]);
    await put("camp-x", [{ email: "ada@acme.test", value: "X1" }], OTHER);
    const exported = await exportSubject(ctx, CO, { email: "ADA@acme.test" });
    expect(exported.mergeValues).toEqual([{ campaignId: "camp-a", field: "offer_code", value: "A1" }, { campaignId: "camp-b", field: "offer_code", value: "A2" }]);
    expect(exported.counts.merge_values).toBe(2);
    const withIssues = { ...ctx, issues: { ...ctx.issues, list: async () => [], update: async () => ({}) }, events: { emit: async () => undefined } } as unknown as PluginContext;
    const outcome = await eraseSubject(withIssues, { requestId: "req-1", subject: { email: "ada@acme.test" }, scope: "all", reason: "data_subject_request", approvedByUserId: "u1", requestedAt: "2026-12-01T08:00:00Z", source: "partnersinbiz.crm" } as never, CO);
    expect(outcome.counts.merge_values).toBe(2);
    expect((await all()).map((row) => `${row.campaign_id}:${row.email}`)).toEqual(["camp-a:bob@beta.test", "camp-x:ada@acme.test"]);
  });

  it("the previous version's campaign statements still run on the new schema", async () => {
    const draft = createCampaign({ companyId: CO, name: "Old path" });
    await insertCampaign(ctx, draft);
    expect((await getCampaign(ctx, draft.id))?.name).toBe("Old path");
    expect(await listSteps(ctx, draft.id)).toEqual([]);
  });

  it("the pre-release query finds a running campaign's unknown tokens and nothing else", async () => {
    const stepRow = (campaignId: string, position: number, body: string, extra: { templateVars?: string[]; html?: string } = {}) =>
      q(`INSERT INTO ${NAMESPACE}.campaign_steps (id, company_id, campaign_id, position, delay_days, subject, body, html_body, variant, template_vars) VALUES ($1, $2, $3, $4, 0, 'Hi {{first_name|there}}', $5, $6, 'a', $7::jsonb)`,
        [`${campaignId}-${position}`, CO, campaignId, position, body, extra.html ?? null, JSON.stringify(extra.templateVars ?? [])]);
    await q(`INSERT INTO ${NAMESPACE}.campaigns (id, company_id, name, status) VALUES ('camp-p', $1, 'camp-p', 'paused')`, [CO]);
    await stepRow("camp-b", 1, "Hello {{ First_Name }}, {{unsubscribe_url}}");
    await stepRow("camp-b", 2, "Code {{code1}}", { html: "<p>{{offer_code}}</p>" });
    await stepRow("camp-p", 1, "x", { templateVars: ["{{promo}}"] });
    // A draft is checked by preflight before approval, not here.
    await stepRow("camp-a", 1, "{{draft_only}}");
    const rows = ((await q(PRE_RELEASE_QUERY)).rows as Array<Record<string, string>>).map((row) => `${row.id}:${row.position}:${row.token}`);
    expect(rows).toEqual(["camp-b:2:code1", "camp-b:2:offer_code", "camp-p:1:promo"]);
  });
});
