/**
 * PAR-17088: when a person links or re-syncs the Account Manager, the CRM work waiting for it is handed over and woken as that person.
 * The hire watch (no person) wakes it as the standing service: nothing names a cause.
 */
import { describe, expect, it, vi } from "vitest";
import { wireAgent } from "../src/agent.js";

function harness(waiting: Array<Record<string, unknown>>) {
  const wakes: Array<{ id: string; options: Record<string, unknown> }> = [];
  const ctx = {
    logger: { info: vi.fn(), warn: vi.fn() },
    agents: { get: async (id: string) => ({ id, name: "Account Manager", status: "idle", skills: [] }) },
    authorization: {
      grants: { list: async () => [], set: vi.fn(async () => undefined) },
    },
    issues: {
      list: async ({ status }: { status: string }) => (status === "todo" ? waiting : []),
      update: async (id: string, patch: Record<string, unknown>) => ({ id, ...patch }),
      requestWakeup: async (id: string, _companyId: string, options: Record<string, unknown>) => {
        wakes.push({ id, options });
        return { queued: true };
      },
    },
    state: { get: async () => null, set: async () => undefined },
  };
  return { ctx: ctx as never, wakes };
}

const WAITING = [{ id: "iss-waiting", originId: "lead:lead-1", title: "Follow up", assigneeAgentId: null, assigneeUserId: null, status: "todo" }];
const syncSkills = async () => undefined;

describe("handing waiting CRM work to the Account Manager names the cause of its wake", () => {
  it("a person's link (a thread with a user id) wakes the handed-over issue as that person", async () => {
    const { ctx, wakes } = harness(WAITING);
    const result = await wireAgent(ctx, "co-1", "agent-am", "user-linker", syncSkills);
    expect(result.adoptedIssues).toBe(1);
    expect(wakes).toEqual([{ id: "iss-waiting", options: expect.objectContaining({ actorUserId: "user-linker" }) }]);
  });

  it("the hire watch (no person) hands the work over and wakes it with no cause", async () => {
    const { ctx, wakes } = harness(WAITING);
    const result = await wireAgent(ctx, "co-1", "agent-am", null, syncSkills);
    expect(result.adoptedIssues).toBe(1);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.options).not.toHaveProperty("actorUserId");
    expect(wakes[0]!.options).not.toHaveProperty("actorRunId");
    expect(wakes[0]!.options).not.toHaveProperty("actorAgentId");
  });
});
