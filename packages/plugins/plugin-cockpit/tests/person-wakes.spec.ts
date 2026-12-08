/**
 * PAR-17088 stage 1b: a wake a person or an agent run caused names that cause in requestWakeup
 * (`actorUserId`, or `actorRunId` + `actorAgentId`). A job wake names nobody: the host runs it as the agent service.
 * Each site is driven through the fake host; the assertion is on the options requestWakeup receives.
 */
import type { ToolRunContext } from "@paperclipai/plugin-sdk";
import { PIB_PLUGINS } from "@partnersinbiz/pib-plugin-kit";
import { describe, expect, it, vi } from "vitest";
import { initRun } from "../src/acceptance-model.js";
import { ACCEPTANCE_TOOL_NAMES } from "../src/acceptance-tool-declarations.js";
import { runAcceptanceTool } from "../src/acceptance-tools.js";
import { abortStaleRun, getRun, openAcceptanceRequest } from "../src/acceptance.js";
import { onIssueClosed, onProjectUpdated } from "../src/closeout.js";
import { refreshHealthIssue } from "../src/health.js";
import { journeyByKey } from "../src/journeys.js";
import { onDealWon } from "../src/onboarding.js";
import { OPS_TOOL_NAMES } from "../src/ops-tool-declarations.js";
import { runOpsTool } from "../src/ops-tools.js";
import { createEnv, registerCockpit } from "../src/register.js";
import { saveTeam } from "../src/roles.js";
import { fakeCtx, fixedClock, type FakeAgent } from "./helpers/fake-ctx.js";

// The extra health checks are a knob per test: a bad one makes the health issue real (save-team and refresh-health need a problem to wake anyone).
const extra = vi.hoisted(() => ({ health: [] as unknown[] }));
vi.mock("../src/checks.js", async (original) => ({
  ...(await original<typeof import("../src/checks.js")>()),
  extraChecks: async () => ({ health: extra.health, kpis: [], quality: [], waiting: [] }),
}));
vi.mock("../src/credentials-seed.js", async (original) => ({ ...(await original<typeof import("../src/credentials-seed.js")>()), CLIENT_CREDENTIAL_TEMPLATE: [] }));

const A = "company-a";
const NOW = "2026-09-26T10:00:00.000Z";
const agents: FakeAgent[] = [
  { id: "op", companyId: A, name: "Olive", status: "active" },
  { id: "acc", companyId: A, name: "Ada", status: "active" },
  { id: "seo", companyId: A, name: "Sam", status: "active" },
];
const userCtx = { companyId: A, actor: { type: "user", userId: "user-1" } };
const RUN_CTX = { companyId: A, agentId: "seo", runId: "heartbeat-9", projectId: "" } as unknown as ToolRunContext;
const badHealth = (key: string) => ({ key, title: `Problem ${key}`, status: "bad", plugin: "p", pluginTitle: "P" });

function setup() {
  extra.health = [];
  const fake = fakeCtx({ savedConfigs: { [A]: { healthIssue: true } }, prefixes: { [A]: "PIB" }, agents: agents.map((a) => ({ ...a })) });
  const env = createEnv(fake.ctx, fixedClock(NOW).now);
  registerCockpit(fake.ctx, env);
  return { ...fake, env };
}

type Setup = ReturnType<typeof setup>;

/** Answer the raw database reads the wake sites make: the run row, the epic tree, the project facts. */
function answerReads(s: Setup, answers: Record<string, unknown[]>) {
  const db = s.ctx.db as unknown as { query: (sql: string, params?: unknown[]) => Promise<unknown[]> };
  const query = db.query.bind(db);
  db.query = async (sql, params) => {
    for (const [marker, rows] of Object.entries(answers)) if (sql.includes(marker)) return rows;
    return query(sql, params);
  };
}

