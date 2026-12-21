import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import type { PluginApiRequestInput } from "@paperclipai/plugin-sdk";
import { describe, expect, it } from "vitest";
import { PIB_PLUGINS } from "@partnersinbiz/pib-plugin-kit";
import { MODULE_KEYS, SETUP_EVENTS, SETUP_PLUGIN, type SetupItem, type SetupStatus } from "../src/kit-setup.js";
import manifest, { JOBS } from "../src/manifest.js";
import { allModulesOn } from "../src/modules.js";
import { NAMESPACE, PLUGIN_ID } from "../src/namespace.js";
import { handleApiRoute, registerSetup } from "../src/register.js";
import { onStatusEvent, reemitModules, refreshFinishIssue, rememberInstalled, reportStatuses, saveModules, SUMMARY_EVENT, weeklyFinishSetup } from "../src/service.js";
import { ACCESS_PEERS } from "../src/access-sync.js";
import { fakeCtx, fixedClock } from "./helpers/fake-ctx.js";
import { splitSqlStatements, validateMigrationStatement } from "./helpers/sql-guard.js";

const A = "company-a";
const B = "company-b";
const ONLY_CRM = Object.fromEntries(MODULE_KEYS.map((key) => [key, key === "crm"]));
const INSTALLED = { [PIB_PLUGINS.crm]: { id: "crm-uuid", status: "ready" } };

const item = (key: string, status: SetupItem["status"], extra: Partial<SetupItem> = {}): SetupItem => ({ key, title: key, status, required: true, ...extra });
const crmStatus = (items: SetupItem[], checkedAt = "2026-09-26T10:00:00.000Z"): SetupStatus => ({ plugin: PIB_PLUGINS.crm, module: "crm", title: "CRM", items, checkedAt });

function apiInput(companyId: string, routeKey = "modules"): PluginApiRequestInput {
  return { routeKey, method: "GET", path: "/modules", params: {}, query: { companyId }, body: null, actor: { actorType: "user", actorId: "u1", userId: "u1" }, companyId, headers: {} };
}

describe("manifest and migration", () => {
  it("uses the kit plugin key and the host namespace derivation", () => {
    expect(PLUGIN_ID).toBe(SETUP_PLUGIN);
    expect(NAMESPACE).toBe("plugin_setup_48494712db");
    expect(manifest.database?.namespaceSlug).toBe("setup");
    expect(manifest.version).toBe("0.11.3");
    expect(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version).toBe(manifest.version);
    for (const capability of ["ui.page.register", "ui.sidebar.register", "ui.dashboardWidget.register", "api.routes.register", "events.emit", "events.subscribe", "jobs.schedule", "issues.read", "issues.create", "issues.update", "issues.wakeup", "plugin.state.read", "plugin.state.write", "companies.read", "database.namespace.migrate", "database.namespace.read", "database.namespace.write"]) {
      expect(manifest.capabilities).toContain(capability);
    }
    expect(manifest.ui?.slots?.map((slot) => slot.type)).toEqual(["page", "sidebar", "dashboardWidget"]);
    expect(manifest.apiRoutes?.[0]).toMatchObject({ routeKey: "modules", path: "/modules", auth: "board", companyResolution: { from: "query", key: "companyId" } });
    expect(manifest.apiRoutes?.[1]).toMatchObject({ routeKey: "templates", method: "GET", path: "/templates", auth: "board", capability: "api.routes.register", companyResolution: { from: "query", key: "companyId" } });
    expect(manifest.jobs?.find((job) => job.jobKey === JOBS.weeklyFinishSetup)?.schedule).toBe("0 5 * * 1");
  });

  it("passes the host migration guard", () => {
    const sql = readFileSync(new URL("../migrations/001_setup.sql", import.meta.url), "utf8");
    const statements = splitSqlStatements(sql);
    expect(statements).toHaveLength(3);
    for (const statement of statements) validateMigrationStatement(statement, NAMESPACE);
  });

  it("passes the host migration guard for every file in migrations/, with no unbalanced quote in a comment", () => {
    const dir = new URL("../migrations/", import.meta.url);
    const files = readdirSync(dir).filter((name) => name.endsWith(".sql")).sort();
    expect(files).toContain("003_entitlements.sql");
    for (const file of files) {
      const sql = readFileSync(new URL(file, dir), "utf8");
      // The host strips quoted text before comments: a lone quote in a comment swallows the next statement text (PAR-5153).
      for (const line of sql.split("\n")) {
        if (!line.trimStart().startsWith("--")) continue;
        for (const quote of ["'", '"']) expect((line.split(quote).length - 1) % 2, `${file}: unbalanced ${quote} in a comment`).toBe(0);
      }
      for (const statement of splitSqlStatements(sql)) validateMigrationStatement(statement, NAMESPACE);
    }
  });

  it("the guard rejects the apostrophe-in-comment trap that failed the 0.6.0 deploy", () => {
    const trap = "-- entitled to everything (plan 'pib') by the plugin's first start\nCREATE TABLE plugin_setup_48494712db.t (state text CHECK (state IN ('entitled', 'off')))";
    expect(() => validateMigrationStatement(trap, NAMESPACE)).toThrow(/DDL or backfill only/);
  });

  it("passes the host migration guard with the New company tables (002), and 001 is untouched", () => {
    const sql = readFileSync(new URL("../migrations/002_bootstrap.sql", import.meta.url), "utf8");
    const statements = splitSqlStatements(sql);
    expect(statements).toHaveLength(4);
    for (const statement of statements) validateMigrationStatement(statement, NAMESPACE);
    expect(statements.map((statement) => /CREATE TABLE \S+\.(\w+)/.exec(statement)![1])).toEqual(["bootstrap_runs", "template_hires", "starter_pack_approvals", "starter_pack_imports"]);
    // An applied migration is never edited: its checksum would no longer match.
    expect(createHash("sha256").update(readFileSync(new URL("../migrations/001_setup.sql", import.meta.url), "utf8")).digest("hex")).toBe("87e5d679e5e488b19fa02a871154377abee8fb4477513eb313b96ac36ccbf483");
  });
});

