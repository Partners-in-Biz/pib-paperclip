import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, costEvents, createDb, heartbeatRuns, projects } from "@paperclipai/db";
import {
  CapabilityDeniedError,
  createHostClientHandlers,
  getRequiredCapability,
  InvocationScopeDeniedError,
} from "../../../packages/plugins/sdk/src/host-client-factory.js";
import { buildHostServices, COSTS_BY_USER_PLUGIN_KEYS } from "../services/plugin-host-services.js";
import { pluginCapabilityValidator } from "../services/plugin-capability-validator.js";
import { costService } from "../services/costs.js";
import { HttpError } from "../errors.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * PAR-20142 (plan PAR-20114 T1, Q14): `ctx.costs.byUserProject` behind the same gate as
 * `ctx.costs.byUser` (`costs.by-user.read` + COSTS_BY_USER_PLUGIN_KEYS), through the real SDK
 * gate and the real host service, on a real database. Copied from
 * plugin-costs-by-user-host.test.ts; that file's repo scan already keeps every plugin but
 * Cockpit from declaring `costs.by-user.read`, the only capability this method needs.
 */

const CAPABILITY = "costs.by-user.read";

describe("costs.byUserProject fixed list", () => {
  it("needs costs.by-user.read, in the SDK gate and the server validator, and nothing else grants it", () => {
    expect(getRequiredCapability("costs.byUserProject")).toBe(CAPABILITY);
    expect(pluginCapabilityValidator().getRequiredCapabilities("costs.byUserProject")).toEqual([CAPABILITY]);
  });

  it("the host's runtime allowlist is Cockpit only", () => {
    expect([...COSTS_BY_USER_PLUGIN_KEYS]).toEqual(["partnersinbiz.cockpit"]);
  });
});

const support = await getEmbeddedPostgresTestSupport();

