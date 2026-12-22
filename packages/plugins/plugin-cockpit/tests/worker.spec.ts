import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { PluginApiRequestInput } from "@paperclipai/plugin-sdk";
import { COCKPIT_EVENTS, COCKPIT_PLUGIN, COCKPIT_ROUTE, COMPANY_OS_HIRE_SKILL, crmProjectionMigration, hireTaskDraft, PIB_PLUGINS, SETUP_STATUS_ROUTE, type CockpitSnapshot } from "@partnersinbiz/pib-plugin-kit";
import { companyBrief, postDailyBrief, runTool, weekKey } from "../src/brief.js";
import { JOBS, ROUTINES } from "../src/constants.js";
import { createEnv, governorTick, handleApiRoute, onSetupStatusEvent, onSnapshotEvent, registerCockpit } from "../src/register.js";
import { DEFAULT_PAUSE_ORDER } from "../src/governor-model.js";
import { healthAlerts, healthIssueContent, refreshHealthIssue } from "../src/health.js";
import { HIRE_ROLES, OPERATOR_ROLE, OPERATOR_SKILL_KEY, REVIEWER_ROLE, REVIEWER_SKILL_KEY } from "../src/hire.js";
import manifest from "../src/manifest.js";
import { NAMESPACE, PLUGIN_ID } from "../src/namespace.js";
import { ownSetupStatus } from "../src/own.js";
import { parseTeamInput, reemitRoles, saveTeam } from "../src/roles.js";
import { SKILLS } from "../src/skills.js";
import { COCKPIT_TOOLS, TOOL_NAMES } from "../src/tools.js";
import { fakeCtx, fixedClock, type FakeAgent } from "./helpers/fake-ctx.js";
import { splitSqlStatements, validateMigrationStatement } from "./helpers/sql-guard.js";

// The extra checks (checks.ts) have their own specs; here the Cockpit's other behaviour is tested on a quiet baseline.
vi.mock("../src/checks.js", async (original) => ({ ...(await original<typeof import("../src/checks.js")>()), extraChecks: async () => ({ health: [], kpis: [], quality: [], waiting: [] }) }));

const A = "company-a";
const B = "company-b";
const SAVED = { [A]: { healthIssue: true } };

const snapshot = (plugin: string, checkedAt: string, extra: Partial<CockpitSnapshot> = {}): CockpitSnapshot => ({
  plugin,
  title: plugin.split(".")[1]!,
  checkedAt,
  kpis: [],
  health: [],
  waiting: [],
  activity: [],
  quality: [],
  ...extra,
});

const agents: FakeAgent[] = [
  { id: "op", companyId: A, name: "Olive", status: "active", role: "general", budgetMonthlyCents: 3000, spentMonthlyCents: 100 },
  { id: "rev", companyId: A, name: "Rex", status: "paused", role: "general", budgetMonthlyCents: 2000, spentMonthlyCents: 0 },
  { id: "ceo", companyId: A, name: "CEO", status: "active", role: "ceo", budgetMonthlyCents: 0, spentMonthlyCents: 0 },
];

function setup(options: Parameters<typeof fakeCtx>[0] = {}, now = "2026-09-26T10:00:00.000Z") {
  const fake = fakeCtx({ savedConfigs: SAVED, prefixes: { [A]: "PIB" }, agents: agents.map((a) => ({ ...a })), ...options });
  const clock = fixedClock(now);
  const env = createEnv(fake.ctx, clock.now);
  return { ...fake, env, clock };
}

function apiInput(routeKey: string, companyId = A): PluginApiRequestInput {
  return { routeKey, method: "GET", path: `/${routeKey}`, params: {}, query: { companyId }, body: null, actor: { actorType: "user", actorId: "u1", userId: "u1" }, companyId, headers: {} };
}

const userCtx = (companyId = A, userId = "user-1") => ({ companyId, actor: { type: "user", userId } });

