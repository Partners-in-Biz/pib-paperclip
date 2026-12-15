import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { costRoutes } from "../routes/costs.js";
import { errorHandler } from "../middleware/error-handler.js";

/**
 * PAR-20142 (plan PAR-20114 Q19): `costs.byUserProject` is a plugin host method only.
 * No HTTP path serves it, even to an owner or the local board.
 */

const mocks = vi.hoisted(() => ({ byUser: vi.fn(), byUserProject: vi.fn() }));
vi.mock("../services/index.js", () => ({
  heartbeatService: () => ({}), costService: () => ({ byUser: mocks.byUser, byUserProject: mocks.byUserProject }), financeService: () => ({}),
  budgetService: () => ({}), companyService: () => ({}), agentService: () => ({}), issueService: () => ({}),
  accessService: () => ({ decide: async () => ({ allowed: true }) }),
}));
vi.mock("../services/accounting-integrity.js", () => ({ accountingIntegrityService: () => ({}) }));
vi.mock("../services/billing-reconciliation.js", () => ({ billingReconciliationService: () => ({}) }));

const companyId = "11111111-1111-4111-8111-111111111111";

function app() {
  const instance = express();
  instance.use(express.json());
  instance.use((req, _res, next) => {
    req.actor = { type: "board", source: "local_implicit", userId: "local-board", isInstanceAdmin: true } as Express.Request["actor"];
    next();
  });
  instance.use("/api", costRoutes({} as Db));
  instance.use(errorHandler);
  return instance;
}

describe("no HTTP route for costs.byUserProject", () => {
  it("GET /companies/:companyId/costs/by-user-project returns 404 and never reaches the service", async () => {
    for (const path of ["by-user-project", "by-user/project", "byUserProject"]) {
      const res = await request(app()).get(`/api/companies/${companyId}/costs/${path}`);
      expect(res.status).toBe(404);
    }
    expect(mocks.byUserProject).not.toHaveBeenCalled();
  });

  it("the costs router declares no such path", () => {
    const router = costRoutes({} as Db) as unknown as { stack: Array<{ route?: { path: string } }> };
    const paths = router.stack.map(layer => layer.route?.path).filter((path): path is string => Boolean(path));
    expect(paths).toContain("/companies/:companyId/costs/by-user");
    expect(paths.filter(path => /project/i.test(path))).toEqual(["/companies/:companyId/costs/by-project"]);
  });
});