describe("costs.byUserProject host database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

function eventBusStub() {
  return { forPlugin: () => ({ emit: vi.fn(), subscribe: vi.fn(), clear: vi.fn() }) } as never;
}

(support.supported ? describe : describe.skip)("costs.byUserProject host method", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let companyId = "";
  let otherCompanyId = "";
  let projectId = "";
  const alice = `alice-${randomUUID()}`;
  const bob = `bob-${randomUUID()}`;
  const inWindow = new Date("2026-11-15T12:00:00.000Z");
  const disposers: Array<() => void> = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-costs-by-user-project-");
    db = createDb(tempDb.connectionString);
    const prefix = randomUUID().slice(0, 4).toUpperCase();
    const [a, b] = await db.insert(companies).values([
      { name: "Costs A", issuePrefix: `PA${prefix}` },
      { name: "Costs B", issuePrefix: `PB${prefix}` },
    ]).returning();
    companyId = a!.id;
    otherCompanyId = b!.id;
    const [project] = await db.insert(projects).values({ companyId, name: "Alpha" }).returning();
    projectId = project!.id;
    const now = new Date();
    await db.insert(authUsers).values([alice, bob].map((id) => ({ id, name: id.split("-")[0]!, email: `${id}@example.test`, emailVerified: true, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: alice, status: "active", membershipRole: "member" },
      { companyId: otherCompanyId, principalType: "user", principalId: bob, status: "active", membershipRole: "member" },
    ]);
    const [agentA, agentB] = await db.insert(agents).values([
      { companyId, name: "Worker A", adapterType: "process", adapterConfig: {} },
      { companyId: otherCompanyId, name: "Worker B", adapterType: "process", adapterConfig: {} },
    ]).returning();
    const [runA, runB] = await db.insert(heartbeatRuns).values([
      { companyId, agentId: agentA!.id, status: "succeeded", responsibleUserId: alice },
      { companyId: otherCompanyId, agentId: agentB!.id, status: "succeeded", responsibleUserId: bob },
    ]).returning();
    const cost = (company: string, agentId: string, heartbeatRunId: string, costCents: number, occurredAt: Date, project: string | null = null) => ({
      companyId: company, agentId, heartbeatRunId, projectId: project, provider: "anthropic", biller: "anthropic", billingType: "metered_api", model: "claude",
      costCents, inputTokens: 100, cachedInputTokens: 0, outputTokens: 20, occurredAt,
    });
    await db.insert(costEvents).values([
      cost(companyId, agentA!.id, runA!.id, 300, inWindow, projectId),
      cost(companyId, agentA!.id, runA!.id, 120, new Date("2026-11-05T12:00:00.000Z"), projectId),
      cost(otherCompanyId, agentB!.id, runB!.id, 9_999, inWindow),
      // Current month, so the default range (no from/to) has rows too.
      cost(companyId, agentA!.id, runA!.id, 40, now, projectId),
    ]);
  }, 120_000);

  afterAll(async () => {
    for (const dispose of disposers) dispose();
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  function handler(capabilities: string[] = [CAPABILITY], pluginKey = "partnersinbiz.cockpit") {
    const pluginId = `plugin-row-${pluginKey}`;
    const services = buildHostServices(db, pluginId, pluginKey, eventBusStub());
    disposers.push(() => services.dispose());
    return createHostClientHandlers({ pluginId, capabilities: capabilities as never, services })["costs.byUserProject"];
  }

  const scope = () => ({ invocationScope: { companyId } });
  const refusal = async (promise: Promise<unknown>) => {
    const err = await promise.then(() => null, (error: unknown) => error);
    expect(err).toBeInstanceOf(HttpError);
    return err as HttpError;
  };

  it("requires costs.by-user.read; costs.read does not grant it", async () => {
    await expect(handler([])({ companyId }, scope())).rejects.toBeInstanceOf(CapabilityDeniedError);
    await expect(handler(["costs.read", "companies.read"])({ companyId }, scope())).rejects.toBeInstanceOf(CapabilityDeniedError);
  });

  it("refuses a plugin outside the runtime allowlist even when it declares costs.by-user.read", async () => {
    const hostileKeys = [
      "acme.zip-upload", "partnersinbiz.studio", "partnersinbiz.cockpit.evil", "evil.partnersinbiz.cockpit",
      "PARTNERSINBIZ.COCKPIT", " partnersinbiz.cockpit", "partnersinbiz.cockpit ", "partnersinbiz-cockpit", "pib.cockpit", "",
    ];
    for (const pluginKey of hostileKeys) {
      const err = await refusal(handler([CAPABILITY], pluginKey)({ companyId }, scope()));
      expect(err.status).toBe(403);
    }
    const allowed = await handler([CAPABILITY], "partnersinbiz.cockpit")({ companyId }, scope());
    expect(allowed.members.rows.some((row) => row.userId === alice)).toBe(true);
  });

  it("refuses another company, a call with no invocation company, and a call with no companyId", async () => {
    const byUserProject = handler();
    await expect(byUserProject({ companyId: otherCompanyId }, scope())).rejects.toBeInstanceOf(InvocationScopeDeniedError);
    await expect(byUserProject({ companyId }, {})).rejects.toBeInstanceOf(InvocationScopeDeniedError);
    await expect(byUserProject({ companyId: otherCompanyId }, {})).rejects.toBeInstanceOf(InvocationScopeDeniedError);
    await expect(byUserProject({} as never, scope())).rejects.toBeInstanceOf(InvocationScopeDeniedError);
    await expect(byUserProject({ companyId }, { invalidInvocationScope: true } as never)).rejects.toBeInstanceOf(InvocationScopeDeniedError);
  });

  it("returns the service's report for a bounded range", async () => {
    const result = await handler()({ companyId, from: "2026-11-10", to: "2026-11-20T00:00:00.000Z" }, scope());
    const expected = await costService(db).byUserProject(companyId, { from: new Date("2026-11-10"), to: new Date("2026-11-20T00:00:00.000Z") });
    expect(result).toEqual(expected);
    expect(result.members.rows.find((row) => row.userId === alice)?.costCents).toBe(300);
    expect(result.projects).toEqual([expect.objectContaining({ userId: alice, projectId, projectName: "Alpha", costCents: 300, runCount: 1 })]);
    expect(result.projectPrior).toEqual([{ projectId, projectName: "Alpha", costCents: 120, costCentsExact: "120.0000000" }]);
    expect(result.members.rows.some((row) => row.userId === bob)).toBe(false);
  });

  it("returns the service's report for the default range (current UTC month)", async () => {
    const result = await handler()({ companyId }, scope());
    expect(result).toEqual(await costService(db).byUserProject(companyId, undefined));
    expect(result.members.rows.find((row) => row.userId === alice)?.costCents).toBe(40);
    expect(result.projects.find((row) => row.userId === alice)?.costCents).toBe(40);
  });

  it("refuses dates the route refuses (422)", async () => {
    const byUserProject = handler();
    expect((await refusal(byUserProject({ companyId, from: "last week" }, scope()))).status).toBe(422);
    expect((await refusal(byUserProject({ companyId, to: "2026-11-20T00:00:00" }, scope()))).status).toBe(422);
    expect((await refusal(byUserProject({ companyId, from: "2026-11-20", to: "2026-11-10" }, scope()))).status).toBe(422);
  });
});
