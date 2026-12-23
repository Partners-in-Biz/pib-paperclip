/**
 * PAR-23415: one "Repurpose for social" hand-off per live URL per sprint,
 * whichever tool call comes first. Runs the real tools (update-content,
 * complete-task) against a fake host whose content and task rows change.
 */
import { describe, expect, it, vi } from "vitest";
import type { Actor } from "../src/service/common.js";
import { updateContentTool } from "../src/service/data.js";
import { processAnnouncements } from "../src/service/handoff.js";
import { completeTask } from "../src/service/tasks.js";
import { memoryAnnouncements } from "./helpers/announcements.js";
import { seoHost, SPRINT, taskRow, type Row } from "./helpers/seo-host.js";

const URL_A = "https://acme.co.za/blog/mental-math";
const PERSON: Actor = { kind: "user", userId: "user-1" };

const contentRow = (extra: Row = {}): Row => ({
  id: "ct-1", company_id: "co-1", sprint_id: "sp-1", title: "Mental math", type: "post", status: "draft", target_keyword_id: null,
  target_url: null, published_on: null, social_post_ids: [], links_to_pillar_ids: [], task_id: null, ...extra,
});

const publishTask = (extra: Row = {}): Row =>
  taskRow({ id: "t-1", task_type: "post-publish", title: "Publish post 1", template_key: "w6-post", playbook_key: "w6-post", ...extra });

function world(input: { content?: Row[]; tasks?: Row[] }) {
  const content = (input.content ?? []).map((r) => ({ ...r }));
  const tasks = (input.tasks ?? []).map((r) => ({ ...r }));
  const sprints = [SPRINT, { ...SPRINT, id: "sp-2" }];
  const host = seoHost({
    routes: [
      [/FROM plugin_seo_8099f8879a\.sprints WHERE id = \$1/, (p) => sprints.filter((s) => s.id === p[0])],
      [/FROM plugin_seo_8099f8879a\.content WHERE id = \$1/, (p) => content.filter((c) => c.id === p[0])],
      [/FROM plugin_seo_8099f8879a\.content WHERE company_id = \$1 AND sprint_id = \$2 AND task_id = \$3/, (p) => content.filter((c) => c.sprint_id === p[1] && c.task_id === p[2] && c.target_url)],
      [/FROM plugin_seo_8099f8879a\.content WHERE company_id = \$1 AND sprint_id = \$2 ORDER BY/, (p) => content.filter((c) => c.sprint_id === p[1])],
      [/FROM plugin_seo_8099f8879a\.sprint_tasks WHERE id = \$1/, (p) => tasks.filter((t) => t.id === p[0])],
    ],
  });
  const execute = host.ctx.db.execute.bind(host.ctx.db);
  host.ctx.db.execute = async (sql: string, params: unknown[] = []) => {
    const m = /^UPDATE plugin_seo_8099f8879a\.(content|sprint_tasks) SET (.+?) WHERE /s.exec(sql);
    if (m) {
      const row = (m[1] === "content" ? content : tasks).find((r) => params.includes(r.id));
      if (row) for (const a of m[2]!.matchAll(/([a-z_]+) = \$(\d+)/g)) row[a[1]!] = a[1] === "evidence" ? JSON.parse(String(params[Number(a[2]) - 1])) : params[Number(a[2]) - 1];
    }
    return execute(sql, params);
  };
  const emit = vi.fn(async (_name: string, _companyId: string, _payload: unknown) => undefined);
  host.ctx.events.emit = emit as never;
  const announcements = memoryAnnouncements(() => new Date("2026-10-03T08:00:00Z"));
  const site = vi.fn(async (url: string) => ({ status: 200, url, redirects: [], headers: {}, text: "<html></html>", ms: 1 }));
  const env = { ...host.env, announcements, site: site as never };
  /** The hand-off keys Social was told about (it opens one task per key). */
  const keys = () => [...new Set(emit.mock.calls.filter((c) => c[0] === "content.published").map((c) => (c[2] as { key: string }).key))];
  const goLive = (contentId = "ct-1", targetUrl = URL_A) => updateContentTool(env, "co-1", { contentId, status: "live", targetUrl });
  const complete = (taskId = "t-1", url = URL_A) => completeTask(env, "co-1", PERSON, { taskId, summary: "Published", links: [url] });
  return { env, keys, goLive, complete, announcements, content };
}

describe("one Social hand-off per live URL per sprint", () => {
  it("update-content live, then complete-task: one hand-off, with the row key", async () => {
    const w = world({ content: [contentRow()], tasks: [publishTask()] });
    await w.goLive();
    await w.complete();
    expect(w.keys()).toEqual(["seo:content:ct-1"]);
  });

  it("complete-task, then update-content live: one hand-off, with the row key", async () => {
    const w = world({ content: [contentRow({ target_url: URL_A })], tasks: [publishTask()] });
    await w.complete();
    // Already out under the row key, though the row is still a draft.
    expect(w.keys()).toEqual(["seo:content:ct-1"]);
    await w.goLive();
    expect(w.keys()).toEqual(["seo:content:ct-1"]);
  });

  it("complete-task before the row has its URL: update-content live sends no second one", async () => {
    const w = world({ content: [contentRow()], tasks: [publishTask()] });
    await w.complete();
    expect(await w.goLive()).toMatchObject({ socialHandOff: { status: "dropped", reason: expect.stringContaining("already handed off") } });
    expect(w.keys()).toEqual(["seo:content:task-t-1"]);
  });

  it("a trailing slash, www or a different host case is the same page", async () => {
    const w = world({ content: [contentRow()], tasks: [publishTask()] });
    await w.goLive("ct-1", `${URL_A}/`);
    await w.complete("t-1", "https://WWW.Acme.co.za/blog/mental-math");
    expect(w.keys()).toEqual(["seo:content:ct-1"]);
  });

  it("a publish task with no content row still sends one hand-off", async () => {
    const w = world({ tasks: [publishTask()] });
    await w.complete();
    await processAnnouncements(w.env, "co-1");
    expect(w.keys()).toEqual(["seo:content:task-t-1"]);
  });

  it("two different URLs give two hand-offs", async () => {
    const w = world({ content: [contentRow()], tasks: [publishTask()] });
    await w.goLive();
    await w.complete("t-1", "https://acme.co.za/blog/best-games");
    expect(w.keys()).toEqual(["seo:content:ct-1", "seo:content:task-t-1"]);
  });

  it("the same URL in another sprint still gets its own", async () => {
    const w = world({ content: [contentRow()], tasks: [publishTask({ id: "t-2", sprint_id: "sp-2" })] });
    await w.goLive();
    await w.complete("t-2");
    expect(w.keys()).toEqual(["seo:content:ct-1", "seo:content:task-t-2"]);
  });

  it("a task-keyed hand-off sent before the fix keeps its key, and the row adds none", async () => {
    const w = world({ content: [contentRow()], tasks: [publishTask()] });
    await w.env.announcements.queue({ companyId: "co-1", key: "seo:content:task-t-1", sprintId: "sp-1", contentId: null, taskId: "t-1", waitTaskId: null });
    await w.env.announcements.update("co-1", "seo:content:task-t-1", { status: "sent", url: URL_A, sent_at: "2026-10-03T07:00:00Z", payload: { key: "seo:content:task-t-1", url: URL_A } });
    await w.goLive();
    await processAnnouncements(w.env, "co-1");
    expect(w.keys()).toEqual(["seo:content:task-t-1"]);
  });
});
