/**
 * PAR-19108: automation wakes on private issues or non-personal private projects
 * where the target agent lacks read access must be skipped at admission rather
 * than creating and starting a 0-token `setup_failed` heartbeat run.
 */

import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issues,
  projectAccessMembers,
  projects,
} from "@paperclipai/db";
import { heartbeatService } from "../services/heartbeat.js";
import { issueService } from "../services/issues.js";
import { systemCausingActor } from "../services/heartbeat/causing-actor.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();

(support.supported ? describe : describe.skip)("private issue/project automation wake precheck (PAR-19108)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  const OWNER = `owner-${randomUUID()}`;
  let companyId = "";
  let quinnId = "";
  let otherAgentId = "";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-private-auto-wake-");
    db = createDb(tempDb.connectionString);
    companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Private Automation Wake Co",
      issuePrefix: `P${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    const now = new Date();
    await db.insert(authUsers).values({
      id: OWNER,
      name: "Owner",
      email: `${OWNER}@example.test`,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: OWNER,
      status: "active",
      membershipRole: "operator",
    });
    const [quinn] = await db.insert(agents).values({
      companyId,
      name: "Quinn",
      role: "qa",
      status: "idle",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    }).returning();
    const [other] = await db.insert(agents).values({
      companyId,
      name: "Ada",
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    }).returning();
    quinnId = quinn!.id;
    otherAgentId = other!.id;
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  beforeEach(() => {
    vi.stubEnv("PAPERCLIP_ISSUE_PRIVACY_MODE", "enforce");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("skips automation wake when agent lacks read access to a private issue (no heartbeat run created)", async () => {
    const [openProject] = await db.insert(projects).values({
      companyId,
      name: "Open Project",
      visibility: "open",
    }).returning();
    const [privateIssue] = await db.insert(issues).values({
      companyId,
      projectId: openProject!.id,
      title: "Private issue assigned to another agent",
      status: "todo",
      priority: "medium",
      visibility: "private",
      createdByUserId: OWNER,
      responsibleUserId: OWNER,
      assigneeAgentId: otherAgentId,
    }).returning();

    const heartbeat = heartbeatService(db);
    const run = await heartbeat.wakeup(quinnId, {
      causingActor: systemCausingActor("unattributed"),
      source: "automation",
      triggerDetail: "system",
      reason: "issue_status_changed",
      payload: { issueId: privateIssue!.id },
      contextSnapshot: { issueId: privateIssue!.id, wakeReason: "issue_status_changed" },
    });

    expect(run).toBeNull();
    const runs = await db.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId),
      eq(heartbeatRuns.agentId, quinnId),
      eq(heartbeatRuns.issueId, privateIssue!.id),
    ));
    expect(runs).toHaveLength(0);

    const wakes = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, companyId),
      eq(agentWakeupRequests.agentId, quinnId),
      eq(agentWakeupRequests.status, "skipped"),
    ));
    expect(wakes.some((w) => w.reason === "deny_issue_private")).toBe(true);
  });

  it("skips automation wake when agent is not a member of a non-personal private project (no heartbeat run created)", async () => {
    const [privateProject] = await db.insert(projects).values({
      companyId,
      name: "Private Team Project",
      visibility: "private",
    }).returning();
    await db.insert(projectAccessMembers).values({
      companyId,
      projectId: privateProject!.id,
      subjectType: "user",
      subjectId: OWNER,
      role: "owner",
    });
    const [issue] = await db.insert(issues).values({
      companyId,
      projectId: privateProject!.id,
      title: "Issue in private project",
      status: "todo",
      priority: "medium",
      visibility: "private",
      createdByUserId: OWNER,
      responsibleUserId: OWNER,
      assigneeAgentId: quinnId,
    }).returning();

    const heartbeat = heartbeatService(db);
    const run = await heartbeat.wakeup(quinnId, {
      causingActor: systemCausingActor("unattributed"),
      source: "automation",
      triggerDetail: "system",
      reason: "issue_reopened_via_comment",
      payload: { issueId: issue!.id },
      contextSnapshot: { issueId: issue!.id, wakeReason: "issue_reopened_via_comment" },
    });

    expect(run).toBeNull();
    const runs = await db.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId),
      eq(heartbeatRuns.agentId, quinnId),
      eq(heartbeatRuns.issueId, issue!.id),
    ));
    expect(runs).toHaveLength(0);

    const wakes = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, companyId),
      eq(agentWakeupRequests.agentId, quinnId),
      eq(agentWakeupRequests.status, "skipped"),
    ));
    expect(wakes.some((w) => w.reason === "deny_project_private")).toBe(true);
  });

  it("still admits automation wake on a private task parked in the owner's personal private project (PAR-14639)", async () => {
    const task = await issueService(db).create(companyId, {
      title: "Personal private task",
      status: "todo",
      priority: "medium",
      visibility: "private",
      createdByUserId: OWNER,
      responsibleUserId: OWNER,
      assigneeAgentId: quinnId,
    } as Parameters<ReturnType<typeof issueService>["create"]>[1]);

    const heartbeat = heartbeatService(db);
    const run = await heartbeat.wakeup(quinnId, {
      causingActor: systemCausingActor("unattributed"),
      source: "automation",
      triggerDetail: "system",
      reason: "issue_status_changed",
      payload: { issueId: task.id },
      contextSnapshot: { issueId: task.id, wakeReason: "issue_status_changed" },
    });

    expect(run).not.toBeNull();
    expect(run?.issueId).toBe(task.id);
    if (run) {
      await heartbeat.cancelRun(run.id).catch(() => undefined);
    }
  });
});
