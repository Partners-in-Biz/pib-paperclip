/**
 * Stage 4e (plan PAR-9192 rev 2, 5.5 and 7): a client's CRM leads for Pick from CRM. A lead without consent or reach
 * cannot be picked; only the channels with consent are copied. The reader asks the CRM over the bus and never takes a
 * reply for another company or client.
 */
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { describe, expect, it } from "vitest";
import { crmClientLeadsReader, leadOf, leadsFailureText, pickability, type CrmClientLead } from "../src/client-leads.js";

const ON = { granted: true, active: true };
const lead = (over: Partial<CrmClientLead>): CrmClientLead => ({
  leadId: "l1", name: "Ada", email: "ada@x.test", phone: null, handle: null, platform: null, source: "form", capturedAt: null,
  reachable: true, unreachableReason: null, consent: { email: null, sms: null }, ...over,
});

describe("pickability", () => {
  it("a lead without consent on record cannot be picked", () => {
    expect(pickability(lead({}))).toMatchObject({ pickable: false, blocked: "no_consent" });
  });
  it("withdrawn or expired consent cannot be picked", () => {
    expect(pickability(lead({ consent: { email: { granted: false, active: false }, sms: null } }))).toMatchObject({ pickable: false, blocked: "consent_inactive" });
    expect(pickability(lead({ consent: { email: { granted: true, active: false }, sms: null } }))).toMatchObject({ pickable: false, blocked: "consent_inactive" });
  });
  it("a social-only lead is not reachable, consent or not", () => {
    expect(pickability(lead({ email: null, handle: "@ada", reachable: false, unreachableReason: "social_only", consent: { email: ON, sms: ON } }))).toMatchObject({ pickable: false, blocked: "not_reachable" });
  });
  it("copies only the channels with consent", () => {
    expect(pickability(lead({ phone: "082 111 0001", consent: { email: ON, sms: null } }))).toMatchObject({ pickable: true, blocked: null, channels: { email: true, sms: false } });
    expect(pickability(lead({ phone: "082 111 0001", consent: { email: null, sms: ON } }))).toMatchObject({ pickable: true, channels: { email: false, sms: true } });
  });
  it("leadOf never trusts reachable without an email or phone, and drops a lead with no id", () => {
    expect(leadOf({ leadId: "x", reachable: true, email: "", phone: null })?.reachable).toBe(false);
    expect(leadOf({ name: "No id" })).toBeNull();
    expect(leadOf({ leadId: "y", email: "ADA@X.TEST", reachable: true, consent: { email: { granted: true, active: true } } })).toMatchObject({ email: "ada@x.test", consent: { email: { active: true }, sms: null } });
  });
});

function bus() {
  const handlers = new Map<string, Array<(e: PluginEvent) => Promise<void>>>();
  const emitted: Array<{ name: string; companyId: string; payload: Record<string, unknown> }> = [];
  const events = {
    on: (name: string, fn: (e: PluginEvent) => Promise<void>) => { handlers.set(name, [...(handlers.get(name) ?? []), fn]); },
    emit: async (name: string, companyId: string, payload: Record<string, unknown>) => { emitted.push({ name, companyId, payload }); },
  };
  const deliver = async (name: string, companyId: string, payload: Record<string, unknown>) => {
    for (const fn of handlers.get(`plugin.partnersinbiz.crm.${name}`) ?? []) await fn({ eventType: name, companyId, payload } as unknown as PluginEvent);
  };
  return { ctx: { events } as unknown as Pick<PluginContext, "events">, emitted, deliver };
}

describe("crmClientLeadsReader", () => {
  const client = { kind: "company" as const, id: "acme" };
  it("asks the CRM for a page of 200 and takes the reply for this company and client", async () => {
    const b = bus();
    const pending = crmClientLeadsReader(b.ctx)("co1", client, "cur1");
    await Promise.resolve(); await Promise.resolve();
    expect(b.emitted[0]).toMatchObject({ name: "client-leads.requested", companyId: "co1", payload: { clientKind: "company", clientRef: "acme", limit: 200, cursor: "cur1" } });
    const requestId = b.emitted[0]!.payload.requestId as string;
    // Another company's reply with the same id is never taken.
    await b.deliver("client-leads.read", "co2", { requestId, clientKind: "company", clientRef: "acme", leads: [{ leadId: "evil" }], nextCursor: null });
    await b.deliver("client-leads.read", "co1", { requestId, clientKind: "company", clientRef: "acme", leads: [{ leadId: "l1", email: "a@x.test", reachable: true }], nextCursor: "next" });
    const page = await pending;
    expect(page).toMatchObject({ status: "read", nextCursor: "next" });
    expect(page.status === "read" && page.leads.map((l) => l.leadId)).toEqual(["l1"]);
  });
  it("a page for another client is refused; a failure and a silence are explained", async () => {
    const b = bus();
    const pending = crmClientLeadsReader(b.ctx)("co1", client, null);
    await Promise.resolve(); await Promise.resolve();
    expect(b.emitted[0]!.payload).not.toHaveProperty("cursor");
    await b.deliver("client-leads.read", "co1", { requestId: b.emitted[0]!.payload.requestId, clientKind: "company", clientRef: "other", leads: [] });
    expect(await pending).toEqual({ status: "failed", reason: "wrong_client" });
    const silent = await crmClientLeadsReader(bus().ctx, 5)("co1", client, null);
    expect(silent).toEqual({ status: "no_ack" });
    expect(leadsFailureText({ status: "no_ack" })).toMatch(/did not answer/);
    expect(leadsFailureText({ status: "failed", reason: "no_client" })).toMatch(/not in the CRM/);
  });
});
