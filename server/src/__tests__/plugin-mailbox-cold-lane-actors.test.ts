import { createHash, randomUUID } from "node:crypto";
import express, { Router, type RequestHandler } from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { agentApiKeys, agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, plugins } from "@paperclipai/db";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { createTestHarness, type TestHarness } from "@paperclipai/plugin-sdk/testing";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { pluginRoutes } from "../routes/plugins.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import mailboxManifest from "../../../packages/plugins/plugin-mailbox/src/manifest.js";
import mailboxPlugin from "../../../packages/plugins/plugin-mailbox/src/worker.js";
import { startPg as startMailboxPg, type PgHarness as MailboxPg } from "../../../packages/plugins/plugin-mailbox/tests/helpers/pg.js";

/**
 * PAR-22264 (Explee S5-03): only a person changes the cold sending lane. On the real `/api/plugins/:id/actions/:key` route with the real
 * auth middleware and member-restriction gate, a session user may add, pause, resume, remove and set the ceiling, and each change is
 * in the activity log; an agent API key and a run JWT are refused and change nothing; no credential is 401 and never reaches the worker.
 * The worker is the real Mailbox worker on its own embedded Postgres with its real migrations. Stand-in: the worker manager's RPC hop.
 */

const support = await getEmbeddedPostgresTestSupport();

describe("mailbox cold lane real route database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => expect(support.supported).toBe(true));
});

const MAILBOX = "partnersinbiz.mailbox";
const ADDRESS = "lane@cold.example";