describe("module choice", () => {
  it("saves, emits modules.updated and serves GET /modules", async () => {
    const { ctx, emitted, store } = fakeCtx();
    expect(await handleApiRoute(ctx, apiInput(A))).toEqual({ status: 200, body: { modules: null, enabled: null, entitled: null, updatedAt: null } });

    const clock = fixedClock("2026-09-26T08:00:00.000Z");
    const result = await saveModules(ctx, { companyId: A, modules: { seo: false }, userId: "user-1" }, clock);
    expect(result.modules).toEqual({ ...allModulesOn(), seo: false });
    expect(store.module_choices).toEqual([expect.objectContaining({ company_id: A, updated_by: "user-1", updated_at: "2026-09-26T08:00:00.000Z" })]);
    expect(emitted.filter((e) => e.name === SETUP_EVENTS.modulesUpdated)).toEqual([{ name: SETUP_EVENTS.modulesUpdated, companyId: A, payload: { companyId: A, modules: { ...allModulesOn(), seo: false }, updatedAt: "2026-09-26T08:00:00.000Z" } }]);
    // The setup count goes to the Cockpit too (one number everywhere).
    expect(emitted.filter((e) => e.name === SUMMARY_EVENT)).toEqual([{ name: SUMMARY_EVENT, companyId: A, payload: expect.objectContaining({ companyId: A, requiredLeft: expect.any(Number), finishIssueId: expect.any(String) }) }]);

    const res = await handleApiRoute(ctx, apiInput(A));
    expect(res.status).toBe(200);
    expect((res.body as { modules: Record<string, boolean> }).modules.seo).toBe(false);
    expect((await handleApiRoute(ctx, apiInput(B))).body).toEqual({ modules: null, enabled: null, entitled: null, updatedAt: null });
    expect((await handleApiRoute(ctx, apiInput(A, "other"))).status).toBe(404);
  });

  it("refuses bad input without writing", async () => {
    const { ctx, emitted, store } = fakeCtx();
    await expect(saveModules(ctx, { companyId: A, modules: { crm: "yes" }, userId: "u" })).rejects.toThrow(/crm must be true or false/);
    expect(store.module_choices ?? []).toHaveLength(0);
    expect(emitted).toHaveLength(0);
  });

  it("re-emits every saved choice hourly, skipping companies without saved Setup settings", async () => {
    const { ctx, emitted } = fakeCtx({ savedConfigs: { [A]: { weeklyIssue: true } } });
    await saveModules(ctx, { companyId: A, modules: { seo: false }, userId: "u" }, fixedClock("2026-09-26T08:00:00.000Z"));
    await saveModules(ctx, { companyId: B, modules: {}, userId: "u" }, fixedClock("2026-09-26T08:05:00.000Z"));
    emitted.length = 0;
    expect(await reemitModules(ctx)).toEqual({ emitted: 1, skipped: 1, failed: 0 });
    expect(emitted).toEqual([
      { name: SETUP_EVENTS.modulesUpdated, companyId: A, payload: expect.objectContaining({ companyId: A, updatedAt: "2026-09-26T08:00:00.000Z" }) },
      { name: SUMMARY_EVENT, companyId: A, payload: expect.objectContaining({ companyId: A, requiredLeft: expect.any(Number) }) },
    ]);
  });

  it("makes no config call for a company outside the host's actionable list (PAR-14008)", async () => {
    const { ctx, emitted, configCalls } = fakeCtx({ savedConfigs: { [A]: { weeklyIssue: true } } });
    await saveModules(ctx, { companyId: A, modules: { seo: false }, userId: "u" }, fixedClock("2026-09-26T08:00:00.000Z"));
    await saveModules(ctx, { companyId: B, modules: {}, userId: "u" }, fixedClock("2026-09-26T08:05:00.000Z"));
    emitted.length = 0;
    configCalls.length = 0;
    expect(await reemitModules(ctx)).toEqual({ emitted: 1, skipped: 1, failed: 0 });
    expect(configCalls).not.toContain(B);
  });

  it("wires the action to board users only, with the hourly job", async () => {
    const { ctx, actions, jobs, handlers, emitted } = fakeCtx({ savedConfigs: { [A]: {} }, members: { [A]: [{ principalId: "user-9", membershipRole: "admin" }] } });
    registerSetup(ctx);
    const save = actions.get("setup.save-modules")!;
    await expect(save({ modules: {} }, { companyId: A, actor: { type: "agent", userId: null, agentId: "ag" } })).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/board user/) });
    await save({ modules: { payroll: false }, installed: INSTALLED }, { companyId: A, actor: { type: "user", userId: "user-9", agentId: null } });
    expect(emitted.map((e) => e.name)).toEqual([SETUP_EVENTS.modulesUpdated, SUMMARY_EVENT]);
    expect([...jobs.keys()].sort()).toEqual([JOBS.reemitModules, JOBS.weeklyFinishSetup, JOBS.templateDrift, JOBS.accessResend].sort());
    // The status feeds, the drive.binding feed, the CRM company copy for the People screen (B-D9), plus the one company.created wiring (and its lazy catch-up events) of the kit's registerCompanyBootstrap.
    expect([...handlers.keys()].sort()).toEqual([...Object.values(PIB_PLUGINS).map((key) => `plugin.${key}.setup.status`), `plugin.${PIB_PLUGINS.crm}.drive.binding`, `plugin.${PIB_PLUGINS.crm}.company.upserted`, `plugin.${PIB_PLUGINS.crm}.company.deleted`, `plugin.${PIB_PLUGINS.crm}.company.present`, "company.created", "company.updated", "project.created", `plugin.${PIB_PLUGINS.cockpit}.roles.updated`, ...ACCESS_PEERS.flatMap((key) => ["synced", "request", "refusal"].map((name) => `plugin.${key}.access.${name}`))].sort());
    const load = (await actions.get("setup.load")!({}, { companyId: A, actor: { type: "user", userId: "user-9" } })) as Record<string, unknown>;
    expect(load).toMatchObject({ modules: expect.objectContaining({ payroll: false }), updatedBy: "user-9", installed: { [PIB_PLUGINS.crm]: { id: "crm-uuid", status: "ready" } } });
  });
});

