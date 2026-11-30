/**
 * PAR-15785 plan T1 test 8: every seo-previews sweep that could hand work back skips a paused sprint's row unchanged and processes it after resume.
 *
 * The five sweeps: openNextGroup (5-minute job, page groups), startPreviewFix and dropFailingPage (both through handStuckPreviewsToSenior), deliverPreviewAnswers,
 * handleCancelledPreviews and retryHandovers. Each runs once with the sprint paused (nothing is created, woken, commented or written),
 * then with the same row after the sprint is active again (the sweep processes it). The three sweeps whose SELECT carries the frozen filter
 * also assert that the executed SQL contains it. The fake host does not evaluate that SQL, so the JS skip is what the paused case exercises.
 */
import { describe, expect, it } from "vitest";
import { handleCancelledPreviews } from "../src/service/cancel.js";
import { retryHandovers } from "../src/service/client-signoff.js";
import { openIdleGroups } from "../src/service/chunks.js";
import { deliverPreviewAnswers, handStuckPreviewsToSenior } from "../src/service/preview.js";
import { memTables } from "./helpers/mem-db.js";
import { executed, seoHost, SPRINT, taskRow, type Route, type Row } from "./helpers/seo-host.js";
import { sprintFor, world, type World } from "./helpers/rehearsal-world.js";

const FROZEN_FILTER = "fz.status IN ('paused', 'archived')";
const SPRINT_BY_ID = /FROM plugin_seo_8099f8879a\.sprints WHERE id = \$1/;

/** The sprint a sweep reads. The test mutates this object to pause the sprint and to resume it. */
const sprintRoute = (sprint: Row): Route => [SPRINT_BY_ID, () => [sprint]];
const writes = (executes: Array<{ sql: string }>) => executes.filter((e) => /^\s*(UPDATE|INSERT|DELETE)\b/.test(e.sql));
const sqlOf = (queries: Array<{ sql: string }>) => queries.map((q) => q.sql).join("\n");

