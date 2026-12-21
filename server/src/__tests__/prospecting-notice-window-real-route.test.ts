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
 * W2-15 (PAR-21559, PAR-21470 17.12 item 3). `prospecting.set-notice-window` is a person-only write: it stores the company's
 * s18 notice window (`days`, 1 to 30, lower only) in `company_settings` and shortens the waiting rows. On the
 * real `/api/plugins/:id/actions/:key` route with the real auth middleware and member-restriction gate: a session user is
 * allowed (and a raise or a bad value is refused), an agent API key and a run JWT are refused and nothing is written, and no credential
 * is 401 with the worker never called.
 * The worker is the real Prospecting worker (real `setup` and access guard) on its own embedded Postgres with its real
 * migrations. Stand-in: the worker manager's RPC hop (it hands the host-built action context on unchanged).
 */

const support = await getEmbeddedPostgresTestSupport();

describe("prospecting set-notice-window real route database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => expect(support.supported).toBe(true));
});

const PROSPECTING = "partnersinbiz.prospecting";
const KEY = "prospecting.set-notice-window";

(support.supported ? describe : describe.skip)("Prospecting set-notice-window on the real host (W2-15)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  let pg: ProspectingPg;
  let prospecting: TestHarness;
  const O = `owner-${randomUUID()}`;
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
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "prospecting-notice-window-real-route");
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-w2-15-");
    db = createDb(tempDb.connectionString);
    pg = await startProspectingPg();

    const [company] = await db.insert(companies).values({ name: "W2-15", issuePrefix: `R${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" }).returning();
    id.co = company!.id;
    const now = new Date();
    await db.insert(authUsers).values({ id: O, name: O, email: `${O}@example.test`, emailVerified: true, createdAt: now, updatedAt: now });
    await db.insert(companyMemberships).values({ companyId: id.co, principalType: "user", principalId: O, membershipRole: "owner", status: "active" });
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
      companies: [{ id: id.co, issuePrefix: "R", name: "W2-15" } as never],
      agents: [{ id: id.agent, companyId: id.co, name: "Nia", status: "idle" } as never],
      accessMembers: [{ id: `m-${O}`, companyId: id.co, principalType: "user", principalId: O, status: "active", membershipRole: "owner", grants: [], createdAt: at, updatedAt: at } as never],
    });
    (prospecting.ctx as unknown as { db: unknown }).db = pg.ctx.db;
    await prospectingPlugin.definition.setup(prospecting.ctx as PluginContext);

    const ns = pg.ctx.db.namespace;
    await pg.client.query(`INSERT INTO ${ns}.icps (id, company_id, name, created_by) VALUES ('icp-1', $1, 'I', 'test')`, [id.co]);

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
  const call = (params: Record<string, unknown>, headers: Record<string, string> = {}) => {
    const req = request(app).post(`/api/plugins/${PROSPECTING}/actions/${encodeURIComponent(KEY)}`).send({ companyId: id.co, params });
    for (const [name, value] of Object.entries(headers)) req.set(name, value);
    return req;
  };
  const ns = () => pg.ctx.db.namespace;
  const settings = async () => (await pg.client.query(`SELECT key, value, set_by FROM ${ns()}.company_settings ORDER BY key`)).rows;
  const seedRow = () => pg.client.query(`INSERT INTO ${ns()}.candidates (id, company_id, icp_id, person_name, org_domain, status, notice_due_by) VALUES ('c-1', $1, 'icp-1', 'Ann Smith', 'smile.test', 'scored', now() + interval '30 days') ON CONFLICT DO NOTHING`, [id.co]);
  const dueIn = async () => Math.round(Number(((await pg.client.query(`SELECT extract(epoch FROM notice_due_by - created_at) / 86400 AS d FROM ${ns()}.candidates WHERE id = 'c-1'`)).rows[0] as { d: string }).d));

  it("the agent key and the run JWT are refused; nothing is written and no row is touched", async () => {
    await seedRow();
    const token = createLocalAgentJwt(id.agent!, id.co!, "process", id.run!, O)!;
    for (const [label, headers] of [["agent key", bearer(id.key!)], ["run JWT", { ...bearer(token), "x-paperclip-run-id": id.run! }]] as const) {
      const res = await call({ days: 7 }, headers);
      // Refused by the worker (person only) or, for an agent the guard cannot tie to one person, by the access guard first.
      expect(res.status === 502 ? JSON.stringify(res.body) : JSON.stringify(res.body?.data), label).toMatch(/Only a signed-in person can change the notice window|PERMISSION_DENIED/);
      expect(res.body?.data?.days, label).toBeUndefined();
      expect(workerManager.call.mock.calls.at(-1)?.[2]).toMatchObject({ actorContext: { type: "agent", agentId: id.agent } });
    }
    expect(await settings()).toEqual([]);
    expect(await dueIn()).toBe(30);
  });

  it("a person's session lowers the window and shortens waiting rows; a raise or a bad value is refused and writes nothing", async () => {
    sessionUser = O;
    await seedRow();
    for (const days of [31, 365, 0, 1.5, "7"]) {
      const bad = await call({ days });
      expect(bad.status, JSON.stringify(bad.body)).toBe(200);
      expect(bad.body.data, String(days)).toMatchObject({ ok: false, error: expect.stringMatching(/whole number|never raised/) });
    }
    expect(await settings()).toEqual([]);
    const ok = await call({ days: 7 });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(workerManager.call.mock.calls.at(-1)?.[2]).toMatchObject({ actorContext: { type: "user", userId: O } });
    expect(ok.body.data).toEqual({ ok: true, days: 7, shortened: 1 });
    expect(await settings()).toEqual([{ key: "noticeWindowDays", value: 7, set_by: `user:${O}` }]);
    expect(await dueIn()).toBe(7);
    const raise = await call({ days: 30 });
    expect(raise.body.data).toMatchObject({ ok: true, days: 30 });
  });

  it("no credentials never reach the worker", async () => {
    const res = await call({ days: 7 });
    expect(res.status).toBe(401);
    expect(workerManager.call).not.toHaveBeenCalled();
  });
});