describe("status projection", () => {
  it("stores the newest status per company and plugin", async () => {
    const { ctx, store, fire } = fakeCtx();
    registerSetup(ctx);
    await fire(`plugin.${PIB_PLUGINS.crm}.setup.status`, { companyId: A, payload: crmStatus([item("settings", "missing")]) });
    await fire(`plugin.${PIB_PLUGINS.crm}.setup.status`, { companyId: A, payload: crmStatus([item("settings", "done")], "2026-09-26T11:00:00.000Z") });
    // An older status arriving late does not replace the newer one.
    await fire(`plugin.${PIB_PLUGINS.crm}.setup.status`, { companyId: A, payload: crmStatus([item("settings", "missing")], "2026-09-26T09:00:00.000Z") });
    await fire(`plugin.${PIB_PLUGINS.seo}.setup.status`, { companyId: B, payload: { data: { ...crmStatus([item("gsc", "missing")]), plugin: "spoofed.plugin" } } });
    expect(store.statuses).toHaveLength(2);
    const a = store.statuses!.find((row) => row.company_id === A)!;
    expect(a.status.items[0].status).toBe("done");
    expect(a.checked_at).toBe("2026-09-26T11:00:00.000Z");
    const b = store.statuses!.find((row) => row.company_id === B)!;
    expect(b.plugin_key).toBe(PIB_PLUGINS.seo);
    expect(b.status.plugin).toBe(PIB_PLUGINS.seo);
  });

  it("ignores payloads that are not a status", async () => {
    const { ctx, store } = fakeCtx();
    expect(await onStatusEvent(ctx, PIB_PLUGINS.crm, { companyId: A, payload: { hello: 1 } } as never)).toBe(false);
    expect(await onStatusEvent(ctx, PIB_PLUGINS.crm, { companyId: "", payload: crmStatus([]) } as never)).toBe(false);
    expect(store.statuses ?? []).toHaveLength(0);
  });
});

