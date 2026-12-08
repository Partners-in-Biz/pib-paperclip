import { describe, expect, it, vi } from "vitest";
import { handReviewIssue, routePostReview } from "../src/review.js";
import { resolveConnectRequests } from "../src/connect-requests.js";
import { askAgentForDraft } from "../src/triage.js";
import { openScheduleTask } from "../src/schedule.js";
import { requestCreative } from "../src/creative.js";
import { fakeCtx } from "./helpers.js";

// PAR-17088: a wake caused by a person or an agent run names that cause (requestWakeup gets the actor fields).
function fakeWake(rows: (sql: string) => unknown[] = () => []) {
  const requestWakeup = vi.fn(async () => ({ queued: true }));
  const ctx = {
    db: { namespace: "plugin_social_test", query: vi.fn(async (sql: string) => rows(sql)), execute: vi.fn(async () => ({ rowCount: 1 })) },
    issues: {
      get: vi.fn(async (id: string) => ({ id, status: "todo", assigneeAgentId: "agent-1", assigneeUserId: null, executionRunId: null })),
      update: vi.fn(async () => ({})),
      create: vi.fn(async () => ({ id: "new-1" })),
      createComment: vi.fn(async () => ({ id: "c" })),
      requestWakeup,
    },
    state: { get: vi.fn(async () => "iss-1"), set: vi.fn(async () => undefined), delete: vi.fn(async () => undefined) },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  };
  return { ctx: ctx as any, requestWakeup };
}

