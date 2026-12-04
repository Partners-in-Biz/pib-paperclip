import { describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { NAMESPACE } from "../src/namespace.js";
import { createFakeDb, type Route, type Row, type Store } from "./helpers/fake-db.js";

const PAR = "co-par";
const PARAA = "co-paraa";

const newestFirst = (a: Row, b: Row) => (String(a.created_at) < String(b.created_at) ? 1 : -1);
const ROUTES: Route[] = [
  [/FROM \S+\.links\s+WHERE company_a_id = \$1 OR company_b_id = \$1/, (p, s) => (s.links ?? []).filter((l) => l.company_a_id === p[0] || l.company_b_id === p[0]).sort(newestFirst)],
  [/FROM \S+\.grants\s+WHERE source_company_id = \$1 OR grantee_company_id = \$1/, (p, s) => (s.grants ?? []).filter((g) => g.source_company_id === p[0] || g.grantee_company_id === p[0]).sort(newestFirst)],
];

async function boot(store: Store) {
  const harness = createTestHarness({ manifest, config: { requireOwnerForGrants: true } });
  harness.seed({
    companies: [
      { id: PAR, name: "Partners in Biz", issuePrefix: "PAR" } as never,
      { id: PARAA, name: "Partners in Apps", issuePrefix: "PARAA" } as never,
    ],
    issues: [
      { id: "iss-src-1", companyId: PARAA, identifier: "PARAA-1", title: "Ship Velox paywall", status: "in_progress", priority: "high" } as never,
    ],
  });
  (harness.ctx as unknown as { db: unknown }).db = createFakeDb(store, { namespace: NAMESPACE, routes: ROUTES });
  await plugin.definition.setup(harness.ctx);
  return harness;
}

function activeStore(): Store {
  return {
    links: [
      { id: "l-1", company_a_id: PAR, company_b_id: PARAA, accepted_a: true, accepted_b: true, status: "active", created_at: "2026-12-01T08:00:00Z" },
      { id: "l-pending", company_a_id: PAR, company_b_id: "co-other", accepted_a: true, accepted_b: false, status: "pending", created_at: "2026-12-01T09:00:00Z" },
    ],
    grants: [],
    handoffs: [],
  };
}

describe("Cross-company work handoffs", () => {
  it("proposes from requester, accepts at provider (creating a linked task), relays updates, and syncs issue completion back", async () => {
    const store = activeStore();
    const harness = await boot(store);

    // 1. PARAA agent proposes a work handoff to PAR
    const proposed = await harness.executeTool<{ content: string; data: Record<string, unknown> }>(
      "propose-handoff",
      {
        linkId: "l-1",
        providerCompanyId: PAR,
        title: "Design Velox paywall animation",
        description: "Deliver Lottie + SwiftUI preview in Velox repo.",
        sourceIssueId: "iss-src-1",
        priority: "high",
      },
      { companyId: PARAA, agentId: "agent-elon" },
    );
    expect(proposed.content).toBe("Work handoff proposed");
    const handoffId = String(proposed.data.handoffId);
    expect(proposed.data).toMatchObject({ status: "proposed", providerCompanyId: PAR, requesterCompanyId: PARAA, sourceIssueId: "iss-src-1" });

    // 2. Requester company cannot accept its own outgoing handoff
    await expect(
      harness.performAction("partners.accept-handoff", { handoffId }, { companyId: PARAA, actor: { type: "user", userId: "u-peet" } }),
    ).rejects.toThrow(/Only the receiving partner company can accept/);

    // 3. Provider (PAR) person accepts, picking project and specialist agent
    const accepted = (await harness.performAction(
      "partners.accept-handoff",
      { handoffId, targetProjectId: "proj-studio", targetAssigneeAgentId: "agent-cleo" },
      { companyId: PAR, actor: { type: "user", userId: "u-peet" } },
    )) as Record<string, unknown>;
    expect(accepted).toMatchObject({ handoffId, status: "active", targetProjectId: "proj-studio", targetAssigneeAgentId: "agent-cleo" });
    const targetIssueId = String(accepted.targetIssueId);
    expect(targetIssueId).toBeTruthy();

    // Verify linked task was created in PAR with context header
    const createdIssue = await harness.ctx.issues.get(targetIssueId, PAR);
    expect(createdIssue).toMatchObject({ companyId: PAR, title: "Design Velox paywall animation", projectId: "proj-studio", assigneeAgentId: "agent-cleo", priority: "high" });
    expect(createdIssue?.description).toContain("Partner work handoff from Partners in Apps (PARAA)");

    // Verify source issue in PARAA received an acceptance comment
    const srcCommentsAfterAccept = await harness.ctx.issues.listComments("iss-src-1", PARAA);
    expect(srcCommentsAfterAccept.some((c) => c.body.includes("Partner handoff accepted by Partners in Biz (PAR)"))).toBe(true);

    // 4. PAR agent relays a deliverable note back to PARAA's origin task
    const relay = await harness.executeTool<{ data: Record<string, unknown> }>(
      "post-handoff-update",
      { handoffId, message: "PR #42 ready with Lottie animation and video preview." },
      { companyId: PAR, agentId: "agent-cleo" },
    );
    expect(relay.data).toMatchObject({ delivered: true, destinationCompanyId: PARAA, destinationIssueId: "iss-src-1" });
    const srcCommentsAfterRelay = await harness.ctx.issues.listComments("iss-src-1", PARAA);
    expect(srcCommentsAfterRelay.some((c) => c.body.includes("PR #42 ready"))).toBe(true);

    // 5. Target issue transitions to done -> handoff becomes completed & notifies source issue
    await harness.emit("issue.updated", { status: "done", identifier: "PAR-999" }, { companyId: PAR, entityId: targetIssueId, entityType: "issue" });
    expect(store.handoffs?.[0]).toMatchObject({ id: handoffId, status: "completed", last_target_status: "done" });
    const srcCommentsAfterDone = await harness.ctx.issues.listComments("iss-src-1", PARAA);
    expect(srcCommentsAfterDone.some((c) => c.body.includes("is now `done` (handoff completed)"))).toBe(true);

    // 6. list-handoffs reflects completed status from both sides
    const listOut = await harness.executeTool<{ data: { handoffs: Array<Record<string, unknown>> } }>(
      "list-handoffs",
      { direction: "outgoing", status: "completed" },
      { companyId: PARAA, agentId: "agent-elon" },
    );
    expect(listOut.data.handoffs).toHaveLength(1);
    expect(listOut.data.handoffs[0]).toMatchObject({ handoffId, status: "completed", targetIssueId });
  });

  it("rejects handoff on a pending link and supports cancelling an open handoff", async () => {
    const store = activeStore();
    const harness = await boot(store);

    const pendingErr = await harness.executeTool<{ error?: string }>(
      "propose-handoff",
      { linkId: "l-pending", providerCompanyId: "co-other", title: "Draft cover", description: "Need cover" },
      { companyId: PAR, agentId: "agent-pib" },
    );
    expect(pendingErr.error).toMatch(/Both companies must accept the link/);

    const proposed = await harness.executeTool<{ data: { handoffId: string } }>(
      "propose-handoff",
      { linkId: "l-1", providerCompanyId: PAR, title: "Cancelled task", description: "Never mind" },
      { companyId: PARAA, agentId: "agent-elon" },
    );
    const cancelled = await harness.executeTool<{ data: { status: string } }>(
      "cancel-handoff",
      { handoffId: proposed.data.handoffId },
      { companyId: PARAA, agentId: "agent-elon" },
    );
    expect(cancelled.data.status).toBe("cancelled");
  });
});
