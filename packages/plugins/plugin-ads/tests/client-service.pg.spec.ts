/**
 * The ads-service gate at each of its call sites (PAR-22251), through the tools: a client without the service is refused, and so is everybody when
 * the CRM copy cannot be read. Nothing is written either way. The same call for a client with the service works.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { table } from "../src/db.js";
import { embeddedAvailable, startPg, type Pg } from "./helpers/pg.js";
import { CHANGE_BUDGET, syncedAccount } from "./helpers/scenario.js";
import { ADS_AGENT, COMPANY, OWNER, world, type World } from "./helpers/world.js";

const available = await embeddedAvailable();
let pg: Pg;
beforeAll(async () => {
  if (available) pg = await startPg();
}, 120_000);
afterAll(async () => {
  if (available) await pg?.stop();
});

const WITH = "company:acme";
const WITHOUT = "company:noads";
const TABLES = ["scopes", "ad_accounts", "proposals", "ad_briefs", "brief_sources", "ad_learnings", "audit"];

describe.skipIf(!available)("the ads-service gate, per call site", () => {
  let w: World;
  let calls: Record<string, (scope: string) => Record<string, unknown>>;
  const tool = (name: string, scope: string) => w.harness.executeTool<{ data?: unknown; error?: string }>(name, calls[name]!(scope), { companyId: COMPANY, agentId: ADS_AGENT, runId: "run-1", projectId: "proj-1" });
  const counts = async () => Object.fromEntries(await Promise.all(TABLES.map(async (name) => [name, ((await pg.client.query(`SELECT count(*)::int AS n FROM ${table(w.ctx, name)}`)).rows as Array<{ n: number }>)[0]!.n])));

  beforeEach(async () => {
    await pg.reset();
    w = await world(pg);
    for (const [id, services] of [["acme", ["ads"]], ["noads", ["seo"]]] as const) {
      await w.harness.emit("plugin.partnersinbiz.crm.company.upserted", { id, name: id, domain: null, lifecycle: null, services, updatedAt: "2026-10-01T00:00:00Z", managers: { ownerUserId: OWNER, managerUserIds: [] } }, { companyId: COMPANY });
    }
    // Both clients already have an account (the service was on once), so only the gate can stop a proposal.
    const accounts: Record<string, string> = {};
    for (const scope of [WITH, WITHOUT]) accounts[scope] = (await syncedAccount(w, { scope, externalId: `ext-${scope}` })).accountId;
    const { connectionId } = await w.account({ externalId: "ext-own" });
    w.mock.accounts = [{ externalId: "ext-new", name: "New", currency: "ZAR", timezone: "UTC", status: "active" }];
    calls = {
      "register-ad-account": (client) => ({ client, connectionId, externalId: "ext-new" }),
      "propose-ad-change": (client) => {
        const { scopeKey: _own, ...change } = CHANGE_BUDGET(accounts[client]!, "c1", 9000);
        return { ...change, client };
      },
      "create-ad-brief": (client) => ({ client, title: "Spring", goal: "20 leads" }),
      "save-ad-preference": (client) => ({ client, text: "No stock photos" }),
    };
  });

  describe.each(["register-ad-account", "propose-ad-change", "create-ad-brief", "save-ad-preference"])("%s", (name) => {
    it("works for a client with the service", async () => {
      const out = await tool(name, WITH);
      expect(out.error).toBeUndefined();
      expect(out.data).toBeTruthy();
    });

    it("refuses a client without it, and writes nothing", async () => {
      const before = await counts();
      expect((await tool(name, WITHOUT)).error).toMatch(/Paid ads is not enabled for noads/);
      expect(await counts()).toEqual(before);
    });

    it("writes nothing when the CRM copy cannot be read, even for a client with the service", async () => {
      const before = await counts();
      let failed = 0;
      const query: Pg["db"]["query"] = async (sql, params) => {
        if (/SELECT services FROM/.test(sql)) {
          failed += 1;
          throw new Error("crm read failed");
        }
        return pg.db.query(sql, params);
      };
      (w.ctx as unknown as { db: Pg["db"] }).db = { ...pg.db, query };
      const out = await tool(name, WITH).catch((err: unknown) => ({ error: String(err), data: undefined }));
      expect(out.error).toBeTruthy();
      expect(failed).toBe(1);
      expect(await counts()).toEqual(before);
    });
  });
});
