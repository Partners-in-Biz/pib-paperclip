import { describe, expect, it } from "vitest";
import { findUnattributedWakes, findUnattributedWakesInScope, findWakeSinks, maskSource } from "../src/lint/wake-actor.js";

/** A route or action handler that wakes an agent: the lint must flag it unless the call names an actor. */
const FLAGGED_ACTION = `
export function register(ctx: PluginContext, guard: AccessGuard) {
  guard.action("approve-draft", async (params, context) => {
    const issue = await ctx.issues.get(params.issueId, params.companyId);
    await ctx.issues.requestWakeup(issue.id, params.companyId, {
      reason: "Draft approved",
      idempotencyKey: \`approve:\${issue.id}\`,
    });
    return { ok: true };
  });
}
`;

const CLEAN_ACTION = `
export function register(ctx: PluginContext, guard: AccessGuard) {
  guard.action("approve-draft", async (params, context) => {
    const issue = await ctx.issues.get(params.issueId, params.companyId);
    await ctx.issues.requestWakeup(issue.id, params.companyId, {
      reason: "Draft approved",
      idempotencyKey: \`approve:\${issue.id}\`,
      actorUserId: context.actor.userId,
    });
    return { ok: true };
  });
}
`;

describe("wake-actor lint", () => {
  it("flags a requestWakeup inside a guard.action handler that names no actor", () => {
    const findings = findUnattributedWakes(FLAGGED_ACTION, "fixture-flagged.ts");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ call: "requestWakeup", handler: "guard.action", line: 5 });
  });

  it("passes a handler whose requestWakeup names actorUserId", () => {
    expect(findUnattributedWakes(CLEAN_ACTION, "fixture-clean.ts")).toEqual([]);
  });

  it("flags inside ctx.actions.register, guard.apiRoute, guard.handleApiRequest and onApiRequest", () => {
    const src = `
ctx.actions.register("a", async () => { await ctx.issues.requestWakeup(id, co, { reason: "x" }); });
guard.apiRoute("r", async (input) => { await wakeIssue(ctx, id, co, "x"); return { status: 200, body: {} }; });
guard.handleApiRequest(input, async () => { await createWorkIssue(ctx, { companyId: co, title: "t" }); return { status: 404, body: {} }; });
const plugin = { onApiRequest: async (input) => { await ctx.issues.requestWakeups(ids, co, {}); return { status: 200 }; } };
`;
    const findings = findUnattributedWakes(src);
    expect(findings.map((f) => `${f.handler}:${f.call}`)).toEqual([
      "ctx.actions.register:requestWakeup",
      "guard.apiRoute:wakeIssue",
      "guard.handleApiRequest:createWorkIssue",
      "onApiRequest:requestWakeups",
    ]);
  });

  it("ignores a job, event or helper function that is not a route or action handler", () => {
    const src = `
ctx.jobs.register("sweep", async () => { await ctx.issues.requestWakeup(id, co, { reason: "timer" }); });
export async function nudge(ctx: PluginContext, id: string) {
  await ctx.issues.requestWakeup(id, "co", { reason: "helper" });
}
`;
    expect(findUnattributedWakes(src)).toEqual([]);
  });

  it("accepts an actor named by wakeIssue, createWorkIssue actingUserId, or actorRunId", () => {
    const src = `
guard.action("a", async (p, context) => {
  await wakeIssue(ctx, id, co, "why", { actorUserId: context.actor.userId });
  await createWorkIssue(ctx, { companyId: co, title: "t", actingUserId: userId });
  await ctx.issues.requestWakeup(id, co, { reason: "r", actorRunId: runId, actorAgentId: agentId });
  return { ok: true };
});
`;
    expect(findUnattributedWakes(src)).toEqual([]);
  });

  it("flags wakeIssueWhenIdle and createWorkIssue that name no actor", () => {
    const src = `
guard.action("a", async (p) => {
  await wakeIssueWhenIdle(ctx, id, co, "why");
  await createWorkIssue(ctx, { companyId: co, title: "t", wake: false });
  return { ok: true };
});
`;
    expect(findUnattributedWakes(src).map((f) => f.call)).toEqual(["wakeIssueWhenIdle", "createWorkIssue"]);
  });

  it("does not read a call inside a string or a comment", () => {
    const src = `
guard.action("a", async () => {
  // await ctx.issues.requestWakeup(id, co, {});
  const text = "ctx.issues.requestWakeup(id, co, {})";
  const more = 'wakeIssue(ctx, id, co, "x")';
  return { text, more };
});
`;
    expect(findUnattributedWakes(src)).toEqual([]);
  });

  it("keeps scanning code inside a template interpolation and past a regex literal", () => {
    const src = `
guard.action("a", async () => {
  const key = \`wake:\${await (async () => { await ctx.issues.requestWakeup(id, co, {}); return 1; })()}\`;
  const pattern = /['"(]/g;
  return { key, pattern };
});
`;
    const findings = findUnattributedWakes(src);
    expect(findings.map((f) => f.call)).toEqual(["requestWakeup"]);
  });

  it("reports the 1-based line of the sink", () => {
    const src = "guard.action(\"a\", async () => {\n\n  await wakeIssue(ctx, id, co, \"why\");\n});\n";
    expect(findUnattributedWakes(src)[0]).toMatchObject({ line: 3, column: 9 });
  });

  it("masks strings, comments and template text but keeps code offsets", () => {
    const src = "a('x') // y\n`z${b}` /* w */ c";
    const masked = maskSource(src);
    expect(masked).toHaveLength(src.length);
    expect(masked).toContain("b");
    expect(masked).not.toContain("x");
    expect(masked).not.toContain("y");
    expect(masked).not.toContain("z");
    expect(masked).not.toContain("w");
    expect(masked.split("\n")).toHaveLength(2);
  });
});

