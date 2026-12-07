import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, costEvents, createDb, financeEvents, heartbeatRuns } from "@paperclipai/db";
import {
  CapabilityDeniedError,
  createHostClientHandlers,
  InvocationScopeDeniedError,
} from "../../../packages/plugins/sdk/src/host-client-factory.js";
import { buildHostServices, COSTS_BY_USER_PLUGIN_KEYS } from "../services/plugin-host-services.js";
import { costService } from "../services/costs.js";
import { HttpError } from "../errors.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * PAR-16298 (plan PAR-16281 D4, Stage 7 core): `ctx.costs.byUser` behind `costs.by-user.read`,
 * through the real SDK gate and the real host service, on a real database.
 */

const CAPABILITY = "costs.by-user.read";

/**
 * The plugins allowed to declare `costs.by-user.read`, by folder under packages/plugins/.
 * The report is every member's spend; only Cockpit shows it, behind its own owner check.
 * Adding a plugin here is a product decision (PAR-16278), not a code fix.
 */
const ALLOWED_TO_DECLARE = ["plugin-cockpit"];

const pluginsRoot = fileURLToPath(new URL("../../../packages/plugins/", import.meta.url));
// The SDK defines the capability; it is not a plugin that declares it.
const NOT_PLUGINS = new Set(["sdk", "node_modules", "dist"]);

/** Every non-test source file of one plugin folder (dist, node_modules and tests excluded). */
function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    if (name === "tests" || name === "test" || name === "__tests__") continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) found.push(...sourceFiles(full));
    else if (/\.(ts|tsx|js|mjs|cjs|json)$/.test(name) && !/\.(test|spec)\.[a-z]+$/.test(name)) found.push(full);
  }
  return found;
}

/** Plugin folders whose source names the capability anywhere (a manifest, a constant it spreads, a JSON). */
function foldersDeclaring(sources: Array<{ folder: string; source: string }>): string[] {
  const declaring = new Set<string>();
  for (const { folder, source } of sources) if (source.includes(CAPABILITY)) declaring.add(folder);
  return [...declaring].sort();
}

function repoPluginSources(): Array<{ folder: string; source: string }> {
  const out: Array<{ folder: string; source: string }> = [];
  for (const folder of readdirSync(pluginsRoot)) {
    const full = path.join(pluginsRoot, folder);
    if (NOT_PLUGINS.has(folder) || folder.startsWith(".") || !statSync(full).isDirectory()) continue;
    for (const file of sourceFiles(full)) out.push({ folder, source: readFileSync(file, "utf8") });
  }
  return out;
}

describe("costs.by-user.read fixed list", () => {
  it("no plugin outside the fixed list declares costs.by-user.read", () => {
    const outside = foldersDeclaring(repoPluginSources()).filter((folder) => !ALLOWED_TO_DECLARE.includes(folder));
    expect(outside).toEqual([]);
  });

  it("the fixed list is Cockpit only, in the repo scan and in the host's runtime allowlist", () => {
    expect(ALLOWED_TO_DECLARE).toEqual(["plugin-cockpit"]);
    expect([...COSTS_BY_USER_PLUGIN_KEYS]).toEqual(["partnersinbiz.cockpit"]);
  });

  it("the scan sees a declaration, so the guard cannot pass by missing one", () => {
    const fake = [
      { folder: "plugin-cockpit", source: `capabilities: ["${CAPABILITY}"]` },
      { folder: "plugin-studio", source: `export const caps = ['metrics.write', '${CAPABILITY}'] as const;` },
      { folder: "plugin-seo", source: `capabilities: ["costs.read"]` },
    ];
    expect(foldersDeclaring(fake).filter((folder) => !ALLOWED_TO_DECLARE.includes(folder))).toEqual(["plugin-studio"]);
    expect(repoPluginSources().length).toBeGreaterThan(50);
  });
});

const support = await getEmbeddedPostgresTestSupport();

