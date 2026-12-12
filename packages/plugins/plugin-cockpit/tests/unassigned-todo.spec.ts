import { describe, expect, it, vi } from "vitest";
import type { PluginEvent } from "@paperclipai/plugin-sdk";
import { routeUnassignedAgentTodo } from "../src/unassigned-todo.js";
import type { Env } from "../src/env.js";

const CO = "co-1";

function makeEvent(overrides: Partial<PluginEvent> = {}): PluginEvent {
  return {
    eventId: "ev-1",
    eventType: "issue.created",
    companyId: CO,
    entityId: "iss-1",
    entityType: "issue",
    actorType: "agent",
    actorId: "agent-owen",
    occurredAt: new Date().toISOString(),
    payload: {},
    ...overrides,
  };
}

function makeEnv(opts: {
  issue?: Record<string, unknown> | null;
  project?: Record<string, unknown> | null;
  agents?: Array<{ id: string; name: string; role: string; status: string }>;
  operatorAgentId?: string | null;
}) {
  let currentIssue = opts.issue ? { ...opts.issue } : null;
  const update = vi.fn(async (_id: string, patch: Record<string, unknown>) => {
    if (currentIssue) currentIssue = { ...currentIssue, ...patch };
    return currentIssue ?? {};
  });
  const createComment = vi.fn(async () => ({}));
  const requestWakeup = vi.fn<
    (issueId: string, companyId: string, options?: Record<string, unknown>) => Promise<Record<string, unknown>>
  >(async () => ({}));
  const env = {
    ctx: {
      issues: {
        get: vi.fn(async () => currentIssue),
        update,
        createComment,
        requestWakeup,
      },
      projects: {
        get: vi.fn(async () => opts.project ?? null),
      },
      agents: {
        list: vi.fn(async () => opts.agents ?? []),
        get: vi.fn(async (id: string) => (opts.agents ?? []).find((a) => a.id === id) ?? null),
      },
      state: {
        get: vi.fn(async ({ stateKey }: { stateKey: string }) => {
          if (stateKey === "roles" && opts.operatorAgentId) return { operatorAgentId: opts.operatorAgentId };
          return null;
        }),
      },
      db: {
        query: vi.fn(async () => (opts.operatorAgentId ? [{ operator_agent_id: opts.operatorAgentId }] : [])),
      },
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    },
  } as unknown as Env;
  return { env, update, createComment, requestWakeup };
}

