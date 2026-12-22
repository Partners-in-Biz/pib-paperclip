import { describe, expect, it, vi } from "vitest";
import { checkSchedule } from "../src/done-checks.js";
import { scheduleApproved } from "../src/schedule.js";
import { fakeCtx } from "./helpers.js";

type Row = Record<string, unknown>;

const post = (id: string, extra: Row = {}): Row => ({
  id, company_id: "co", body: `Body of ${id}`, status: "approved", scope: "personal", owner_user_id: "owner-1", client_kind: null, client_ref: null, client_name: null,
  scheduled_at: null, schedule_issue_id: null, archived_at: null, ...extra,
});

/** Posts and host issues in memory; the post queries honour the clauses the SQL actually has. */
function world(posts: Row[], opts: { createFails?: boolean } = {}) {
  const issues: Row[] = [];
  const comments: string[] = [];
  const ctx = fakeCtx(
    {
      state: { get: vi.fn(async () => null), set: vi.fn(async () => undefined) },
      companies: { get: vi.fn(async () => ({ id: "co", issuePrefix: "PIB", defaultResponsibleUserId: "boss-1" })) },
      projects: { managed: { get: vi.fn(async () => ({ projectId: "proj-social" })) } },
      issues: {
        list: vi.fn(async (q: { originId?: string }) => issues.filter((i) => i.originId === q.originId)),
        create: vi.fn(async (input: Row) => {
          if (opts.createFails) throw new Error("host down");
          const issue = { ...input, id: `iss-${issues.length + 1}` };
          issues.push(issue);
          return issue;
        }),
        createComment: vi.fn(async (_id: string, body: string) => void comments.push(body)),
        requestWakeup: vi.fn(async () => ({ queued: true })),
      },
    },
    {
      queryResult: (sql, params) => {
        if (sql.includes("AND (id = $2 OR schedule_issue_id = $3)")) return [{ id: "x" }];
        if (sql.includes("WHERE id = $1")) return posts.filter((p) => p.id === params[0]);
        if (!sql.includes("status = 'approved'")) return [];
        return posts.filter(
          (p) =>
            p.status === "approved" &&
            (!sql.includes("archived_at IS NULL") || p.archived_at === null) &&
            (!sql.includes("scope = 'org'") || p.scope === "org") &&
            (!sql.includes("scope = 'personal'") || p.scope === "personal") &&
            (!sql.includes("client_ref IS NULL") || p.client_ref === null) &&
            (!sql.includes("COALESCE(client_ref, '') = $2") || (p.client_ref ?? "") === params[1]),
        );
      },
      executeResult: (sql, params) => {
        if (sql.includes("SET schedule_issue_id = $3")) posts.find((p) => p.id === params[0])!.schedule_issue_id = params[2];
        return 1;
      },
    },
  );
  return { ctx, posts, issues, comments };
}

const task = (originId: string) => ({ id: "agent-task", companyId: "co", originId }) as never;

describe("approved personal posts without a time go to their owner", () => {
  it("lets the agent's task close and opens one issue for the owner, also when checked twice", async () => {
    const w = world([post("p1", { schedule_issue_id: "agent-task" })]);
    expect(await checkSchedule(task("schedule:own:p1"), w.ctx)).toEqual({ done: true });
    expect(await checkSchedule(task("schedule:own:p1"), w.ctx)).toEqual({ done: true });
    expect(w.issues).toHaveLength(1);
    expect(w.posts[0]!.schedule_issue_id).toBe("iss-1");
    expect(w.issues[0]).toMatchObject({ assigneeUserId: "owner-1", originId: "schedule-mine:p1" });
    expect(w.issues[0]!.assigneeAgentId).toBeUndefined();
    expect(String(w.issues[0]!.description)).toContain("Body of p1");
    expect(String(w.issues[0]!.description)).toContain("My Social, then Posts");
  });

  it("reopens the agent's task for the org post only", async () => {
    const w = world([post("p-org", { scope: "org" }), post("p-mine")]);
    const result = await checkSchedule(task("schedule:own:p-org"), w.ctx);
    expect(result.done).toBe(false);
    expect(result.missing).toHaveLength(1);
    expect(result.missing![0]).toContain("p-org");
    expect(w.issues.map((i) => i.originId)).toEqual(["schedule-mine:p-mine"]);
  });

  it("ignores an archived personal post", async () => {
    const w = world([post("p1", { archived_at: "2026-12-22T00:00:00Z" })]);
    expect(await checkSchedule(task("schedule:own:p1"), w.ctx)).toEqual({ done: true });
    expect(w.issues).toEqual([]);
  });

  it("opens nothing for a client-scope check", async () => {
    const w = world([post("p1")]);
    expect(await checkSchedule(task("schedule:company:c1:p9"), w.ctx)).toEqual({ done: true });
    expect(w.issues).toEqual([]);
  });

  it("still lets the agent's task close when the owner issue cannot be opened", async () => {
    const w = world([post("p1")], { createFails: true });
    const log = vi.spyOn(w.ctx.logger, "info");
    expect(await checkSchedule(task("schedule:own:p1"), w.ctx)).toEqual({ done: true });
    expect(log).toHaveBeenCalled();
  });

  it("on approval opens the owner's issue, leaves the agent's task alone and says so", async () => {
    const w = world([post("p1")]);
    vi.mocked(w.ctx.state.get).mockResolvedValue("agent-task");
    const result = await scheduleApproved(w.ctx, "co", "p1", async () => ({ ok: true, problems: [] }));
    expect(result).toMatchObject({ scheduled: false, reason: "no_time", issueId: "iss-1" });
    expect(result.message).toBe("Approved. It has no proposed time yet. The post's owner has a task to pick a time.");
    expect(result.note).not.toContain("Social agent");
    expect(w.issues).toHaveLength(1);
    expect(w.comments).toEqual([]);
    expect(w.posts[0]!.schedule_issue_id).toBe("iss-1");
  });
});