(support.supported ? describe : describe.skip)("Mailbox cold lane actions on the real host (PAR-22264)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: Db;
  let pg: MailboxPg;
  let mailbox: TestHarness;
  const PERSON = `owner-${randomUUID()}`;
  const id: Record<string, string> = {};
  let sessionUser: string | null = null;
  let app: express.Express;

  const workerManager = {
    isRunning: vi.fn(() => true),
    call: vi.fn(async (_pluginId: string, method: string, input: { key: string; params: Record<string, unknown>; actorContext: Record<string, unknown> }) => {
      if (method !== "performAction") throw new Error(`unexpected ${method}`);
      return mailbox.performAction(input.key, input.params, { companyId: input.actorContext.companyId, actor: input.actorContext } as never);
    }),
  };

  const call = (action: string, params: Record<string, unknown>, headers: Record<string, string> = {}) => {
    const req = request(app).post(`/api/plugins/${id.plugin}/actions/mailbox.cold-lane-${action}`).send({ companyId: id.company, params });
    for (const [name, value] of Object.entries(headers)) req.set(name, value);
    return req;
  };
  const token = (value: string) => ({ authorization: ["Bearer", value].join(" ") });
  const rows = async () => (await pg.client.query(`SELECT id, address, status, ceiling FROM ${pg.db.namespace}.cold_mailboxes ORDER BY address`)).rows as Array<{ id: string; address: string; status: string; ceiling: number }>;
  /** Puts one lane mailbox in this status, without the actions under test. */
  const given = (status: "active" | "paused") => pg.client.query(`INSERT INTO ${pg.db.namespace}.cold_mailboxes (id, company_id, address, status) VALUES ('mb-1', $1, $2, $3)`, [id.company, ADDRESS, status]);

  const ACTIONS: Array<{ action: string; params: Record<string, unknown>; from: "active" | "paused" | null; to: Record<string, unknown> }> = [
    { action: "add", params: { address: ADDRESS, ceiling: 12 }, from: null, to: { address: ADDRESS, status: "active", ceiling: 12 } },
    { action: "pause", params: { id: "mb-1", reason: "holiday" }, from: "active", to: { status: "paused" } },
    { action: "resume", params: { id: "mb-1" }, from: "paused", to: { status: "active" } },
    { action: "remove", params: { id: "mb-1" }, from: "active", to: { status: "removed" } },
    { action: "ceiling", params: { id: "mb-1", ceiling: 7 }, from: "active", to: { status: "active", ceiling: 7 } },
  ];

  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "plugin-mailbox-cold-lane-actors");
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-mailbox-cold-lane-");
    db = createDb(tempDb.connectionString);
    pg = await startMailboxPg();

    const [company] = await db.insert(companies).values({ name: "Lane", issuePrefix: `L${randomUUID().slice(0, 6).toUpperCase()}` }).returning();
    id.company = company!.id;
    const now = new Date();
    await db.insert(authUsers).values({ id: PERSON, name: PERSON, email: `${PERSON}@example.test`, emailVerified: true, createdAt: now, updatedAt: now });
    await db.insert(companyMemberships).values({ companyId: id.company, principalType: "user", principalId: PERSON, membershipRole: "owner", status: "active" });
    const [agent] = await db.insert(agents).values({ companyId: id.company, name: "Olive", status: "active" }).returning();
    id.agent = agent!.id;
    const [plugin] = await db.insert(plugins).values({ pluginKey: MAILBOX, packageName: MAILBOX, version: mailboxManifest.version, manifestJson: mailboxManifest, status: "ready" }).returning();
    id.plugin = plugin!.id;
    const keyValue = `pcp_${randomUUID()}`;
    await db.insert(agentApiKeys).values({ companyId: id.company, agentId: id.agent, responsibleUserId: PERSON, name: "test", keyHash: createHash("sha256").update(keyValue).digest("hex") });
    id.agentKey = keyValue;
    const [run] = await db.insert(heartbeatRuns).values({ companyId: id.company, agentId: id.agent, status: "running", invocationSource: "on_demand", responsibleUserId: PERSON }).returning();
    id.run = run!.id;

    const at = now.toISOString();
    mailbox = createTestHarness({ manifest: mailboxManifest, config: { publicBaseUrl: "https://paperclip.example.com", encryptionKey: "x".repeat(20) } });
    mailbox.seed({
      companies: [{ id: id.company, issuePrefix: "L", name: "Lane" } as never],
      agents: [{ id: id.agent, companyId: id.company, name: "Olive", status: "idle" } as never],
      accessMembers: [{ id: `m-${PERSON}`, companyId: id.company, principalType: "user", principalId: PERSON, status: "active", membershipRole: "owner", grants: [], createdAt: at, updatedAt: at } as never],
    });
    (mailbox.ctx as unknown as { db: unknown }).db = pg.db;
    await mailboxPlugin.definition.setup(mailbox.ctx as PluginContext);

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
  });

  beforeEach(async () => {
    workerManager.call.mockClear();
    mailbox.activity.length = 0;
    sessionUser = null;
    await pg.reset();
  });

  for (const { action, params, from, to } of ACTIONS) {
    it(`${action}: a signed-in person may, and it is logged with who did it`, async () => {
      if (from) await given(from);
      sessionUser = PERSON;
      const res = await call(action, params);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const after = await rows();
      expect(after).toMatchObject([to]);
      expect(mailbox.activity).toMatchObject([{ entityType: "cold_mailbox", entityId: after[0]!.id, metadata: { action, address: ADDRESS, by: PERSON } }]);
    });

    it(`${action}: an agent key and a run token are refused and change nothing`, async () => {
      if (from) await given(from);
      const before = await rows();
      const run = createLocalAgentJwt(id.agent!, id.company!, "process", id.run!, PERSON)!;
      for (const headers of [token(id.agentKey!), { ...token(run), "x-paperclip-run-id": id.run! }]) {
        workerManager.call.mockClear();
        const res = await call(action, params, headers);
        expect(res.status, JSON.stringify(res.body)).toBeGreaterThanOrEqual(400);
        expect(JSON.stringify(res.body)).toMatch(/board users/);
        // The credential itself was accepted: it is the worker that refused the agent.
        expect(workerManager.call).toHaveBeenCalledTimes(1);
      }
      expect(await rows()).toEqual(before);
      expect(mailbox.activity).toEqual([]);
    });

    it(`${action}: no credentials never reach the worker`, async () => {
      expect((await call(action, params)).status).toBe(401);
      expect(workerManager.call).not.toHaveBeenCalled();
    });
  }
});
