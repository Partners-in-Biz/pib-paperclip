/**
 * PAR-17088 (stage 1b): CRM work opened by a person's click or an agent's tool call names that cause in the wake it makes.
 * Jobs, events and a client's reply name nobody (see the last test).
 */
import { describe, expect, it, vi } from "vitest";
import { CO, boot, deal, seed, setRoles, tool } from "./helpers/crm.js";

vi.mock("../src/routing.js", async (orig) => ({
  ...(await orig()),
  teamAssignee: vi.fn(async () => ({ assigneeAgentId: "ag-am" })),
  approvalAssignee: vi.fn(async () => ({ reviewer: null, approverUserId: "user-owner" })),
}));
vi.mock("../src/db.js", async (orig) => ({
  ...(await orig()),
  sequenceByApprovalIssue: vi.fn(async () => ({ id: "seq-1", company_id: "co-1", name: "Spring", email_approval_issue_id: "iss-approval", completion_mode: "manual", delivery: "email" })),
  saveSequenceDelivery: vi.fn(async () => undefined),
  sequenceEmailApproved: vi.fn(() => false),
  listSteps: vi.fn(async () => []),
}));

const { openIssueOnce } = await import("../src/mail.js");
const { onApprovalIssue } = await import("../src/mail.js");

function minimalCtx() {
  const wakes: Array<{ id: string; options: Record<string, unknown> }> = [];
  const ctx = {
    logger: { info: vi.fn(), warn: vi.fn() },
    companies: { get: async () => ({ id: CO, issuePrefix: "PIB" }) },
    issues: {
      list: async () => [],
      create: async (input: Record<string, unknown>) => ({ id: "iss-new", ...input }),
      requestWakeup: async (id: string, _companyId: string, options: Record<string, unknown>) => {
        wakes.push({ id, options });
        return { queued: true };
      },
    },
  };
  return { ctx: ctx as never, wakes };
}

describe("openIssueOnce names the cause it is given (mail.ts)", () => {
  it("a person's cause is the wake's actor", async () => {
    const { ctx, wakes } = minimalCtx();
    await openIssueOnce(ctx, {
      companyId: CO,
      originId: "crm:test:cause-user",
      title: "Test",
      description: "Test",
      assignee: { assigneeAgentId: "ag-1" },
      wakeReason: "Test",
      cause: { actorUserId: "user-1" },
    } as never);
    expect(wakes).toEqual([{ id: "iss-new", options: expect.objectContaining({ actorUserId: "user-1" }) }]);
  });

  it("an agent run's cause names the agent and its run", async () => {
    const { ctx, wakes } = minimalCtx();
    await openIssueOnce(ctx, {
      companyId: CO,
      originId: "crm:test:cause-run",
      title: "Test",
      description: "Test",
      assignee: { assigneeAgentId: "ag-1" },
      wakeReason: "Test",
      cause: { actorRunId: "run-7", actorAgentId: "ag-x" },
    } as never);
    expect(wakes).toEqual([{ id: "iss-new", options: expect.objectContaining({ actorRunId: "run-7", actorAgentId: "ag-x" }) }]);
  });

  it("no cause (a job, an event, a client) names nobody", async () => {
    const { ctx, wakes } = minimalCtx();
    await openIssueOnce(ctx, {
      companyId: CO,
      originId: "crm:test:no-cause",
      title: "Test",
      description: "Test",
      assignee: { assigneeAgentId: "ag-1" },
      wakeReason: "Test",
    });
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.options).not.toHaveProperty("actorUserId");
    expect(wakes[0]!.options).not.toHaveProperty("actorRunId");
    expect(wakes[0]!.options).not.toHaveProperty("actorAgentId");
  });
});

describe("a person refusing a sequence's email names the person on the hand-off's wake", () => {
  it("cancelling the approval issue as a person wakes the Account Manager as that person", async () => {
    const { ctx, wakes } = minimalCtx();
    const event = { companyId: CO, entityId: "iss-approval", actorType: "user", actorId: "user-refuser", payload: {} };
    await onApprovalIssue(ctx, event as never, "cancelled");
    expect(wakes).toEqual([{ id: "iss-new", options: expect.objectContaining({ actorUserId: "user-refuser" }) }]);
  });
});

describe("agent tools name the agent's run as the cause of the CRM work they open", () => {
  it("move-deal to a won stage with no client: the won hand-off's wake names the run", async () => {
    const store = seed();
    store.deals!.push(deal("d-open", "Website"));
    const { harness } = await boot({ store });
    await setRoles(harness, { operatorAgentId: "ag-op" });
    const wake = vi.fn(async () => ({ queued: true }));
    (harness.ctx.issues as { requestWakeup: unknown }).requestWakeup = wake;
    await tool(harness, "move-deal", { dealId: "d-open", stageId: "st-won" }, "agent-1");
    expect(wake).toHaveBeenCalledWith(expect.any(String), CO, expect.objectContaining({ actorRunId: "run-1", actorAgentId: "agent-1" }));
  });

  it("open-support-case: the case's issue wake names the run", async () => {
    const { harness } = await boot();
    await setRoles(harness, { operatorAgentId: "ag-op" });
    const wake = vi.fn(async () => ({ queued: true }));
    (harness.ctx.issues as { requestWakeup: unknown }).requestWakeup = wake;
    await tool(harness, "open-support-case", { client: "company:acme", title: "Printer", source: "portal" }, "agent-1");
    expect(wake).toHaveBeenCalledWith(expect.any(String), CO, expect.objectContaining({ actorRunId: "run-1", actorAgentId: "agent-1" }));
  });

  it("record-feedback with a low score: the unhappy-client issue's wake names the run", async () => {
    const { harness } = await boot();
    await setRoles(harness, { operatorAgentId: "ag-op" });
    const wake = vi.fn(async () => ({ queued: true }));
    (harness.ctx.issues as { requestWakeup: unknown }).requestWakeup = wake;
    await tool(harness, "record-feedback", { client: "company:acme", kind: "nps", score: 3 }, "agent-1");
    expect(wake).toHaveBeenCalledWith(expect.any(String), CO, expect.objectContaining({ actorRunId: "run-1", actorAgentId: "agent-1" }));
  });
});
