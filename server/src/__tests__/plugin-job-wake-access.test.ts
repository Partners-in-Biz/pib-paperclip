// PAR-17962 T1 (plan rev 3, Q&A 11): a plugin's hourly job opens an issue with
// no actor and wakes its agent. The woken run must be able to do the fix the
// issue asks for. Core classes it as agent service with origin plugin_job, and
// the issue carries no people, so the kit guard passes it as system work
// (pib-plugin-kit tests/access-guard-agent-runs.spec.ts, same case). Harness of
// plugin-wake-causing-actor.test.ts.
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issueAccessPeople, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { runningProcesses } from "../adapters/index.ts";
import { buildHostServices } from "../services/plugin-host-services.ts";
import { classifyPluginCaller } from "../services/run-plugin-caller.ts";
import { runPeopleAtCall } from "../services/issue-access-people.ts";
import { WAKE_CAUSE_CONTEXT_KEY } from "../services/heartbeat/causing-actor.ts";

const mockAdapterExecute = vi.hoisted(() => vi.fn(async () => ({
  exitCode: 0, signal: null, timedOut: false, errorMessage: null,
  summary: "Plugin job wake test run.", provider: "test", model: "test-model",
})));

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return { ...actual, getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute: mockAdapterExecute })) };
});

const support = await getEmbeddedPostgresTestSupport();

describe("plugin job wake access database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

const eventBusStub = {
  forPlugin: () => ({ emit: async () => {}, subscribe: () => {} }),
} as unknown as Parameters<typeof buildHostServices>[3];

const PLUGIN = "partnersinbiz.social";

(support.supported ? describe : describe.skip)("a run woken by a plugin job's issue (PAR-17962)", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-job-wake-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, 30_000);

  afterEach(async () => {
    runningProcesses.clear();
    await drainHeartbeatRunsToQuiescence(db, heartbeat);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Job wake",
      issuePrefix: `J${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "owner-user" });
    await db.insert(authUsers).values({ id: "owner-user", name: "owner-user", email: "owner-user@example.test", createdAt: new Date(), updatedAt: new Date() })
      .onConflictDoNothing();
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "owner-user", status: "active", membershipRole: "owner" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Social", role: "marketing", status: "active",
      adapterType: "codex_local", adapterConfig: {}, permissions: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    return { companyId, agentId };
  }

  it("issue created and woken with no actor: agent service, origin plugin_job, no people", async () => {
    const s = await seed();
    const services = buildHostServices(db, randomUUID(), PLUGIN, eventBusStub);
    const issue = await services.issues.create({ companyId: s.companyId, title: "Post not scheduled, 70 h left",
      description: "Missing steps: media, review.", status: "todo", priority: "high", assigneeAgentId: s.agentId,
      originKind: `plugin:${PLUGIN}`, originId: "readiness:post-1:1765500000000" });
    const wake = await services.issues.requestWakeup({ issueId: issue.id, companyId: s.companyId, reason: "Planned social post is not scheduled" });
    expect(wake.runId).toBeTruthy();

    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, wake.runId!));
    expect((run!.contextSnapshot as Record<string, unknown>)[WAKE_CAUSE_CONTEXT_KEY]).toEqual({ type: "system", origin: "plugin_job" });
    const klass = await classifyPluginCaller(db, { companyId: s.companyId, runId: wake.runId!, cause: "company_default", responsibleUserId: "owner-user" });
    expect({ kind: klass.kind, userId: klass.userId, origin: klass.origin }).toEqual({ kind: "agent_service", userId: null, origin: "plugin_job" });

    const rows = await db.select().from(issueAccessPeople).where(eq(issueAccessPeople.issueId, issue.id));
    expect(rows.filter((row) => row.kind === "person")).toEqual([]);
    const people = await runPeopleAtCall(db, { companyId: s.companyId, runId: wake.runId! });
    expect(people).toEqual({ userIds: [], unprovenTask: false, unreadableSourceRun: false });
    const [stored] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(stored).toMatchObject({ createdByUserId: null, createdByAgentId: null });
  });
});
