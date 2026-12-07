import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, instanceUserRoles } from "@paperclipai/db";
import { accessRoutes } from "../routes/access.js";
import { companyRoutes } from "../routes/companies.js";
import { errorHandler } from "../middleware/index.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

/**
 * PAR-16389 acceptance 5: `PUT /api/admin/companies/:companyId/host-ai-login`
 * is instance-admin only, and `PATCH /api/companies/:id` cannot set the flag.
 */
const support = recoveryPostgresSupport;
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping host AI login admin route tests: ${support.reason}`);

describePostgres("host AI login admin switch", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let app: express.Express;
  const companyId = randomUUID(), agentId = randomUUID();
  const adminId = `admin-${companyId}`, ownerId = `owner-${companyId}`;

  const actors: Record<string, Express.Request["actor"]> = {
    admin: { type: "board", source: "session", userId: adminId, companyIds: [], memberships: [] },
    local: { type: "board", source: "local_implicit", userId: "local-board" },
    owner: { type: "board", source: "session", userId: ownerId, companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active" } as never] },
    agent: { type: "agent", source: "agent_key", agentId, companyId, keyId: "key-1" },
  };

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("host-ai-login-admin-");
    db = createDb(temporary.connectionString);
    for (const id of [adminId, ownerId]) {
      await db.insert(authUsers).values({ id, name: id, email: `${id}@example.test`, createdAt: new Date(), updatedAt: new Date() });
    }
    await db.insert(instanceUserRoles).values({ userId: adminId, role: "instance_admin" });
    await db.insert(companies).values({ id: companyId, name: "Switch fixture", issuePrefix: `S${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalId: ownerId, principalType: "user", status: "active", membershipRole: "owner" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Switch agent", adapterType: "claude_local", status: "idle", adapterConfig: {} });
    await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running", contextSnapshot: {} });
    await db.insert(heartbeatRuns).values({ companyId, agentId, status: "succeeded", contextSnapshot: {} });
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.actor = actors[String(req.header("x-test-actor"))] ?? { type: "none", source: "none" }; next(); });
    app.use("/api", accessRoutes(db, { deploymentMode: "authenticated", deploymentExposure: "private", bindHost: "127.0.0.1", allowedHostnames: [] }));
    app.use("/api/companies", companyRoutes(db));
    app.use(errorHandler);
  }, 60_000);
  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  const flag = async () => (await db.select({ allowed: companies.hostAiLoginAllowed }).from(companies).where(eq(companies.id, companyId)))[0]!.allowed;
  const put = (actor: string, allowed: boolean) => request(app).put(`/api/admin/companies/${companyId}/host-ai-login`)
    .set("x-test-actor", actor).send({ allowed });

  it.each([["owner who is not an instance admin", "owner"], ["agent key", "agent"]])("refuses an %s with 403", async (_name, actor) => {
    const response = await put(actor, false);
    expect(response.status).toBe(403);
    expect(await flag()).toBe(true);
  });

  it("refuses an unauthenticated caller", async () => {
    expect((await put("none", false)).status).toBe(401);
    expect(await flag()).toBe(true);
  });

  it("lets an instance admin switch it off, logs the change and counts runs in progress", async () => {
    const response = await put("admin", false);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ companyId, hostAiLoginAllowed: false, activeRunCount: 1 });
    expect(await flag()).toBe(false);
    const [entry] = await db.select().from(activityLog)
      .where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, "company.host_ai_login_changed")));
    expect(entry).toMatchObject({ entityType: "company", entityId: companyId, details: { previousAllowed: true, allowed: false } });
  });

  it("returns the flag on the company API object", async () => {
    const response = await request(app).get(`/api/companies/${companyId}`).set("x-test-actor", "local");
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ id: companyId, hostAiLoginAllowed: false });
  });

  it.each(["hostAiLoginAllowed", "host_ai_login_allowed"])("PATCH /api/companies/:id with %s leaves the column unchanged", async (key) => {
    const response = await request(app).patch(`/api/companies/${companyId}`).set("x-test-actor", "local")
      .send({ name: "Renamed by board", [key]: true });
    expect(response.status).toBe(200);
    expect(await flag()).toBe(false);
  });

  it("lets the local board switch it back on", async () => {
    const response = await put("local", true);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ hostAiLoginAllowed: true });
    expect(await flag()).toBe(true);
  });

  it("answers 404 for an unknown company", async () => {
    const response = await request(app).put(`/api/admin/companies/${randomUUID()}/host-ai-login`).set("x-test-actor", "admin").send({ allowed: false });
    expect(response.status).toBe(404);
  });
});
