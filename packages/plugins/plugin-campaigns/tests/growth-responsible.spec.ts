/**
 * The weekly growth approval of a client program (PAR-20354): the restricted manager is the issue's responsible
 * person only when the issue opens in the client's own linked Campaigns project. Shared project and own work keep
 * today's input. Driven through the plugin's growth env `buildApprovalInput` and the kit's `openApprovalIssue`.
 */
import { describe, expect, it } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { openApprovalIssue } from "@partnersinbiz/pib-plugin-kit";
import { campaignsGrowthEnv } from "../src/growth-host.js";
import { clearProjectCache } from "../src/projects.js";
import { JAN, OWNER, approvalHost, clientApproverCtx } from "./helpers/client-approver-ctx.js";

const program = (clientRef: string | null) => ({ companyId: "co-1", id: "p1", clientKind: clientRef ? "company" : null, clientRef, clientName: clientRef, ownerUserId: null, autopilot: "safe" }) as never;

function world(linked: boolean, ensureClientProject?: string) {
  clearProjectCache();
  const base = {
    db: clientApproverCtx().db,
    projects: {
      managed: { get: async () => ({ projectId: "proj-shared" }), reconcile: async () => ({ projectId: "proj-shared" }) },
      // PAR-20351: the host's per-client project for a client a restricted member manages.
      ...(ensureClientProject
        ? { clients: { ensure: async () => ({ status: "created", projectId: ensureClientProject, restrictedUserIds: [JAN], addedUserIds: [JAN] }) } }
        : {}),
    },
  };
  const host = approvalHost(base);
  const state = host.ctx.state;
  const ctx = {
    ...host.ctx,
    state: { ...state, get: async (key: { namespace?: string; stateKey: string }) => (key.namespace === "pib-kit" && key.stateKey === "client-projects:company:acme" && linked ? { projectIds: ["proj-acme"], updatedAt: "2026-12-01T00:00:00.000Z" } : state.get(key as never)) },
  } as unknown as PluginContext;
  const open = async (clientRef: string | null) => {
    const input = await (campaignsGrowthEnv(ctx) as unknown as { buildApprovalInput: (p: unknown, w: string, l: string[]) => Promise<unknown> }).buildApprovalInput(program(clientRef), "2026-W50", []);
    await openApprovalIssue(ctx, input as Parameters<typeof openApprovalIssue>[1]);
    return { input, issue: host.created[host.created.length - 1]! };
  };
  return { open };
}

describe("Campaigns weekly growth approval: responsible person", () => {
  it("a client with a linked Campaigns project: opens there, responsible = his", async () => {
    const { input, issue } = await world(true).open("acme");
    expect(input).toMatchObject({ projectId: "proj-acme", responsibleIsApprover: true, approverUserId: JAN });
    expect(issue).toMatchObject({ projectId: "proj-acme", assigneeUserId: JAN, responsibleUserId: JAN, systemOpened: true });
  });

  it("a client with no link: shared Campaigns project, no responsible override", async () => {
    const { input, issue } = await world(false).open("acme");
    expect(input).toMatchObject({ projectId: "proj-shared", approverUserId: JAN });
    expect(input).not.toHaveProperty("responsibleIsApprover");
    expect(issue.projectId).toBe("proj-shared");
    expect(issue.responsibleUserId).not.toBe(JAN);
  });

  it("a client with no link but a restricted manager: opens in the client's own new project, responsible = his (PAR-20351)", async () => {
    const { input, issue } = await world(false, "proj-acme-campaigns").open("acme");
    expect(input).toMatchObject({ projectId: "proj-acme-campaigns", responsibleIsApprover: true, approverUserId: JAN });
    expect(issue).toMatchObject({ projectId: "proj-acme-campaigns", responsibleUserId: JAN });
  });

  it("own-company program: unchanged (shared project, owner, no override)", async () => {
    const { input, issue } = await world(true).open(null);
    expect(input).toMatchObject({ projectId: "proj-shared" });
    expect(input).not.toHaveProperty("responsibleIsApprover");
    expect(issue).toMatchObject({ projectId: "proj-shared", assigneeUserId: OWNER });
  });
});
