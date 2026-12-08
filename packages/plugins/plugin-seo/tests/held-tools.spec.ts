/**
 * PAR-15785 plan T1 test 9: a paused or archived sprint goes fully still for agents. Every SEO tool is classified in
 * src/held-tools.ts (a new tool that is not fails here); an agent's call of a refused tool that names a paused sprint (by sprintId
 * or by a task of it) is refused at runTool; allowed tools and a person's call pass. The person actions that hand work to an agent
 * (plan F6) refuse on a paused sprint with "This sprint is paused. Resume it first."
 */
import { describe, expect, it } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { NAMESPACE } from "../src/namespace.js";
import { HELD_TOOLS, heldSprintRefusal } from "../src/held-tools.js";
import { SEO_TOOL_DECLARATIONS } from "../src/tools.js";
import { dispatch } from "../src/dispatch.js";
import { requestBuild } from "../src/service/build.js";
import { addRedesign } from "../src/service/redesign.js";
import { giveNeedsYouToAgent } from "../src/service/needs-you.js";
import { blockTask } from "../src/service/tasks.js";
import type { Actor } from "../src/service/common.js";
import { seoHost, SPRINT, taskRow, type Row } from "./helpers/seo-host.js";

const user: Actor = { kind: "user", userId: "user-1" };
const PAUSED = { ...SPRINT, status: "paused", paused_reason: "client away until January" };

function host(sprint: Row) {
  const task = taskRow({ id: "t-1", sprint_id: "sp-1", issue_id: "issue-1", status: "in_progress", assignee_kind: "agent" });
  return seoHost({
    routes: [
      [/FROM plugin_seo_8099f8879a\.sprints WHERE id = \$1/, () => [sprint]],
      [/FROM plugin_seo_8099f8879a\.sprint_tasks WHERE id = \$1/, (p) => (p[0] === "t-1" ? [task] : [])],
    ],
  });
}

describe("held-tools map", () => {
  it("classifies every SEO tool, and nothing else", () => {
    const names = SEO_TOOL_DECLARATIONS.map((t) => t.name);
    expect(names.filter((n) => !(n in HELD_TOOLS))).toEqual([]);
    expect(Object.keys(HELD_TOOLS).filter((n) => !names.includes(n))).toEqual([]);
  });

  it("allows only reads and the status changes", () => {
    const allowed = Object.entries(HELD_TOOLS).filter(([, c]) => c === "allowed").map(([n]) => n);
    for (const name of allowed) expect(name, name).toMatch(/^(list-|get-|today$|needs-you$|setup-checklist$|keyword-history$|audit-summary$|(pause|resume|archive)-sprint$|(check|mark)-site-live$)/);
    expect(HELD_TOOLS["gsc-pull"]).toBe("refused");
    expect(HELD_TOOLS["run-pagespeed"]).toBe("refused");
    expect(HELD_TOOLS["start-task"]).toBe("refused");
  });
});