describe("the sweeps leave a paused sprint's row unchanged and process it after resume", () => {
  it("openIdleGroups: a queued page group of a paused sprint stays queued and is opened after resume", async () => {
    const sprint: Row = { ...SPRINT, status: "paused" };
    const mem = memTables({
      sprint_tasks: [
        taskRow({ id: "t-1", sprint_id: "sp-1", template_key: "w1-alt-text", week: 1, phase: 1, due_day: 1, task_type: "alt-text-audit", title: "Describe every image (alt text)", playbook_key: "w1-alt-text", issue_id: "issue-1", status: "in_progress" }),
      ],
      task_chunks: [
        { id: "chunk-1", company_id: "co-1", sprint_id: "sp-1", task_id: "t-1", parent_issue_id: "issue-1", seq: 1, total: 2, label: "pages 1", urls: ["https://acme.co.za/"], status: "queued", issue_id: null, issue_identifier: null, opened_at: null, done_at: null },
      ],
    });
    const h = seoHost({ routes: [...mem.routes, sprintRoute(sprint)] });
    mem.attach(h);

    expect(await openIdleGroups(h.env, "co-1")).toBe(0);
    expect(mem.chunks[0]).toMatchObject({ status: "queued", issue_id: null, opened_at: null });
    expect(h.created).toEqual([]);
    expect(h.wakeups).toEqual([]);
    expect(writes(h.executes)).toEqual([]);

    sprint.status = "active";
    expect(await openIdleGroups(h.env, "co-1")).toBe(1);
    expect(mem.chunks[0]).toMatchObject({ status: "open" });
    expect(h.created).toHaveLength(1);
    expect(h.wakeups).toEqual([h.created[0]!.id]);
  });

  it("handStuckPreviewsToSenior (startPreviewFix): a paused sprint's stuck page is not handed to the Senior Developer, and is after resume", async () => {
    const sprint = sprintFor("real", { root_issue_id: "root-1", site_access: "wordpress", site_id: "site-1", change_policy: "pr_only", client_signoff: "auto", status: "paused" });
    const stuck = {
      key: "preview-stuck:t1:https://agristudies.co.za/", kind: "task", title: "Preview of https://agristudies.co.za/ keeps failing the check", why: "The Reviewer has sent the preview back 2 times.",
      steps: [], links: [], after: "", check: "manual", taskIds: ["t1"], status: "open", addedAt: "2026-10-05T13:19:00Z",
    };
    let w!: World;
    const routes: Route[] = [
      [/FROM plugin_seo_8099f8879a\.needs_you n JOIN/, () => [{ sprint_id: "sp-real", items: [stuck] }]],
      [/FROM plugin_seo_8099f8879a\.previews WHERE company_id = \$1 AND task_id = \$2 AND page_url LIKE \$3/, () => [{ id: "p2", page_url: "https://agristudies.co.za/", changes: { title: "T", bodyHtml: "<p>x</p>" }, review_note: "Looks dropped in; restyle it", review_key: "rk" }]],
      // The company list is not narrowed by sprint status here: a company with a second active sprint is listed, and the paused row must still be skipped.
      [/SELECT DISTINCT company_id FROM plugin_seo_8099f8879a\.sprints WHERE status = 'active'/, () => [{ company_id: "co-1" }]],
    ];
    w = world({
      sprints: [sprint],
      tasks: [taskRow({ id: "t1", sprint_id: "sp-real", template_key: "w3-cat-pages", week: 3, status: "in_progress", issue_id: "iss-1", assignee_kind: "reviewer", blocker_reason: "Waiting for the Reviewer", due_day: 20 })],
      needsYouRecent: [{ id: "ny-1", company_id: "co-1", sprint_id: "sp-real", week_start: "2026-09-28", issue_id: "ny-issue", issue_identifier: "PAR-1", items: [stuck], status: "open" }],
      routes,
      agent: { id: "agent-1", status: "idle" },
    });
    (w.ctx as unknown as { agents: { list: () => Promise<unknown[]> } }).agents.list = async () => [
      { id: "dev-1", name: "Developer", status: "idle" },
      { id: "sen-1", name: "Senior Developer", status: "idle" },
    ];
    (w.ctx as unknown as { authorization: unknown }).authorization = { grants: { list: async () => [{ permissionKey: "tools:use", scope: { providerType: "paperclip_plugin" } }] } };

    expect(await handStuckPreviewsToSenior(w.env)).toBe(0);
    expect(w.created).toEqual([]);
    expect(w.comments).toEqual([]);
    expect(w.wakeups).toEqual([]);
    expect(w.updates).toEqual([]);
    expect(writes(w.executes)).toEqual([]);
    expect(JSON.stringify(w.needsYou.at(-1)!.items)).not.toContain('"status":"done"');

    w.sprintRow("sp-real").status = "active";
    expect(await handStuckPreviewsToSenior(w.env)).toBe(1);
    expect(w.created.some((c) => c.input.assigneeAgentId === "sen-1")).toBe(true);
    expect(w.comments.some((c) => /Senior Developer\) is fixing it/.test(c.body))).toBe(true);
    expect(JSON.stringify(w.needsYou.at(-1)!.items)).toContain('"status":"done"');
  });

  it("handStuckPreviewsToSenior (dropFailingPage): a paused sprint's page the Senior already tried is not dropped, and is after resume", async () => {
    const sprint = sprintFor("real", { root_issue_id: "root-1", site_access: "wordpress", site_id: "site-1", change_policy: "pr_only", client_signoff: "auto", status: "paused" });
    const page = "https://agristudies.co.za/";
    const stuck = {
      key: `preview-stuck:t1:${page}`, kind: "task", title: `Preview of ${page} keeps failing the check`, why: "The Reviewer has sent the preview back 3 times.",
      steps: [], links: [], after: "", check: "manual", taskIds: ["t1"], status: "open", addedAt: "2026-10-05T13:19:00Z",
    };
    const routes: Route[] = [
      [/FROM plugin_seo_8099f8879a\.needs_you n JOIN/, () => [{ sprint_id: "sp-real", items: [stuck] }]],
      [/FROM plugin_seo_8099f8879a\.previews WHERE company_id = \$1 AND task_id = \$2 AND page_url LIKE \$3/, () => [{ id: "p3", page_url: page, changes: { title: "T" }, review_note: "Still broken", review_key: "rk" }]],
      [/SELECT DISTINCT company_id FROM plugin_seo_8099f8879a\.sprints WHERE status = 'active'/, () => [{ company_id: "co-1" }]],
    ];
    // The Senior Developer already had its go on this page: on an automatic sign-off sprint the sweep would drop the page.
    const evidence = { builds: [{ kind: "preview-fix", level: "senior", pageUrl: page, issueId: "fix-1" }] };
    const w = world({
      sprints: [sprint],
      tasks: [taskRow({ id: "t1", sprint_id: "sp-real", template_key: "w3-cat-pages", week: 3, status: "in_progress", issue_id: "iss-1", assignee_kind: "reviewer", due_day: 20, evidence })],
      needsYouRecent: [{ id: "ny-1", company_id: "co-1", sprint_id: "sp-real", week_start: "2026-09-28", issue_id: "ny-issue", issue_identifier: "PAR-1", items: [stuck], status: "open" }],
      routes,
      agent: { id: "agent-1", status: "idle" },
    });

    expect(await handStuckPreviewsToSenior(w.env)).toBe(0);
    expect(w.comments).toEqual([]);
    expect(w.updates).toEqual([]);
    expect(writes(w.executes)).toEqual([]);
    expect(w.store.tasks[0].evidence).toEqual(evidence);

    w.sprintRow("sp-real").status = "active";
    expect(await handStuckPreviewsToSenior(w.env)).toBe(1);
    expect((w.store.tasks[0].evidence as { droppedPages?: unknown[] }).droppedPages).toHaveLength(1);
  });

  it("deliverPreviewAnswers: a paused sprint's answer is not delivered (no notified_at), and is delivered after resume", async () => {
    const sprint: Row = { ...SPRINT, status: "paused" };
    const answer: Row = { id: "pv-1", company_id: "co-1", sprint_id: "sp-1", task_id: "t-1", issue_id: "iss-1", page_url: "https://acme.co.za/", title: "Home", status: "approved", decision_note: null, draft_key: null };
    const h = seoHost({ routes: [[/WHERE decided_at IS NOT NULL AND notified_at IS NULL/, () => [answer]], sprintRoute(sprint)] });

    expect(await deliverPreviewAnswers(h.env)).toBe(0);
    expect(h.comments).toEqual([]);
    expect(h.wakeups).toEqual([]);
    expect(writes(h.executes)).toEqual([]);
    expect(sqlOf(h.queries)).toContain(FROZEN_FILTER);

    sprint.status = "active";
    expect(await deliverPreviewAnswers(h.env)).toBe(1);
    expect(h.comments).toHaveLength(1);
    expect(h.comments[0]!.body).toMatch(/approved/);
    expect(executed(h, /SET notified_at = now\(\) WHERE id = \$1/)).toHaveLength(1);
    expect(sqlOf(h.queries)).toContain(FROZEN_FILTER);
  });

  it("handleCancelledPreviews: a paused sprint's cancelled row is not followed up (no review comment, no cancelHandled), and is after resume", async () => {
    const sprint: Row = { ...SPRINT, status: "paused" };
    const cancelled: Row = { id: "cx-1", company_id: "co-1", sprint_id: "sp-1", task_id: "t-1", review_issue_id: "rev-1", review_status: "pending", stats: {} };
    const h = seoHost({ routes: [[/WHERE status = 'cancelled' AND stats->>'cancelHandled' IS NULL/, () => [cancelled]], sprintRoute(sprint)] });

    expect(await handleCancelledPreviews(h.env)).toBe(0);
    expect(h.ctx.issues.get).not.toHaveBeenCalled();
    expect(h.comments).toEqual([]);
    expect(h.updates).toEqual([]);
    expect(writes(h.executes)).toEqual([]);
    expect(sqlOf(h.queries)).toContain(FROZEN_FILTER);

    sprint.status = "active";
    expect(await handleCancelledPreviews(h.env)).toBe(1);
    expect(h.comments).toHaveLength(1);
    expect(h.updates).toEqual([expect.objectContaining({ id: "rev-1", patch: { status: "cancelled" } })]);
    expect(executed(h, /cancelHandled/)).toHaveLength(1);
  });

  it("retryHandovers: a paused sprint's claimed hand-over is not finished or counted, and is finished after resume", async () => {
    const sprint: Row = { ...SPRINT, status: "paused" };
    const claim = "2026-10-03T07:00:00.000Z";
    const h = seoHost({
      routes: [
        [/SELECT p\.id, p\.company_id, p\.sprint_id, p\.task_id, p\.page_url, p\.handed_at::text AS claim/, () => [{ id: "pv-1", company_id: "co-1", sprint_id: "sp-1", task_id: "t-1", page_url: "https://acme.co.za/", claim }]],
        [/handed_at = \$3::timestamptz AND handover_done_at IS NULL ORDER BY page_url, id/, () => [{ id: "pv-1", page_url: "https://acme.co.za/", title: "Home", status: "changes_requested", decision_note: null, apply_until: null, changes: {} }]],
        [/FROM plugin_seo_8099f8879a\.sprint_tasks WHERE id = \$1/, () => [taskRow({ id: "t-1", sprint_id: "sp-1", issue_id: "iss-1", status: "blocked", assignee_kind: "client", task_type: "page-write" })]],
        sprintRoute(sprint),
      ],
    });

    expect(await retryHandovers(h.env)).toBe(0);
    expect(h.executes).toEqual([]);
    expect(h.comments).toEqual([]);
    expect(h.wakeups).toEqual([]);
    expect(sqlOf(h.queries)).toContain(FROZEN_FILTER);

    sprint.status = "active";
    expect(await retryHandovers(h.env)).toBe(1);
    expect(executed(h, /handover_attempts = handover_attempts \+ 1/)).toHaveLength(1);
    expect(h.comments).toHaveLength(1);
    expect(h.comments[0]!.body).toMatch(/The previews of this task are decided/);
    expect(h.wakeups).toEqual(["iss-1"]);
    expect(executed(h, /SET handover_done_at = now\(\)/)).toHaveLength(1);
  });
});