describe("wake cause (PAR-17088)", () => {
  it("wakeCauseOf names a person, an agent run, and nothing for a job or an incomplete agent", async () => {
    const { wakeCauseOf } = await import("../src/wake-cause.js");
    expect(wakeCauseOf({ isAgent: false, userId: "u1" })).toEqual({ actorUserId: "u1" });
    expect(wakeCauseOf({ isAgent: true, agentId: "a1", runId: "r1", userId: null })).toEqual({ actorAgentId: "a1", actorRunId: "r1" });
    expect(wakeCauseOf({ isAgent: true, agentId: "a1", runId: null, userId: null })).toBeUndefined();
    expect(wakeCauseOf({ isAgent: false, userId: null })).toBeUndefined();
  });

  it("review hand-off (review.ts handReviewIssue) passes the person who caused it", async () => {
    const { ctx, requestWakeup } = fakeWake((sql) => (sql.includes("review_issue_id") ? [{ review_issue_id: "iss-1" }] : []));
    const post = { id: "p1", body: "hello", status: "review" } as any;
    await handReviewIssue(ctx, "co-1", post, { agentId: "agent-1" }, "Check it", "Social post needs a review", { actorUserId: "u1" });
    expect(requestWakeup).toHaveBeenCalledWith("iss-1", "co-1", expect.objectContaining({ actorUserId: "u1" }));
  });

  it("connect-request wake (connect-requests.ts tellAskingIssue) passes the person who connected", async () => {
    const { ctx, requestWakeup } = fakeWake((sql) =>
      sql.includes("connect_requests") ? [{ id: "r1", issue_id: "iss-1", agent_id: "agent-1" }] : [],
    );
    const account = { platform: "facebook", accountId: "acc-1", displayName: "Acme FB", scope: "org", reconnectIssueId: null, reconnected: false } as any;
    await resolveConnectRequests(ctx, "co-1", account, null, { actorUserId: "u1" });
    expect(requestWakeup).toHaveBeenCalledWith("iss-1", "co-1", expect.objectContaining({ actorUserId: "u1" }));
  });

  it("schedule task (schedule.ts openScheduleTask) passes the approver", async () => {
    const { ctx, requestWakeup } = fakeWake();
    const post = { id: "p1", body: "hello", status: "approved", client_kind: null, client_ref: null, client_name: null, scope: "org", owner_user_id: null } as any;
    await openScheduleTask(ctx, "co-1", post, "no time set", { actorUserId: "u1" });
    expect(requestWakeup).toHaveBeenCalledWith("iss-1", "co-1", expect.objectContaining({ actorUserId: "u1" }));
  });

  it("creative re-ask (creative.ts requestCreative, reopened issue) passes the agent run that asked", async () => {
    const requestWakeup = vi.fn(async () => ({ queued: true }));
    const ctx = fakeCtx(
      {
        state: {
          get: vi.fn(async (key: { namespace?: string; stateKey: string }) =>
            key.namespace === "pib-cockpit" && key.stateKey === "roles"
              ? { companyId: "co-1", operatorAgentId: null, reviewerAgentId: null, ownerUserId: "owner-1", reviewOutward: false, team: { "creative-producer": { agentId: "agent-creative", status: "idle" } }, updatedAt: "2026-10-01T00:00:00Z" }
              : null,
          ),
          set: vi.fn(async () => undefined),
        },
        companies: { get: vi.fn(async () => ({ id: "co-1", issuePrefix: "PIB", defaultResponsibleUserId: "boss-1" })) },
        projects: { managed: { get: vi.fn(async () => ({ projectId: "proj-social" })) } },
        issues: {
          get: vi.fn(async (id: string) => ({ id, status: "done" })),
          update: vi.fn(async () => ({})),
          createComment: vi.fn(async () => ({ id: "c" })),
          requestWakeup,
        },
      },
      { queryResult: (sql: string) => (sql.includes("handoffs") ? [{ issue_id: "iss-1" }] : []) },
    );
    const post = { id: "p1", company_id: "co-1", body: "hello", status: "draft", client_kind: null, client_ref: null, client_name: null, scope: "org", owner_user_id: null } as any;
    await requestCreative(ctx as any, "co-1", post, { brief: "Bold banner", cause: { actorAgentId: "agent-1", actorRunId: "run-1" } } as any);
    expect(requestWakeup).toHaveBeenCalledWith("iss-1", "co-1", expect.objectContaining({ actorAgentId: "agent-1", actorRunId: "run-1" }));
  });

  it("review sent again (review.ts routePostReview) passes the agent run that sent it", async () => {
    const requestWakeup = vi.fn(async () => ({ queued: true }));
    const ctx = fakeCtx(
      {
        state: {
          get: vi.fn(async (key: { namespace?: string; stateKey: string }) =>
            key.namespace === "pib-cockpit" && key.stateKey === "roles"
              ? { companyId: "co-1", operatorAgentId: null, reviewerAgentId: "agent-reviewer", reviewerStatus: "idle", ownerUserId: "owner-1", reviewOutward: true, team: {}, updatedAt: "2026-10-01T00:00:00Z" }
              : null,
          ),
          set: vi.fn(async () => undefined),
        },
        issues: {
          get: vi.fn(async (id: string) => ({ id, status: "todo", assigneeAgentId: "agent-reviewer", assigneeUserId: null })),
          update: vi.fn(async () => ({})),
          createComment: vi.fn(async () => ({ id: "c" })),
          requestWakeup,
        },
      },
      { queryResult: (sql: string) => (sql.includes("review_issue_id") ? [{ review_issue_id: "iss-1" }] : []) },
    );
    const post = { id: "p1", company_id: "co-1", body: "hello", status: "review", scope: "org", owner_user_id: null, client_kind: null, client_ref: null, client_name: null, review_returns: 0 } as any;
    await routePostReview(ctx as any, { companyId: "co-1", userId: null, isAgent: true, agentId: "agent-social", runId: "run-7" }, post);
    expect(requestWakeup).toHaveBeenCalledWith("iss-1", "co-1", expect.objectContaining({ actorAgentId: "agent-social", actorRunId: "run-7" }));
  });

  it("inbox draft ask (triage.ts askAgentForDraft) passes the person who asked", async () => {
    const requestWakeup = vi.fn(async () => ({ queued: true }));
    const ctx = fakeCtx(
      {
        state: {
          get: vi.fn(async (key: { namespace?: string; stateKey: string }) => {
            if (key.namespace === "pib-cockpit" && key.stateKey === "roles")
              return { companyId: "co-1", operatorAgentId: null, reviewerAgentId: null, ownerUserId: "owner-1", reviewOutward: false, team: { social: { agentId: "agent-social", status: "idle" } }, updatedAt: "2026-10-01T00:00:00Z" };
            return "iss-1";
          }),
          set: vi.fn(async () => undefined),
        },
        companies: { get: vi.fn(async () => ({ id: "co-1", issuePrefix: "PIB", defaultResponsibleUserId: "boss-1" })) },
        projects: { managed: { get: vi.fn(async () => ({ projectId: "proj-social" })) } },
        issues: {
          get: vi.fn(async (id: string) => ({ id, status: "todo", assigneeAgentId: "agent-social", assigneeUserId: null })),
          createComment: vi.fn(async () => ({ id: "c" })),
          requestWakeup,
        },
      },
    );
    const config = { companyId: "co-1", timezone: "UTC", raw: {} } as any;
    const account = { id: "a1", company_id: "co-1", platform: "linkedin", display_name: "PiB", created_by_user_id: null, scope: "org", owner_user_id: null, client_kind: null, client_ref: null, client_name: null } as any;
    const item = { id: "i1", company_id: "co-1", account_id: "a1", post_id: null, platform: "linkedin", kind: "comment", body: "Is this still on?", triage: null } as any;
    await askAgentForDraft(ctx as any, config, account, item, new Date("2026-10-01T10:00:00Z"), { actorUserId: "u1" });
    expect(requestWakeup).toHaveBeenCalledWith("iss-1", "co-1", expect.objectContaining({ actorUserId: "u1" }));
  });
});