describe("an agent's tool call on a paused sprint", () => {
  it("refuses a refused tool by sprintId or taskId, with the pause reason; an allowed tool and a running sprint pass", async () => {
    const paused = host(PAUSED);
    expect(await heldSprintRefusal(paused.env, "co-1", "gsc-pull", { sprintId: "sp-1" })).toBe("This sprint is paused (client away until January). Nothing runs until it is resumed.");
    expect(await heldSprintRefusal(paused.env, "co-1", "start-task", { taskId: "t-1" })).toMatch(/^This sprint is paused/);
    expect(await heldSprintRefusal(paused.env, "co-1", "list-tasks", { sprintId: "sp-1" })).toBeNull();
    expect(await heldSprintRefusal(paused.env, "co-1", "pause-sprint", { sprintId: "sp-1" })).toBeNull();
    // A tool that names no sprint has nothing to hold.
    expect(await heldSprintRefusal(paused.env, "co-1", "check-robots", { url: "https://acme.co.za" })).toBeNull();
    const archived = host({ ...SPRINT, status: "archived" });
    expect(await heldSprintRefusal(archived.env, "co-1", "gsc-pull", { sprintId: "sp-1" })).toBe("This sprint is archived. Nothing runs until it is resumed.");
    const active = host(SPRINT);
    expect(await heldSprintRefusal(active.env, "co-1", "gsc-pull", { sprintId: "sp-1" })).toBeNull();
  });

  it.each([
    ["update-keyword", { keywordId: "row-1" }],
    ["retire-keyword", { keywordId: "row-1" }],
    ["update-backlink", { backlinkId: "row-1" }],
    ["update-content", { contentId: "row-1" }],
    ["link-social-post", { contentId: "row-1", socialPostId: "post-1" }],
    ["resolve-finding", { findingId: "row-1" }],
    ["approve-optimization", { optimizationId: "row-1" }],
    ["reject-optimization", { optimizationId: "row-1", reason: "r" }],
    ["decide-playbook-change", { changeId: "row-1", decision: "approve" }],
  ])("%s names no sprintId: the guard finds the sprint from the row and holds it", async (tool, params) => {
    const rowRoute = (sprintId: string | null) => [/FROM plugin_seo_8099f8879a\.(keywords|backlinks|content|optimizations|playbook_changes|audits) WHERE id = \$1/, () => [{ id: "row-1", company_id: "co-1", sprint_id: sprintId }]] as const;
    const paused = host(PAUSED);
    paused.routes.unshift(rowRoute("sp-1") as never);
    expect(HELD_TOOLS[tool]).toBe("refused");
    expect(await heldSprintRefusal(paused.env, "co-1", tool, params)).toMatch(/^This sprint is paused/);
    const active = host(SPRINT);
    active.routes.unshift(rowRoute("sp-1") as never);
    expect(await heldSprintRefusal(active.env, "co-1", tool, params)).toBeNull();
    // An unknown id is not held (dispatch refuses it on its own).
    expect(await heldSprintRefusal(host(PAUSED).env, "co-1", tool, params)).toBeNull();
    // A playbook change with no sprint is company-wide: not held.
    if (tool === "decide-playbook-change") {
      const companyWide = host(PAUSED);
      companyWide.routes.unshift(rowRoute(null) as never);
      expect(await heldSprintRefusal(companyWide.env, "co-1", tool, params)).toBeNull();
    }
  });

  it("is refused by the worker's tool runner before anything runs", async () => {
    const harness = createTestHarness({ manifest, config: { timezone: "Africa/Johannesburg" } });
    harness.seed({ companies: [{ id: "co-1", issuePrefix: "PIB", name: "PiB" } as never] });
    const executes: string[] = [];
    const db = {
      namespace: NAMESPACE,
      async query(sql: string) {
        return /FROM plugin_seo_8099f8879a\.sprints WHERE id = \$1/.test(sql) ? [PAUSED] : [];
      },
      async execute(sql: string) {
        executes.push(sql);
        return { rowCount: 0 };
      },
    };
    await plugin.definition.setup({ ...harness.ctx, db } as unknown as PluginContext);
    const refused = await harness.executeTool<{ error?: string }>("gsc-pull", { sprintId: "sp-1" }, { companyId: "co-1" });
    expect(refused.error).toBe("This sprint is paused (client away until January). Nothing runs until it is resumed.");
    expect(executes).toEqual([]);
    const read = await harness.executeTool<{ error?: string }>("get-sprint", { sprintId: "sp-1" }, { companyId: "co-1" });
    expect(read.error ?? "").not.toMatch(/paused/);
  });

  it("does not hold a person's call", async () => {
    const h = host(PAUSED);
    await expect(dispatch(h.env, "co-1", user, "update-sprint", { sprintId: "sp-1", notes: "Back in January" })).resolves.toMatchObject({ updated: ["notes"] });
  });
});

describe("person actions that hand work to an agent (plan F6)", () => {
  const REFUSAL = "This sprint is paused. Resume it first.";
  it.each([
    ["request-build", () => requestBuild(host(PAUSED).env, "co-1", user, { sprintId: "sp-1", taskId: "t-1", summary: "s", changeSet: "c" })],
    ["add-redesign", () => addRedesign(host(PAUSED).env, "co-1", user, { sprintId: "sp-1", pageUrl: "https://acme.co.za/", goal: "g" })],
    ["needs-you-give", () => giveNeedsYouToAgent(host(PAUSED).env, "co-1", user, { sprintId: "sp-1", all: true })],
    ["block-task", () => blockTask(host(PAUSED).env, "co-1", user, { taskId: "t-1", reason: "r", humanAsk: "h" })],
  ])("%s is refused on a paused sprint", async (_name, call) => {
    await expect(call()).rejects.toThrow(REFUSAL);
  });
});
