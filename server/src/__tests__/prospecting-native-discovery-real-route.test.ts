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
 * W2-07 (PAR-21558, PAR-21470 17.11 V8). `prospecting.set-native-discovery` is a person-only write: it stores the company's
 * `nativeDiscovery` gate (`off | fixtures | live`) in `company_settings`, and `off` refuses the queued native runs. On the
 * real `/api/plugins/:id/actions/:key` route with the real auth middleware and member-restriction gate: a session user is
 * allowed (and a bad mode is refused), an agent API key and a run JWT are refused and nothing is written, and no credential
 * is 401 with the worker never called.
 * The worker is the real Prospecting worker (real `setup` and access guard) on its own embedded Postgres with its real
 * migrations. Stand-in: the worker manager's RPC hop (it hands the host-built action context on unchanged).
 */

const support = await getEmbeddedPostgresTestSupport();

describe("prospecting set-native-discovery real route database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => expect(support.supported).toBe(true));
});

const PROSPECTING = "partnersinbiz.prospecting";
const KEY = "prospecting.set-native-discovery";

(support.supported ? describe : describe.skip)("Prospecting set-native-discovery on the real host (W2-07)", () => {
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
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "prospecting-native-discovery-real-route");
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-w2-07-");
    db = createDb(tempDb.connectionString);
    pg = await startProspectingPg();

    const [company] = await db.insert(companies).values({ name: "W2-07", issuePrefix: `R${randomUUID().slice(0, 6).toUpperCase()}`, memberRestrictionMode: "enforce" }).returning();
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
      companies: [{ id: id.co, issuePrefix: "R", name: "W2-07" } as never],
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
  const queueRun = (runId: string) => pg.client.query(`INSERT INTO ${ns()}.source_runs (id, company_id, icp_id, adapter, status) VALUES ($1, $2, 'icp-1', 'native:companies-house', 'queued')`, [runId, id.co]);
  const runStatus = async (runId: string) => ((await pg.client.query(`SELECT status FROM ${ns()}.source_runs WHERE id = $1`, [runId])).rows[0] as { status: string }).status;

  it("the agent key and the run JWT are refused; nothing is written and no run is touched", async () => {
    await queueRun("run-agent");
    const token = createLocalAgentJwt(id.agent!, id.co!, "process", id.run!, O)!;
    for (const [label, headers] of [["agent key", bearer(id.key!)], ["run JWT", { ...bearer(token), "x-paperclip-run-id": id.run! }]] as const) {
      for (const mode of ["live", "off"]) {
        const res = await call({ mode }, headers);
        // Refused by the worker (person only) or, for an agent the guard cannot tie to one person, by the access guard first.
        expect(res.status === 502 ? JSON.stringify(res.body) : JSON.stringify(res.body?.data), label).toMatch(/Only a signed-in person can change native discovery|PERMISSION_DENIED/);
        expect(res.body?.data?.mode, label).toBeUndefined();
        expect(workerManager.call.mock.calls.at(-1)?.[2]).toMatchObject({ actorContext: { type: "agent", agentId: id.agent } });
      }
    }
    expect(await settings()).toEqual([]);
    expect(await runStatus("run-agent")).toBe("queued");
  });

  it("a person's session sets the gate; a bad mode is refused and writes nothing; off refuses queued native runs", async () => {
    sessionUser = O;
    await pg.client.query(`DELETE FROM ${ns()}.source_runs`);
    const bad = await call({ mode: "on" });
    expect(bad.status, JSON.stringify(bad.body)).toBe(200);
    expect(bad.body.data).toMatchObject({ ok: false, error: expect.stringMatching(/off, fixtures or live/) });
    expect(await settings()).toEqual([]);

    const live = await call({ mode: "live" });
    expect(live.status, JSON.stringify(live.body)).toBe(200);
    expect(workerManager.call.mock.calls.at(-1)?.[2]).toMatchObject({ actorContext: { type: "user", userId: O } });
    expect(live.body.data).toEqual({ ok: true, mode: "live", refusedRuns: 0 });
    expect(await settings()).toEqual([{ key: "nativeDiscovery", value: "live", set_by: `user:${O}` }]);

    await queueRun("run-person");
    const off = await call({ mode: "off" });
    expect(off.body.data).toEqual({ ok: true, mode: "off", refusedRuns: 1 });
    expect(await settings()).toEqual([{ key: "nativeDiscovery", value: "off", set_by: `user:${O}` }]);
    expect(await runStatus("run-person")).toBe("refused");
  });

  it("no credentials never reach the worker", async () => {
    const res = await call({ mode: "live" });
    expect(res.status).toBe(401);
    expect(workerManager.call).not.toHaveBeenCalled();
  });
});
