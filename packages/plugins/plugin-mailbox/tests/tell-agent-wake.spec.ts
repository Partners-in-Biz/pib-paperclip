import { describe, expect, it, vi } from "vitest";
import { tellAgent } from "../src/draft-edit.js";

// PAR-17088: a person's draft feedback wakes the agent that wrote the draft; the wake names that person.
function envWithCtx() {
  const requestWakeup = vi.fn(async (..._args: unknown[]) => ({}) as unknown);
  const ctx = {
    issues: { create: vi.fn(async () => ({ id: "iss-1" })), requestWakeup },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
  return { env: { ctx } as any, requestWakeup };
}

describe("draft feedback wake names the person who gave it (PAR-17088)", () => {
  it("a person's feedback wake names that person", async () => {
    const { env, requestWakeup } = envWithCtx();
    const id = await tellAgent(env, "co-1", "agent-1", "Rewrite this draft", "desc", "mailbox:draft-x", { actorUserId: "user-1" });
    expect(id).toBe("iss-1");
    expect(requestWakeup).toHaveBeenCalledWith("iss-1", "co-1", expect.objectContaining({ actorUserId: "user-1" }));
  });

  it("with no person given, the wake names nobody", async () => {
    const { env, requestWakeup } = envWithCtx();
    await tellAgent(env, "co-1", "agent-1", "Rewrite this draft", "desc", "mailbox:draft-y");
    expect(requestWakeup.mock.calls[0]![2]).not.toHaveProperty("actorUserId");
  });
});