describe("costs.byUser host database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

function eventBusStub() {
  return { forPlugin: () => ({ emit: vi.fn(), subscribe: vi.fn(), clear: vi.fn() }) } as never;
}

(support.supported ? describe : describe.skip)("costs.byUser host method", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let companyId = "";
  let otherCompanyId = "";
  const alice = `alice-${randomUUID()}`;
  const bob = `bob-${randomUUID()}`;
  const inWindow = new Date("2026-11-15T12:00:00.000Z");
  const disposers: Array<() => void> = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-plugin-costs-by-user-");
    db = createDb(tempDb.connectionString);
    const prefix = randomUUID().slice(0, 4).toUpperCase();
    const [a, b] = await db.insert(companies).values([
      { name: "Costs A", issuePrefix: `CA${prefix}` },
      { name: "Costs B", issuePrefix: `CB${prefix}` },
    ]).returning();
    companyId = a!.id;
    otherCompanyId = b!.id;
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
    const cost = (company: string, agentId: string, heartbeatRunId: string, costCents: number, occurredAt: Date) => ({
      companyId: company, agentId, heartbeatRunId, provider: "anthropic", biller: "anthropic", billingType: "metered_api", model: "claude",
      costCents, inputTokens: 100, cachedInputTokens: 0, outputTokens: 20, occurredAt,
    });
    await db.insert(costEvents).values([
      cost(companyId, agentA!.id, runA!.id, 300, inWindow),
      cost(companyId, agentA!.id, runA!.id, 120, new Date("2026-11-05T12:00:00.000Z")),
      cost(otherCompanyId, agentB!.id, runB!.id, 9_999, inWindow),
      // Current month, so the default range (no from/to) has rows too.
      cost(companyId, agentA!.id, runA!.id, 40, now),
    ]);
    await db.insert(financeEvents).values({
      companyId, biller: "higgsfield", eventKind: "inference_charge", direction: "debit", amountCents: 250, currency: "USD",
      estimated: true, occurredAt: inWindow, responsibleUserId: alice,
    });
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
    return createHostClientHandlers({ pluginId, capabilities: capabilities as never, services })["costs.byUser"];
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

  // PAR-16728. Mutation check: deleting the COSTS_BY_USER_PLUGIN_KEYS check in
  // plugin-host-services.ts makes the non-allowlisted calls below resolve, and this test fails.
  it("refuses a plugin outside the runtime allowlist even when it declares costs.by-user.read", async () => {
    const hostileKeys = [
      "acme.zip-upload", "partnersinbiz.studio", "partnersinbiz.cockpit.evil", "evil.partnersinbiz.cockpit",
      "PARTNERSINBIZ.COCKPIT", " partnersinbiz.cockpit", "partnersinbiz.cockpit ", "partnersinbiz-cockpit", "pib.cockpit", "",
    ];
    for (const pluginKey of hostileKeys) {
      const err = await refusal(handler([CAPABILITY], pluginKey)({ companyId }, scope()));
      expect(err.status).toBe(403);
    }
    // Cockpit, the one allowlisted key, gets the report.
    const allowed = await handler([CAPABILITY], "partnersinbiz.cockpit")({ companyId }, scope());
    expect(allowed.rows.some((row) => row.userId === alice)).toBe(true);
  });

  it("refuses another company, a call with no invocation company, and a call with no companyId", async () => {
    const byUser = handler();
    await expect(byUser({ companyId: otherCompanyId }, scope())).rejects.toBeInstanceOf(InvocationScopeDeniedError);
    await expect(byUser({ companyId }, {})).rejects.toBeInstanceOf(InvocationScopeDeniedError);
    await expect(byUser({ companyId: otherCompanyId }, {})).rejects.toBeInstanceOf(InvocationScopeDeniedError);
    await expect(byUser({} as never, scope())).rejects.toBeInstanceOf(InvocationScopeDeniedError);
    await expect(byUser({ companyId }, { invalidInvocationScope: true } as never)).rejects.toBeInstanceOf(InvocationScopeDeniedError);
  });

  it("returns the service's report for a bounded range", async () => {
    const result = await handler()({ companyId, from: "2026-11-10", to: "2026-11-20T00:00:00.000Z" }, scope());
    const expected = await costService(db).byUser(companyId, { from: new Date("2026-11-10"), to: new Date("2026-11-20T00:00:00.000Z") });
    expect(result).toEqual(expected);
    const aliceRow = result.rows.find((row) => row.userId === alice);
    expect(aliceRow?.costCents).toBe(300);
    expect(result.rows.some((row) => row.userId === bob)).toBe(false);
  });

  it("returns the service's report for the default range (current UTC month)", async () => {
    const result = await handler()({ companyId }, scope());
    expect(result).toEqual(await costService(db).byUser(companyId, undefined));
    expect(result.rows.find((row) => row.userId === alice)?.costCents).toBe(40);
  });

  it("refuses dates the route refuses (422)", async () => {
    const byUser = handler();
    expect((await refusal(byUser({ companyId, from: "last week" }, scope()))).status).toBe(422);
    expect((await refusal(byUser({ companyId, to: "2026-11-20T00:00:00" }, scope()))).status).toBe(422);
    expect((await refusal(byUser({ companyId, from: "2026-11-20", to: "2026-11-10" }, scope()))).status).toBe(422);
  });
});
