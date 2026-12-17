import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import express, { Router, type RequestHandler } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { authUsers, companies, companyMemberships, createDb, plugins } from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import type { PluginContext, PluginEvent, PluginPerformActionContext } from "@paperclipai/plugin-sdk";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { pluginRoutes } from "../routes/plugins.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import { createPluginEventBus } from "../services/plugin-event-bus.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { registerProspectingSpike, spikeSchemaSql } from "../../../packages/plugins/plugin-prospecting/src/spike.js";
import { registerProspectingRoute } from "../../../packages/plugins/plugin-campaigns/src/prospecting-route.js";
import { announceSuppression, suppressionPayload } from "../../../packages/plugins/plugin-campaigns/src/suppress.js";
import { createCampaign } from "../../../packages/plugins/plugin-campaigns/src/domain.js";

/**
 * SPIKE W1-02 (PAR-20817, plan PAR-20807 4.1 C; never merged). Real host pieces: the real `/api/plugins/:id/actions/:key`
 * route with the real auth middleware and member-restriction gate, the real server plugin event bus
 * (`createPluginEventBus`, the one `app.ts` builds), the real kit `registerCrmProjection` writing to embedded Postgres,
 * and Campaigns' real `announceSuppression`, `createCampaign` and the spike route. Stand-ins: the worker manager
 * (dispatches to the stub's registered action) and Campaigns' suppression read (an in-memory set).
 */

const support = await getEmbeddedPostgresTestSupport();
const PROSPECTING = "partnersinbiz.prospecting";
const CAMPAIGNS = "partnersinbiz.campaigns";
const CRM = "partnersinbiz.crm";
const NS = "plugin_prospecting_spike";
const log = (line: string) => console.log(`[W1-02] ${line}`);

function manifest(key: string): PaperclipPluginManifestV1 {
  return {
    id: key, apiVersion: 1, version: "0.0.1", displayName: key, description: "W1-02 spike", author: "Paperclip",
    categories: ["ui"], capabilities: ["ui.action.register", "events.subscribe", "events.emit"], entrypoints: { worker: "dist/worker.js", ui: "dist/ui" },
  } as PaperclipPluginManifestV1;
}