// PAR-17088 round 2: a wake inside a helper is invisible to the handler scan. A helper that has the person or the
// run in scope (a parameter) and wakes without naming it is the same omission, one call away from the click.
const HELPER_WITH_ACTOR = `
export async function tellReportAgent(ctx: PluginContext, companyId: string, issueId: string, actor: Actor) {
  await wakeIssue(ctx, issueId, companyId, "The report was approved");
}
`;

const HELPER_PASSES_ACTOR = `
export async function tellReportAgent(ctx: PluginContext, companyId: string, issueId: string, actor: Actor) {
  await wakeIssue(ctx, issueId, companyId, "The report was approved", wakeActorOf(actor));
}
`;

const JOB_HELPER = `
export async function nudgeIdle(ctx: PluginContext, companyId: string, issueId: string) {
  await wakeIssue(ctx, issueId, companyId, "Still idle");
}
`;

const NESTED_ARROW = `
export function makeHandler(ctx: PluginContext, viewer: Viewer) {
  return async (issueId: string, companyId: string) => {
    await ctx.issues.requestWakeup(issueId, companyId, { reason: "Asked" });
  };
}
`;

describe("wake-actor lint: helpers with an actor in scope (PAR-17088)", () => {
  it("flags a helper wake that names no actor while an actor parameter is in scope", () => {
    const findings = findUnattributedWakesInScope(HELPER_WITH_ACTOR, "report.ts");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ call: "wakeIssue", fn: "tellReportAgent", scopeParam: "actor", line: 3 });
  });

  it("passes the same helper once the wake names the actor", () => {
    expect(findUnattributedWakesInScope(HELPER_PASSES_ACTOR, "report.ts")).toEqual([]);
  });

  it("does not flag a job helper with no person or run in scope", () => {
    expect(findUnattributedWakesInScope(JOB_HELPER, "jobs.ts")).toEqual([]);
  });

  it("sees an actor parameter of an outer function through a nested arrow", () => {
    const findings = findUnattributedWakesInScope(NESTED_ARROW, "x.ts");
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ call: "requestWakeup", scopeParam: "viewer" });
  });

  it("lists every wake sink with its enclosing function and whether it names an actor", () => {
    const sinks = findWakeSinks(JOB_HELPER + HELPER_PASSES_ACTOR, "x.ts");
    expect(sinks.map((s) => [s.fn, s.call, s.attributed])).toEqual([
      ["nudgeIdle", "wakeIssue", false],
      ["tellReportAgent", "wakeIssue", true],
    ]);
  });

  it("names the helper itself, not an object key in the statement before it", () => {
    const source = `
async function run(ctx: PluginContext) {
  log.warn("held", { campaignId: row.campaignId, delivery: row.delivery });
  const openIssue = async (note?: string) => {
    await createWorkIssue(ctx, { title: note });
  };
}
`;
    expect(findWakeSinks(source, "x.ts").map((s) => s.fn)).toEqual(["openIssue"]);
  });
});
