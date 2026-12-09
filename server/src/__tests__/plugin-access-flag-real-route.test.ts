import { createHash, randomUUID } from "node:crypto";
import express, { Router, type RequestHandler } from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agentApiKeys, agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issues, plugins, projects,
} from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import type { PluginContext, PluginPerformActionContext } from "@paperclipai/plugin-sdk";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { pluginRoutes } from "../routes/plugins.js";
import { WAKE_CAUSE_CONTEXT_KEY } from "../services/heartbeat/causing-actor.js";
import { memberRestrictionRouteGuard } from "../services/member-restriction/route-middleware.js";
import { initializeRunIdentity } from "../services/run-identity.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createAccessGuard, isAccessChange, type AccessTable } from "../../../packages/plugins/pib-plugin-kit/src/access/guard.js";
import { PERMISSION_DENIED } from "../../../packages/plugins/pib-plugin-kit/src/access/refusal.js";
import { ACCOUNTING_ACCESS_TABLE } from "../../../packages/plugins/plugin-accounting/src/access-table.js";
import { ACCESS_TABLE as ADS } from "../../../packages/plugins/plugin-ads/src/access-table.js";
import { ACCESS_TABLE as BILLING } from "../../../packages/plugins/plugin-billing/src/access-table.js";
import { CAMPAIGNS_ACCESS_TABLE } from "../../../packages/plugins/plugin-campaigns/src/access-table.js";
import { COCKPIT_ACCESS_TABLE } from "../../../packages/plugins/plugin-cockpit/src/access-table.js";
import { ACCESS_TABLE as CRM } from "../../../packages/plugins/plugin-crm/src/access-table.js";
import { ACCESS_TABLE as TELEPHONY } from "../../../packages/plugins/plugin-crm-telephony/src/access-table.js";
import { ACCESS_TABLE as MAILBOX } from "../../../packages/plugins/plugin-mailbox/src/access-table.js";
import { ACCESS_TABLE as PARTNERS } from "../../../packages/plugins/plugin-partners/src/access-table.js";
import { PAYROLL_ACCESS_TABLE } from "../../../packages/plugins/plugin-payroll/src/access-table.js";
import { ACCESS_TABLE as SEO } from "../../../packages/plugins/plugin-seo/src/access-table.js";
import { SETUP_ACCESS_TABLE } from "../../../packages/plugins/plugin-setup/src/access-table.js";
import { ACCESS_TABLE as SOCIAL } from "../../../packages/plugins/plugin-social/src/access-table.js";
import { STUDIO_ACCESS_TABLE } from "../../../packages/plugins/plugin-studio/src/access-table.js";
import { ACCESS_TABLE as VOICE } from "../../../packages/plugins/plugin-voice/src/access-table.js";

/**
 * PAR-17376 (PAR-16697 stage 3b, rule PAR-14395): the real `/api/plugins/:id/actions/:key` route, one block per guarded
 * plugin, as a session user, an agent key and a run token, through the real auth middleware.
 *
 * The stand-in worker hands the action to the real kit guard over that plugin's real access table, under `enforce`,
 * with exactly the actor context core sent. Each plugin is probed on one row of its table: a row that changes access
 * where the plugin has one (D1), else an ordinary admin-only or permission row. The owner is the person on the key and
 * on the session; the run is proven system work with nobody on its tasks.
 *
 *   changes access:  session owner passes; agent key refused; run token refused
 *   any other row:   session owner passes; agent key passes; run token (system work) passes
 *
 * Cockpit's `tool:access-grant` and Billing's `api:invoice-grant` are tool and API-route rows; the actions route
 * judges them by their table key, which is what the guard does on its tool and API paths too.
 */
