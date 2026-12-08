/**
 * PAR-17088: the approval issue a sequence's switch to email opens is woken with the cause of the switch: the person who
 * clicked, or the agent run that called the tool. The job that asks again when an approval closed names nobody.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@partnersinbiz/pib-plugin-kit", async (orig) => ({ ...(await orig()), readConfig: vi.fn(async () => ({})) }));
vi.mock("../src/routing.js", async (orig) => ({ ...(await orig()), approvalAssignee: vi.fn(async () => ({ reviewer: "agent-rev", approverUserId: "user-owner" })) }));
vi.mock("../src/db.js", async (orig) => ({ ...(await orig()), listSteps: vi.fn(async () => []), saveSequenceDelivery: vi.fn(async () => undefined), sequenceEmailApproved: vi.fn(() => false) }));

const { ensureApprovalOpen, setDelivery } = await import("../src/mail.js");
const { wakeCauseOf } = await import("../src/domain.js");

const CO = "co-1";
const SEQUENCE = { id: "seq-1", company_id: CO, name: "Spring", email_approval_issue_id: null, completion_mode: "manual", delivery: "issue" } as never;

function harness() {
  const wakes: Array<{ id: string; options: Record<string, unknown> }> = [];
  const ctx = {
    logger: { info: vi.fn(), warn: vi.fn() },
    issues: {
      get: async () => null,
      list: async () => [],
      create: async (input: Record<string, unknown>) => ({ id: "iss-approval", ...input }),
      requestWakeup: async (id: string, _companyId: string, options: Record<string, unknown>) => {
        wakes.push({ id, options });
        return { queued: true };
      },
    },
  };
  return { ctx: ctx as never, wakes };
}

describe("a sequence's switch to email names the cause of the Reviewer's wake", () => {
  it("a person's switch wakes the Reviewer as that person", async () => {
    const { ctx, wakes } = harness();
    await setDelivery(ctx, CO, SEQUENCE, "email", { actorUserId: "user-switch" });
    expect(wakes).toEqual([{ id: "iss-approval", options: expect.objectContaining({ actorUserId: "user-switch" }) }]);
  });

  it("an agent run's switch wakes the Reviewer as that run", async () => {
    const { ctx, wakes } = harness();
    await setDelivery(ctx, CO, SEQUENCE, "email", { actorRunId: "run-7", actorAgentId: "agent-x" });
    expect(wakes).toEqual([{ id: "iss-approval", options: expect.objectContaining({ actorRunId: "run-7", actorAgentId: "agent-x" }) }]);
  });

  it("the job that asks again names nobody", async () => {
    const { ctx, wakes } = harness();
    await ensureApprovalOpen(ctx, CO, SEQUENCE);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.options).not.toHaveProperty("actorUserId");
    expect(wakes[0]!.options).not.toHaveProperty("actorRunId");
  });

  it("a viewer's cause: the run when there is one, else the person, else nothing", () => {
    expect(wakeCauseOf({ userId: "u-1", agentId: null, runId: null })).toEqual({ actorUserId: "u-1" });
    // An agent's call under a person's credentials still carries the run: the run is the cause.
    expect(wakeCauseOf({ userId: "u-1", agentId: "agent-x", runId: "run-7" })).toEqual({ actorRunId: "run-7", actorAgentId: "agent-x" });
    // An agent id alone is refused by the host, so no cause.
    expect(wakeCauseOf({ userId: null, agentId: "agent-x", runId: null })).toBeUndefined();
  });
});
