/**
 * PAR-17088: a wake a person or an agent run caused names that actor on `ctx.issues.requestWakeup`. Without it the
 * host runs the wake as the standing agent service, so the kit helpers carry the actor through.
 */
import { describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { createWorkIssue, wakeIssue, wakeIssueWhenIdle } from "../src/issues.js";

interface WakeCall {
  issueId: string;
  companyId: string;
  options: Record<string, unknown>;
}

/** A minimal host: records every requestWakeup with its options. `run.held` sets whether an execution run holds the issue. */
function wakeCtx(run: { held: boolean } = { held: false }) {
  const wakes: WakeCall[] = [];
  const created: Array<Record<string, unknown>> = [];
  const ctx = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    issues: {
      create: async (input: Record<string, unknown>) => {
        created.push(input);
        return { id: "issue-1", identifier: "TST-1", companyId: input.companyId, ...input };
      },
      get: async (id: string, companyId: string) => ({ id, companyId, executionRunId: run.held ? "run-7" : null }),
      requestWakeup: async (issueId: string, companyId: string, options: Record<string, unknown> = {}) => {
        wakes.push({ issueId, companyId, options });
        return { queued: true };
      },
    },
  } as unknown as PluginContext;
  return { ctx, wakes, created };
}

describe("wakeIssue actor (PAR-17088)", () => {
  it("passes the acting person as actorUserId on the wake", async () => {
    const { ctx, wakes } = wakeCtx();
    expect(await wakeIssue(ctx, "issue-1", "co-1", "Client approved", { actorUserId: "user-1" })).toBe(true);
    expect(wakes[0]!.options).toMatchObject({ reason: "Client approved", actorUserId: "user-1" });
  });

  it("passes an acting agent run as actorRunId and actorAgentId", async () => {
    const { ctx, wakes } = wakeCtx();
    await wakeIssue(ctx, "issue-1", "co-1", "Agent handed off", { actorRunId: "run-3", actorAgentId: "agent-9" });
    expect(wakes[0]!.options).toMatchObject({ actorRunId: "run-3", actorAgentId: "agent-9" });
  });

  it("keeps the existing call shape: no actor means no actor key on the wake", async () => {
    const { ctx, wakes } = wakeCtx();
    await wakeIssue(ctx, "issue-1", "co-1", "Job nudge");
    expect(wakes[0]!.options).not.toHaveProperty("actorUserId");
    expect(wakes[0]!.options).not.toHaveProperty("actorRunId");
    expect(wakes[0]!.options).not.toHaveProperty("actorAgentId");
  });
});

describe("wakeIssueWhenIdle actor (PAR-17088)", () => {
  it("carries the actor on an immediate wake", async () => {
    const { ctx, wakes } = wakeCtx();
    expect(await wakeIssueWhenIdle(ctx, "issue-1", "co-1", "New mail", { actor: { actorUserId: "user-2" } })).toBe(true);
    expect(wakes[0]!.options).toMatchObject({ actorUserId: "user-2" });
  });

  it("carries the actor on the wake it sends once the run ends", async () => {
    const run = { held: true };
    const { ctx, wakes } = wakeCtx(run);
    const sleep = vi.fn(async () => {
      run.held = false; // the run ends while the poll waits
    });
    // The run holds the issue: the first call does not wake now; the poll wakes it once the run is over.
    expect(await wakeIssueWhenIdle(ctx, "issue-1", "co-1", "Reply", { pollMs: 5, sleep, actor: { actorRunId: "run-4", actorAgentId: "agent-4" } })).toBe(false);
    await vi.waitFor(() => expect(wakes).toHaveLength(1));
    expect(wakes[0]!.options).toMatchObject({ actorRunId: "run-4", actorAgentId: "agent-4" });
  });
});

describe("createWorkIssue wake actor (PAR-17088)", () => {
  const base = { companyId: "co-1", title: "Do it", assigneeAgentId: "agent-2" };

  it("names the acting person on the wake it sends", async () => {
    const { ctx, wakes } = wakeCtx();
    await createWorkIssue(ctx, { ...base, actingUserId: "user-1" });
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.options).toMatchObject({ actorUserId: "user-1" });
  });

  it("names the actor an explicit create.actor carries on the wake", async () => {
    const { ctx, wakes } = wakeCtx();
    await createWorkIssue(ctx, { ...base, actor: { actorRunId: "run-5", actorAgentId: "agent-5" } });
    expect(wakes[0]!.options).toMatchObject({ actorRunId: "run-5", actorAgentId: "agent-5" });
    expect(wakes[0]!.options).not.toHaveProperty("actorUserId");
  });

  it("sends no actor for an automation-made task", async () => {
    const { ctx, wakes } = wakeCtx();
    await createWorkIssue(ctx, base);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.options).not.toHaveProperty("actorUserId");
  });

  it("names a wake-only actor on the wake and leaves the creator unchanged", async () => {
    const { ctx, wakes, created } = wakeCtx();
    await createWorkIssue(ctx, { ...base, wakeActor: { actorRunId: "run-6", actorAgentId: "agent-6" } });
    expect(wakes[0]!.options).toMatchObject({ actorRunId: "run-6", actorAgentId: "agent-6" });
    expect(created[0]).not.toHaveProperty("actor");
  });

  it("prefers a wake-only actor over the create actor on the wake", async () => {
    const { ctx, wakes, created } = wakeCtx();
    await createWorkIssue(ctx, { ...base, actingUserId: "user-1", wakeActor: { actorRunId: "run-8", actorAgentId: "agent-8" } });
    expect(wakes[0]!.options).toMatchObject({ actorRunId: "run-8", actorAgentId: "agent-8" });
    expect(wakes[0]!.options).not.toHaveProperty("actorUserId");
    expect(created[0]!.actor).toEqual({ actorUserId: "user-1" });
  });
});

describe("createWorkIssue explicit agent create.actor (PAR-17088)", () => {
  it("creates the issue with the agent-shaped actor and wakes with that same actor", async () => {
    const { ctx, wakes, created } = wakeCtx();
    await createWorkIssue(ctx, { companyId: "co-1", title: "Do it", assigneeAgentId: "agent-10", actor: { actorAgentId: "agent-10", actorRunId: "run-10" } } as Parameters<typeof createWorkIssue>[1]);
    expect(created[0]!.actor).toEqual({ actorAgentId: "agent-10", actorRunId: "run-10" });
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.options).toMatchObject({ actorRunId: "run-10", actorAgentId: "agent-10" });
    expect(wakes[0]!.options).not.toHaveProperty("actorUserId");
  });
});
