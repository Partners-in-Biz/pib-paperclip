import { createHash, randomUUID } from "node:crypto";
import express, { Router, type RequestHandler } from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { agentApiKeys, agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, plugins } from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { createTestHarness, type TestHarness } from "@paperclipai/plugin-sdk/testing";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { pluginRoutes } from "../routes/plugins.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import { createPluginEventBus } from "../services/plugin-event-bus.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import campaignsManifest from "../../../packages/plugins/plugin-campaigns/src/manifest.js";
import campaignsPlugin from "../../../packages/plugins/plugin-campaigns/src/worker.js";
import { startPg as startCampaignsPg, type PgHarness as CampaignsPg } from "../../../packages/plugins/plugin-campaigns/tests/helpers/pg.js";
import prospectingManifest from "../../../packages/plugins/plugin-prospecting/src/manifest.js";
import prospectingPlugin from "../../../packages/plugins/plugin-prospecting/src/worker.js";
import { startPg as startProspectingPg, type PgHarness as ProspectingPg } from "../../../packages/plugins/plugin-prospecting/tests/helpers/pg.js";

/**
 * W1-14 (PAR-20835, plan PAR-20807 rev 3; proof S3). On real host pieces: the real `/api/plugins/:id/actions/:key`
 * route with the real auth middleware (a person's session, an agent API key, a run JWT) and member-restriction gate,
 * and the real server plugin event bus (`createPluginEventBus`). The workers are the real Campaigns and Prospecting
 * workers (their real `setup`, access guards and handlers) inside the SDK test harness, each on its own embedded
 * Postgres with its real migrations. Stand-in: the worker manager's RPC hop (it hands the host-built action context to
 * the Campaigns worker unchanged).
 *
 * - Canary: one ICP gives one draft campaign with `icp_id`, mode `safe`, not launched (Prospecting `propose-campaign`
 *   over the real bus to Campaigns' route, and back).
 * - S3: `campaigns.pool-policy-save` is a signed-in person's: the agent key and the run JWT are refused; a country
 *   outside the outreach rules is dropped, not added.
 */

const support = await getEmbeddedPostgresTestSupport();

describe("campaigns pool policy real route database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => expect(support.supported).toBe(true));
});

const CAMPAIGNS = "partnersinbiz.campaigns";
const PROSPECTING = "partnersinbiz.prospecting";

function hostManifest(manifest: PaperclipPluginManifestV1): PaperclipPluginManifestV1 {
  return { ...manifest, capabilities: [...manifest.capabilities, "ui.action.register"] } as PaperclipPluginManifestV1;
}

