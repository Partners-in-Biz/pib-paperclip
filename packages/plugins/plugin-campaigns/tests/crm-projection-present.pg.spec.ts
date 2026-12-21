/**
 * PAR-21841: the CRM deleted the canary company a second time, its `company.deleted` was never sent (a fixed hand-off
 * key before PAR-20852), and Campaigns kept listing it for good. The CRM's full share now ends with the lists of live
 * ids (`company.present`, `contact.present`); Campaigns' copy drops what the CRM no longer has. Real Postgres.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { listCrmCompanies, listCrmContacts, registerCrmProjection } from "@partnersinbiz/pib-plugin-kit";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const NS = "plugin_campaigns_d355219713";
const CO = "co-1";
const OTHER = "co-2";
const CRM = "plugin.partnersinbiz.crm";
const OLD = "2026-11-19T05:13:14.030Z";
const AS_OF = "2026-12-21T02:00:00.000Z";

describe.skipIf(!available)("Campaigns CRM copy drops records the CRM no longer has (PAR-21841)", () => {
  let h: PgHarness;
  let ctx: PluginContext;
  const handlers = new Map<string, (event: PluginEvent) => Promise<void>>();
  const send = async (name: string, companyId: string, payload: unknown) => {
    await handlers.get(`${CRM}.${name}`)?.({ companyId, payload } as unknown as PluginEvent);
  };
  const company = (id: string, name: string, updatedAt = OLD) => ({ id, name, domain: null, lifecycle: "customer", updatedAt });
  const contact = (id: string, name: string, updatedAt = OLD) => ({ id, name, emails: [], phones: [], lifecycle: "lead", tags: [], accountIds: [], updatedAt });
  const companyIds = async (companyId: string) => (await listCrmCompanies(ctx, NS, companyId)).map((row) => row.id);
  const contactIds = async (companyId: string) => (await listCrmContacts(ctx, NS, companyId)).map((row) => row.id);

  beforeAll(async () => {
    h = await startPg();
    ctx = Object.assign(Object.create(h.ctx), {
      db: h.ctx.db,
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
      events: { on: (name: string, handler: (event: PluginEvent) => Promise<void>) => void handlers.set(name, handler) },
    }) as PluginContext;
    // The options Campaigns registers with (worker.ts).
    registerCrmProjection(ctx, NS, { companies: true, contacts: true, companyManagers: true, companyServices: true, outreach: true, companyCountry: true });
    await send("company.upserted", CO, company("canary-daf7b7d3", "PiB Canary Co"));
    await send("company.upserted", CO, company("acme", "Acme"));
    await send("company.upserted", OTHER, company("other-co", "Other tenant's client"));
    await send("contact.upserted", CO, contact("canary-ct", "Canary Contact"));
    await send("contact.upserted", CO, contact("jo", "Jo"));
  }, 60_000);
  afterAll(async () => h?.stop());

  it("lists the deleted canary until the CRM says what it still has", async () => {
    expect(await companyIds(CO)).toEqual(["acme", "canary-daf7b7d3"]);
  });

  it("an unreadable list changes nothing", async () => {
    await send("company.present", CO, { ids: ["acme"] });
    await send("company.present", CO, { ids: "acme", asOf: AS_OF });
    await send("company.present", CO, { ids: ["acme", 7], asOf: AS_OF });
    await send("company.present", CO, { ids: ["acme"], asOf: "not a date" });
    expect(await companyIds(CO)).toEqual(["acme", "canary-daf7b7d3"]);
  });

  it("drops the companies and contacts the CRM no longer has, keeps a record made after the list and the other tenant", async () => {
    // Made after the CRM read its list: not in it, and it must stay.
    await send("company.upserted", CO, company("new-co", "New Co", "2026-12-21T02:00:05.000Z"));
    await send("company.present", CO, { ids: ["acme"], asOf: AS_OF });
    await send("contact.present", CO, { ids: ["jo"], asOf: AS_OF });
    expect(await companyIds(CO)).toEqual(["acme", "new-co"]);
    expect(await contactIds(CO)).toEqual(["jo"]);
    expect(await companyIds(OTHER)).toEqual(["other-co"]);
  });

  it("an older upsert still on its way does not bring a dropped company back", async () => {
    await send("company.upserted", CO, company("canary-daf7b7d3", "PiB Canary Co"));
    expect(await companyIds(CO)).not.toContain("canary-daf7b7d3");
  });

  it("a company the CRM makes again comes back", async () => {
    await send("company.upserted", CO, company("canary-daf7b7d3", "PiB Canary Co", "2026-12-21T03:00:00.000Z"));
    expect(await companyIds(CO)).toContain("canary-daf7b7d3");
  });
});
