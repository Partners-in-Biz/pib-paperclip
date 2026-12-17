import { describe, expect, it } from "vitest";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { cleanContactOutreach, registerCrmProjection } from "../src/crm-projection.js";

function fake() {
  const handlers = new Map<string, (event: PluginEvent) => Promise<void>>();
  const sql: Array<{ text: string; params: unknown[] }> = [];
  const ctx = {
    events: { on: (name: string, h: (event: PluginEvent) => Promise<void>) => void handlers.set(name, h) },
    db: {
      execute: async (text: string, params: unknown[]) => void sql.push({ text, params }),
      query: async (text: string, params: unknown[]) => (sql.push({ text, params }), []),
    },
    logger: { info: () => undefined },
  } as unknown as PluginContext;
  return { ctx, handlers, sql };
}

const event = (payload: unknown) => ({ companyId: "co-1", payload }) as unknown as PluginEvent;
const CONTACT = "plugin.partnersinbiz.crm.contact.upserted";
const contact = {
  id: "ct-1",
  name: "Jo",
  emails: ["jo@acme.co.za"],
  phones: [],
  lifecycle: "lead",
  tags: ["outbound:icp1"],
  accountIds: ["crm-a"],
  updatedAt: "2026-12-17T08:00:00.000Z",
};
const outreach = { country: "za", entityType: "company", lawfulBasis: "legitimate_interest", basisSource: "expo sheet", icpId: "icp-1" };

// The contact upsert exactly as kit 0.40.1 sends it (namespace "ns"). Every consumer without `outreach` must keep it.
const CONTACT_SQL_0_40_1 = `INSERT INTO ns.crm_contacts (id, company_id, name, emails, phones, lifecycle, tags, account_ids, updated_at, deleted)
         VALUES ($1, $2, $3, ARRAY(SELECT jsonb_array_elements_text($4::jsonb)), ARRAY(SELECT jsonb_array_elements_text($5::jsonb)), $6, ARRAY(SELECT jsonb_array_elements_text($7::jsonb)), ARRAY(SELECT jsonb_array_elements_text($8::jsonb)), $9, false)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, emails = EXCLUDED.emails, phones = EXCLUDED.phones,
           lifecycle = EXCLUDED.lifecycle, tags = EXCLUDED.tags, account_ids = EXCLUDED.account_ids,
           updated_at = EXCLUDED.updated_at, deleted = false
         WHERE ns.crm_contacts.updated_at <= EXCLUDED.updated_at`;
const CONTACT_PARAMS_0_40_1 = ["ct-1", "co-1", "Jo", '["jo@acme.co.za"]', "[]", "lead", '["outbound:icp1"]', '["crm-a"]', "2026-12-17T08:00:00.000Z"];

// The option sets the nine other consumers pass (grep `registerCrmProjection(`; plugin-setup has contacts off), plus an explicit false.
const CONSUMER_OPTIONS: Array<Parameters<typeof registerCrmProjection>[2]> = [
  { companies: true, contacts: true, companyManagers: true, companyServices: true }, // ads, seo, social
  { companies: true, contacts: true, companyBilling: true, companyHosted: true, companyManagers: true }, // billing
  { companies: true, contacts: true, companyManagers: true }, // cockpit
  { companies: false, contacts: true }, // crm-telephony
  { companies: true, contacts: true, companyBilling: true, companyManagers: true }, // mailbox
  undefined, // studio
  { companies: true, contacts: true, outreach: false },
];

describe("CRM copy: outreach facts opt-in (PAR-20821)", () => {
  it("sends the 0.40.1 contact upsert byte for byte to a consumer without outreach, even when the event carries the facts", async () => {
    for (const options of CONSUMER_OPTIONS) {
      for (const payload of [contact, { ...contact, outreach }, { ...contact, outreach: null }]) {
        const f = fake();
        registerCrmProjection(f.ctx, "ns", options);
        await f.handlers.get(CONTACT)!(event(payload));
        expect(f.sql).toHaveLength(1);
        expect(f.sql[0].text).toBe(CONTACT_SQL_0_40_1);
        expect(f.sql[0].params).toEqual(CONTACT_PARAMS_0_40_1);
      }
    }
  });

  it("keeps the company upsert unchanged when outreach is on", async () => {
    const company = { id: "crm-a", name: "Acme", domain: "acme.co.za", lifecycle: "customer", updatedAt: "2026-12-17T08:00:00.000Z", managers: null, services: [] };
    const base = { companies: true, contacts: true, companyManagers: true, companyServices: true };
    const off = fake();
    const on = fake();
    registerCrmProjection(off.ctx, "ns", base);
    registerCrmProjection(on.ctx, "ns", { ...base, outreach: true });
    await off.handlers.get("plugin.partnersinbiz.crm.company.upserted")!(event(company));
    await on.handlers.get("plugin.partnersinbiz.crm.company.upserted")!(event(company));
    expect(on.sql).toEqual(off.sql);
  });

  it("writes the five facts when outreach is on and the event carries them", async () => {
    const f = fake();
    registerCrmProjection(f.ctx, "ns", { companies: true, contacts: true, outreach: true });
    await f.handlers.get(CONTACT)!(event({ ...contact, outreach }));
    expect(f.sql[0].text).toContain("country, entity_type, lawful_basis, basis_source, icp_id)");
    expect(f.sql[0].text).toContain("basis_source = EXCLUDED.basis_source, icp_id = EXCLUDED.icp_id");
    expect(f.sql[0].text).toContain("WHERE ns.crm_contacts.updated_at <= EXCLUDED.updated_at");
    expect(f.sql[0].params).toEqual([...CONTACT_PARAMS_0_40_1, "ZA", "company", "legitimate_interest", "expo sheet", "icp-1"]);

    // `outreach: null` (a CRM contact with none of the facts) clears them.
    await f.handlers.get(CONTACT)!(event({ ...contact, outreach: null }));
    expect(f.sql[1].params.slice(9)).toEqual([null, null, null, null, null]);
  });

  it("leaves the stored facts alone when an older CRM sends no outreach", async () => {
    const f = fake();
    registerCrmProjection(f.ctx, "ns", { companies: true, contacts: true, outreach: true });
    await f.handlers.get(CONTACT)!(event(contact));
    expect(f.sql[0].text).toBe(CONTACT_SQL_0_40_1);
  });

  it("cleans the facts: country two letters upper case, blanks and non-strings null", () => {
    expect(cleanContactOutreach({ country: " gb ", entityType: " sole_trader ", lawfulBasis: "", basisSource: 7, icpId: "icp-2" })).toEqual({
      country: "GB",
      entityType: "sole_trader",
      lawfulBasis: null,
      basisSource: null,
      icpId: "icp-2",
    });
    for (const country of ["South Africa", "Z", "Z1", 27]) expect(cleanContactOutreach({ country }).country).toBeNull();
    for (const bad of [null, undefined, [], "x"]) {
      expect(cleanContactOutreach(bad)).toEqual({ country: null, entityType: null, lawfulBasis: null, basisSource: null, icpId: null });
    }
    expect(cleanContactOutreach({ basisSource: "x".repeat(300) }).basisSource).toHaveLength(200);
  });
});
