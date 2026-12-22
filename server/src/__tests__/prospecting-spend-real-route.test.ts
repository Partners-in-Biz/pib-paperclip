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
import { startPg as startProspectingPg, type PgHarness as ProspectingPg } from "../../../packages/plugins/plugin-prospecting/tests/helpers/pg.js";

/**
 * W2-16 (PAR-21563, PAR-21470 17.12 items 10 and 15). `prospecting.set-spend-cap` is owner only and
 * `prospecting.record-spend` (a person's manual ledger entry, a CIPC purchase) is person only. On the real
 * `/api/plugins/:id/actions/:key` route with the real auth middleware and member-restriction gate: the owner's session is
 * allowed, an admin's session cannot set the cap, an agent API key and a run JWT are refused for both and nothing is
 * written, and no credential is 401 with the worker never called.
 * The worker is the real Prospecting worker (real `setup` and access guard) on its own embedded Postgres with its real
 * migrations. Stand-in: the worker manager's RPC hop (it hands the host-built action context on unchanged).
 */

const support = await getEmbeddedPostgresTestSupport();

describe("prospecting spend actions real route database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => expect(support.supported).toBe(true));
});

const PROSPECTING = "partnersinbiz.prospecting";
const CAP = "prospecting.set-spend-cap";
const RECORD = "prospecting.record-spend";

(support.supported ? describe : describe.skip)("Prospecting set-spend-cap and record-spend on the real host (W2-16)", () => {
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
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "prospecting-spend-real-route");
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-w2-16-");
    db = createDb(tempDb.connectionString);
    pg = await startProspectingPg();

    const [company] = await db.insert(companies).values({ name: "W2-16", issuePrefix: `R${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" }).returning();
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
      companies: [{ id: id.co, issuePrefix: "R", name: "W2-16" } as never],
      agents: [{ id: id.agent, companyId: id.co, name: "Nia", status: "idle" } as never],
      accessMembers: [
        { id: `m-${O}`, companyId: id.co, principalType: "user", principalId: O, status: "active", membershipRole: "owner", grants: [], createdAt: at, updatedAt: at } as never,
        { id: `m-${A}`, companyId: id.co, principalType: "user", principalId: A, status: "active", membershipRole: "admin", grants: [], createdAt: at, updatedAt: at } as never,
      ],
    });
    (prospecting.ctx as unknown as { db: unknown }).db = pg.ctx.db;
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
  const caps = async () => (await pg.client.query(`SELECT cap_cents, spent_cents, set_by FROM ${ns()}.spend_caps`)).rows;
  const ledger = async () => (await pg.client.query(`SELECT kind, source_key, status, settled_cents, actor FROM ${ns()}.spend_ledger ORDER BY created_at`)).rows;
  const purchase = { sourceKey: "native:cipc", amountMinor: 3_000, note: "CIPC disclosure extract" };

  it("the agent key and the run JWT cannot set the cap or record a purchase; nothing is written", async () => {
    const token = createLocalAgentJwt(id.agent!, id.co!, "process", id.run!, O)!;
    for (const [label, headers] of [["agent key", bearer(id.key!)], ["run JWT", { ...bearer(token), "x-paperclip-run-id": id.run! }]] as const) {
      for (const [key, params, refusal] of [[CAP, { capCents: 95_000 }, /Only the company owner can set the spend cap|PERMISSION_DENIED/], [RECORD, purchase, /Only a signed-in person can record a purchase|PERMISSION_DENIED/]] as const) {
        const res = await call(key, params, headers);
        // Refused by the worker or, for an agent the guard cannot tie to one person, by the access guard first.
        expect(res.status === 502 ? JSON.stringify(res.body) : JSON.stringify(res.body?.data), `${label} ${key}`).toMatch(refusal);
        expect(res.body?.data?.ok, `${label} ${key}`).not.toBe(true);
        expect(workerManager.call.mock.calls.at(-1)?.[2]).toMatchObject({ actorContext: { type: "agent", agentId: id.agent } });
      }
    }
    expect(await caps()).toEqual([]);
    expect(await ledger()).toEqual([]);
  });

  it("an admin's session cannot set the cap", async () => {
    sessionUser = A;
    const res = await call(CAP, { capCents: 95_000 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.data).toEqual({ ok: false, error: "Only the company owner can set the spend cap. An agent cannot." });
    expect(await caps()).toEqual([]);
  });

  it("the owner's session sets the cap (a bad value is refused); a person's session records a purchase", async () => {
    sessionUser = O;
    const bad = await call(CAP, { capCents: -1 });
    expect(bad.body.data).toMatchObject({ ok: false, error: expect.stringMatching(/capCents/) });
    const ok = await call(CAP, { capCents: 95_000 });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(workerManager.call.mock.calls.at(-1)?.[2]).toMatchObject({ actorContext: { type: "user", userId: O } });
    expect(ok.body.data).toMatchObject({ ok: true, pilot: { capCents: 95_000, spentCents: 0, setBy: `user:${O}` } });
    sessionUser = A;
    const rec = await call(RECORD, purchase);
    expect(rec.body.data).toMatchObject({ ok: true, cents: 3_000, pilot: { capCents: 95_000, spentCents: 3_000 } });
    expect(await caps()).toEqual([{ cap_cents: 95_000, spent_cents: 3_000, set_by: `user:${O}` }]);
    expect(await ledger()).toEqual([{ kind: "manual", source_key: "native:cipc", status: "settled", settled_cents: 3_000, actor: `user:${A}` }]);
  });

  it("the settings panel read: a person may edit, an agent reads it with no rights (W2-19)", async () => {
    const view = "prospecting.settings-view";
    sessionUser = O;
    expect((await call(view, {})).body.data).toMatchObject({ canEdit: true, canSetCap: true, spend: { ok: true, value: { capCents: 95_000, spentCents: 3_000 } } });
    sessionUser = A;
    expect((await call(view, {})).body.data).toMatchObject({ canEdit: true, canSetCap: false });
    sessionUser = null;
    const token = createLocalAgentJwt(id.agent!, id.co!, "process", id.run!, O)!;
    for (const headers of [bearer(id.key!), { ...bearer(token), "x-paperclip-run-id": id.run! }]) {
      const res = await call(view, {}, headers);
      // An agent the access guard lets read gets no rights; one it cannot tie to a person is refused by the guard.
      if (res.status === 200) expect(res.body.data?.canEdit ?? false).toBe(false);
      expect(res.body?.data?.canEdit).not.toBe(true);
      expect(res.body?.data?.canSetCap).not.toBe(true);
    }
  });

  it("no credentials never reach the worker", async () => {
    for (const key of [CAP, RECORD]) {
      const res = await call(key, { capCents: 1 });
      expect(res.status).toBe(401);
    }
    expect(workerManager.call).not.toHaveBeenCalled();
  });
});
