import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { activityLog, agents, companies, createDb, goals, issueComments, issues, plugins, projects } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import { createPluginEventBus } from "../services/plugin-event-bus.js";
import { issueService } from "../services/issues.js";

/**
 * N9 sweep (PAR-16450; plan PAR-16416 N9, 5.2 "Plugins are a further caller path"). A plugin worker calls
 * host services with any `companyId`, and from M4 a partner person holds host task ids. Each id-taking
 * method that does not check the record's company (table in the PR) is called here under the partner
 * company with host record ids, and must return nothing of the host or change nothing of the host.
 */

const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;

describeDatabase("plugin host services: id-taking methods without a company check (N9)", () => {
  let db!: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let services!: ReturnType<typeof buildHostServices>;
  const pluginId = randomUUID();
  const tag = randomUUID().slice(0, 8);
  const markers = { agent: `n9-agent-${tag}`, goal: `n9-goal-${tag}`, project: `n9-project-${tag}`, issue: `n9-issue-${tag}` };
  let host!: { companyId: string; agentId: string; goalId: string; projectId: string; issueId: string };
  let partner!: { companyId: string; issueId: string };

  /** Host rows a partner-company call must never add to or change. */
  async function hostState() {
    const count = async (table: typeof issues | typeof goals | typeof issueComments | typeof activityLog) =>
      (await db.select({ n: sql<number>`count(*)::int` }).from(table).where(eq(table.companyId, host.companyId)))[0]!.n;
    const [goal] = await db.select().from(goals).where(eq(goals.id, host.goalId));
    const [issue] = await db.select().from(issues).where(eq(issues.id, host.issueId));
    return { issues: await count(issues), goals: await count(goals), comments: await count(issueComments),
      activity: await count(activityLog), goalUpdatedAt: goal!.updatedAt, issueUpdatedAt: issue!.updatedAt };
  }
  const leaked = (value: unknown) => Object.values(markers).filter((marker) => JSON.stringify(value ?? null).includes(marker));

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-plugin-host-n9-");
    db = createDb(database.connectionString, { maxConnections: 6 });
    await db.insert(plugins).values({ id: pluginId, pluginKey: `n9-${tag}`, packageName: "@test/n9", version: "1.0.0",
      status: "ready", manifestJson: { capabilities: [] } as never });
    const [hostCompany, partnerCompany] = await db.insert(companies).values([
      { name: `Host ${tag}`, issuePrefix: `NH${tag.slice(0, 4).toUpperCase()}` },
      { name: `Partner ${tag}`, issuePrefix: `NP${tag.slice(0, 4).toUpperCase()}` },
    ]).returning();
    const [agent] = await db.insert(agents).values({ companyId: hostCompany!.id, name: markers.agent, status: "active",
      runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false } } }).returning();
    const [goal] = await db.insert(goals).values({ companyId: hostCompany!.id, title: markers.goal, level: "company", status: "active" }).returning();
    const [project] = await db.insert(projects).values({ companyId: hostCompany!.id, name: markers.project, status: "in_progress" }).returning();
    const [hostIssue] = await db.insert(issues).values({ companyId: hostCompany!.id, projectId: project!.id, goalId: goal!.id,
      issueNumber: 1, identifier: `NH${tag.slice(0, 4).toUpperCase()}-1`, title: markers.issue, status: "todo" }).returning();
    const [partnerIssue] = await db.insert(issues).values({ companyId: partnerCompany!.id, issueNumber: 1,
      identifier: `NP${tag.slice(0, 4).toUpperCase()}-1`, title: "Partner task", status: "todo" }).returning();
    host = { companyId: hostCompany!.id, agentId: agent!.id, goalId: goal!.id, projectId: project!.id, issueId: hostIssue!.id };
    partner = { companyId: partnerCompany!.id, issueId: partnerIssue!.id };
    services = buildHostServices(db, pluginId, `n9-${tag}`, createPluginEventBus());
  }, 60_000);

  afterAll(async () => {
    services?.dispose();
    await database?.cleanup();
  });

  it("issues.create and issues.update refuse a host goal, so no partner task reads the host goal", async () => {
    const before = await hostState();
    const created = await services.issues.create({ companyId: partner.companyId, title: "Partner child", goalId: host.goalId } as never)
      .then((issue) => issue, (error: unknown) => error as Error);
    const updated = await services.issues.update({ companyId: partner.companyId, issueId: partner.issueId,
      patch: { goalId: host.goalId } } as never).then((issue) => issue, (error: unknown) => error as Error);
    // What a partner reader would get: a task's ancestors carry its goal's title and description (issues.ts getAncestors).
    const exposed: string[] = [];
    for (const result of [created, updated]) {
      if (result instanceof Error) continue;
      const child = await issueService(db).create(partner.companyId, { title: "Partner grandchild", parentId: (result as { id: string }).id });
      exposed.push(...leaked(await issueService(db).getAncestors(child.id)));
    }
    const [stored] = await db.select({ goalId: issues.goalId }).from(issues).where(eq(issues.id, partner.issueId));
    expect({
      createRefused: created instanceof Error ? (created as Error).message : "accepted",
      updateRefused: updated instanceof Error ? (updated as Error).message : "accepted",
      exposed, partnerTaskGoal: stored!.goalId === host.goalId ? "host goal" : "own",
    }).toEqual({ createRefused: "Goal not found", updateRefused: "Goal not found", exposed: [], partnerTaskGoal: "own" });
    expect(await hostState()).toEqual(before);
  });

  it("methods that take an id without a company check return nothing of the host and change nothing of it", async () => {
    const before = await hostState();
    const calls: Record<string, () => Promise<unknown>> = {
      // Plugin-owned data keyed by the plugin, not host records.
      "state.get": () => services.state.get({ scopeKind: "issue", scopeId: host.issueId, stateKey: "n9" } as never),
      "state.set": () => services.state.set({ scopeKind: "issue", scopeId: host.issueId, stateKey: "n9", value: { own: true } } as never),
      "state.delete": () => services.state.delete({ scopeKind: "issue", scopeId: host.issueId, stateKey: "n9" } as never),
      "entities.upsert": () => services.entities.upsert({ scopeKind: "issue", scopeId: host.issueId, entityType: "n9",
        externalId: `n9-${tag}`, title: "own", data: {} } as never),
      "entities.list": () => services.entities.list({ scopeKind: "issue", scopeId: host.issueId } as never),
      // Ids stored as a label in the partner company's own rows; nothing is read from the host record.
      "activity.log": () => services.activity.log({ companyId: partner.companyId, message: "n9", entityType: "issue", entityId: host.issueId } as never),
      "issues.createComment (authorAgentId)": () => services.issues.createComment({ companyId: partner.companyId, issueId: partner.issueId,
        body: "n9", authorAgentId: host.agentId } as never),
      "issues.createInteraction (authorAgentId)": () => services.issues.createInteraction({ companyId: partner.companyId,
        issueId: partner.issueId, authorAgentId: host.agentId,
        interaction: { kind: "request_confirmation", payload: { version: 1, prompt: "n9" } } } as never),
      "goals.create (ownerAgentId)": () => services.goals.create({ companyId: partner.companyId, title: "Partner goal",
        ownerAgentId: host.agentId } as never),
      "issues.create (actorUserId, actorAgentId)": () => services.issues.create({ companyId: partner.companyId, title: "Partner task 2",
        actorAgentId: host.agentId } as never),
    };
    const answers: Record<string, unknown> = {};
    for (const [name, call] of Object.entries(calls)) {
      const result = await call().then((value) => value, (error: unknown) => ({ error: (error as Error).message }));
      // Each call must run to completion, so the method's path is exercised and not stopped by validation.
      answers[name] = { failed: (result as { error?: string } | null)?.error ?? null, leaked: leaked(result) };
    }
    expect(answers).toEqual(Object.fromEntries(Object.keys(calls).map((name) => [name, { failed: null, leaked: [] }])));
    expect(await hostState()).toEqual(before);
  });
});