function runRow(status: "running" | "aborted") {
  const journey = journeyByKey("seo-sprint-draft")!;
  return {
    id: "hr-1",
    company_id: A,
    journey_key: journey.key,
    journey_version: journey.version,
    client_ref: "company:canary-1a2b3c4d",
    trigger: "on-demand",
    trigger_ref: null,
    status,
    state: initRun(journey, "company:canary-1a2b3c4d", "hr-1", "2026-09-26"),
    request_issue_id: null,
    report_issue_id: null,
    child_issue_ids: {},
    agent_id: "seo",
    summary: null,
    report: null,
    started_at: NOW,
    updated_at: NOW,
    finished_at: status === "running" ? null : NOW,
  };
}

const won = (extra: Record<string, unknown> = {}) => ({
  key: "crm:deal:d1:won",
  dealId: "d1",
  title: "Website retainer",
  valueMinor: 1_200_000,
  currency: "ZAR",
  clientKind: "company",
  clientRef: "nw",
  clientName: "Northwind Traders",
  firstWin: true,
  wonAt: "2026-09-26T09:00:00.000Z",
  ...extra,
});

describe("health issue wakes (PAR-17088: save-team, refresh-health, the health jobs)", () => {
  it("a person's refresh wakes the health issue as that person, when it opens and when it changes", async () => {
    const s = setup();
    await saveTeam(s.env, A, { operatorAgentId: "op" }, "user-1");
    await refreshHealthIssue(s.env, A, { entries: [badHealth("a")], keys: ["p:a"] } as never, { actingUserId: "user-1" });
    const opened = s.wakeOptions.at(-1)!;
    expect(opened.options).toMatchObject({ actorUserId: "user-1" });
    await refreshHealthIssue(s.env, A, { entries: [badHealth("b")], keys: ["p:b"] } as never, { actingUserId: "user-1" });
    expect(s.wakeOptions.at(-1)!.issueId).toBe(opened.issueId);
    expect(s.wakeOptions.at(-1)!.options).toMatchObject({ actorUserId: "user-1" });
  });

  it("a job's refresh (no person) wakes the health issue with no actor", async () => {
    const s = setup();
    await saveTeam(s.env, A, { operatorAgentId: "op" }, "user-1");
    await refreshHealthIssue(s.env, A, { entries: [badHealth("a")], keys: ["p:a"] } as never);
    expect(s.wakeOptions.length).toBeGreaterThan(0);
    for (const w of s.wakeOptions) expect(w.options).not.toHaveProperty("actorUserId");
  });

  it("cockpit.save-team and cockpit.refresh-health pass the saving or refreshing person", async () => {
    const s = setup();
    await saveTeam(s.env, A, {}, "user-1");
    extra.health = [badHealth("x")];
    await s.actions.get("cockpit.save-team")!({ operatorAgentId: "op" }, userCtx);
    expect(s.wakeOptions.at(-1)?.options).toMatchObject({ actorUserId: "user-1" });
    extra.health = [badHealth("y")];
    await s.actions.get("cockpit.refresh-health")!({}, userCtx);
    expect(s.wakeOptions.at(-1)?.options).toMatchObject({ actorUserId: "user-1" });
  });
});

