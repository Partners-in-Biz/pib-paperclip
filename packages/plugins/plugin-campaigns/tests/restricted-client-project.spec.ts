/**
 * PAR-20351: a campaign for a client a restricted member manages opens in the client's own
 * Campaigns project (the host creates it and links him), never in the shared Campaigns project.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { clearProjectCache, projectForCampaign } from "../src/projects.js";

const SHARED = "campaigns-managed";

function ctxWith(managers: { ownerUserId: string | null; managerUserIds: string[] }) {
  const grants: Array<{ projectId: string; userId: string }> = [{ projectId: SHARED, userId: "owner-1" }];
  const ensure = vi.fn(async (input: { userIds: string[]; kind: string; clientKey: string; name: string }) => {
    if (!input.userIds.includes("stean-1")) return { status: "skipped", projectId: null, restrictedUserIds: [], addedUserIds: [] };
    const projectId = `p-${input.clientKey.replace(":", "-")}-${input.kind}`;
    if (!grants.some((g) => g.projectId === projectId)) grants.push({ projectId, userId: "stean-1" });
    return { status: "created", projectId, restrictedUserIds: ["stean-1"], addedUserIds: ["stean-1"] };
  });
  const ctx = {
    state: { get: vi.fn(async () => null), set: vi.fn(async () => undefined) },
    logger: { info: vi.fn() },
    db: {
      namespace: "plugin_campaigns",
      query: vi.fn(async (sql: string) => (sql.includes("SELECT managers") ? [{ managers }] : sql.includes("crm_companies") ? [{ id: "acme", name: "Acme" }] : [])),
    },
    projects: {
      get: vi.fn(async (id: string) => ({ id, archivedAt: null })),
      managed: { get: vi.fn(async () => ({ projectId: SHARED })), reconcile: vi.fn(async () => ({ projectId: SHARED })) },
      clients: { ensure },
    },
  } as unknown as PluginContext;
  return { ctx, ensure, grants };
}

describe("campaign project for a client a restricted member manages (PAR-20351)", () => {
  beforeEach(() => clearProjectCache());

  it("opens in the client's own Campaigns project and adds no row to the shared one", async () => {
    const { ctx, ensure, grants } = ctxWith({ ownerUserId: "owner-1", managerUserIds: ["stean-1"] });
    expect(await projectForCampaign(ctx, "co-1", { clientKind: "company", clientRef: "acme" })).toBe("p-company-acme-campaigns");
    expect(ensure).toHaveBeenCalledWith(expect.objectContaining({ clientKey: "company:acme", kind: "campaigns", name: "Acme · Campaigns" }));
    expect(grants.filter((g) => g.projectId === SHARED)).toEqual([{ projectId: SHARED, userId: "owner-1" }]);
  });

  it("keeps the shared project for a client with no restricted manager, and for own work", async () => {
    const { ctx } = ctxWith({ ownerUserId: "owner-1", managerUserIds: [] });
    expect(await projectForCampaign(ctx, "co-1", { clientKind: "company", clientRef: "acme" })).toBe(SHARED);
    expect(await projectForCampaign(ctx, "co-1", null)).toBe(SHARED);
  });
});
