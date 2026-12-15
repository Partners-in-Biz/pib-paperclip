/**
 * PAR-9246: the client-leads route over the host's REAL plugin event bus (server/src/services/plugin-event-bus.ts). The
 * store reads are stubbed (pg.spec covers their SQL); event names, the reader allowlist, the host-set company, the client
 * check, consent per lead and paging run for real.
 */
import { describe, it, expect, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { CLIENT_LEADS_EVENTS, decodeCursor, registerClientLeadsRoute, type ClientLeadForCampaign, type ClientLeadsDeps } from "../src/client-leads-route.js";
import type { ConsentRow } from "../src/lead-store.js";
import type { ClientLead } from "../src/store.js";

interface BusEvent {
  companyId: string;
  payload?: Record<string, unknown>;
}
type Handler = (event: BusEvent) => Promise<void> | void;
interface ScopedBus {
  subscribe(pattern: string, fn: Handler): void;
  emit(name: string, companyId: string, payload: unknown): Promise<{ errors: unknown[] }>;
}
interface HostBus {
  forPlugin(pluginId: string): ScopedBus;
}

const BUS_MODULE = new URL("../../../../server/src/services/plugin-event-bus.ts", import.meta.url).href;
async function hostBus(): Promise<HostBus> {
  const mod = (await import(/* @vite-ignore */ BUS_MODULE)) as { createPluginEventBus: () => HostBus };
  return mod.createPluginEventBus();
}

type RouteCtx = Pick<PluginContext, "events" | "logger">;

function pluginCtx(bus: HostBus, pluginId: string): RouteCtx {
  const scoped = bus.forPlugin(pluginId);
  return {
    events: {
      on: (name: string, ...rest: unknown[]) => {
        scoped.subscribe(name, rest[rest.length - 1] as Handler);
        return () => undefined;
      },
      emit: async (name: string, companyId: string, payload: unknown) => {
        await scoped.emit(name, companyId, payload);
      },
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as unknown as RouteCtx;
}

/** Sends a request as `pluginId` and waits for the CRM's answer (or none). */
async function ask(bus: HostBus, pluginId: string, companyId: string, payload: Record<string, unknown>, timeoutMs = 300) {
  const ctx = pluginCtx(bus, pluginId);
  const requestId = `r-${Math.random().toString(36).slice(2)}`;
  const answer = new Promise<{ name: string; payload: Record<string, unknown> & { leads?: ClientLeadForCampaign[]; nextCursor?: string | null }; companyId: string } | null>((resolve) => {
    for (const name of [CLIENT_LEADS_EVENTS.read, CLIENT_LEADS_EVENTS.failed]) {
      ctx.events.on(`plugin.partnersinbiz.crm.${name}` as `plugin.${string}`, async (event) => {
        const body = (event.payload ?? {}) as Record<string, unknown>;
        if (body.requestId === requestId) resolve({ name, payload: body, companyId: event.companyId ?? "" });
      });
    }
    setTimeout(() => resolve(null), timeoutMs);
  });
  await ctx.events.emit(CLIENT_LEADS_EVENTS.requested, companyId, { requestId, ...payload });
  return answer;
}

const lead = (key: string, extra: Partial<ClientLead>): ClientLead => ({
  key, clientKind: "company", clientRef: "co-a", source: "form", platform: null, name: null, handle: null, email: null, message: "Private message",
  url: null, itemId: null, confidence: null, capturedAt: "2026-12-01T10:00:00.000Z", phone: null, ...extra,
});
const consent = (subjectKey: string, purpose: string, extra: Partial<ConsentRow> = {}): ConsentRow => ({
  id: `c-${subjectKey}-${purpose}`, companyId: "company-a", senderKey: "company:co-a", subjectKey, email: null, contactId: null, purpose, basis: "consent",
  granted: true, source: "form", wording: "Yes", formId: null, url: null, policyVersion: null, ipHash: "h", recordedAt: "2026-12-01T10:00:00.000Z", expiresAt: null, recordedBy: null, ...extra,
});

const LEADS = [
  lead("form:1", { name: "Ada", email: "Ada@Example.test", capturedAt: "2026-12-03T10:00:00.000Z" }),
  lead("form:2", { name: "Bob", email: "bob@example.test", phone: "+27 82 000 1111", capturedAt: "2026-12-02T10:00:00.000Z" }),
  lead("dm:3", { name: "Cy", handle: "@cy", source: "social", platform: "instagram", capturedAt: "2026-12-01T10:00:00.000Z" }),
];
const CONSENT = [
  consent("email:ada@example.test", "marketing_email"),
  consent("email:bob@example.test", "marketing_email", { granted: true, expiresAt: "2026-01-01T00:00:00.000Z" }),
  consent("phone:+27820001111", "marketing_sms", { granted: false, source: "unsubscribe_link" }),
];

async function setup(clients: string[] = ["company-a/company/co-a"]) {
  const bus = await hostBus();
  const deps = {
    clientInCompany: vi.fn(async (_ctx: unknown, companyId: string, kind: string, ref: string) => clients.includes(`${companyId}/${kind}/${ref}`)),
    readLeads: vi.fn(async (_ctx: unknown, _co: string, _k: string, _r: string, limit: number, after: { capturedAt: string } | null) =>
      LEADS.filter((row) => !after || row.capturedAt! < after.capturedAt).slice(0, limit)),
    readConsent: vi.fn(async () => CONSENT),
  };
  registerClientLeadsRoute(pluginCtx(bus, "partnersinbiz.crm"), deps as unknown as ClientLeadsDeps);
  return { bus, deps };
}

describe("client-leads route on the host event bus (PAR-9246)", () => {
  it("Campaigns gets its client's leads with that client's consent per channel; social-only is not reachable; no message", async () => {
    const { bus, deps } = await setup();
    const out = await ask(bus, "partnersinbiz.campaigns", "company-a", { clientKind: "company", clientRef: "co-a" }, 2_000);
    expect(out?.name).toBe("client-leads.read");
    expect(out?.companyId).toBe("company-a");
    expect(deps.clientInCompany).toHaveBeenCalledWith(expect.anything(), "company-a", "company", "co-a");
    expect(deps.readConsent).toHaveBeenCalledWith(expect.anything(), "company-a", "company:co-a", ["email:ada@example.test", "email:bob@example.test", "phone:+27820001111"], ["marketing_email", "marketing_sms"]);
    const body = out!.payload;
    expect(body).toMatchObject({ clientKind: "company", clientRef: "co-a", sender: "company:co-a", nextCursor: null });
    const [ada, bob, cy] = body.leads!;
    expect(ada).toMatchObject({ leadId: "form:1", email: "Ada@Example.test", reachable: true, unreachableReason: null, consent: { email: { granted: true, active: true, basis: "consent" }, sms: null } });
    // Bob: email consent expired, SMS withdrawn.
    expect(bob!.consent.email).toMatchObject({ granted: true, active: false });
    expect(bob!.consent.sms).toMatchObject({ granted: false, active: false, source: "unsubscribe_link" });
    expect(cy).toMatchObject({ leadId: "dm:3", handle: "@cy", reachable: false, unreachableReason: "social_only", consent: { email: null, sms: null } });
    expect(JSON.stringify(body)).not.toContain("Private message");
    expect(JSON.stringify(body)).not.toContain("\"h\"");
  });

  it("pages with a cursor until the last page", async () => {
    const { bus } = await setup();
    const first = await ask(bus, "partnersinbiz.campaigns", "company-a", { clientKind: "company", clientRef: "co-a", limit: 2 }, 2_000);
    expect(first!.payload.leads!.map((l) => l.leadId)).toEqual(["form:1", "form:2"]);
    expect(decodeCursor(first!.payload.nextCursor!)).toEqual({ capturedAt: "2026-12-02T10:00:00.000Z", key: "form:2" });
    const second = await ask(bus, "partnersinbiz.campaigns", "company-a", { clientKind: "company", clientRef: "co-a", limit: 2, cursor: first!.payload.nextCursor }, 2_000);
    expect(second!.payload.leads!.map((l) => l.leadId)).toEqual(["dm:3"]);
    expect(second!.payload.nextCursor).toBeNull();
  });

  it("refuses a client of another company: the company is the host's, not the payload's", async () => {
    const { bus, deps } = await setup();
    const out = await ask(bus, "partnersinbiz.campaigns", "company-b", { clientKind: "company", clientRef: "co-a", companyId: "company-a" }, 2_000);
    expect(out).toMatchObject({ name: "client-leads.failed", payload: { reason: "no_client" } });
    expect(deps.clientInCompany).toHaveBeenCalledWith(expect.anything(), "company-b", "company", "co-a");
    expect(deps.readLeads).not.toHaveBeenCalled();
  });

  it("a caller not on the allowlist gets no answer and reads nothing", async () => {
    const { bus, deps } = await setup();
    for (const plugin of ["partnersinbiz.social", "partnersinbiz.studio", "partnersinbiz.mailbox"]) {
      expect(await ask(bus, plugin, "company-a", { clientKind: "company", clientRef: "co-a" })).toBeNull();
    }
    expect(deps.clientInCompany).not.toHaveBeenCalled();
    expect(deps.readLeads).not.toHaveBeenCalled();
  });

  it("bad input is refused before any read", async () => {
    const { bus, deps } = await setup();
    for (const payload of [
      { clientKind: "own", clientRef: "co-a" },
      { clientKind: "company", clientRef: "co a; drop" },
      { clientKind: "company", clientRef: "co-a", limit: 500 },
      { clientKind: "company", clientRef: "co-a", limit: 1.5 },
      { clientKind: "company", clientRef: "co-a", cursor: "not-a-cursor" },
    ]) {
      expect(await ask(bus, "partnersinbiz.campaigns", "company-a", payload, 2_000)).toMatchObject({ name: "client-leads.failed", payload: { reason: "invalid_input" } });
    }
    expect(deps.clientInCompany).not.toHaveBeenCalled();
  });
});