describe("routeUnassignedAgentTodo", () => {
  it("routes an agent-created unassigned todo issue to the project lead", async () => {
    const { env, update, createComment, requestWakeup } = makeEnv({
      issue: { id: "iss-1", status: "todo", projectId: "proj-1", assigneeAgentId: null, assigneeUserId: null },
      project: { id: "proj-1", leadAgentId: "agent-marcus" },
      agents: [
        { id: "agent-marcus", name: "Marcus", role: "cto", status: "idle" },
        { id: "agent-pib", name: "PiB", role: "ceo", status: "idle" },
      ],
    });

    const res = await routeUnassignedAgentTodo(env, makeEvent());
    expect(res).toEqual({ assigned: true, agentId: "agent-marcus", reason: "project lead" });
    expect(update).toHaveBeenCalledWith("iss-1", { assigneeAgentId: "agent-marcus" }, CO);
    expect(createComment).toHaveBeenCalledWith(
      "iss-1",
      expect.stringContaining("Auto-assigned to **Marcus** (project lead)"),
      CO,
    );
    expect(requestWakeup).toHaveBeenCalledWith(
      "iss-1",
      CO,
      expect.objectContaining({ reason: "Unassigned todo auto-routed" }),
    );
  });

  it("passes actorRunId and actorAgentId when issue.created carries payload.runId", async () => {
    const { env, requestWakeup } = makeEnv({
      issue: { id: "iss-1", status: "todo", projectId: "proj-1", assigneeAgentId: null, assigneeUserId: null },
      project: { id: "proj-1", leadAgentId: "agent-marcus" },
      agents: [{ id: "agent-marcus", name: "Marcus", role: "cto", status: "idle" }],
    });

    const res = await routeUnassignedAgentTodo(
      env,
      makeEvent({ actorId: "agent-owen", payload: { runId: "run-42", agentId: "agent-owen" } }),
    );
    expect(res).toEqual({ assigned: true, agentId: "agent-marcus", reason: "project lead" });
    expect(requestWakeup).toHaveBeenCalledWith(
      "iss-1",
      CO,
      expect.objectContaining({
        reason: "Unassigned todo auto-routed",
        actorAgentId: "agent-owen",
        actorRunId: "run-42",
      }),
    );
  });

  it("keeps actorAgentId without fabricating actorRunId when payload.runId is absent", async () => {
    const { env, requestWakeup } = makeEnv({
      issue: { id: "iss-1", status: "todo", projectId: "proj-1", assigneeAgentId: null, assigneeUserId: null },
      project: { id: "proj-1", leadAgentId: "agent-marcus" },
      agents: [{ id: "agent-marcus", name: "Marcus", role: "cto", status: "idle" }],
    });

    await routeUnassignedAgentTodo(env, makeEvent({ actorId: "agent-owen", payload: {} }));
    const wakeOpts = requestWakeup.mock.calls[0]?.[2];
    expect(wakeOpts).toMatchObject({ reason: "Unassigned todo auto-routed", actorAgentId: "agent-owen" });
    expect(wakeOpts).not.toHaveProperty("actorRunId");
  });

  it("falls back to active CEO when the project has no lead", async () => {
    const { env, update } = makeEnv({
      issue: { id: "iss-1", status: "todo", projectId: null, assigneeAgentId: null, assigneeUserId: null },
      agents: [
        { id: "agent-owen", name: "Owen", role: "general", status: "idle" },
        { id: "agent-pib", name: "PiB", role: "ceo", status: "idle" },
      ],
    });

    const res = await routeUnassignedAgentTodo(env, makeEvent());
    expect(res).toEqual({ assigned: true, agentId: "agent-pib", reason: "CEO" });
    expect(update).toHaveBeenCalledWith("iss-1", { assigneeAgentId: "agent-pib" }, CO);
  });

  it("skips backlog issues, already-assigned issues, and human-created issues", async () => {
    const backlog = makeEnv({
      issue: { id: "iss-1", status: "backlog", projectId: "proj-1", assigneeAgentId: null, assigneeUserId: null },
      project: { id: "proj-1", leadAgentId: "agent-marcus" },
      agents: [{ id: "agent-marcus", name: "Marcus", role: "cto", status: "idle" }],
    });
    expect(await routeUnassignedAgentTodo(backlog.env, makeEvent())).toEqual({ assigned: false });
    expect(backlog.update).not.toHaveBeenCalled();

    const assigned = makeEnv({
      issue: { id: "iss-1", status: "todo", projectId: "proj-1", assigneeAgentId: "agent-leo", assigneeUserId: null },
      project: { id: "proj-1", leadAgentId: "agent-marcus" },
      agents: [{ id: "agent-marcus", name: "Marcus", role: "cto", status: "idle" }],
    });
    expect(await routeUnassignedAgentTodo(assigned.env, makeEvent())).toEqual({ assigned: false });
    expect(assigned.update).not.toHaveBeenCalled();

    const human = makeEnv({
      issue: { id: "iss-1", status: "todo", projectId: "proj-1", assigneeAgentId: null, assigneeUserId: null },
      project: { id: "proj-1", leadAgentId: "agent-marcus" },
      agents: [{ id: "agent-marcus", name: "Marcus", role: "cto", status: "idle" }],
    });
    expect(await routeUnassignedAgentTodo(human.env, makeEvent({ actorType: "user" }))).toEqual({ assigned: false });
    expect(human.update).not.toHaveBeenCalled();
  });
});
