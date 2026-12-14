/**
 * GET /growth-partners (PAR-19347 T1) needs CRM settings("view"): under `enforce` a member without it is refused, a member
 * with only that grant passes the guard. The two tools carry settings view / edit rows.
 */
import { describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { accessCompanyScope, accessGrantScope, isRefusal, PERMISSION_DENIED, permissionKey } from "@partnersinbiz/pib-plugin-kit";
import { ACCESS_TEST_IDS as T } from "@partnersinbiz/pib-plugin-kit/access-testing";
import { ACCESS_TABLE } from "../src/access-table.js";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";

const at = new Date().toISOString();
const member = (companyId: string, userId: string) => ({
  id: `m-${companyId}-${userId}`,
  companyId,
  principalType: "user" as const,
  principalId: userId,
  status: "active" as const,
  membershipRole: "member",
  grants: [],
  createdAt: at,
  updatedAt: at,
});

async function started(userId: string, allow: string[]) {
  const harness = createTestHarness({ manifest, config: { timezone: "Africa/Johannesburg" } });
  harness.seed({ accessMembers: [member(T.enforce, userId)] });
  await plugin.definition.setup(harness.ctx);
  await harness.ctx.state.set(accessCompanyScope(T.enforce), { mode: "enforce", rev: 1, userIds: [], receivedAt: at });
  if (allow.length) await harness.ctx.state.set(accessGrantScope(T.enforce, userId), { allow, scopeOverrides: { "crm.settings": "all" } });
  return harness;
}

const get = (userId: string) =>
  plugin.definition.onApiRequest!({
    routeKey: "growth-partners",
    method: "GET",
    path: "/growth-partners",
    params: {},
    query: { companyId: T.enforce },
    body: null,
    actor: { actorType: "user", actorId: userId, userId },
    companyId: T.enforce,
    headers: {},
  });

describe("Growth Partners access", () => {
  it("the route, list and set rows are CRM settings view, view and edit", () => {
    expect(ACCESS_TABLE["api:growth-partners"]).toEqual({ resource: "crm.settings", action: "view" });
    expect(ACCESS_TABLE["tool:growth-partner-list"]).toEqual({ resource: "crm.settings", action: "view" });
    expect(ACCESS_TABLE["tool:growth-partner-set"]).toEqual({ resource: "crm.settings", action: "edit" });
    expect(manifest.apiRoutes).toEqual(expect.arrayContaining([expect.objectContaining({ routeKey: "growth-partners", method: "GET", path: "/growth-partners", auth: "board" })]));
  });

  it("refuses the route to a member without settings view", async () => {
    await started(T.operator, [permissionKey("crm.companies", "view"), permissionKey("crm.reports", "view")]);
    const answer = await get(T.operator);
    expect(JSON.stringify(answer)).toContain(PERMISSION_DENIED);
    expect(answer.status).not.toBe(200);
  });

  it("lets a member with settings view through the guard", async () => {
    await started(T.granted, [permissionKey("crm.settings", "view")]);
    const answer = await get(T.granted).catch((error: unknown) => error);
    expect(isRefusal(answer)).toBe(false);
    expect(JSON.stringify(answer ?? null)).not.toContain(PERMISSION_DENIED);
  });
});