describe("acceptance wakes (PAR-17088)", () => {
  it("acceptance.request: the person who asked wakes the Acceptance agent as that person", async () => {
    const s = setup();
    await saveTeam(s.env, A, {}, "user-1");
    await s.actions.get("cockpit.link-agent")!({ role: "acceptance", agentId: "acc" }, userCtx);
    const result = (await s.actions.get("acceptance.request")!({ journeys: ["seo-sprint-draft"] }, userCtx)) as { action: string; issueId: string };
    expect(result.action).toBe("opened");
    expect(s.wakeOptions.filter((w) => w.issueId === result.issueId).at(-1)?.options).toMatchObject({ actorUserId: "user-1" });
  });

  it("a scheduled request (no person) wakes the Acceptance agent with no actor", async () => {
    const s = setup();
    await saveTeam(s.env, A, {}, "user-1");
    await s.actions.get("cockpit.link-agent")!({ role: "acceptance", agentId: "acc" }, userCtx);
    const journeys = [journeyByKey("seo-sprint-draft")!];
    const result = await openAcceptanceRequest(s.env, A, { key: "nightly:2026-09-26", trigger: "nightly", journeys, why: "test" });
    expect(result.action).toBe("opened");
    expect(s.wakeOptions.at(-1)?.options).not.toHaveProperty("actorUserId");
  });

  it("an agent aborting its run wakes the Operator with that agent's run and agent", async () => {
    const s = setup();
    await saveTeam(s.env, A, { operatorAgentId: "op" }, "user-1");
    answerReads(s, { "acceptance_runs": [runRow("running")] });
    const result = await runAcceptanceTool(s.env, ACCEPTANCE_TOOL_NAMES.run, { action: "abort", runId: "hr-1", reason: "stopped" }, RUN_CTX);
    expect((result as { data?: unknown }).data).toMatchObject({ runId: "hr-1" });
    expect(s.wakeOptions.at(-1)?.options).toMatchObject({ actorRunId: "heartbeat-9", actorAgentId: "seo" });
    expect(s.wakeOptions.at(-1)?.options).not.toHaveProperty("actorUserId");
  });

  it("an agent's last step that finishes the run wakes the Operator with that agent's run and agent", async () => {
    const s = setup();
    await saveTeam(s.env, A, { operatorAgentId: "op" }, "user-1");
    const journey = journeyByKey("seo-sprint-draft")!;
    const state = initRun(journey, "company:canary-1a2b3c4d", "hr-1", "2026-09-26");
    // Every step but the last is already done, so the record of the last one ends the run.
    const last = state.steps[state.steps.length - 1]!;
    const steps = state.steps.map((step) => (step.id === last.id ? step : { ...step, status: "passed" as const }));
    answerReads(s, { "acceptance_runs": [{ ...runRow("running"), state: { ...state, steps } }] });
    await runAcceptanceTool(s.env, ACCEPTANCE_TOOL_NAMES.run, { action: "record", runId: "hr-1", stepId: last.id, error: "the tool failed" }, RUN_CTX);
    expect(s.wakeOptions.at(-1)?.options).toMatchObject({ actorRunId: "heartbeat-9", actorAgentId: "seo" });
  });

  it("an agent refiling a report wakes the Operator with that agent's run and agent", async () => {
    const s = setup();
    await saveTeam(s.env, A, { operatorAgentId: "op" }, "user-1");
    answerReads(s, { "acceptance_runs": [runRow("aborted")] });
    await runAcceptanceTool(s.env, ACCEPTANCE_TOOL_NAMES.report, { runId: "hr-1", file: true }, RUN_CTX);
    expect(s.wakeOptions.at(-1)?.options).toMatchObject({ actorRunId: "heartbeat-9", actorAgentId: "seo" });
  });

  it("the nightly sweep ends a run nobody finished with no actor", async () => {
    const s = setup();
    await saveTeam(s.env, A, { operatorAgentId: "op" }, "user-1");
    answerReads(s, { "acceptance_runs": [runRow("running")] });
    const run = (await getRun(s.ctx, A, "hr-1"))!;
    await abortStaleRun(s.env, run, "Nobody finished this run: the nightly sweep aborted it.");
    expect(s.wakeOptions.length).toBeGreaterThan(0);
    for (const w of s.wakeOptions) expect(w.options).not.toHaveProperty("actorUserId");
    for (const w of s.wakeOptions) expect(w.options).not.toHaveProperty("actorRunId");
  });
});

