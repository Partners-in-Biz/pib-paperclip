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
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import prospectingManifest from "../../../packages/plugins/plugin-prospecting/src/manifest.js";
import prospectingPlugin from "../../../packages/plugins/plugin-prospecting/src/worker.js";
import { clearVendorsForTests, registerVendor } from "../../../packages/plugins/plugin-prospecting/src/vendors/registry.js";
import { createFakeVendor, FAKE_KEY } from "../../../packages/plugins/plugin-prospecting/tests/vendors/fake.js";
import { startPg as startProspectingPg, type PgHarness as ProspectingPg } from "../../../packages/plugins/plugin-prospecting/tests/helpers/pg.js";

/**
 * W2-18 (PAR-21564, PAR-21470 17.11 and 17.12, G3). `prospecting.set-adapter-setting` (the vendor slot) is person only. On the
 * real `/api/plugins/:id/actions/:key` route with the real auth middleware and member-restriction gate: a signed-in
 * person's session (owner or admin) is allowed, an agent API key and a run JWT are refused and nothing is written, and no
 * credential is 401 with the worker never called. The worker is the real Prospecting worker on its own embedded Postgres with
 * its real migrations; the fake vendor is registered so a vendor can be enabled. Stand-in: the worker manager's RPC hop.
 */

const support = await getEmbeddedPostgresTestSupport();

describe("prospecting vendor setting real route database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => expect(support.supported).toBe(true));
});

const PROSPECTING = "partnersinbiz.prospecting";
const SETTING = "prospecting.set-adapter-setting";

