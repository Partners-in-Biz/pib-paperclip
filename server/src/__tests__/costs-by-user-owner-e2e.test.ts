import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentApiKeys, agents, authUsers, boardApiKeys, companies, companyMemberships, createDb } from "@paperclipai/db";
import { actorMiddleware } from "../middleware/auth.js";
import { errorHandler } from "../middleware/error-handler.js";
import { costRoutes } from "../routes/costs.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * PAR-16286 (PAR-16278 stage 1): the end-to-end cell. The company's own agent
 * key, authenticated by the real `actorMiddleware`, is refused on
 * `GET /costs/by-user` (the leak Noor proved live); the owner's board key,
 * through the same middleware and the real access service, reads it.
 */

const support = await getEmbeddedPostgresTestSupport();
const hash = (token: string) => createHash("sha256").update(token).digest("hex");

describe("costs by-user end-to-end database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

(support.supported ? describe : describe.skip)("GET /costs/by-user through actorMiddleware", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let app: express.Express;
  let companyId = "";
  const owner = `owner-${randomUUID()}`, admin = `admin-${randomUUID()}`;
  const [agentToken, ownerToken, adminToken] = [`pcp_${randomUUID()}`, `pcb_${randomUUID()}`, `pcb_${randomUUID()}`];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-costs-by-user-owner-");
    db = createDb(tempDb.connectionString);
    app = express();
    app.use(express.json());
    app.use(actorMiddleware(db, { deploymentMode: "authenticated", resolveSession: async () => null }));
    app.use("/api", costRoutes(db));
    app.use(errorHandler);

    const [company] = await db.insert(companies).values({ name: "Owner only", issuePrefix: `O${randomUUID().slice(0, 6).toUpperCase()}` }).returning();
    companyId = company!.id;
    const [agent] = await db.insert(agents).values({ companyId, name: "Worker", adapterType: "process", adapterConfig: {} }).returning();
    const now = new Date();
    await db.insert(authUsers).values([owner, admin].map((id) => ({ id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: owner, status: "active", membershipRole: "owner" },
      { companyId, principalType: "user", principalId: admin, status: "active", membershipRole: "admin" },
    ]);
    await db.insert(agentApiKeys).values({ companyId, agentId: agent!.id, responsibleUserId: owner, name: "key", keyHash: hash(agentToken) });
    await db.insert(boardApiKeys).values([
      { userId: owner, name: "owner", keyHash: hash(ownerToken) },
      { userId: admin, name: "admin", keyHash: hash(adminToken) },
    ]);
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await tempDb?.cleanup();
  });

  const get = (token?: string) => {
    const req = request(app).get(`/api/companies/${companyId}/costs/by-user`);
    return token ? req.set("authorization", `Bearer ${token}`) : req;
  };

  it("refuses the company's own agent key, even one working for the owner", async () => {
    const res = await get(agentToken);
    expect(res.status).toBe(403);
    expect(res.body).not.toHaveProperty("rows");
  });

  it("refuses a company admin's board key", async () => {
    expect((await get(adminToken)).status).toBe(403);
  });

  it("serves the owner's board key", async () => {
    const res = await get(ownerToken);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toHaveProperty("rows");
  });

  it("answers 401 without credentials", async () => {
    expect((await get()).status).toBe(401);
  });
});
