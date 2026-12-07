import { describe, expect, it, vi } from "vitest";
import { startTemplateHire } from "../src/new-company.js";
import { fakeCtx, fixedClock } from "./helpers/fake-ctx.js";

// PAR-17088: the hire task a person started wakes its agent for that person.
describe("template hire wake names the person who started it (PAR-17088)", () => {
  it("the hire task's wake names that person", async () => {
    const { ctx } = fakeCtx();
    const spy = vi.fn(ctx.issues.requestWakeup);
    (ctx.issues as any).requestWakeup = spy;
    await startTemplateHire(ctx as any, { companyId: "co-1", userId: "user-1", key: "developer", assigneeAgentId: "11111111-2222-3333-4444-555555555555" } as any, fixedClock("2026-12-07T08:00:00.000Z"));
    expect(spy).toHaveBeenCalledWith(expect.any(String), "co-1", expect.objectContaining({ actorUserId: "user-1" }));
  });
});