describe("Finish setup issue", () => {
  async function setup() {
    const env = fakeCtx({ savedConfigs: { [A]: { weeklyIssue: true } }, prefixes: { [A]: "PIB" } });
    await rememberInstalled(env.ctx, INSTALLED);
    await saveModules(env.ctx, { companyId: A, modules: ONLY_CRM, userId: "owner-1" }, fixedClock("2026-09-26T08:00:00.000Z"));
    return env;
  }

  it("opens one issue for the user who chose the modules, listing never-reported installed modules", async () => {
    const { issues, store } = await setup();
    expect(issues.size).toBe(1);
    const issue = [...issues.values()][0]!;
    expect(issue).toMatchObject({ companyId: A, status: "todo", assigneeUserId: "owner-1", originKind: `plugin:${SETUP_PLUGIN}`, title: "Finish setup: 1 step left" });
    expect(issue.description).toContain("**Save the plugin settings**");
    expect(issue.description).toContain("(/PIB/company/settings/instance/plugins/crm-uuid)");
    expect(store.finish_issues).toEqual([expect.objectContaining({ company_id: A, issue_id: issue.id, missing_count: 1 })]);
  });

  it("updates the open issue when statuses change, leaves it alone when nothing changed, and closes it when done", async () => {
    const { ctx, issues, store } = await setup();
    const id = [...issues.keys()][0]!;
    await onStatusEvent(ctx, PIB_PLUGINS.crm, { companyId: A, payload: crmStatus([item("settings", "done"), item("gmail", "missing", { title: "Connect Gmail", href: "/mailbox" }), item("import", "missing", { title: "Import contacts" })]) } as never);
    expect(issues.size).toBe(1);
    expect(issues.get(id)).toMatchObject({ title: "Finish setup: 2 steps left", status: "todo" });
    expect(issues.get(id)!.description).toContain("[Open](/PIB/mailbox)");
    const print = store.finish_issues![0]!.fingerprint;

    expect(await refreshFinishIssue(ctx, A, { allowCreate: true })).toMatchObject({ action: "unchanged", issueId: id });
    expect(store.finish_issues![0]!.fingerprint).toBe(print);

    await onStatusEvent(ctx, PIB_PLUGINS.crm, { companyId: A, payload: crmStatus([item("settings", "done"), item("gmail", "done"), item("import", "done")], "2026-09-26T12:00:00.000Z") } as never);
    expect(issues.get(id)!.status).toBe("done");
    expect(issues.get(id)!.description).toContain("Everything required is set up.");
    expect(store.finish_issues ?? []).toHaveLength(0);
  });

  it("status events never open a new issue; the weekly job does, once per company", async () => {
    const { ctx, issues } = await setup();
    const first = [...issues.values()][0]!;
    first.status = "cancelled"; // a person closed it while items are still missing
    await onStatusEvent(ctx, PIB_PLUGINS.crm, { companyId: A, payload: crmStatus([item("settings", "missing")], "2026-09-26T13:00:00.000Z") } as never);
    expect(issues.size).toBe(1);

    expect(await weeklyFinishSetup(ctx)).toEqual({ created: 1 });
    expect(issues.size).toBe(2);
    expect(await weeklyFinishSetup(ctx)).toEqual({ unchanged: 1 });
    expect(issues.size).toBe(2);
  });

  it("skips companies without a module choice or saved Setup settings, and honours weeklyIssue: false", async () => {
    const env = fakeCtx({ savedConfigs: { [B]: { weeklyIssue: false } } });
    await saveModules(env.ctx, { companyId: A, modules: ONLY_CRM, userId: "u" });
    env.issues.clear();
    await env.ctx.db.execute(`DELETE FROM ${NAMESPACE}.finish_issues WHERE company_id = $1`, [A]);
    expect(await weeklyFinishSetup(env.ctx)).toEqual({ skipped: 1 });
    expect(await refreshFinishIssue(env.ctx, "nobody", { allowCreate: true })).toEqual({ action: "skipped", reason: "no module choice saved" });
    await saveModules(env.ctx, { companyId: B, modules: ONLY_CRM, userId: "u" });
    expect(env.issues.size).toBe(0);
  });
});

