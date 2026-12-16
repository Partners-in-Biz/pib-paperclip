/**
 * PAR-20351: `projects.clients.ensure` gives a plugin its own project for a client a restricted
 * member manages and links him to it. It never touches a shared project, does nothing for clients
 * without a restricted manager, and is idempotent (also under a race).
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  companies,
  companyMemberships,
  createDb,
  pluginManagedResources,
  plugins,
  projectAccessMembers,
  projects,
} from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { buildHostServices } from "../services/plugin-host-services.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const eventBusStub = { forPlugin: () => ({ emit: async () => {}, subscribe: () => {} }) } as unknown as Parameters<typeof buildHostServices>[3];

const manifest: PaperclipPluginManifestV1 = {
  id: "partnersinbiz.social-test",
  apiVersion: 1,
  version: "0.1.0",
  displayName: "Social Test",
  description: "Test plugin",
  author: "Paperclip",
  categories: ["automation"],
  capabilities: ["projects.managed"],
  entrypoints: { worker: "./dist/worker.js" },
  projects: [{ projectKey: "social", displayName: "Social", status: "in_progress" }],
};

const STEAN = "user-stean";
const PEET = "user-peet";

if (!embeddedPostgresSupport.supported) {
  console.warn(`Skipping plugin client project tests: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`);
}

describeEmbeddedPostgres("plugin client projects (PAR-20351)", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-client-projects-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(projectAccessMembers);
    await db.delete(pluginManagedResources);
    await db.delete(projects);
    await db.delete(companyMemberships);
    await db.delete(plugins);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const pluginId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "PiB", issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, defaultResponsibleUserId: PEET });
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: manifest.id,
      packageName: "@partnersinbiz/plugin-social-test",
      version: manifest.version,
      apiVersion: manifest.apiVersion,
      categories: manifest.categories,
      manifestJson: manifest,
      status: "ready",
      installOrder: 1,
    });
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: PEET, status: "active", membershipRole: "owner" },
      { companyId, principalType: "user", principalId: STEAN, status: "active", membershipRole: "member", restricted: true },
      { companyId, principalType: "user", principalId: "user-gone", status: "suspended", membershipRole: "member", restricted: true },
    ]);
    const services = buildHostServices(db, pluginId, manifest.id, eventBusStub, undefined, { manifest });
    // The shared Social project, where Peet has a row and Stean must never get one.
    const shared = await services.projects.reconcileManaged({ companyId, projectKey: "social" });
    await db.insert(projectAccessMembers).values({ companyId, projectId: shared.projectId!, subjectType: "user", subjectId: PEET });
    return { companyId, pluginId, services, sharedProjectId: shared.projectId! };
  }

  const rowsOf = (projectId: string) =>
    db.select({ subjectId: projectAccessMembers.subjectId }).from(projectAccessMembers).where(eq(projectAccessMembers.projectId, projectId)).then((rows) => rows.map((r) => r.subjectId).sort());

  it("creates the client's project and links the restricted member; the shared project gets no new row", async () => {
    const { companyId, services, sharedProjectId } = await seed();
    const result = await services.projects.ensureClient({ companyId, clientKey: "company:humanaut", kind: "social", name: "Humanaut · Social", userIds: [PEET, STEAN, "user-gone"] });

    expect(result.status).toBe("created");
    expect(result.restrictedUserIds).toEqual([STEAN]);
    expect(result.addedUserIds).toEqual([STEAN]);
    expect(result.projectId).not.toBe(sharedProjectId);
    const [project] = await db.select().from(projects).where(eq(projects.id, result.projectId!));
    expect(project?.name).toBe("Humanaut · Social");
    expect(project?.companyId).toBe(companyId);
    expect(await rowsOf(result.projectId!)).toEqual([STEAN]);
    expect(await rowsOf(sharedProjectId)).toEqual([PEET]);

    const activity = await db.select({ action: activityLog.action, actorType: activityLog.actorType }).from(activityLog).where(eq(activityLog.entityId, result.projectId!));
    expect(activity.map((a) => a.action).sort()).toEqual(["project.access_member_added", "project.created"]);
    expect(activity.every((a) => a.actorType === "plugin")).toBe(true);
  });

  it("is idempotent: a second call creates nothing new", async () => {
    const { companyId, services } = await seed();
    const input = { companyId, clientKey: "company:humanaut", kind: "social", name: "Humanaut · Social", userIds: [STEAN] };
    const first = await services.projects.ensureClient(input);
    const second = await services.projects.ensureClient(input);
    expect(second).toEqual({ status: "resolved", projectId: first.projectId, restrictedUserIds: [STEAN], addedUserIds: [] });
    const bindings = await db.select().from(pluginManagedResources).where(eq(pluginManagedResources.resourceKind, "client_project"));
    expect(bindings).toHaveLength(1);
    expect(await rowsOf(first.projectId!)).toEqual([STEAN]);
  });

  it("two racing calls end with one live project", async () => {
    const { companyId, services } = await seed();
    const input = { companyId, clientKey: "company:humanaut", kind: "social", name: "Humanaut · Social", userIds: [STEAN] };
    const [a, b] = await Promise.all([services.projects.ensureClient(input), services.projects.ensureClient(input)]);
    expect(a.projectId).toBe(b.projectId);
    // The loser's project (renamed "... 2" by the unique-name rule) is archived at once.
    const liveUnarchived = (await db.select().from(projects).where(eq(projects.companyId, companyId))).filter((p) => p.name.startsWith("Humanaut") && !p.archivedAt);
    expect(liveUnarchived.map((p) => p.id)).toEqual([a.projectId]);
    expect(await rowsOf(a.projectId!)).toEqual([STEAN]);
  });

  it("does nothing for a client with no restricted manager", async () => {
    const { companyId, services, sharedProjectId } = await seed();
    const result = await services.projects.ensureClient({ companyId, clientKey: "company:peetco", kind: "social", name: "Peet Co · Social", userIds: [PEET, "user-gone", "not-a-member"] });
    expect(result).toEqual({ status: "skipped", projectId: null, restrictedUserIds: [], addedUserIds: [] });
    expect(await db.select().from(pluginManagedResources).where(eq(pluginManagedResources.resourceKind, "client_project"))).toHaveLength(0);
    expect((await db.select().from(projects).where(eq(projects.companyId, companyId))).map((p) => p.id)).toEqual([sharedProjectId]);
  });

  it("re-creates the project when a person archived the bound one", async () => {
    const { companyId, services } = await seed();
    const input = { companyId, clientKey: "company:humanaut", kind: "social", name: "Humanaut · Social", userIds: [STEAN] };
    const first = await services.projects.ensureClient(input);
    await db.update(projects).set({ archivedAt: new Date() }).where(eq(projects.id, first.projectId!));
    const second = await services.projects.ensureClient(input);
    expect(second.status).toBe("created");
    expect(second.projectId).not.toBe(first.projectId);
    expect(await rowsOf(second.projectId!)).toEqual([STEAN]);
  });

  it("refuses a malformed client key or kind", async () => {
    const { companyId, services } = await seed();
    await expect(services.projects.ensureClient({ companyId, clientKey: "humanaut", kind: "social", name: "X", userIds: [STEAN] })).rejects.toThrow(/clientKey/);
    await expect(services.projects.ensureClient({ companyId, clientKey: "company:humanaut", kind: "Social Media", name: "X", userIds: [STEAN] })).rejects.toThrow(/kind/);
  });
});