describe("close-out wakes (PAR-17088)", () => {
  const epic = { root_id: "issue-root", identifier: "PIB-1", title: "Epic", total: "6", open: "0", done: "6", root_done: true, last_completed: NOW };
  const project = { id: "proj-1", name: "Launch", status: "completed", total: "3", open: "0", done: "3", cancelled: "0", first_created: NOW, last_created: NOW, last_updated: NOW, last_completed: NOW };

  it("a person's close of an epic's last issue wakes the close-out review as that person", async () => {
    const s = setup();
    await saveTeam(s.env, A, { operatorAgentId: "op" }, "user-1");
    answerReads(s, { "WITH RECURSIVE up AS": [epic], "upper(identifier) = upper(": [{ id: "issue-root" }] });
    await onIssueClosed(s.env, { companyId: A, entityType: "issue", entityId: "issue-x", payload: { status: "done" }, actorType: "user", actorId: "user-1" } as never);
    expect(s.wakeOptions.at(-1)?.options).toMatchObject({ actorUserId: "user-1" });
  });

  it("an agent's close of an epic's last issue wakes the review with no actor", async () => {
    const s = setup();
    await saveTeam(s.env, A, { operatorAgentId: "op" }, "user-1");
    answerReads(s, { "WITH RECURSIVE up AS": [epic], "upper(identifier) = upper(": [{ id: "issue-root" }] });
    await onIssueClosed(s.env, { companyId: A, entityType: "issue", entityId: "issue-x", payload: { status: "done" }, actorType: "agent", actorId: "seo" } as never);
    expect(s.wakeOptions.at(-1)?.options).not.toHaveProperty("actorUserId");
  });

  it("a person setting a project to completed wakes its final review as that person", async () => {
    const s = setup();
    await saveTeam(s.env, A, { operatorAgentId: "op" }, "user-1");
    answerReads(s, { "GROUP BY p.id, p.name, p.status": [project], "DISTINCT ON": [] });
    await onProjectUpdated(s.env, { companyId: A, entityType: "project", entityId: "proj-1", payload: { changedKeys: ["status"] }, actorType: "user", actorId: "user-1" } as never);
    expect(s.wakeOptions.at(-1)?.options).toMatchObject({ actorUserId: "user-1" });
  });

  it("the Operator's close-out tool wakes the review as the agent run that asked", async () => {
    const s = setup();
    await saveTeam(s.env, A, { operatorAgentId: "op" }, "user-1");
    answerReads(s, { "WITH RECURSIVE up AS": [epic], "upper(identifier) = upper(": [{ id: "issue-root" }] });
    const result = await runOpsTool(s.env, OPS_TOOL_NAMES.closeout, { issueId: "PIB-1" }, RUN_CTX);
    expect((result as { data?: unknown }).data).toMatchObject({ action: "opened" });
    expect(s.wakeOptions.at(-1)?.options).toMatchObject({ actorRunId: "heartbeat-9", actorAgentId: "seo" });
    expect(s.wakeOptions.at(-1)?.options).not.toHaveProperty("actorUserId");
  });
});

describe("onboarding wake (PAR-17088)", () => {
  it("a person's won deal wakes the onboarding issue as that person", async () => {
    const s = setup();
    await saveTeam(s.env, A, { operatorAgentId: "op" }, "user-1");
    const result = await onDealWon(s.env, { companyId: A, payload: won(), actorType: "user", actorId: "user-1" } as never);
    expect(result.onboarding).toMatchObject({ action: "opened" });
    expect(s.wakeOptions.at(-1)?.options).toMatchObject({ actorUserId: "user-1" });
  });

  it("a won deal the CRM plugin reports (no person) wakes the onboarding issue with no actor", async () => {
    const s = setup();
    await saveTeam(s.env, A, { operatorAgentId: "op" }, "user-1");
    const result = await onDealWon(s.env, { companyId: A, payload: won({ clientRef: "nw2" }), actorType: "plugin", actorId: PIB_PLUGINS.crm } as never);
    expect(result.onboarding).toMatchObject({ action: "opened" });
    expect(s.wakeOptions.at(-1)?.options).not.toHaveProperty("actorUserId");
  });
});
