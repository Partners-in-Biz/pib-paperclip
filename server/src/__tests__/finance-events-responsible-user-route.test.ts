import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { costRoutes } from "../routes/costs.js";
import { errorHandler } from "../middleware/error-handler.js";

/**
 * PAR-16288 (PAR-16278 stage 2, plan D7): `GET /costs/finance-events` keeps its
 * readers, but who the spend is for (`responsibleUserId`) is owner-only, as on
 * `GET /costs/by-user`.
 */

const mocks = vi.hoisted(() => ({ list: vi.fn(), decide: vi.fn() }));
vi.mock("../services/index.js", () => ({
  heartbeatService: () => ({}), costService: () => ({}), financeService: () => ({ list: mocks.list }),
  budgetService: () => ({}), companyService: () => ({}), agentService: () => ({}), issueService: () => ({}),
  accessService: () => ({ decide: mocks.decide }),
}));
vi.mock("../services/accounting-integrity.js", () => ({ accountingIntegrityService: () => ({}) }));
vi.mock("../services/billing-reconciliation.js", () => ({ billingReconciliationService: () => ({}) }));

type Actor = Express.Request["actor"];
const companyId = "11111111-1111-4111-8111-111111111111";
const url = `/api/companies/${companyId}/costs/finance-events`;
const ROWS = [
  { id: "e1", companyId, biller: "higgsfield", amountCents: 120, responsibleUserId: "alice" },
  { id: "e2", companyId, biller: "twilio", amountCents: 40, responsibleUserId: null },
];

function app(actor: Actor) {
  const instance = express();
  instance.use(express.json());
  instance.use((req, _res, next) => { req.actor = actor; next(); });
  instance.use("/api", costRoutes({} as Db));
  instance.use(errorHandler);
  return instance;
}

function member(role: string): Actor {
  return {
    type: "board", source: "session", userId: "bob", isInstanceAdmin: false, companyIds: [companyId],
    memberships: [{ companyId, membershipRole: role, status: "active", restricted: false, restrictionMode: "off" }],
  } as Actor;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.decide.mockResolvedValue({ allowed: true });
  mocks.list.mockResolvedValue(ROWS.map((row) => ({ ...row })));
});

describe("GET /companies/:companyId/costs/finance-events hides the member from non-owners", () => {
  it.each<[string, Actor]>([
    ["an owner", member("owner")],
    ["the local implicit board", { type: "board", source: "local_implicit", userId: "local-board" } as Actor],
    ["an instance admin with an admin membership", { ...member("admin"), isInstanceAdmin: true } as Actor],
  ])("%s gets the rows with responsibleUserId", async (_name, actor) => {
    const res = await request(app(actor)).get(url);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(ROWS);
  });

  it.each<[string, Actor]>([
    ["an admin", member("admin")],
    ["an operator", member("operator")],
    ["a viewer", member("viewer")],
    ["the company's agent key", { type: "agent", source: "agent_key", agentId: "agent-1", companyId, keyId: "key-1" } as Actor],
  ])("%s gets the same rows without responsibleUserId", async (_name, actor) => {
    const res = await request(app(actor)).get(url);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(ROWS.map(({ responsibleUserId: _drop, ...row }) => row));
    for (const row of res.body) expect(row).not.toHaveProperty("responsibleUserId");
    expect(JSON.stringify(res.body)).not.toContain("alice");
  });

  it("still needs company_scope:read, and no actor gets 401", async () => {
    mocks.decide.mockResolvedValue({ allowed: false });
    expect((await request(app(member("owner"))).get(url)).status).toBe(403);
    expect((await request(app({ type: "none", source: "none" } as Actor)).get(url)).status).toBe(401);
    expect(mocks.list).not.toHaveBeenCalled();
  });
});