(support.supported ? describe : describe.skip)("Prospecting set-adapter-setting on the real host (W2-18)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  let pg: ProspectingPg;
  let prospecting: TestHarness;
  const O = `owner-${randomUUID()}`;
  const A = `admin-${randomUUID()}`;
  const id: Record<string, string> = {};
  let sessionUser: string | null = null;

  const workerManager = {
    isRunning: vi.fn(() => true),
    call: vi.fn(async (_pluginId: string, method: string, input: { key: string; params: Record<string, unknown>; actorContext: Record<string, unknown> }) => {
      if (method !== "performAction") throw new Error(`unexpected ${method}`);
      return prospecting.performAction(input.key, input.params, { companyId: input.actorContext.companyId, actor: input.actorContext } as never);
    }),
  };
  let app: express.Express;

  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "prospecting-adapter-setting-real-route");
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-w2-18-");
    db = createDb(tempDb.connectionString);
    pg = await startProspectingPg();

    const [company] = await db.insert(companies).values({ name: "W2-18", issuePrefix: `R${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" }).returning();
    id.co = company!.id;
    const now = new Date();
    await db.insert(authUsers).values({ id: O, name: O, email: `${O}@example.test`, emailVerified: true, createdAt: now, updatedAt: now });
    await db.insert(companyMemberships).values({ companyId: id.co, principalType: "user", principalId: O, membershipRole: "owner", status: "active" });
    await db.insert(authUsers).values({ id: A, name: A, email: `${A}@example.test`, emailVerified: true, createdAt: now, updatedAt: now });
    await db.insert(companyMemberships).values({ companyId: id.co, principalType: "user", principalId: A, membershipRole: "admin", status: "active" });
    const [agent] = await db.insert(agents).values({ companyId: id.co, name: "Nia", status: "active" }).returning();
    id.agent = agent!.id;
    const manifest = { ...prospectingManifest, capabilities: [...prospectingManifest.capabilities, "ui.action.register"] } as PaperclipPluginManifestV1;
    await db.insert(plugins).values({ pluginKey: PROSPECTING, packageName: PROSPECTING, version: prospectingManifest.version, manifestJson: manifest, status: "ready" });
    const keyValue = `pcp_${randomUUID()}`;
    await db.insert(agentApiKeys).values({ companyId: id.co, agentId: id.agent, responsibleUserId: O, name: "key", keyHash: createHash("sha256").update(keyValue).digest("hex") });
    id.key = keyValue;
    const [run] = await db.insert(heartbeatRuns).values({ companyId: id.co, agentId: id.agent, status: "running", invocationSource: "on_demand", responsibleUserId: O }).returning();
    id.run = run!.id;

    const at = now.toISOString();
    prospecting = createTestHarness({ manifest: prospectingManifest });
    prospecting.seed({
      companies: [{ id: id.co, issuePrefix: "R", name: "W2-18" } as never],
      agents: [{ id: id.agent, companyId: id.co, name: "Nia", status: "idle" } as never],
      accessMembers: [
        { id: `m-${O}`, companyId: id.co, principalType: "user", principalId: O, status: "active", membershipRole: "owner", grants: [], createdAt: at, updatedAt: at } as never,
        { id: `m-${A}`, companyId: id.co, principalType: "user", principalId: A, status: "active", membershipRole: "admin", grants: [], createdAt: at, updatedAt: at } as never,
      ],
    });
    (prospecting.ctx as unknown as { db: unknown }).db = pg.ctx.db;
    clearVendorsForTests();
    registerVendor(createFakeVendor());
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
    clearVendorsForTests();
    await pg?.stop();
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  }, 60_000);

  beforeEach(() => {
    sessionUser = null;
    workerManager.call.mockClear();
  });

  const bearer = (value: string) => ({ authorization: ["Bearer", value].join(" ") });
  const call = (key: string, params: Record<string, unknown>, headers: Record<string, string> = {}) => {
    const req = request(app).post(`/api/plugins/${PROSPECTING}/actions/${encodeURIComponent(key)}`).send({ companyId: id.co, params });
    for (const [name, value] of Object.entries(headers)) req.set(name, value);
    return req;
  };
  const ns = () => pg.ctx.db.namespace;
  const settings = async () => (await pg.client.query(`SELECT company_id, adapter_key, enabled, cap_cents, set_by FROM ${ns()}.adapter_settings`)).rows;
  const on = { adapterKey: FAKE_KEY, enabled: true, capCents: 1_000 };

  it("the agent key and the run JWT cannot set a vendor setting; nothing is written", async () => {
    const token = createLocalAgentJwt(id.agent!, id.co!, "process", id.run!, O)!;
    for (const [label, headers] of [["agent key", bearer(id.key!)], ["run JWT", { ...bearer(token), "x-paperclip-run-id": id.run! }]] as const) {
      const res = await call(SETTING, on, headers);
      // Refused by the worker or, for an agent the guard cannot tie to one person, by the access guard first.
      expect(res.status === 502 ? JSON.stringify(res.body) : JSON.stringify(res.body?.data), label).toMatch(/Only a signed-in person can change a vendor setting|PERMISSION_DENIED/);
      expect(res.body?.data?.ok, label).not.toBe(true);
      expect(workerManager.call.mock.calls.at(-1)?.[2]).toMatchObject({ actorContext: { type: "agent", agentId: id.agent } });
    }
    expect(await settings()).toEqual([]);
  });

  it("a signed-in person's session (owner, then admin) sets and clears a vendor; an unknown vendor and bad input are refused", async () => {
    sessionUser = O;
    const res = await call(SETTING, on);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(workerManager.call.mock.calls.at(-1)?.[2]).toMatchObject({ actorContext: { type: "user", userId: O } });
    expect(res.body.data).toMatchObject({ ok: true, setting: { adapterKey: FAKE_KEY, enabled: true, capCents: 1_000, setBy: `user:${O}` } });
    expect((await call(SETTING, { adapterKey: "provider:nobody", enabled: true })).body.data).toMatchObject({ ok: false, error: expect.stringMatching(/Unknown vendor/) });
    expect((await call(SETTING, { adapterKey: FAKE_KEY, enabled: true, capCents: -5 })).body.data).toMatchObject({ ok: false, error: expect.stringMatching(/capCents/) });
    sessionUser = A;
    expect((await call(SETTING, { adapterKey: FAKE_KEY, enabled: false })).body.data).toMatchObject({ ok: true, setting: { enabled: false, capCents: 1_000, setBy: `user:${A}` } });
    expect(await settings()).toEqual([{ company_id: id.co, adapter_key: FAKE_KEY, enabled: false, cap_cents: 1_000, set_by: `user:${A}` }]);
  });

  it("no credentials never reach the worker", async () => {
    const res = await call(SETTING, on);
    expect(res.status).toBe(401);
    expect(workerManager.call).not.toHaveBeenCalled();
  });
});