describe("setup.report-statuses (the page reports what it checked live)", () => {
  it("stores PiB statuses, never the wiki or unknown plugins, keeps the newest, and updates the issue and the Cockpit's count", async () => {
    const env = fakeCtx({ savedConfigs: { [A]: { weeklyIssue: true } }, prefixes: { [A]: "PIB" } });
    await rememberInstalled(env.ctx, INSTALLED);
    await saveModules(env.ctx, { companyId: A, modules: ONLY_CRM, userId: "owner-1" }, fixedClock("2026-09-26T08:00:00.000Z"));
    const id = [...env.issues.keys()][0]!;
    env.emitted.length = 0;
    const live = crmStatus([item("settings", "done"), item("agent", "missing"), item("import", "missing")], "2026-09-26T09:30:00.000Z");
    const result = await reportStatuses(env.ctx, A, { [PIB_PLUGINS.crm]: live, "paperclipai.plugin-llm-wiki": crmStatus([]), "evil.plugin": crmStatus([]) }, fixedClock("2026-09-26T09:31:00.000Z"));
    expect(result.stored).toEqual([PIB_PLUGINS.crm]);
    expect(result.summary).toEqual({ requiredDone: 1, requiredTotal: 3, requiredLeft: 2, optionalLeft: 0 });
    expect(env.store.statuses).toHaveLength(1);
    expect(env.issues.get(id)).toMatchObject({ title: "Finish setup: 2 steps left" });
    expect(env.emitted).toEqual([{ name: SUMMARY_EVENT, companyId: A, payload: expect.objectContaining({ companyId: A, requiredLeft: 2, finishIssueId: id }) }]);
    // A reported time in the future is stored as now, so the plugin's own next push still wins.
    await reportStatuses(env.ctx, A, { [PIB_PLUGINS.crm]: live }, fixedClock("2026-09-26T09:40:00.000Z"));
    await reportStatuses(env.ctx, A, { [PIB_PLUGINS.crm]: { ...live, checkedAt: "2030-01-01T00:00:00.000Z" } }, fixedClock("2026-09-26T09:45:00.000Z"));
    expect(env.store.statuses![0]!.checked_at).toBe("2026-09-26T09:45:00.000Z");
    await onStatusEvent(env.ctx, PIB_PLUGINS.crm, { companyId: A, payload: crmStatus([item("settings", "done"), item("agent", "missing")], "2026-09-26T10:00:00.000Z") } as never);
    expect(env.issues.get(id)).toMatchObject({ title: "Finish setup: 1 step left" });
  });

  it("serves the one count on setup.load and takes reports from board users only", async () => {
    const { ctx, actions } = fakeCtx({ savedConfigs: { [A]: {} }, members: { [A]: [{ principalId: "u1", membershipRole: "owner" }] } });
    registerSetup(ctx);
    await actions.get("setup.save-modules")!({ modules: ONLY_CRM, installed: INSTALLED }, { companyId: A, actor: { type: "user", userId: "u1", agentId: null } });
    const report = actions.get("setup.report-statuses")!;
    await expect(report({ statuses: {} }, { companyId: A, actor: { type: "agent", userId: null, agentId: "ag" } })).rejects.toThrow(/Setup page/);
    await report({ statuses: { [PIB_PLUGINS.crm]: crmStatus([item("settings", "done"), item("agent", "missing")]) } }, { companyId: A, actor: { type: "user", userId: "u1" } });
    const load = (await actions.get("setup.load")!({}, { companyId: A, actor: { type: "user", userId: "u1" } })) as { summary: unknown };
    expect(load.summary).toEqual({ requiredDone: 1, requiredTotal: 2, requiredLeft: 1, optionalLeft: 0 });
  });
});
