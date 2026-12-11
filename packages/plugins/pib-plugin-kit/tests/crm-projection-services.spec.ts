import { describe, expect, it } from "vitest";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { cleanServices, clientServiceRefusal, hasCrmClientService, registerCrmProjection } from "../src/crm-projection.js";

function fake(queryRows: unknown[] = []) {
  const handlers = new Map<string, (event: PluginEvent) => Promise<void>>();
  const sql: Array<{ text: string; params: unknown[] }> = [];
  const ctx = {
    events: { on: (name: string, h: (event: PluginEvent) => Promise<void>) => void handlers.set(name, h) },
    db: {
      execute: async (text: string, params: unknown[]) => void sql.push({ text, params }),
      query: async (text: string, params: unknown[]) => (sql.push({ text, params }), queryRows),
    },
    logger: { info: () => undefined },
  } as unknown as PluginContext;
  return { ctx, handlers, sql };
}

const event = (payload: unknown) => ({ companyId: "co-1", payload }) as unknown as PluginEvent;
const company = { id: "crm-a", name: "Honk", domain: "honk.co.za", lifecycle: "customer", updatedAt: "2026-12-11T00:00:00.000Z" };

describe("CRM copy: client services gating (PAR-18735)", () => {
  it("cleans service lists: lowercase, trimmed, deduplicated; empty on null/invalid (fail closed)", () => {
    expect(cleanServices([" SEO ", "social", "SEO", "", 42, "Website"])).toEqual(["seo", "social", "website"]);
    expect(cleanServices('["seo","social"]')).toEqual(["seo", "social"]);
    for (const bad of [null, undefined, {}, "not-json", 123]) expect(cleanServices(bad)).toEqual([]);
  });

  it("projects services on company.upserted and updates immediately on client.services.changed when companyServices is on", async () => {
    const on = fake();
    registerCrmProjection(on.ctx, "ns", { companies: true, contacts: false, companyServices: true });
    await on.handlers.get("plugin.partnersinbiz.crm.company.upserted")!(event({ ...company, services: ["website", "development"] }));
    expect(on.sql[0].text).toContain("services = EXCLUDED.services");
    expect(on.sql[0].params.at(-1)).toBe(JSON.stringify(["website", "development"]));

    await on.handlers.get("plugin.partnersinbiz.crm.client.services.changed")!(event({
      clientKind: "company",
      clientRef: "crm-a",
      services: ["website", "social"],
      changedAt: "2026-12-11T08:00:00.000Z",
    }));
    expect(on.sql[1].text).toContain("SET services = $3::jsonb");
    expect(on.sql[1].params).toEqual(["co-1", "crm-a", JSON.stringify(["website", "social"]), "2026-12-11T08:00:00.000Z"]);

    const off = fake();
    registerCrmProjection(off.ctx, "ns", { companies: true, contacts: false });
    await off.handlers.get("plugin.partnersinbiz.crm.company.upserted")!(event({ ...company, services: ["seo"] }));
    expect(off.sql[0].text).not.toContain("services");
    expect(off.handlers.has("plugin.partnersinbiz.crm.client.services.changed")).toBe(false);
  });

  it("hasCrmClientService fails closed when service is absent and passes when explicitly enabled", async () => {
    const disabled = fake([{ services: ["website", "development"] }]);
    expect(await hasCrmClientService(disabled.ctx, "ns", "co-1", { kind: "company", id: "crm-a" }, "social")).toBe(false);
    expect(await hasCrmClientService(disabled.ctx, "ns", "co-1", { kind: "company", id: "crm-a" }, "seo")).toBe(false);
    expect(await hasCrmClientService(disabled.ctx, "ns", "co-1", { kind: "company", id: "crm-a" }, "website")).toBe(true);

    const missing = fake([]);
    expect(await hasCrmClientService(missing.ctx, "ns", "co-1", { kind: "company", id: "crm-missing" }, "social")).toBe(false);
  });

  it("formats a clear refusal naming the client and CRM toggle", () => {
    const msg = clientServiceRefusal("Honk", { kind: "company", id: "crm-a" }, "social", "Social media");
    expect(msg).toContain("Social media is not enabled for Honk (company:crm-a)");
    expect(msg).toContain("Services they buy");
  });
});