(support.supported ? describe : describe.skip)("Campaigns ICP drafts and the person-only pool policy on the real host (W1-14, S3)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  let campaignsPg: CampaignsPg;
  let prospectingPg: ProspectingPg;
  let campaigns: TestHarness;
  let prospecting: TestHarness;
  const O = `owner-${randomUUID()}`;
  const M = `member-${randomUUID()}`;
  const id: Record<string, string> = {};
  let sessionUser: string | null = null;
  const bus = createPluginEventBus();
  const seen: string[] = [];

  /** The worker's `ctx.events.on/emit` on the host's scoped bus, as plugin-host-services.ts wires them. */
  const onRealBus = (harness: TestHarness, pluginKey: string) => {
    const scoped = bus.forPlugin(pluginKey);
    const events = harness.ctx.events as unknown as Record<string, unknown>;
    events.on = (pattern: string, a: unknown, b?: unknown) => scoped.subscribe(pattern as `plugin.${string}`, a as never, b as never);
    events.emit = async (name: string, companyId: string, payload: unknown) => {
      seen.push(`plugin.${pluginKey}.${name}`);
      await scoped.emit(name, companyId, payload);
    };
  };

  const workerManager = {
    isRunning: vi.fn(() => true),
    call: vi.fn(async (_pluginId: string, method: string, input: { key: string; params: Record<string, unknown>; actorContext: Record<string, unknown> }) => {
      if (method !== "performAction") throw new Error(`unexpected ${method}`);
      return campaigns.performAction(input.key, input.params, { companyId: input.actorContext.companyId, actor: input.actorContext } as never);
    }),
  };

  let app: express.Express;

  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "campaigns-pool-policy-real-route");
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-w1-14-");
    db = createDb(tempDb.connectionString);
    campaignsPg = await startCampaignsPg();
    prospectingPg = await startProspectingPg();

    const [company] = await db.insert(companies).values({ name: "W1-14", issuePrefix: `W${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" }).returning();
    id.co = company!.id;
    const now = new Date();
    await db.insert(authUsers).values([O, M].map((u) => ({ id: u, name: u, email: `${u}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values([
      { companyId: id.co, principalType: "user", principalId: O, membershipRole: "owner", status: "active" },
      { companyId: id.co, principalType: "user", principalId: M, membershipRole: "member", status: "active" },
    ]);
    const [agent] = await db.insert(agents).values({ companyId: id.co, name: "Nia", status: "active" }).returning();
    id.agent = agent!.id;
    const [row] = await db.insert(plugins).values({ pluginKey: CAMPAIGNS, packageName: CAMPAIGNS, version: "1.0.0", manifestJson: hostManifest(campaignsManifest as PaperclipPluginManifestV1), status: "ready" }).returning();
    id.campaigns = row!.id;
    const keyValue = `pcp_${randomUUID()}`;
    await db.insert(agentApiKeys).values({ companyId: id.co, agentId: id.agent, responsibleUserId: O, name: "key", keyHash: createHash("sha256").update(keyValue).digest("hex") });
    id.key = keyValue;
    const [run] = await db.insert(heartbeatRuns).values({ companyId: id.co, agentId: id.agent, status: "running", invocationSource: "on_demand", responsibleUserId: O }).returning();
    id.run = run!.id;

    const at = now.toISOString();
    const member = (userId: string, role: string) => ({ id: `m-${userId}`, companyId: id.co, principalType: "user", principalId: userId, status: "active", membershipRole: role, grants: [], createdAt: at, updatedAt: at }) as never;
    const seed = (harness: TestHarness) => harness.seed({
      companies: [{ id: id.co, issuePrefix: "W", name: "W1-14" } as never],
      agents: [{ id: id.agent, companyId: id.co, name: "Nia", status: "idle" } as never],
      accessMembers: [member(O, "owner"), member(M, "member")],
    });

    campaigns = createTestHarness({ manifest: campaignsManifest, config: { timezone: "UTC", publicBaseUrl: "https://paperclip.test" } });
    seed(campaigns);
    (campaigns.ctx as unknown as { db: unknown }).db = campaignsPg.ctx.db;
    onRealBus(campaigns, CAMPAIGNS);
    await campaignsPlugin.definition.setup(campaigns.ctx as PluginContext);

    prospecting = createTestHarness({ manifest: prospectingManifest });
    seed(prospecting);
    (prospecting.ctx as unknown as { db: unknown }).db = prospectingPg.ctx.db;
    onRealBus(prospecting, PROSPECTING);
    await prospectingPlugin.definition.setup(prospecting.ctx as PluginContext);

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
  }, 240_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await campaignsPg?.stop();
    await prospectingPg?.stop();
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  }, 60_000);

  beforeEach(() => {
    sessionUser = null;
    seen.length = 0;
    workerManager.call.mockClear();
  });

  const cq = async (sql: string, params: unknown[] = []) => (await campaignsPg.client.query(sql, params)).rows as Array<Record<string, unknown>>;
  const bearer = (value: string) => ({ authorization: ["Bearer", value].join(" ") });
  const call = (key: string, params: Record<string, unknown>, headers: Record<string, string> = {}) => {
    const req = request(app).post(`/api/plugins/${CAMPAIGNS}/actions/${encodeURIComponent(key)}`).send({ companyId: id.co, params });
    for (const [name, value] of Object.entries(headers)) req.set(name, value);
    return req;
  };
  const campaignRows = async () => cq(`SELECT id, status, autopilot_mode, icp_id, launched_at, approval_issue_id, owner_user_id, owner_agent_id, pool_policy FROM ${campaignsPg.ctx.db.namespace}.campaigns WHERE company_id = $1 ORDER BY created_at`, [id.co]);

  it("canary: one ICP gives one draft campaign with icp_id, mode safe, not launched, over the real bus", async () => {
    const tool = (name: string, params: Record<string, unknown>) => prospecting.executeTool<{ data?: Record<string, unknown>; error?: string }>(name, params, { companyId: id.co, agentId: id.agent, runId: id.run, projectId: "" } as never);
    const created = await tool("create-icp", { name: "Cape Town accountants", markets: ["ZA"] });
    const icp = (created.data as { icp: { id: string } }).icp;
    const first = await tool("propose-campaign", { icpId: icp.id });
    expect(first.error, JSON.stringify(first)).toBeUndefined();
    const rows = await campaignRows();
    expect(rows).toEqual([expect.objectContaining({ status: "draft", autopilot_mode: "safe", icp_id: icp.id, launched_at: null, approval_issue_id: null, owner_user_id: null, owner_agent_id: null, pool_policy: null })]);
    expect(first.data).toEqual({ icpId: icp.id, campaign: { id: rows[0]!.id, status: "draft", autopilotMode: "safe", icpId: icp.id, existing: false } });
    expect(seen).toEqual(expect.arrayContaining([`plugin.${PROSPECTING}.campaign.draft.requested`, `plugin.${CAMPAIGNS}.campaign.draft.created`]));
    // Asking again gives the same draft.
    const again = await tool("propose-campaign", { icpId: icp.id });
    expect(again.data).toMatchObject({ campaign: { id: rows[0]!.id, existing: true } });
    expect(await campaignRows()).toHaveLength(1);
    id.campaign = rows[0]!.id as string;
  });

  it("S3: the agent key and the run JWT are refused on pool-policy-save; nothing is written", async () => {
    const policy = { campaignId: id.campaign, minFit: 60, trancheSize: 25, dailyCap: 20, allowedCountries: ["ZA"] };
    const token = createLocalAgentJwt(id.agent!, id.co!, "process", id.run!, O)!;
    for (const [label, headers] of [["agent key", bearer(id.key!)], ["run JWT", { ...bearer(token), "x-paperclip-run-id": id.run! }]] as const) {
      const res = await call("campaigns.pool-policy-save", policy, headers);
      const body = JSON.stringify(res.body);
      // Refused by the worker (person-only) or, for an agent the guard cannot tie to one person, by the access guard first.
      expect(res.status === 502 ? body : JSON.stringify(res.body?.data), label).toMatch(/Only a signed-in person|PERMISSION_DENIED/);
      expect(workerManager.call.mock.calls.at(-1)?.[2]).toMatchObject({ actorContext: { type: "agent", agentId: id.agent } });
    }
    expect((await campaignRows()).map((r) => r.pool_policy)).toEqual([null]);
  });

  it("S3: a person's session saves it; a country outside the rules is dropped, not added", async () => {
    sessionUser = M;
    const res = await call("campaigns.pool-policy-save", { campaignId: id.campaign, minFit: 60, trancheSize: 25, dailyCap: 20, allowedCountries: ["ZA", "GB", "DE", "FR"] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(workerManager.call.mock.calls.at(-1)?.[2]).toMatchObject({ actorContext: { type: "user", userId: M, agentId: null } });
    expect(res.body.data).toMatchObject({ poolPolicy: { minFit: 60, trancheSize: 25, dailyCap: 20, allowedCountries: ["GB", "ZA"], setBy: `user:${M}` }, droppedCountries: ["DE", "FR"] });
    expect((await campaignRows())[0]!.pool_policy).toMatchObject({ allowedCountries: ["GB", "ZA"], minFit: 60 });
  });

  it("no credentials never reach the worker", async () => {
    const res = await call("campaigns.pool-policy-save", { campaignId: id.campaign, minFit: 1 });
    expect(res.status).toBe(401);
    expect(workerManager.call).not.toHaveBeenCalled();
  });
});