const PROBES: ReadonlyArray<{ plugin: string; table: AccessTable; key: string; flagged: boolean }> = [
  { plugin: "partnersinbiz.accounting", table: ACCOUNTING_ACCESS_TABLE, key: "accounting.link-agent", flagged: false },
  { plugin: "partnersinbiz.ads", table: ADS, key: "ads.link-agent", flagged: false },
  { plugin: "partnersinbiz.billing", table: BILLING, key: "api:invoice-grant", flagged: true },
  { plugin: "partnersinbiz.campaigns", table: CAMPAIGNS_ACCESS_TABLE, key: "campaigns.set-mode", flagged: false },
  { plugin: "partnersinbiz.cockpit", table: COCKPIT_ACCESS_TABLE, key: "tool:access-grant", flagged: true },
  { plugin: "partnersinbiz.crm", table: CRM, key: "crm.share-record", flagged: true },
  { plugin: "partnersinbiz.crm-telephony", table: TELEPHONY, key: "voice-token", flagged: false },
  { plugin: "partnersinbiz.mailbox", table: MAILBOX, key: "mailbox.set-account-sharing", flagged: true },
  { plugin: "partnersinbiz.partners", table: PARTNERS, key: "partners.revoke-grant", flagged: true },
  { plugin: "partnersinbiz.payroll", table: PAYROLL_ACCESS_TABLE, key: "payroll.link-agent", flagged: false },
  { plugin: "partnersinbiz.seo", table: SEO, key: "seo.link-agent", flagged: false },
  { plugin: "partnersinbiz.setup", table: SETUP_ACCESS_TABLE, key: "setup.access.save-grant", flagged: true },
  { plugin: "partnersinbiz.social", table: SOCIAL, key: "social.set-approval-delegate", flagged: true },
  { plugin: "partnersinbiz.studio", table: STUDIO_ACCESS_TABLE, key: "canvas-share-create", flagged: true },
  { plugin: "partnersinbiz.voice", table: VOICE, key: "speak", flagged: false },
];

const support = await getEmbeddedPostgresTestSupport();

describe("plugin access flag real route database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => expect(support.supported).toBe(true));
});

function manifest(key: string): PaperclipPluginManifestV1 {
  return {
    id: key, apiVersion: 1, version: "1.0.0", displayName: key, description: "access flag fixture", author: "Paperclip",
    categories: ["ui"], capabilities: ["ui.action.register"], entrypoints: { worker: "dist/worker.js", ui: "dist/ui" },
    ui: { slots: [{ type: "page", id: "page", displayName: "Page", exportName: "Page", routePath: "page" }] },
  } as PaperclipPluginManifestV1;
}

