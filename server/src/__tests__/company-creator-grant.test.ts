import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { companyRoutes } from "../routes/companies.js";
import { createRouteClassifier } from "../services/member-restriction/route-table.js";

const mockCompanyService = vi.hoisted(() => ({
  list: vi.fn(),
  stats: vi.fn(),
  getById: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  archive: vi.fn(),
  remove: vi.fn(),
}));

const mockAccessService = vi.hoisted(() => ({
  isInstanceAdmin: vi.fn(),
  canCreateCompanies: vi.fn(),
  ensureMembership: vi.fn(),
  ensureRoleDefaultGrants: vi.fn(),
  setCompanyCreator: vi.fn(),
  hasPermission: vi.fn(),
}));

const mockLogActivity = vi.hoisted(() => vi.fn());
const mockBudgetService = vi.hoisted(() => ({
  upsertPolicy: vi.fn(),
}));

vi.mock("../services/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/index.js")>();
  return {
    ...actual,
    companyService: () => mockCompanyService,
    accessService: () => mockAccessService,
    budgetService: () => mockBudgetService,
    logActivity: (...args: unknown[]) => mockLogActivity(...args),
  };
});

function createApp(actor: Express.Request["actor"]) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api/companies", companyRoutes({} as never));
  app.use(errorHandler);
  return app;
}

describe("PAR-16382 per-member company_creator grant", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCompanyService.create.mockImplementation(async (data: Record<string, unknown>) => ({
      id: "00000000-0000-4000-8000-000000000123",
      name: data.name,
      issuePrefix: "NEW",
      budgetMonthlyCents: 0,
      hostAiLoginAllowed: data.hostAiLoginAllowed,
    }));
    mockAccessService.ensureMembership.mockResolvedValue(undefined);
    mockAccessService.ensureRoleDefaultGrants.mockResolvedValue(undefined);
    mockLogActivity.mockResolvedValue(undefined);
  });

  it("allows a non-admin session member with company_creator grant to create an org with hostAiLoginAllowed=false (even if mass-assign attempted)", async () => {
    mockAccessService.isInstanceAdmin.mockResolvedValue(false);
    mockAccessService.canCreateCompanies.mockResolvedValue(true);

    const app = createApp({
      type: "board",
      userId: "member-1",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["existing-org-1"],
      memberships: [
        {
          companyId: "existing-org-1",
          membershipRole: "operator",
          status: "active",
          restricted: true,
          restrictionMode: "enforce",
        },
      ],
    });

    const res = await request(app)
      .post("/api/companies")
      .send({
        name: "Member Own Org",
        hostAiLoginAllowed: true,
        host_ai_login_allowed: true,
      });

    expect(res.status).toBe(201);
    expect(mockCompanyService.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Member Own Org",
        defaultResponsibleUserId: "member-1",
        hostAiLoginAllowed: false,
      }),
    );
    expect(mockAccessService.ensureMembership).toHaveBeenCalledWith(
      "00000000-0000-4000-8000-000000000123",
      "user",
      "member-1",
      "owner",
      "active",
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "company.created",
        details: expect.objectContaining({
          name: "Member Own Org",
          createdVia: "company_creator_grant",
        }),
      }),
    );
  });

  it("refuses a member without company_creator grant with 403 and readable text", async () => {
    mockAccessService.isInstanceAdmin.mockResolvedValue(false);
    mockAccessService.canCreateCompanies.mockResolvedValue(false);

    const app = createApp({
      type: "board",
      userId: "member-no-grant",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["existing-org-1"],
    });

    const res = await request(app).post("/api/companies").send({ name: "Blocked Org" });
    expect(res.status).toBe(403);
    expect(res.body.error).toContain("You do not have permission to create organizations");
    expect(mockCompanyService.create).not.toHaveBeenCalled();
  });

  it("refuses mcp_oauth, agent_key, and agent_jwt actors even for a grant holder", async () => {
    mockAccessService.isInstanceAdmin.mockResolvedValue(false);
    mockAccessService.canCreateCompanies.mockResolvedValue(true);

    const mcpApp = createApp({
      type: "board",
      userId: "member-1",
      source: "mcp_oauth",
      isInstanceAdmin: false,
      companyIds: ["existing-org-1"],
    });
    expect((await request(mcpApp).post("/api/companies").send({ name: "MCP Org" })).status).toBe(403);

    const agentKeyApp = createApp({
      type: "agent",
      agentId: "agent-1",
      companyId: "existing-org-1",
      source: "agent_key",
    });
    expect((await request(agentKeyApp).post("/api/companies").send({ name: "Agent Org" })).status).toBe(403);

    const agentJwtApp = createApp({
      type: "agent",
      agentId: "agent-1",
      companyId: "existing-org-1",
      runId: "run-1",
      source: "agent_jwt",
      onBehalfOfUserId: "member-1",
    });
    expect((await request(agentJwtApp).post("/api/companies").send({ name: "Run Org" })).status).toBe(403);
    expect(mockCompanyService.create).not.toHaveBeenCalled();
  });

  it("sets hostAiLoginAllowed=true and createdVia=instance_admin for a proven instance admin", async () => {
    mockAccessService.isInstanceAdmin.mockResolvedValue(true);

    const app = createApp({
      type: "board",
      userId: "admin-1",
      source: "session",
      isInstanceAdmin: true,
      companyIds: ["existing-org-1"],
    });

    const res = await request(app).post("/api/companies").send({ name: "Admin Org" });
    expect(res.status).toBe(201);
    expect(mockCompanyService.create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Admin Org",
        hostAiLoginAllowed: true,
      }),
    );
    expect(mockLogActivity).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "company.created",
        details: expect.objectContaining({
          createdVia: "instance_admin",
        }),
      }),
    );
  });

  it("fails closed to hostAiLoginAllowed=false (or 403) when admin lookup throws", async () => {
    mockAccessService.isInstanceAdmin.mockRejectedValue(new Error("db hiccup"));
    mockAccessService.canCreateCompanies.mockResolvedValue(true);

    const app = createApp({
      type: "board",
      userId: "admin-1",
      source: "session",
      isInstanceAdmin: true,
      companyIds: ["existing-org-1"],
    });

    const res = await request(app).post("/api/companies").send({ name: "Failsafe Org" });
    expect(res.status).toBe(201);
    expect(mockCompanyService.create).toHaveBeenCalledWith(
      expect.objectContaining({
        hostAiLoginAllowed: false,
      }),
    );
  });

  it("classifies POST /api/companies as open in the member-restriction route table so restricted members with the grant can create their own org", async () => {
    const classify = createRouteClassifier();
    const matched = await classify("POST", "/api/companies");
    expect(matched.kind).toBe("matched");
    if (matched.kind === "matched") {
      expect(matched.entry.class).toBe("open");
    }
  });
});
