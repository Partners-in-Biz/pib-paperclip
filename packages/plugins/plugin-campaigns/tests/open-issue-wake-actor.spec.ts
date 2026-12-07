import { describe, expect, it, vi } from "vitest";
import { openIssueOnce } from "../src/mail.js";

// PAR-17088: a campaign issue opened by a person's click names that person as the cause of its wake; a job's names nobody.
function ctxWith() {
  const requestWakeup = vi.fn(async (..._args: unknown[]) => ({}) as unknown);
  const ctx = {
    issues: { list: vi.fn(async () => []), create: vi.fn(async () => ({ id: "iss-7" })), requestWakeup, update: vi.fn(async () => ({})) },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
  return { ctx: ctx as any, requestWakeup };
}
const base = {
  companyId: "co-1",
  originId: "campaigns:approval:c1",
  title: "Revise the campaign",
  description: "d",
  assignee: { assigneeAgentId: "agent-1" },
  wakeReason: "Campaign needs a revision",
};

describe("campaign issue wake names its cause (PAR-17088)", () => {
  it("a person's send-back wake names that person", async () => {
    const { ctx, requestWakeup } = ctxWith();
    await openIssueOnce(ctx, { ...base, wakeActor: { actorUserId: "user-1" } } as Parameters<typeof openIssueOnce>[1]);
    expect(requestWakeup).toHaveBeenCalledWith("iss-7", "co-1", expect.objectContaining({ actorUserId: "user-1" }));
  });

  it("a job's wake names nobody", async () => {
    const { ctx, requestWakeup } = ctxWith();
    await openIssueOnce(ctx, base);
    expect(requestWakeup.mock.calls[0]![2]).not.toHaveProperty("actorUserId");
  });
});