describe("manifest and migration", () => {
  it("uses the kit key, the host namespace and declares what the Cockpit uses", () => {
    expect(PLUGIN_ID).toBe(COCKPIT_PLUGIN);
    expect(NAMESPACE).toBe("plugin_cockpit_b8a99e8b16");
    expect(manifest.version).toBe(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
    expect(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version).toBe(manifest.version);
    expect(manifest.database).toMatchObject({ namespaceSlug: "cockpit", coreReadTables: ["issues", "issue_comments", "heartbeat_runs", "issue_relations", "projects", "finance_events", "cost_events"] });
    for (const capability of [
      "ui.page.register", "ui.sidebar.register", "ui.dashboardWidget.register", "api.routes.register", "events.emit", "events.subscribe", "jobs.schedule",
      "issues.read", "issues.create", "issues.update", "issues.wakeup", "issue.comments.create", "agents.read", "agents.pause", "agents.resume", "agents.invoke", "approvals.read", "routines.managed", "skills.managed",
      "authorization.grants.read", "authorization.grants.write", "plugin.state.read", "plugin.state.write", "companies.read", "agent.tools.register",
      "database.namespace.migrate", "database.namespace.read", "database.namespace.write", "secrets.read-ref", "issue.comments.read", "issue.attachments.read",
      // 0.5.0: goals mirrored to the host, and the members for the single-admin check
      "goals.read", "goals.create", "goals.update", "access.members.read",
      // 0.5.1: the harness task's output document, read by the Cockpit itself when it grades a golden scenario
      "issue.documents.read",
    ]) expect(manifest.capabilities).toContain(capability);
    expect(manifest.ui?.slots?.map((slot) => [slot.type, slot.displayName])).toEqual([
      ["page", "Cockpit"], ["sidebar", "Cockpit"], ["sidebar", "Clients"], ["sidebar", "Marketing"], ["sidebar", "Finance"], ["sidebar", "Hosted clients"], ["toolbarButton", "Watch live"], ["taskSidePanelTab", "Live browser"], ["dashboardWidget", "Company today"],
    ]);
    expect(manifest.ui?.slots?.find((s) => s.type === "sidebar")).toMatchObject({ order: 5, id: "cockpit-sidebar" });
    expect(manifest.ui?.slots?.find((s) => s.type === "page")).toMatchObject({ routePath: "cockpit" });
    expect(manifest.apiRoutes).toHaveLength(9);
    // 0.29.0 (PAR-14514 S3): Watch live. One new capability, websocket.local; no http.outbound (the daemon socket is
    // reached with node:http). ui.action.register came later with the Watch live chip slot (PAR-14752, declared in 0.31.3).
    expect(manifest.capabilities).toContain("websocket.local");
    expect(manifest.capabilities).not.toContain("http.outbound");
    expect(manifest.capabilities).toContain("ui.action.register");
    expect(manifest.apiRoutes?.find((r) => r.routeKey === "browser-live")).toEqual({
      routeKey: "browser-live", method: "GET", path: "/browser/live", transport: "websocket", auth: "board", capability: "api.routes.register", companyResolution: { from: "query", key: "companyId" },
    });
    expect(manifest.apiRoutes?.find((r) => r.routeKey === "cockpit")).toBeTruthy();
    expect(manifest.apiRoutes?.find((r) => r.routeKey === "setup-status")).toBeTruthy();
    expect(manifest.apiRoutes?.find((r) => r.routeKey === "repairs-create")).toMatchObject({ method: "POST", path: "/repairs", auth: "board", companyResolution: { from: "body", key: "companyId" } });
    expect(manifest.apiRoutes?.find((r) => r.routeKey === "repairs-list")).toMatchObject({ method: "GET", path: "/repairs", auth: "board", companyResolution: { from: "query", key: "companyId" } });
    expect(manifest.apiRoutes?.find((r) => r.routeKey === "governor-rehearse")).toMatchObject({ method: "POST", path: "/governor-rehearse", auth: "board", companyResolution: { from: "body", key: "companyId" } });
    expect(manifest.apiRoutes?.find((r) => r.routeKey === "owner-push")).toMatchObject({ method: "POST", path: "/owner-push", auth: "board", companyResolution: { from: "body", key: "companyId" } });
    expect(manifest.jobs?.map((j) => [j.jobKey, j.schedule])).toEqual([
      ["decisions-spend-rollup", "15 1 * * *"], [JOBS.reemitRoles, "10 * * * *"], [JOBS.healthAlerts, "20 * * * *"], [JOBS.memoryUpkeep, "30 1 * * *"],
      [JOBS.closeoutSweep, "20 4 * * *"], [JOBS.improvementsRecheck, "40 4 * * *"], [JOBS.agentResearch, "0 4 * * 1"], [JOBS.credentialsCheck, "50 3 * * *"], [JOBS.acceptanceNightly, "40 2 * * *"], [JOBS.businessReview, "30 4 * * 1"], [JOBS.verificationMonth, "0 5 1 * *"], [JOBS.costReportMonth, "0 5 1 * *"], [JOBS.growthReview, "30 4 * * 1"], [JOBS.governor, "*/15 * * * *"], [JOBS.pushDigest, "0 4 * * *"], [JOBS.askDeadlines, "*/15 * * * *"], [JOBS.browserLoginPush, "* * * * *"], [JOBS.hostedUsageRollup, "30 2 * * *"],
    ]);
    expect(manifest.routines?.map((r) => [r.routineKey, r.triggers?.[0]?.cronExpression, r.triggers?.[0]?.timezone])).toEqual([
      [ROUTINES.daily, "0 7 * * *", "Africa/Johannesburg"],
      [ROUTINES.weekly, "0 8 * * 1", "Africa/Johannesburg"],
    ]);
    expect(manifest.tools?.map((t) => t.name)).toEqual([
      "company-brief", "health-issues", "waiting-on-owner", "agent-scorecards", "post-daily-brief", "ask-owner", "company-profile", "update-company-profile",
      "repairs-list", "governor-state", "watchdog-findings", "hosted-usage-list", "decide",
      "memory-recall", "memory-add", "memory-update", "memory-search", "memory-feedback", "memory-review",
      "measure-report", "verification-month", "project-cost-report", "open-closeout-review", "improvement-propose", "improvement-list", "improvement-resolve", "goal-set", "goal-list", "credential-list", "credential-record", "evidence-record", "evidence-save", "record-metric", "growth-ledger", "ledger-upsert",
      "acceptance-run", "acceptance-report", "skill-eval", "propose-skill-change", "review-finding-record", "review-outcome-set",
      "access-check", "access-request", "access-grant",
      "paper-assignment", "paper-publish", "paper-settings",
      "report-harness-friction", "harness-audit",
    ]);
    // Every tool parameter says what it is; fixed values are enums.
    for (const tool of manifest.tools ?? []) {
      for (const [name, prop] of Object.entries((tool.parametersSchema as { properties?: Record<string, { description?: string }> }).properties ?? {})) {
        if (tool.name.startsWith("memory-")) continue;
        expect(prop.description, `${tool.name}.${name}`).toBeTruthy();
      }
    }
    expect((manifest.tools!.find((t) => t.name === "ask-owner")!.parametersSchema as { properties: Record<string, { enum?: string[] }> }).properties.kind!.enum).toEqual(["decision", "grant", "money", "legal", "info"]);
    expect((manifest.instanceConfigSchema as { properties: Record<string, unknown> }).properties.jev).toBeTruthy();
    type GovernorSchema = { properties?: Record<string, { default?: unknown }> };
    const governor = (manifest.instanceConfigSchema as { properties: Record<string, unknown> }).properties.governor as GovernorSchema | undefined;
    expect(governor).toBeTruthy();
    expect(governor?.properties?.enabled?.default).toBe(true);
    expect(governor?.properties?.triggerFailures?.default).toBe(3);
    expect(governor?.properties?.triggerAgents?.default).toBe(2);
    expect(governor?.properties?.pauseOrder?.default).toEqual([...DEFAULT_PAUSE_ORDER]);
    expect(manifest.skills?.map((s) => s.slug)).toEqual(["pib-operator", "pib-reviewer", "pib-company-os", "pib-acceptance", "pib-researcher", "pib-decisions"]);
  });

  it("passes the host migration guard", () => {
    const sql = readFileSync(new URL("../migrations/001_cockpit.sql", import.meta.url), "utf8");
    const statements = splitSqlStatements(sql);
    expect(statements).toHaveLength(4);
    for (const statement of statements) validateMigrationStatement(statement, NAMESPACE);
    const memory = splitSqlStatements(readFileSync(new URL("../migrations/002_cockpit.sql", import.meta.url), "utf8"));
    expect(memory).toHaveLength(9);
    for (const statement of memory) validateMigrationStatement(statement, NAMESPACE);
    const third = readFileSync(new URL("../migrations/003_cockpit.sql", import.meta.url), "utf8");
    const thirdStatements = splitSqlStatements(third);
    expect(thirdStatements).toHaveLength(12);
    for (const statement of thirdStatements) validateMigrationStatement(statement, NAMESPACE);
    // Migration comments carry no quotes or apostrophes (host rule).
    for (const line of third.split("\n").filter((l) => l.trim().startsWith("--"))) expect(line, line).not.toMatch(/['"]/);
  });

  it("carries the kit CRM projection tables exactly", () => {
    const third = readFileSync(new URL("../migrations/003_cockpit.sql", import.meta.url), "utf8");
    const normal = (sql: string) => splitSqlStatements(sql).map((statement) => statement.replace(/--.*$/gm, "").replace(/\s+/g, " ").trim());
    const kit = normal(crmProjectionMigration(NAMESPACE));
    expect(kit).toHaveLength(4);
    expect(normal(third).slice(0, 4)).toEqual(kit);
  });

  it("governor tick iterates companies and reads config, skipping disabled ones, never calling agents when idle", async () => {
    const { env: envMixed } = setup({ savedConfigs: { [A]: { governor: { enabled: false } }, [B]: { governor: { enabled: true } } } });
    // Set up roles for both companies so listRoles returns them
    await saveTeam(envMixed, A, {}, "user-1");
    await saveTeam(envMixed, B, {}, "user-2");
    // Disabled company never touches ctx.agents (Proxy guard); enabled company B is idle (no failures), so never touches agents either.
    const guarded = { ...envMixed, ctx: new Proxy(envMixed.ctx, { get: (target, key) => { if (key === "agents") throw new Error("governor touched ctx.agents when it shouldn't"); return Reflect.get(target, key); } }) };
    const result = await governorTick(guarded);
    expect(result.tried).toBe(2);
    expect(result.disabled).toBe(1);
    expect(result.idle).toBe(1);
  });

  it("skills carry unique pib- frontmatter and describe the boundaries", () => {
    for (const skill of SKILLS) expect(skill.markdown).toMatch(new RegExp(`^---\\nname: ${skill.slug}\\nslug: ${skill.slug}\\n`));
    const operator = SKILLS[0]!.markdown!;
    for (const text of ["Daily operations review", "Weekly retro", "Never approve money or legal", "Hand-off", "company-brief", "post-daily-brief", "Escalate", "memory-review", "## Company memory"]) expect(operator).toContain(text);
    const reviewer = SKILLS[1]!.markdown!;
    for (const text of ["### Social post", "### Campaign email", "### Invoice or quote email", "### Sequence email", "### SEO pull request", "**PASS**", "**CHANGES NEEDED**", "Never approve"]) expect(reviewer).toContain(text);
  });
});

describe("hire roles", () => {
  it("Operator and Reviewer have the agreed titles, budgets and skills", () => {
    expect(OPERATOR_ROLE).toMatchObject({ pluginKey: COCKPIT_PLUGIN, roleKey: "operator", displayName: "Operator", title: "Chief of staff", budgetMonthlyCents: 3000 });
    expect(REVIEWER_ROLE).toMatchObject({ pluginKey: COCKPIT_PLUGIN, roleKey: "reviewer", displayName: "Reviewer", title: "Quality reviewer", budgetMonthlyCents: 2000 });
    expect(OPERATOR_ROLE.skills).toEqual([expect.objectContaining({ key: OPERATOR_SKILL_KEY, slug: "pib-operator" }), expect.objectContaining({ key: "paperclipai/paperclip/paperclip", slug: "paperclip" }), COMPANY_OS_HIRE_SKILL]);
    expect(REVIEWER_ROLE.skills).toEqual([expect.objectContaining({ key: REVIEWER_SKILL_KEY, slug: "pib-reviewer" }), expect.objectContaining({ key: "paperclipai/paperclip/paperclip", slug: "paperclip" }), COMPANY_OS_HIRE_SKILL]);
    expect(OPERATOR_ROLE.capabilities).toContain("the owner");
    expect(JSON.stringify([OPERATOR_ROLE, REVIEWER_ROLE])).not.toMatch(/Peet/);
    expect(OPERATOR_SKILL_KEY).toBe("plugin/partnersinbiz-cockpit/operator");
    const draft = hireTaskDraft(OPERATOR_ROLE);
    expect(draft.title).toBe("Hire: Operator (Cockpit agent)");
    expect(draft.description).toContain("$30.00 per month");
    expect(draft.description).toContain("alerts at 80%");
    expect(OPERATOR_ROLE.capabilities).toContain("daily brief");
    expect(hireTaskDraft(REVIEWER_ROLE).description).toContain("$20.00 per month");
  });

  it("opens a hire task through the action, woken for the chosen agent", async () => {
    const { ctx, env, actions, issues, wakeups } = setup();
    registerCockpit(ctx, env);
    const options = (await actions.get("cockpit.hire-options")!({ role: "operator" }, userCtx())) as { defaultAssigneeAgentId: string; draft: { title: string } };
    expect(options.defaultAssigneeAgentId).toBe("ceo");
    const { hire } = (await actions.get("cockpit.start-hire")!({ role: "operator", assigneeAgentId: "ceo", title: options.draft.title }, userCtx())) as { hire: { issueId: string } };
    expect(issues.get(hire.issueId)).toMatchObject({ assigneeAgentId: "ceo", status: "todo", title: "Hire: Operator (Cockpit agent)" });
    expect(wakeups).toContain(hire.issueId);
    await expect(actions.get("cockpit.start-hire")!({ role: "boss" }, userCtx())).rejects.toThrow(/operator or reviewer/);
    await expect(actions.get("cockpit.start-hire")!({ role: "operator" }, { companyId: A, actor: { type: "agent", agentId: "op" } })).rejects.toThrow(/board user/);
  });
});

describe("snapshot projection", () => {
  it("keeps the newest snapshot per company and plugin; older ones never replace it", async () => {
    const { ctx, env, store, fire } = setup();
    registerCockpit(ctx, env);
    const crm = PIB_PLUGINS.crm;
    await fire(`plugin.${crm}.cockpit.snapshot`, { companyId: A, payload: snapshot(crm, "2026-09-26T09:00:00.000Z", { kpis: [{ key: "k", label: "v1", value: "1", group: "pipeline" }] }) });
    await fire(`plugin.${crm}.cockpit.snapshot`, { companyId: A, payload: snapshot(crm, "2026-09-26T10:00:00.000Z", { kpis: [{ key: "k", label: "v2", value: "2", group: "pipeline" }] }) });
    await fire(`plugin.${crm}.cockpit.snapshot`, { companyId: A, payload: snapshot(crm, "2026-09-26T08:00:00.000Z", { kpis: [{ key: "k", label: "old", value: "0", group: "pipeline" }] }) });
    // A payload cannot claim another plugin; the subscription decides.
    await fire(`plugin.${PIB_PLUGINS.seo}.cockpit.snapshot`, { companyId: B, payload: { data: { ...snapshot("evil.plugin", "2026-09-26T09:00:00.000Z"), health: [] } } });
    const rows = store.snapshots!.filter((row) => row.kind === "cockpit");
    expect(rows).toHaveLength(2);
    const a = rows.find((row) => row.company_id === A)!;
    expect(a.payload.kpis[0].label).toBe("v2");
    expect(a.checked_at).toBe("2026-09-26T10:00:00.000Z");
    expect(rows.find((row) => row.company_id === B)!.payload.plugin).toBe(PIB_PLUGINS.seo);
    expect(await onSnapshotEvent(env, crm, { companyId: A, payload: { nope: true } })).toBe(false);
    expect(await onSnapshotEvent(env, crm, { companyId: "", payload: snapshot(crm, "2026-09-26T09:00:00.000Z") })).toBe(false);
  });

  it("also keeps setup statuses, and does not subscribe to itself", async () => {
    const { ctx, env, store, handlers } = setup();
    registerCockpit(ctx, env);
    expect(handlers.has(`plugin.${COCKPIT_PLUGIN}.cockpit.snapshot`)).toBe(false);
    expect(handlers.has(`plugin.${PIB_PLUGINS.payroll}.cockpit.snapshot`)).toBe(true);
    expect(await onSetupStatusEvent(env, PIB_PLUGINS.crm, { companyId: A, payload: { plugin: "x", items: [{ key: "gmail", title: "Gmail", status: "missing", required: true }], checkedAt: "2026-09-26T09:00:00.000Z" } })).toBe(true);
    expect(store.snapshots!.find((row) => row.kind === "setup")).toMatchObject({ plugin_key: PIB_PLUGINS.crm, payload: { plugin: PIB_PLUGINS.crm } });
  });
});

describe("team roles", () => {
  it("validates input", () => {
    expect(parseTeamInput({ operatorAgentId: "op", reviewerAgentId: "", reviewOutward: true })).toEqual({ operatorAgentId: "op", reviewerAgentId: null, reviewOutward: true });
    expect(() => parseTeamInput({ operatorAgentId: "x", reviewerAgentId: "x" })).toThrow(/different/);
    expect(() => parseTeamInput({ reviewOutward: "yes" })).toThrow(/true or false/);
  });

  it("saves the team, wires the agents, defaults the owner and emits roles.updated", async () => {
    const { env, emitted, grants, routines, skillCalls, store } = setup();
    const result = await saveTeam(env, A, { operatorAgentId: "op", reviewerAgentId: "rev", reviewOutward: true }, "user-1");
    expect(result.firstSave).toBe(true);
    expect(result.roles).toEqual({ companyId: A, operatorAgentId: "op", reviewerAgentId: "rev", ownerUserId: "user-1", reviewOutward: true, updatedAt: "2026-09-26T10:00:00.000Z" });
    expect(store.roles).toHaveLength(1);
    const events = emitted.filter((e) => e.name === COCKPIT_EVENTS.rolesUpdated);
    // The broadcast adds each role agent's status and the team, so plugins skip a paused Reviewer (kit routeWork).
    expect(events.at(-1)).toEqual({
      name: "roles.updated",
      companyId: A,
      payload: { ...result.roles, operatorStatus: "active", reviewerStatus: "paused", team: { operator: { agentId: "op", status: "active" }, reviewer: { agentId: "rev", status: "paused" } } },
    });
    // Wiring: tool grant for both, routines for the Operator, skills synced.
    expect(grants.get("op")).toEqual([{ permissionKey: "tools:use", scope: { providerType: "paperclip_plugin" } }]);
    expect(grants.get("rev")).toEqual([{ permissionKey: "tools:use", scope: { providerType: "paperclip_plugin" } }]);
    expect([...routines.values()].map((r) => [r.key, r.assigneeAgentId])).toEqual([[ROUTINES.daily, "op"], [ROUTINES.weekly, "op"]]);
    expect(skillCalls).toEqual(expect.arrayContaining(["reset:operator", "reset:reviewer"]));
    expect(result.steps.join("\n")).toContain('Assigned the "Daily operations review" routine to Olive.');
    expect(result.steps.join("\n")).toContain("Open Agents → Rex, check its adapter");
  });

  it("moves the routines to a new Operator and keeps their status", async () => {
    const { env, routines, agents: list } = setup();
    list.push({ id: "op2", companyId: A, name: "Otto", status: "active" });
    await saveTeam(env, A, { operatorAgentId: "op" }, "user-1");
    routines.get(`${A}:${ROUTINES.weekly}`)!.status = "paused";
    const result = await saveTeam(env, A, { operatorAgentId: "op2" }, "user-1");
    expect(routines.get(`${A}:${ROUTINES.daily}`)).toMatchObject({ assigneeAgentId: "op2", status: "active" });
    expect(routines.get(`${A}:${ROUTINES.weekly}`)).toMatchObject({ assigneeAgentId: "op2", status: "paused" });
    expect(result.steps.join("\n")).toContain("moved over from the previous Operator");
    expect(result.firstSave).toBe(false);
  });

  it("refuses unknown agents", async () => {
    const { env } = setup();
    await expect(saveTeam(env, A, { operatorAgentId: "ghost" }, "user-1")).rejects.toThrow(/not found/);
  });

  it("re-sends saved roles hourly, only for companies with saved Cockpit settings", async () => {
    const { env, emitted } = setup();
    await saveTeam(env, A, { reviewOutward: false }, "user-1");
    await saveTeam(env, B, {}, "user-2");
    emitted.length = 0;
    const result = await reemitRoles(env);
    expect(result).toEqual({ emitted: 1, skipped: 1, failed: 0 });
    expect(emitted).toEqual([{ name: "roles.updated", companyId: A, payload: expect.objectContaining({ companyId: A, ownerUserId: "user-1" }) }]);
  });

  it("the save action is for board users and refreshes the health issue", async () => {
    const { ctx, env, actions } = setup();
    registerCockpit(ctx, env);
    await expect(actions.get("cockpit.save-team")!({}, { companyId: A, actor: { type: "agent", agentId: "op" } })).rejects.toThrow(/board user/);
    const result = (await actions.get("cockpit.save-team")!({ operatorAgentId: "op" }, userCtx())) as { roles: { operatorAgentId: string }; health: string };
    expect(result.roles.operatorAgentId).toBe("op");
    expect(result.health).toBe("none");
  });

  it("links a hire's agent automatically when it appears", async () => {
    const { ctx, env, actions, agents: list, emitted, fire } = setup();
    registerCockpit(ctx, env);
    await saveTeam(env, A, {}, "user-1");
    await actions.get("cockpit.start-hire")!({ role: "reviewer", assigneeAgentId: "ceo" }, userCtx());
    list.push({ id: "new-rev", companyId: A, name: "Reviewer", status: "paused", createdAt: new Date().toISOString() });
    await fire("agent.created", { companyId: A });
    const last = emitted.filter((e) => e.name === "roles.updated").at(-1)!;
    expect(last.payload).toMatchObject({ reviewerAgentId: "new-rev" });
  });
});

describe("System health issue", () => {
  async function withRoles(env: ReturnType<typeof setup>["env"], input: Parameters<typeof saveTeam>[2] = {}) {
    await saveTeam(env, A, input, "user-1");
  }

  it("lists problems with fixes and links (pure)", () => {
    const content = healthIssueContent([
      { key: "outbox", title: "Deliveries", status: "bad", detail: "2 failed", fix: "Retry them", href: "/billing", plugin: "partnersinbiz.billing", pluginTitle: "Billing" },
    ], "PIB");
    expect(content?.title).toBe("System health: 1 problem");
    expect(content?.description).toContain("## Billing");
    expect(content?.description).toContain("[Open](/PIB/billing)");
    expect(content?.description).toContain("Fix: Retry them");
    expect(healthIssueContent([], null)).toBeNull();
  });

  it("opens one issue for the owner, updates it as problems change, and closes it when all is ok", async () => {
    const { env, store, issues, comments } = setup();
    await withRoles(env);
    store.snapshots = [{ company_id: A, plugin_key: PIB_PLUGINS.billing, kind: "cockpit", payload: snapshot(PIB_PLUGINS.billing, "2026-09-26T09:30:00.000Z", { health: [{ key: "outbox", title: "Deliveries", status: "bad", fix: "Retry" }, { key: "w", title: "Warn only", status: "warn" }] }), checked_at: "2026-09-26T09:30:00.000Z", received_at: "2026-09-26T09:30:00.000Z" }];
    const created = await refreshHealthIssue(env, A);
    expect(created).toMatchObject({ action: "created", problems: 1 });
    const id = (created as { issueId: string }).issueId;
    expect(issues.get(id)).toMatchObject({ assigneeUserId: "user-1", status: "todo", title: "System health: 1 problem", priority: "high" });
    expect(issues.get(id)!.description).not.toContain("Warn only");
    expect(await refreshHealthIssue(env, A)).toMatchObject({ action: "unchanged" });

    // A second problem: same issue, updated.
    store.snapshots[0]!.payload.health.push({ key: "job:publish", title: "Publishing", status: "bad" });
    expect(await refreshHealthIssue(env, A)).toMatchObject({ action: "updated", issueId: id, problems: 2 });
    expect(issues.get(id)!.title).toBe("System health: 2 problems");
    expect(issues.size).toBe(1);

    // All ok: closed with a comment.
    store.snapshots[0]!.payload.health = [];
    expect(await refreshHealthIssue(env, A)).toMatchObject({ action: "closed", issueId: id });
    expect(issues.get(id)!.status).toBe("done");
    expect(comments.at(-1)!.body).toContain("Everything is ok again");
    expect(store.health_issues).toHaveLength(0);
  });

  it("assigns to the Operator when linked (and wakes it on new problems), and flags budgets and errors", async () => {
    const { env, issues, wakeups, agents: list } = setup();
    await withRoles(env, { operatorAgentId: "op" });
    list.find((a) => a.id === "rev")!.spentMonthlyCents = 1700; // 85% of $20
    const created = await refreshHealthIssue(env, A);
    const id = (created as { issueId: string }).issueId;
    expect(issues.get(id)).toMatchObject({ assigneeAgentId: "op" });
    expect(issues.get(id)!.description).toContain("Rex is near its budget");
    expect(wakeups).toContain(id);
    wakeups.length = 0;
    list.find((a) => a.id === "ceo")!.status = "error";
    expect(await refreshHealthIssue(env, A)).toMatchObject({ action: "updated", problems: 2 });
    expect(issues.get(id)!.description).toContain("CEO stopped with an error");
    expect(wakeups).toContain(id);
  });

  it("warns about plugins that stopped reporting", async () => {
    const { env, store, issues, clock } = setup();
    await withRoles(env);
    await env.ctx.state.set({ scopeKind: "instance", namespace: "cockpit", stateKey: "installed-plugins" }, { [PIB_PLUGINS.crm]: { id: "c", status: "ready" }, [PIB_PLUGINS.seo]: { id: "s", status: "ready" }, [PIB_PLUGINS.payroll]: { id: "p", status: "ready" } });
    const seoSetup = { plugin: PIB_PLUGINS.seo, items: [{ key: "settings", status: "done" }] };
    store.snapshots = [
      { company_id: A, plugin_key: PIB_PLUGINS.crm, kind: "cockpit", payload: snapshot(PIB_PLUGINS.crm, "2026-09-26T09:30:00.000Z"), checked_at: "2026-09-26T09:30:00.000Z", received_at: "2026-09-26T09:30:00.000Z" },
      // SEO saved its settings (it reported its setup) but never reported to the Cockpit; Payroll's settings are not saved.
      { company_id: A, plugin_key: PIB_PLUGINS.seo, kind: "setup", payload: seoSetup, checked_at: "2026-09-26T09:30:00.000Z", received_at: "2026-09-26T09:30:00.000Z" },
    ];
    // The Cockpit started listening at 10:00; SEO never reported. Not stale yet.
    expect(await refreshHealthIssue(env, A)).toMatchObject({ action: "none" });
    clock.set("2026-09-26T14:00:00.000Z");
    const result = await refreshHealthIssue(env, A);
    expect(result).toMatchObject({ action: "created", problems: 2 });
    const text = issues.get((result as { issueId: string }).issueId)!.description;
    expect(text).toContain("CRM plugin not reporting");
    expect(text).toContain("SEO plugin not reporting");
    expect(text).not.toContain("Payroll plugin not reporting");
  });

  it("the hourly job skips companies without saved settings or roles", async () => {
    const { env, store } = setup();
    await saveTeam(env, A, {}, "user-1");
    await saveTeam(env, B, {}, "user-2");
    store.snapshots = [{ company_id: A, plugin_key: PIB_PLUGINS.billing, kind: "cockpit", payload: snapshot(PIB_PLUGINS.billing, "2026-09-26T09:30:00.000Z", { health: [{ key: "x", title: "X", status: "bad" }] }), checked_at: "2026-09-26T09:30:00.000Z", received_at: "2026-09-26T09:30:00.000Z" }];
    expect(await healthAlerts(env)).toMatchObject({ created: 1, skipped: 1 });
  });

  it("honours healthIssue: false", async () => {
    const { env } = setup({ savedConfigs: { [A]: { healthIssue: false } } });
    await saveTeam(env, A, {}, "user-1");
    expect(await refreshHealthIssue(env, A)).toEqual({ action: "skipped", reason: "health issue switched off" });
  });
});

describe("Operator tools", () => {
  function seeded() {
    const s = setup({
      approvals: [{ id: "ap1", companyId: A, type: "budget_override_required", status: "pending", payload: { agentName: "SEO" }, createdAt: "2026-09-25T10:00:00.000Z" }],
      coreIssues: [
        { id: "i1", company_id: A, assignee_user_id: "user-1", status: "in_review", title: "Approve post", identifier: "PIB-7", updated_at: "2026-09-26T08:00:00.000Z" },
        // The open issue behind Billing's waiting row: a row whose issue is done, cancelled or gone is dropped (pruneStaleWaiting).
        { id: "i-inv", company_id: A, assignee_agent_id: "op", status: "in_progress", title: "Invoice run", identifier: "PIB-8", updated_at: "2026-09-26T08:00:00.000Z" },
      ],
      runs: [{ company_id: A, agent_id: "op", status: "succeeded", started_at: "2026-09-26T07:00:00.000Z" }, { company_id: A, agent_id: "op", status: "failed", started_at: "2026-09-25T07:00:00.000Z", error: "boom" }],
    });
    s.store.snapshots = [{
      company_id: A,
      plugin_key: PIB_PLUGINS.billing,
      kind: "cockpit",
      payload: snapshot(PIB_PLUGINS.billing, "2026-09-26T09:30:00.000Z", {
        kpis: [{ key: "overdue", label: "Overdue", value: "R 4,000", raw: 400000, tone: "bad", group: "money", href: "/billing?tab=invoices" }],
        health: [{ key: "outbox", title: "Deliveries", status: "bad", fix: "Retry", href: "/billing" }],
        waiting: [{ key: "approval:inv", title: "Send INV-12", why: "Money goes out", kind: "money", issueId: "i-inv" }],
        activity: [{ at: "2026-09-26T08:00:00.000Z", text: "Sent 2 reminders", agentId: "op" }],
        quality: [{ key: "rejected", label: "Rejected", value: "0%", agentId: "op" }],
      }),
      checked_at: "2026-09-26T09:30:00.000Z",
      received_at: "2026-09-26T09:30:00.000Z",
    }];
    return s;
  }

  it("company-brief returns compact JSON with waiting, health, KPIs, activity and agents incl. spend/budget", async () => {
    const { env } = seeded();
    await saveTeam(env, A, { operatorAgentId: "op" }, "user-1");
    const brief = await companyBrief(env, A);
    expect(brief.company).toEqual({ id: A, name: `Company ${A}`, prefix: "PIB" });
    expect(brief.waiting.map((w) => [w.title, w.kind, w.href])).toEqual([
      ["Budget override needed: SEO", "money", "/PIB/approvals/ap1"],
      ["Send INV-12", "money", null],
      ["PIB-7 Approve post", "review", "/PIB/issues/PIB-7"],
    ]);
    expect(brief.health.status).toBe("bad");
    expect(brief.health.problems[0]).toMatchObject({ plugin: "billing", status: "bad", title: "Deliveries", fix: "Retry", href: "/PIB/billing" });
    expect(brief.kpis).toEqual({ money: [{ label: "Overdue", value: "R 4,000", tone: "bad", delta: null, href: "/PIB/billing?tab=invoices", from: "billing" }] });
    expect(brief.activity[0]).toMatchObject({ agent: "Olive", runs: { total: 1, failed: 0 }, done: [{ text: "Sent 2 reminders" }] });
    const olive = brief.agents.find((a) => a.id === "op")!;
    expect(olive).toMatchObject({ spentCents: 100, budgetCents: 3000, budgetUsedPct: 3, runs7d: { total: 2, failed: 1 }, quality: [{ label: "Rejected", value: "0%", tone: "neutral" }] });
    expect(brief.today).toMatch(/^3 things wait on you · 1 problem to fix/);
    expect(brief.links).toEqual({ cockpit: "/PIB/cockpit", flows: "/PIB/cockpit?tab=flows", setup: "/PIB/setup" });
  });

  it("every tool returns an object and fails softly", async () => {
    const { ctx, env, tools } = seeded();
    registerCockpit(ctx, env);
    await saveTeam(env, A, { operatorAgentId: "op" }, "user-1");
    const run = { agentId: "op", runId: "r1", companyId: A, projectId: "p1" };
    const writes = new Set<string>(["paper-publish", TOOL_NAMES.postBrief, TOOL_NAMES.askOwner, TOOL_NAMES.updateProfile, TOOL_NAMES.decide, "open-closeout-review", "improvement-propose", "improvement-resolve", "goal-set", "credential-record", "evidence-record", "evidence-save", "acceptance-run", "skill-eval", "propose-skill-change", "record-metric", "ledger-upsert", "review-finding-record", "review-outcome-set", "access-request", "access-grant", "verification-month", "project-cost-report", "report-harness-friction"]);
    for (const tool of COCKPIT_TOOLS.filter((t) => !writes.has(t.name) && !t.name.startsWith("memory-"))) {
      const result = (await tools.get(tool.name)!({}, run)) as { content: string; data: Record<string, unknown>; error?: string };
      expect(result.error).toBeUndefined();
      expect(typeof result.data).toBe("object");
      expect(Array.isArray(result.data)).toBe(false);
    }
    // Memory and write tools refuse empty input softly: an object, never a throw.
    for (const tool of COCKPIT_TOOLS.filter((t) => t.name.startsWith("memory-") || writes.has(t.name))) {
      const result = (await tools.get(tool.name)!({}, run)) as { content: string; data: Record<string, unknown>; error?: string };
      expect(typeof result.data).toBe("object");
      expect(Array.isArray(result.data)).toBe(false);
      expect(typeof result.content).toBe("string");
    }
    const waiting = (await tools.get(TOOL_NAMES.waiting)!({}, run)) as { data: { count: number } };
    expect(waiting.data.count).toBe(3);
    const health = (await tools.get(TOOL_NAMES.health)!({ includeWarnings: false }, run)) as { data: { problems: unknown[] } };
    expect(health.data.problems).toHaveLength(1);
    const cards = (await tools.get(TOOL_NAMES.scorecards)!({}, run)) as { data: { items: Array<{ name: string }> } };
    expect(cards.data.items.map((i) => i.name)).toEqual(["CEO", "Olive", "Rex"]);
    const failed = (await runTool(env, TOOL_NAMES.postBrief, { body: "" }, run)) as { error?: string; data: Record<string, unknown> };
    expect(failed.error).toMatch(/empty/);
    expect(failed.data).toEqual({ ok: false, error: "The brief is empty." });
  });

  it("post-daily-brief posts on one pinned issue per week, assigned to the owner, and closes last week's", async () => {
    const { env, issues, comments, clock } = setup();
    await saveTeam(env, A, { operatorAgentId: "op" }, "user-1");
    const first = await postDailyBrief(env, A, "**Daily brief** one", "op");
    const second = await postDailyBrief(env, A, "**Daily brief** two", "op");
    expect(first.created).toBe(true);
    expect(second).toMatchObject({ created: false, issueId: first.issueId });
    expect(issues.get(first.issueId)).toMatchObject({ assigneeUserId: "user-1", title: "Daily brief: week of 2026-09-21", status: "todo" });
    expect(comments.filter((c) => c.issueId === first.issueId).map((c) => c.authorAgentId)).toEqual(["op", "op"]);
    clock.set("2026-10-03T06:00:00.000Z");
    const next = await postDailyBrief(env, A, "next week", "op");
    expect(next.created).toBe(true);
    expect(issues.get(first.issueId)!.status).toBe("done");
    expect(weekKey(new Date("2026-09-26T10:00:00.000Z"))).toBe("2026-W39");
    // Sunday 23:30 UTC is Monday in SAST.
    expect(weekKey(new Date("2026-09-27T23:30:00.000Z"))).toBe("2026-W40");
  });
});

/** The 0.5.0 Setup items: goals, the four owner confirmations and the credential checks, all optional so they never hold up the Finish setup count. */
const NEW_ITEMS = [["goals", "optional"], ["attest_signup_closed", "missing"], ["attest_backup_key_custody", "missing"], ["attest_second_admin", "missing"], ["attest_mac_backup", "missing"], ["credential_checks", "optional"]];

describe("own routes", () => {
  it("serves its own snapshot and setup checklist", async () => {
    const { env } = setup();
    const snap = await handleApiRoute(env, apiInput("cockpit"));
    expect(snap.status).toBe(200);
    expect((snap.body as CockpitSnapshot).plugin).toBe(COCKPIT_PLUGIN);
    expect((snap.body as CockpitSnapshot).health.find((h) => h.key === "operator")).toMatchObject({ status: "warn", href: "/setup?section=team#team-operator" });
    expect((snap.body as CockpitSnapshot).health.find((h) => h.key === "reviewer")).toBeUndefined();
    const before = await ownSetupStatus(env, A);
    expect(before.items.map((i) => [i.key, i.status])).toEqual([["settings", "done"], ["owner", "missing"], ["operator_agent", "missing"], ["reviewer_agent", "optional"], ["acceptance_agent", "optional"], ["researcher_agent", "optional"], ["routines", "blocked"], ["company_profile", "missing"], ...NEW_ITEMS, ["memory_jev", "optional"]]);
    // The team is staffed in Setup → Team: every team item links there.
    expect(before.items.filter((i) => ["owner", "operator_agent", "reviewer_agent", "routines"].includes(i.key)).map((i) => [i.key, i.href, i.hrefLabel])).toEqual([
      ["owner", "/setup?section=team", "Open Team in Setup"],
      ["operator_agent", "/setup?section=team#team-operator", "Open Team in Setup"],
      ["reviewer_agent", "/setup?section=team#team-reviewer", "Open Team in Setup"],
      ["routines", "/setup?section=team#team-operator", "Open Team in Setup"],
    ]);
    expect(JSON.stringify(before)).not.toContain("tab=team");
    expect(before.items.find((i) => i.key === "operator_agent")!.steps).toEqual(["Open Setup → Team → Operator.", "Hire an Operator (opens a hire task), or pick an existing agent."]);
    await saveTeam(env, A, { operatorAgentId: "op", reviewerAgentId: "rev" }, "user-1");
    const after = await ownSetupStatus(env, A);
    expect(after.items.map((i) => [i.key, i.status])).toEqual([["settings", "done"], ["owner", "done"], ["operator_agent", "done"], ["reviewer_agent", "done"], ["acceptance_agent", "optional"], ["researcher_agent", "optional"], ["routines", "done"], ["company_profile", "missing"], ...NEW_ITEMS, ["memory_jev", "optional"]]);
    expect(after.items.find((i) => i.key === "company_profile")).toMatchObject({ required: true, href: "/cockpit?tab=profile", hrefLabel: "Open the profile" });
    expect((await handleApiRoute(env, apiInput("setup-status"))).status).toBe(200);
    expect((await handleApiRoute(env, apiInput("nope"))).status).toBe(404);
  });

  it("the load action returns the projection, roles and team", async () => {
    const { ctx, env, actions, store } = setup();
    registerCockpit(ctx, env);
    await saveTeam(env, A, { operatorAgentId: "op" }, "user-1");
    store.snapshots = [{ company_id: A, plugin_key: PIB_PLUGINS.crm, kind: "cockpit", payload: snapshot(PIB_PLUGINS.crm, "2026-09-26T09:30:00.000Z"), checked_at: "2026-09-26T09:30:00.000Z", received_at: "2026-09-26T09:31:00.000Z" }];
    const load = (await actions.get("cockpit.load")!({ installed: { [PIB_PLUGINS.crm]: { id: "c", status: "ready" } } }, userCtx())) as Record<string, any>;
    expect(load.roles.operatorAgentId).toBe("op");
    expect(load.settingsSaved).toBe(true);
    expect(Object.keys(load.snapshots)).toEqual([PIB_PLUGINS.crm]);
    expect(load.team.operator.agent.id).toBe("op");
    expect(load.installed).toEqual({ [PIB_PLUGINS.crm]: { id: "c", status: "ready" } });
    expect(HIRE_ROLES.operator).toBe(OPERATOR_ROLE);
  });

  it("repairs POST route validates fields and company scoping", async () => {
    const { env } = setup();
    const validInput = { companyId: A, kind: "agent", targetKind: "agent", targetId: "a1", action: "add-skill", outcome: "success", actor: "user" };

    // Valid POST
    const valid = await handleApiRoute(env, { ...apiInput("repairs-create", A), method: "POST", body: validInput });
    expect(valid.status).toBe(201);
    expect((valid.body as any).id).toMatch(/^rep[a-f0-9]{12}$/);

    // Missing required field
    const missing = await handleApiRoute(env, { ...apiInput("repairs-create", A), method: "POST", body: { ...validInput, kind: "" } });
    expect(missing.status).toBe(400);
    expect((missing.body as any).error).toMatch(/kind/);

    // Unknown field
    const unknown = await handleApiRoute(env, { ...apiInput("repairs-create", A), method: "POST", body: { ...validInput, extra: "field" } });
    expect(unknown.status).toBe(400);
    expect((unknown.body as any).error).toMatch(/Unknown field/);

    // companyId mismatch: input.companyId is B but body.companyId is A
    const mismatch = await handleApiRoute(env, { ...apiInput("repairs-create", B), method: "POST", body: validInput });
    expect(mismatch.status).toBe(400);
    expect((mismatch.body as any).error).toMatch(/companyId/);
  });

  it("repairs GET route lists with filtering and company isolation", async () => {
    const { ctx, env } = setup();
    const { recordRepair } = await import("../src/repairs.js");

    // Create repairs for two companies
    await recordRepair(ctx, A, { kind: "agent", targetKind: "agent", targetId: "a1", action: "fix", outcome: "success", actor: "user" });
    await recordRepair(ctx, A, { kind: "grant", targetKind: "grant", targetId: "g1", action: "grant", outcome: "success", actor: "user" });
    await recordRepair(ctx, B, { kind: "agent", targetKind: "agent", targetId: "a2", action: "fix", outcome: "success", actor: "user" });

    const listA = await handleApiRoute(env, apiInput("repairs-list", A));
    expect(listA.status).toBe(200);
    expect((listA.body as any).rows).toHaveLength(2);
    expect((listA.body as any).rows.every((r: any) => r.companyId === A)).toBe(true);

    const listB = await handleApiRoute(env, apiInput("repairs-list", B));
    expect((listB.body as any).rows).toHaveLength(1);
    expect((listB.body as any).rows[0].companyId).toBe(B);

    // Test kind filter
    const filtered = await handleApiRoute(env, { ...apiInput("repairs-list", A), query: { companyId: A, kind: "agent" } });
    expect((filtered.body as any).rows).toHaveLength(1);
    expect((filtered.body as any).rows[0].kind).toBe("agent");

    // Test invalid since date
    const badSince = await handleApiRoute(env, { ...apiInput("repairs-list", A), query: { companyId: A, since: "not-a-date" } });
    expect(badSince.status).toBe(400);
    expect((badSince.body as any).error).toMatch(/since/);
  });
});