(support.supported ? describe : describe.skip)("flagged access entries on the real action route (PAR-16697 stage 3b)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let app: express.Express;
  const OWNER = `owner-${randomUUID()}`;
  const ids: { company: string; agent: string; key: string; run: string; plugins: Record<string, string> } = {
    company: "", agent: "", key: "", run: "", plugins: {},
  };
  let sessionUser: string | null = null;

  /** One stand-in worker per plugin: the real guard over its table, registered on the probed key. */
  const handlers = new Map<string, (params: Record<string, unknown>, context: PluginPerformActionContext) => Promise<unknown>>();
  function standInWorker(pluginKey: string, table: AccessTable, key: string) {
    const state = new Map<string, unknown>([["company", { mode: "enforce", rev: 1, userIds: [], receivedAt: new Date().toISOString() }]]);
    const members = [{ principalType: "user", principalId: OWNER, status: "active", membershipRole: "owner" }];
    const ctx = {
      state: { get: async (scope: { stateKey: string }) => state.get(scope.stateKey) ?? null, set: async () => undefined },
      access: { members: { list: async () => members } },
      db: { query: async () => [] },
      events: { on: () => undefined, emit: async () => undefined },
      actions: {
        register: (name: string, handler: (params: Record<string, unknown>, context: PluginPerformActionContext) => Promise<unknown>) =>
          void handlers.set(`${pluginKey}/${name}`, handler),
      },
      tools: { register: () => undefined },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    } as unknown as PluginContext;
    const guard = createAccessGuard(ctx, { pluginKey, table });
    guard.action(key, async () => ({ reached: true }));
  }

  const workerManager = {
    isRunning: vi.fn(() => true),
    call: vi.fn(async (pluginId: string, method: string, input: { key: string; params: Record<string, unknown>; actorContext: Record<string, unknown> }) => {
      const pluginKey = Object.keys(ids.plugins).find((k) => ids.plugins[k] === pluginId)!;
      const handler = handlers.get(`${pluginKey}/${input.key}`);
      if (!handler || method !== "performAction") throw new Error(`no stand-in handler for ${pluginKey}/${input.key} (${method})`);
      return handler(input.params, { actor: input.actorContext, companyId: (input.actorContext.companyId as string | null) ?? null } as unknown as PluginPerformActionContext);
    }),
  };

  beforeAll(async () => {
    vi.stubEnv("PAPERCLIP_AGENT_JWT_SECRET", "plugin-access-flag-real-route");
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-access-flag-route-");
    db = createDb(tempDb.connectionString);
    const [company] = await db.insert(companies).values({
      name: "Flag", issuePrefix: `F${randomUUID().slice(0, 6).toUpperCase()}`, defaultResponsibleUserId: OWNER, memberRestrictionMode: "report",
    }).returning();
    ids.company = company!.id;
    const now = new Date();
    await db.insert(authUsers).values({ id: OWNER, name: OWNER, email: `${OWNER}@example.test`, emailVerified: true, createdAt: now, updatedAt: now });
    await db.insert(companyMemberships).values({ companyId: ids.company, principalType: "user", principalId: OWNER, membershipRole: "owner", status: "active" });
    const [agent] = await db.insert(agents).values({
      companyId: ids.company, name: "Ren", role: "engineer", status: "active", adapterType: "codex_local", adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: false } }, permissions: {},
    }).returning();
    ids.agent = agent!.id;
    const keyValue = `pcp_${randomUUID()}`;
    await db.insert(agentApiKeys).values({ companyId: ids.company, agentId: ids.agent, responsibleUserId: OWNER, name: "key",
      keyHash: createHash("sha256").update(keyValue).digest("hex") });
    ids.key = keyValue;
    // A run as the heartbeat starts it: a routine's wake on a task nobody is on (proven system work).
    const [project] = await db.insert(projects).values({ companyId: ids.company, name: "Main" }).returning();
    const [task] = await db.insert(issues).values({ companyId: ids.company, projectId: project!.id, title: "Wake task", status: "in_progress", assigneeAgentId: ids.agent }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId: ids.company, agentId: ids.agent, invocationSource: "assignment", status: "running", startedAt: new Date(),
      contextSnapshot: { issueId: task!.id, [WAKE_CAUSE_CONTEXT_KEY]: { type: "system", origin: "routine_schedule" } },
    }).returning();
    ids.run = run!.id;
    await initializeRunIdentity(db, { companyId: ids.company, runId: ids.run, responsibleUserId: OWNER, cause: "company_default" });

    for (const { plugin, table, key } of PROBES) {
      const [row] = await db.insert(plugins).values({
        pluginKey: plugin, packageName: plugin, version: "1.0.0", manifestJson: manifest(plugin), status: "ready",
      }).returning();
      ids.plugins[plugin] = row!.id;
      standInWorker(plugin, table, key);
    }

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
    vi.unstubAllEnvs();
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  }, 60_000);

  beforeEach(() => {
    sessionUser = null;
  });

  const bearer = (value: string) => ({ authorization: ["Bearer", value].join(" ") });
  const call = (plugin: string, key: string, headers: Record<string, string> = {}) => {
    const req = request(app).post(`/api/plugins/${ids.plugins[plugin]}/actions/${encodeURIComponent(key)}`).send({ companyId: ids.company, params: {} });
    for (const [name, value] of Object.entries(headers)) req.set(name, value);
    return req;
  };

  describe.each(PROBES)("$plugin ($key)", ({ plugin, table, key, flagged }) => {

    it("the probed row is as the stage 3b list says", () => {
      expect(table[key], `${plugin} has no row ${key}`).toBeDefined();
      expect(isAccessChange(table[key])).toBe(flagged);
    });

    it("a session user (the owner) passes: a person's own call is judged without the flag", async () => {
      sessionUser = OWNER;
      const res = await call(plugin, key);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.data).toEqual({ reached: true });
    });

    it(flagged ? "an agent key whose person is the owner is refused" : "an agent key whose person is the owner passes", async () => {
      const res = await call(plugin, key, bearer(ids.key));
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      if (flagged) expect(res.body.data).toMatchObject({ ok: false, refused: true, code: PERMISSION_DENIED });
      else expect(res.body.data).toEqual({ reached: true });
    });

    it(flagged ? "a run token of proven system work is refused" : "a run token of proven system work passes", async () => {
      const token = createLocalAgentJwt(ids.agent, ids.company, "codex_local", ids.run)!;
      const res = await call(plugin, key, { ...bearer(token), "x-paperclip-run-id": ids.run });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      if (flagged) expect(res.body.data).toMatchObject({ ok: false, refused: true, code: PERMISSION_DENIED });
      else expect(res.body.data).toEqual({ reached: true });
    });

    it("no credentials never reach the worker", async () => {
      workerManager.call.mockClear();
      const res = await call(plugin, key);
      expect(res.status).toBe(401);
      expect(workerManager.call).not.toHaveBeenCalled();
    });
  });
});
