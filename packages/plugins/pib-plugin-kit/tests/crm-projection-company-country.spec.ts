import { describe, expect, it } from "vitest";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { cleanCountry, registerCrmProjection } from "../src/crm-projection.js";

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
const COMPANY = "plugin.partnersinbiz.crm.company.upserted";
const company = {
  id: "crm-a",
  name: "Acme",
  domain: "acme.example",
  lifecycle: "prospect",
  updatedAt: "2026-12-18T08:00:00.000Z",
  billing: { email: null, phone: null, address: null, vatNumber: null, registrationNumber: null },
  hosted: { companyId: null, plan: null },
  managers: { ownerUserId: "u1", managerUserIds: [] },
  services: ["campaigns"],
};

// The company upsert exactly as kit 0.44.0 sends it for a consumer with only companies and contacts (namespace "ns").
const COMPANY_SQL_0_44_0 = `INSERT INTO ns.crm_companies (id, company_id, name, domain, lifecycle, updated_at, deleted)
         VALUES ($1, $2, $3, $4, $5, $6, false)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, domain = EXCLUDED.domain, lifecycle = EXCLUDED.lifecycle, updated_at = EXCLUDED.updated_at, deleted = false
         WHERE ns.crm_companies.updated_at <= EXCLUDED.updated_at`;
const COMPANY_PARAMS = ["crm-a", "co-1", "Acme", "acme.example", "prospect", "2026-12-18T08:00:00.000Z"];

// The option sets the other consumers pass (grep `registerCrmProjection(`), plus an explicit false.
const CONSUMER_OPTIONS: Array<Parameters<typeof registerCrmProjection>[2]> = [
  { companies: true, contacts: true, companyManagers: true, companyServices: true }, // ads, seo, social
  { companies: true, contacts: true, companyBilling: true, companyHosted: true, companyManagers: true }, // billing
  { companies: true, contacts: true, companyManagers: true }, // cockpit
  { companies: true, contacts: true, companyBilling: true, companyManagers: true }, // mailbox
  undefined, // studio
  { companies: true, contacts: true, companyManagers: true, companyServices: true, outreach: true }, // campaigns before 0.45.0
  { companies: true, contacts: true, companyCountry: false },
];

async function upsert(options: Parameters<typeof registerCrmProjection>[2], payload: unknown) {
  const f = fake();
  registerCrmProjection(f.ctx, "ns", options);
  await f.handlers.get(COMPANY)!(event(payload));
  expect(f.sql).toHaveLength(1);
  return f.sql[0];
}

describe("CRM copy: company country opt-in (PAR-20856)", () => {
  it("sends the 0.44.0 company upsert byte for byte to a consumer without the option", async () => {
    const plain = { id: company.id, name: company.name, domain: company.domain, lifecycle: company.lifecycle, updatedAt: company.updatedAt };
    for (const payload of [plain, { ...plain, country: "ZA" }, { ...plain, country: null }]) {
      const sql = await upsert({ companies: true, contacts: true }, payload);
      expect(sql.text).toBe(COMPANY_SQL_0_44_0);
      expect(sql.params).toEqual(COMPANY_PARAMS);
    }
  });

  it("every other consumer's upsert is the same whether or not the event carries a country", async () => {
    for (const options of CONSUMER_OPTIONS) {
      const without = await upsert(options, company);
      for (const country of ["ZA", null, "nonsense"]) expect(await upsert(options, { ...company, country })).toEqual(without);
    }
  });

  it("writes the cleaned country when the option is on", async () => {
    const sql = await upsert({ companies: true, contacts: true, companyCountry: true }, { ...company, country: " za " });
    expect(sql.text).toContain("(id, company_id, name, domain, lifecycle, updated_at, deleted, country)");
    expect(sql.text).toContain("VALUES ($1, $2, $3, $4, $5, $6, false, $7)");
    expect(sql.text).toContain("deleted = false, country = EXCLUDED.country");
    expect(sql.text).toContain("WHERE ns.crm_companies.updated_at <= EXCLUDED.updated_at");
    expect(sql.params).toEqual([...COMPANY_PARAMS, "ZA"]);

    // With the other jsonb options the country still lands in its own numbered slot, as plain text.
    const all = await upsert({ companies: true, contacts: true, companyManagers: true, companyServices: true, companyCountry: true }, { ...company, country: "gb" });
    expect(all.text).toContain("(id, company_id, name, domain, lifecycle, updated_at, deleted, managers, services, country)");
    expect(all.text).toContain("$7::jsonb, $8::jsonb, $9)");
    expect(all.params[8]).toBe("GB");

    // `country: null` (a CRM company without one) clears it; an unreadable value is stored as null too.
    expect((await upsert({ companies: true, contacts: true, companyCountry: true }, { ...company, country: null })).params[6]).toBeNull();
    expect((await upsert({ companies: true, contacts: true, companyCountry: true }, { ...company, country: "South Africa" })).params[6]).toBeNull();
  });

  it("leaves the stored country alone when an older CRM sends none", async () => {
    const sql = await upsert({ companies: true, contacts: true, companyCountry: true }, { id: company.id, name: company.name, domain: company.domain, lifecycle: company.lifecycle, updatedAt: company.updatedAt });
    expect(sql.text).toBe(COMPANY_SQL_0_44_0);
  });

  it("cleanCountry keeps two letters, upper case, and nothing else", () => {
    expect(cleanCountry(" za ")).toBe("ZA");
    for (const bad of ["South Africa", "Z", "Z1", "", 27, null, undefined, {}, ["ZA"]]) expect(cleanCountry(bad)).toBeNull();
  });
});