(support.supported ? describe : describe.skip)("W1-02 spike: Prospecting ↔ Campaigns ↔ CRM on real host pieces", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  let companyId = "";
  const O = `owner-${randomUUID()}`;
  const R = `restricted-${randomUUID()}`;
  let sessionUser: string | null = null;
  const bus = createPluginEventBus();
  const seen: string[] = [];
  const drafts: Array<{ id: string; name: string; caller: string; autopilotMode: string; status: string }> = [];
  const campaignsSuppressed = new Set<string>();
  const handlers = new Map<string, (p: Record<string, unknown>, c: PluginPerformActionContext) => Promise<unknown>>();
  let spike: ReturnType<typeof registerProspectingSpike>;

  // Each plugin gets the host's scoped bus, exactly what plugin-host-services.ts `events.emit`/`subscribe` call.
  const ctxFor = (pluginKey: string, extra: Record<string, unknown> = {}) => {
    const scoped = bus.forPlugin(pluginKey);
    return {
      events: {
        on: (pattern: string, handler: (e: PluginEvent) => Promise<void>) => scoped.subscribe(pattern as `plugin.${string}`, handler),
        emit: async (name: string, co: string, payload: unknown) => {
          seen.push(`plugin.${pluginKey}.${name}`);
          await scoped.emit(name, co, payload);
        },
      },
      logger: { info: (m: string, d?: unknown) => log(`${pluginKey} log: ${m} ${d ? JSON.stringify(d) : ""}`), warn: () => undefined, error: () => undefined, debug: () => undefined },
      ...extra,
    } as unknown as PluginContext;
  };

  const workerManager = {
    isRunning: vi.fn(() => true),
    call: vi.fn(async (_pluginId: string, method: string, input: { key: string; params: Record<string, unknown>; actorContext: Record<string, unknown> }) => {
      const handler = handlers.get(input.key);
      if (!handler || method !== "performAction") throw new Error(`no handler for ${input.key}`);
      return handler(input.params, { actor: input.actorContext, companyId: (input.actorContext.companyId as string | null) ?? null } as unknown as PluginPerformActionContext);
    }),
  };

  let app: express.Express;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-w1-02-spike-");
    db = createDb(tempDb.connectionString);
    const [company] = await db.insert(companies).values({ name: "Spike", issuePrefix: `S${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" }).returning();
    companyId = company!.id;
    const now = new Date();
    await db.insert(authUsers).values([O, R].map((u) => ({ id: u, name: u, email: `${u}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: O, membershipRole: "owner", status: "active" },
      // A restricted member who may open Campaigns only: the Leads tab's call to Prospecting is a second plugin.
      { companyId, principalType: "user", principalId: R, membershipRole: "admin", status: "active", restricted: true, restrictedPluginKeys: [CAMPAIGNS] },
    ]);
    await db.insert(plugins).values([PROSPECTING, CAMPAIGNS].map((key) => ({ pluginKey: key, packageName: key, version: "0.0.1", manifestJson: manifest(key), status: "ready" as const })));

    const sql = db.$client;
    for (const stmt of spikeSchemaSql(NS)) await sql.unsafe(stmt);
    const prospectingCtx = ctxFor(PROSPECTING, {
      db: {
        namespace: NS,
        execute: async (text: string, params: unknown[] = []) => { await sql.unsafe(text, params as never[]); return { rowCount: 0 }; },
        query: async (text: string, params: unknown[] = []) => [...(await sql.unsafe(text, params as never[]))],
      },
      actions: { register: (key: string, h: (p: Record<string, unknown>, c: PluginPerformActionContext) => Promise<unknown>) => void handlers.set(key, h) },
    });
    spike = registerProspectingSpike(prospectingCtx, NS);

    // Campaigns: the spike route, creating with the real domain `createCampaign` in Safe.
    registerProspectingRoute(ctxFor(CAMPAIGNS), {
      createDraft: async (co, input) => {
        const c = createCampaign({ companyId: co, name: input.name, description: input.description ?? undefined, autopilotMode: "safe" });
        drafts.push({ id: c.id, name: c.name, caller: input.caller, autopilotMode: String(c.autopilotMode), status: c.status });
        return { id: c.id, status: c.status, autopilotMode: String(c.autopilotMode) };
      },
      suppressed: async (_co, emails) => new Set(emails.filter((e) => campaignsSuppressed.has(e.toLowerCase()))),
    });

    app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, {
      deploymentMode: "authenticated",
      resolveSession: async () => sessionUser
        ? { session: { id: `session-${sessionUser}`, userId: sessionUser }, user: { id: sessionUser, name: sessionUser, email: null } } as never
        : null,
    }));
    const api = Router();
    api.use(memberRestrictionRouteGuard(db) as RequestHandler);
    api.use(pluginRoutes(db, {} as never, { scheduler: {}, jobStore: {} } as never, { workerManager } as never, undefined, { workerManager } as never));
    app.use("/api", api);
    app.use(errorHandler);
  }, 180_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  }, 60_000);

  it("(c) Prospecting keeps the CRM projection and hears Campaigns' (and the CRM's) contact.suppressed", async () => {
    const crm = ctxFor(CRM);
    const at = new Date().toISOString();
    await crm.events.emit("company.upserted", companyId, { id: "acc-acme", name: "Acme", domain: "acme.test", lifecycle: "customer", updatedAt: at });
    await crm.events.emit("contact.upserted", companyId, { id: "ct-ann", name: "Ann", emails: ["ann@acme.test"], phones: [], lifecycle: "customer", tags: [], accountIds: ["acc-acme"], updatedAt: at });
    const companiesRows = await db.$client.unsafe(`SELECT id, lifecycle FROM ${NS}.crm_companies WHERE company_id = $1`, [companyId]);
    const contactRows = await db.$client.unsafe(`SELECT id, emails, account_ids FROM ${NS}.crm_contacts WHERE company_id = $1`, [companyId]);
    log(`(c) projection crm_companies=${JSON.stringify([...companiesRows])} crm_contacts=${JSON.stringify([...contactRows])}`);
    expect(companiesRows).toHaveLength(1);
    expect(contactRows).toHaveLength(1);

    // Campaigns' real announce path (suppress.ts announceSuppression), and one from the CRM.
    await announceSuppression(ctxFor(CAMPAIGNS), companyId, suppressionPayload({ email: "bob@globex.test", reason: "unsubscribed", scope: "marketing", senderKey: "own" }));
    await crm.events.emit("contact.suppressed", companyId, { key: "k", email: "cy@initech.test", reason: "bounced", scope: "all", source: CRM, at });
    const sup = await db.$client.unsafe(`SELECT email, sender_key, source, reason FROM ${NS}.suppressions WHERE company_id = $1 ORDER BY email`, [companyId]);
    log(`(c) suppressions=${JSON.stringify([...sup])}`);
    expect([...sup].map((r) => `${r.source}:${r.email}`)).toEqual([`${CAMPAIGNS}:bob@globex.test`, `${CRM}:cy@initech.test`]);
  });

  it("(a) a Campaigns page runs partnersinbiz.prospecting's page action over the real route; a Campaigns-only member is refused", async () => {
    for (const [id, name, email] of [["cand-1", "Ann", "ann@acme.test"], ["cand-2", "Bob", "bob@globex.test"], ["cand-3", "Dee", "dee@umbrella.test"]]) {
      await db.$client.unsafe(`INSERT INTO ${NS}.candidates (id, company_id, name, email) VALUES ($1, $2, $3, $4)`, [id, companyId, name, email]);
    }
    sessionUser = O;
    // The URL and body the Campaigns UI builds (ui/add-people.tsx runCrmAction): plugin key in the path, not the row id.
    const res = await request(app).post(`/api/plugins/${PROSPECTING}/actions/prospecting.leads`).send({ companyId, params: {} });
    log(`(a) owner POST /api/plugins/${PROSPECTING}/actions/prospecting.leads -> ${res.status} ${JSON.stringify(res.body)}`);
    expect(res.status).toBe(200);
    expect(res.body.data.leads).toEqual([
      { id: "cand-1", name: "Ann", email: "ann@acme.test", inCrm: true, suppressed: false },
      { id: "cand-2", name: "Bob", email: "bob@globex.test", inCrm: false, suppressed: true },
      { id: "cand-3", name: "Dee", email: "dee@umbrella.test", inCrm: false, suppressed: false },
    ]);
    if (process.env.W1_02_ROUTE_RESPONSE) writeFileSync(process.env.W1_02_ROUTE_RESPONSE, JSON.stringify(res.body));

    sessionUser = R;
    workerManager.call.mockClear();
    const refused = await request(app).post(`/api/plugins/${PROSPECTING}/actions/prospecting.leads`).send({ companyId, params: {} });
    log(`(a) restricted member (Campaigns only) -> ${refused.status} ${JSON.stringify(refused.body)} workerCalls=${workerManager.call.mock.calls.length}`);
    expect(refused.status).toBe(403);
    expect(workerManager.call).not.toHaveBeenCalled();
  });

  it("(b) Campaigns answers Prospecting's allow-listed request/reply; an unlisted plugin is never heard; nobody can pose as another", async () => {
    const ok = await spike.proposeCampaign(companyId, { name: "ICP 1: Cape Town accountants", icpId: "icp-1" });
    log(`(b) Prospecting proposeCampaign -> ${JSON.stringify(ok)} drafts=${JSON.stringify(drafts)}`);
    expect(ok.ok).toBe(true);
    expect(drafts).toHaveLength(1);
    expect(drafts[0]).toMatchObject({ caller: PROSPECTING, status: "draft", autopilotMode: "safe" });

    campaignsSuppressed.add("old@hooli.test");
    const sup = await spike.checkSuppressed(companyId, ["old@hooli.test", "new@hooli.test"]);
    log(`(b) Prospecting checkSuppressed -> ${JSON.stringify(sup)}`);
    expect(sup.payload).toMatchObject({ suppressed: ["old@hooli.test"] });

    // Social (not on CAMPAIGNS_ROUTE_CALLERS) sends the same request: no subscription matches, no draft, no reply.
    seen.length = 0;
    await ctxFor("partnersinbiz.social").events.emit("campaign.draft.requested", companyId, { requestId: randomUUID(), name: "Not allowed" });
    log(`(b) unlisted partnersinbiz.social campaign.draft.requested -> drafts=${drafts.length} events=${JSON.stringify(seen)}`);
    expect(drafts).toHaveLength(1);
    expect(seen).toEqual(["plugin.partnersinbiz.social.campaign.draft.requested"]);

    // The bus stamps the emitter's own id; a name that tries to carry another plugin's prefix is refused.
    const spoof = await bus.forPlugin("partnersinbiz.social").emit(`plugin.${PROSPECTING}.campaign.draft.requested`, companyId, {}).then(() => "accepted", (e: Error) => e.message);
    log(`(b) spoof attempt -> ${spoof}`);
    expect(spoof).toMatch(/must not include the "plugin\." prefix/);
  });
});
