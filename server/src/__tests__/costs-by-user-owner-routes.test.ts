import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { costRoutes } from "../routes/costs.js";
import { errorHandler } from "../middleware/error-handler.js";

/**
 * PAR-16286 (PAR-16278 stage 1): `GET /costs/by-user` is owner-only. Caller
 * matrix of the plan's "Verification, Stage 1". The end-to-end cell through
 * `actorMiddleware` lives in `costs-by-user-owner-e2e.test.ts`.
 */

const mocks = vi.hoisted(() => ({ byUser: vi.fn(), byAgent: vi.fn(), decide: vi.fn() }));
vi.mock("../services/index.js", () => ({
  heartbeatService: () => ({}), costService: () => ({ byUser: mocks.byUser, byAgent: mocks.byAgent }), financeService: () => ({}),
  budgetService: () => ({}), companyService: () => ({}), agentService: () => ({}), issueService: () => ({}),
  accessService: () => ({ decide: mocks.decide }),
}));
vi.mock("../services/accounting-integrity.js", () => ({ accountingIntegrityService: () => ({}) }));
vi.mock("../services/billing-reconciliation.js", () => ({ billingReconciliationService: () => ({}) }));

type Actor = Express.Request["actor"];
const companyId = "11111111-1111-4111-8111-111111111111";
const otherCompanyId = "33333333-3333-4333-8333-333333333333";
const url = `/api/companies/${companyId}/costs/by-user`;
const REPORT = [{ userId: "alice", costCents: 10 }];

function app(actor: Actor) {
  const instance = express();
  instance.use(express.json());
  instance.use((req, _res, next) => { req.actor = actor; next(); });
  instance.use("/api", costRoutes({} as Db));
  instance.use(errorHandler);
  return instance;
}

function member(role: string, extra: { status?: string; restricted?: boolean; company?: string } = {}): Actor {
  const company = extra.company ?? companyId;
  return {
    type: "board", source: "session", userId: "alice", isInstanceAdmin: false, companyIds: [company],
    memberships: [{ companyId: company, membershipRole: role, status: extra.status ?? "active",
      restricted: extra.restricted ?? false, restrictionMode: extra.restricted ? "enforce" : "off" }],
  } as Actor;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.decide.mockResolvedValue({ allowed: true });
  mocks.byUser.mockResolvedValue(REPORT);
  mocks.byAgent.mockResolvedValue([]);
});

describe("GET /companies/:companyId/costs/by-user is owner-only", () => {
  const allowed: Array<[string, Actor]> = [
    ["an active owner", member("owner")],
    ["the local implicit board", { type: "board", source: "local_implicit", userId: "local-board", isInstanceAdmin: true } as Actor],
    // The middleware sets the admin flag on it; the source alone must pass too.
    ["the local implicit board without the admin flag", { type: "board", source: "local_implicit", userId: "local-board" } as Actor],
    ["an instance admin who is not a member", { type: "board", source: "session", userId: "root", isInstanceAdmin: true, companyIds: [], memberships: [] } as Actor],
  ];
  it.each(allowed)("%s gets 200 with the report", async (_name, actor) => {
    const res = await request(app(actor)).get(`${url}?from=2026-11-01T00:00:00.000Z`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(REPORT);
    expect(mocks.byUser).toHaveBeenCalledExactlyOnceWith(companyId, expect.objectContaining({ from: expect.any(Date) }));
  });

  const refused: Array<[string, Actor]> = [
    ["an admin", member("admin")],
    ["an operator", member("operator")],
    ["a viewer", member("viewer")],
    ["a member", member("member")],
    ["a restricted owner", member("owner", { restricted: true })],
    ["an owner the route guard marked restricted here", { ...member("owner"), memberRestrictedCompanyIds: [companyId] } as Actor],
    ["a suspended owner", member("owner", { status: "suspended" })],
    ["the owner of another company", member("owner", { company: otherCompanyId })],
    ["an owner membership outside the actor's company scope", { ...member("owner"), companyIds: [otherCompanyId] } as Actor],
    ["the company's own agent key", { type: "agent", source: "agent_key", agentId: "agent-1", companyId, keyId: "key-1" } as Actor],
    ["an agent key working for the owner", { type: "agent", source: "agent_key", agentId: "agent-1", companyId, onBehalfOfUserId: "alice",
      onBehalfOfMemberships: member("owner").memberships } as Actor],
    ["an agent actor that carries an owner membership", { type: "agent", source: "agent_key", agentId: "agent-1", companyId,
      companyIds: [companyId], memberships: member("owner").memberships } as Actor],
    ["an MCP grant of an instance admin", { ...member("member"), source: "mcp_oauth", isInstanceAdmin: true } as Actor],
  ];
  it.each(refused)("%s gets 403 and no data", async (_name, actor) => {
    const res = await request(app(actor)).get(url);
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).not.toContain("alice\",\"costCents");
    expect(mocks.byUser).not.toHaveBeenCalled();
  });

  it("no actor gets 401", async () => {
    const res = await request(app({ type: "none", source: "none" } as Actor)).get(url);
    expect(res.status).toBe(401);
    expect(mocks.byUser).not.toHaveBeenCalled();
  });

  it("an owner still needs company_scope:read", async () => {
    mocks.decide.mockResolvedValue({ allowed: false });
    expect((await request(app(member("owner"))).get(url)).status).toBe(403);
    expect(mocks.byUser).not.toHaveBeenCalled();
  });

  it("refuses with an owner message, and an admin keeps the other cost reads", async () => {
    const refusedRes = await request(app(member("admin"))).get(url);
    expect(refusedRes.status).toBe(403);
    expect(refusedRes.body.error).toBe("Company owner access required");
    const byAgent = await request(app(member("admin"))).get(`/api/companies/${companyId}/costs/by-agent`);
    expect(byAgent.status).toBe(200);
  });
});
