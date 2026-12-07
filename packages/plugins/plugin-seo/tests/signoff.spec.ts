import { describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { createEnv, type Actor } from "../src/service/common.js";
import { approveSiteWrites, syncSignoff } from "../src/service/signoff.js";
import { UI_ONLY_HANDLERS, HANDLERS } from "../src/dispatch.js";

const emitted: Array<{ name: string; companyId: string; payload: Record<string, unknown> }> = [];
function host(rows: Record<string, unknown>[]) {
  emitted.length = 0;
  const ctx = {
    db: { namespace: "plugin_seo_8099f8879a", query: vi.fn(async () => rows), execute: vi.fn() },
    events: { emit: vi.fn(async (name: string, companyId: string, payload: Record<string, unknown>) => void emitted.push({ name, companyId, payload })) },
    logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
  } as unknown as PluginContext;
  return createEnv(ctx, { now: () => new Date("2026-10-02T12:00:00Z") });
}

describe("sign-off sync", () => {
  it("tells the CRM which WordPress sites need the client's sign-off", async () => {
    const env = host([
      { company_id: "co-1", site_id: "site-a", required: true },
      { company_id: "co-1", site_id: "site-b", required: false },
    ]);
    expect(await syncSignoff(env)).toBe(2);
    expect(emitted.map((e) => [e.name, e.payload])).toEqual([
      ["site.signoff", { siteId: "site-a", required: true }],
      ["site.signoff", { siteId: "site-b", required: false }],
    ]);
  });
});

describe("approve-site-writes", () => {
  it("is a page-only action and refuses agents and system callers", async () => {
    expect(HANDLERS["approve-site-writes"]).toBeUndefined();
    expect(UI_ONLY_HANDLERS["approve-site-writes"]).toBeDefined();
    const env = host([]);
    for (const actor of [{ kind: "agent", agentId: "a", runId: "r", responsibleUserId: null }, { kind: "system" }] as Actor[]) {
      await expect(approveSiteWrites(env, "co-1", actor, { sprintId: "sp-1" })).rejects.toThrow(/Only a person/);
    }
    expect(emitted).toHaveLength(0);
  });
});

describe("approve-site-writes comment", () => {
  const SPRINT = {
    id: "sp-1", company_id: "co-1", name: "Acme", site_url: "https://acme.co.za", site_name: "Acme", client_ref: null, client_name: "Acme Ltd",
    status: "active", start_date: "2026-09-01", template_id: "outrank-90", template_version: 4, autopilot_mode: "safe", owner_user_id: "user-1",
    project_id: "proj-1", root_issue_id: "root-1", site_access: "wordpress", site_id: "site-1", change_policy: "pr_only", created_at: "2026-09-01T00:00:00Z", updated_at: "2026-09-01T00:00:00Z",
  };
  const owner = { kind: "user", userId: "user-1" } as unknown as Actor;

  function approvedHost(count: number, changes?: unknown) {
    const comments: string[] = [];
    const requestWakeup = vi.fn(async (..._args: unknown[]) => ({ queued: true, runId: null }));
    const previews = Array.from({ length: count }, (_, i) => ({ id: `p${i}`, task_id: "t-1", issue_id: "iss-1", page_url: `https://acme.co.za/category/page-${i}/`, title: `Page ${i}: ${"long title ".repeat(20)}`, changes }));
    const ctx = {
      db: {
        namespace: "plugin_seo_8099f8879a",
        query: vi.fn(async (sql: string) => (/FROM plugin_seo_\w+\.sprints WHERE id/.test(sql) ? [SPRINT] : /FROM plugin_seo_\w+\.previews/.test(sql) ? previews : [])),
        execute: vi.fn(),
      },
      config: { get: vi.fn(async () => ({})) },
      companies: { get: vi.fn(async () => ({ id: "co-1", issuePrefix: "PAR" })) },
      state: { get: vi.fn(async () => null), set: vi.fn() },
      events: { emit: vi.fn() },
      issues: { createComment: vi.fn(async (_id: string, body: string) => void comments.push(body)), requestWakeup },
      logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn() },
    } as unknown as PluginContext;
    return { env: createEnv(ctx, { now: () => new Date("2026-10-02T12:00:00Z") }), comments, requestWakeup };
  }

  // PAR-17088: approving the pages is a person's act (a board user's action): the task wake names that person.
  it("PAR-17088: the page-approval wake names the person who approved", async () => {
    const h = approvedHost(2);
    await approveSiteWrites(h.env, "co-1", owner, { sprintId: "sp-1" });
    const wake = h.requestWakeup.mock.calls.find((c) => c[0] === "iss-1");
    expect(wake?.[2]).toMatchObject({ actorUserId: "user-1" });
  });

  it("lists at most 15 page addresses and points at list-previews for the rest, so one approval cannot bloat a thread", async () => {
    const h = approvedHost(40);
    expect(await approveSiteWrites(h.env, "co-1", owner, { sprintId: "sp-1" })).toMatchObject({ approvedPreviews: 40, issuesNotified: 1 });
    expect(h.comments).toHaveLength(1);
    const body = h.comments[0]!;
    expect(body.length).toBeLessThan(1_500);
    expect((body.match(/^- https:\/\/acme\.co\.za\/category\/page-\d+\/$/gm) ?? []).length).toBe(15);
    expect(body).toContain("…and 25 more: partnersinbiz.seo:list-previews with status approved");
    expect(body).not.toContain("long title");
  });

  it("tells the agent how to apply an archive page", async () => {
    const h = approvedHost(3);
    await approveSiteWrites(h.env, "co-1", owner, { sprintId: "sp-1" });
    expect(h.comments[0]).toContain("Category, tag or other archive page: title and meta with wp-seo");
    expect(h.comments[0]).toContain("never wp-content update");
  });

  it("lists a short approval in full", async () => {
    const h = approvedHost(3);
    await approveSiteWrites(h.env, "co-1", owner, { sprintId: "sp-1" });
    expect((h.comments[0]!.match(/^- https:/gm) ?? []).length).toBe(3);
    expect(h.comments[0]).not.toContain("…and");
  });

  it("adds the afterFirstParagraph guidance only when an approved preview uses the mode", async () => {
    const used = approvedHost(2, { bodyHtml: "<p>x</p>", bodyMode: "afterFirstParagraph" });
    await approveSiteWrites(used.env, "co-1", owner, { sprintId: "sp-1" });
    expect(used.comments[0]).toContain("bodyMode afterFirstParagraph: read post_content");
    const plain = approvedHost(2, { bodyHtml: "<p>x</p>", bodyMode: "before" });
    await approveSiteWrites(plain.env, "co-1", owner, { sprintId: "sp-1" });
    expect(plain.comments[0]).not.toContain("bodyMode afterFirstParagraph: read post_content");
  });
});
