/**
 * SEO approvals about his companies (G11, PAR-15255 3.5), driven through the shipped path: the kit's
 * propose-experiment, the plugin's own growth env (real Postgres, real CRM copy with `managers`), its approval port
 * and the kit's `openApprovalIssue`, asserting the assignee of the issue the host receives. The actor shapes are the
 * GrowthActor the plugin's guard builds for a person's session, an agent key with no person and a run for the owner.
 * The server's HTTP auth middleware (agent key, run JWT) is not reachable from a plugin test: the T10 live run covers it.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { copyClientApproverUserId, proposeExperiment, type GrowthActor } from "@partnersinbiz/pib-plugin-kit";
import { NAMESPACE as NS } from "../src/namespace.js";
import { SEO_APPROVAL_CLASSES, seoGrowthEnv } from "../src/growth-host.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";
import { JAN, OWNER, approvalHost, clientApproverCtx } from "./helpers/client-approver-ctx.js";

const available = await embeddedAvailable();
let pg: PgHarness;
let n = 0;
beforeAll(async () => {
  if (available) pg = await startPg();
}, 120_000);
afterAll(async () => {
  if (available) await pg?.stop();
});

const proposal = { hypothesis: "A question lifts replies", hypothesisType: "hook:question", variable: "Opening line", arms: [{ key: "control", description: "statement" }, { key: "variant", description: "question" }] };
const ACTORS = (companyId: string): Array<[string, GrowthActor]> => [
  ["session user", { companyId, userId: "user-session", agentId: null, isAgent: false }],
  ["agent key, no person", { companyId, userId: null, agentId: "agent-1", isAgent: true }],
  ["run for the owner", { companyId, userId: OWNER, agentId: "agent-1", isAgent: true }],
];

async function world(options: Parameters<typeof approvalHost>[1] = {}) {
  const companyId = "co-1";
  const suffix = `${(n += 1)}`;
  const host = approvalHost(pg.ctx, options);
  const ctx = host.ctx;
  const q = (sql: string, params: unknown[]) => pg.client.query(sql, params);
  const acme = `acme-${suffix}`, other = `other-${suffix}`, ada = `ada-${suffix}`;
  for (const [id, owner] of [[acme, JAN], [other, OWNER]] as const) {
    await q(`INSERT INTO ${NS}.crm_companies (id, company_id, name, updated_at, managers) VALUES ($1, $2, $3, now(), $4::jsonb)`, [id, companyId, id, JSON.stringify({ ownerUserId: owner, managerUserIds: [] })]);
  }
  await q(`INSERT INTO ${NS}.crm_contacts (id, company_id, name, account_ids, updated_at) VALUES ($1, $2, 'Ada', ARRAY[$3]::text[], now())`, [ada, companyId, acme]);
  await q(`DELETE FROM ${NS}.growth_programs WHERE company_id = $1`, [companyId]);
  const run = async (actor: GrowthActor, client: string | null) => {
    const before = host.created.length;
    await proposeExperiment({ ...(seoGrowthEnv(ctx, companyId)) }, actor, { ...proposal, ...(client ? { client } : {}) });
    return host.created.slice(before).map((i) => i.assigneeUserId ?? null);
  };
  return { ...host, ids: { acme, other, ada }, run, ctx };
}

describe.skipIf(!available)("SEO weekly growth approval", () => {
  for (const label of ["session user", "agent key, no person", "run for the owner"]) {
    it(`a his kind for his company goes to him, for company C and own work to the owner (${label})`, async () => {
      const w = await world();
      const actor = ACTORS("co-1").find(([name]) => name === label)![1];
      expect(await w.run(actor, `company:${w.ids.acme}`)).toEqual([JAN]);
      await pg.client.query(`DELETE FROM ${NS}.growth_experiments WHERE company_id = $1`, ["co-1"]);
      await pg.client.query(`DELETE FROM ${NS}.growth_programs WHERE company_id = $1`, ["co-1"]);
      expect(await w.run(actor, `company:${w.ids.other}`)).toEqual([OWNER]);
      await pg.client.query(`DELETE FROM ${NS}.growth_experiments WHERE company_id = $1`, ["co-1"]);
      await pg.client.query(`DELETE FROM ${NS}.growth_programs WHERE company_id = $1`, ["co-1"]);
      expect(await w.run(actor, null)).toEqual([OWNER]);
    });
  }

  it("a contact of his company is his too", async () => {
    const w = await world();
    expect(await w.run(ACTORS("co-1")[1]![1], `contact:${w.ids.ada}`)).toEqual([JAN]);
  });

  it.each([["off"], ["report"], [null]] as const)("switch %s: the owner, as today", async (mode) => {
    const w = await world({ mode });
    expect(await w.run(ACTORS("co-1")[0]![1], `company:${w.ids.acme}`)).toEqual([OWNER]);
  });

  it("a manager the host refuses falls back to the owner route, not to nobody", async () => {
    const w = await world({ refuse: [JAN] });
    expect(await w.run(ACTORS("co-1")[0]![1], `company:${w.ids.acme}`)).toEqual([OWNER]);
  });

  it("an admin who manages the company keeps the owner route (not a limited member)", async () => {
    const w = await world({ jan: { role: "admin" } });
    expect(await w.run(ACTORS("co-1")[0]![1], `company:${w.ids.acme}`)).toEqual([OWNER]);
  });
});

describe.skipIf(!available)("SEO weekly growth review: the restricted manager is the responsible person (PAR-20133)", () => {
  const responsible = (w: Awaited<ReturnType<typeof world>>) => w.created.map((i) => ({ assignee: i.assigneeUserId ?? null, responsibleUserId: i.responsibleUserId ?? null, systemOpened: i.systemOpened ?? null }));
  const ACTOR = (): GrowthActor => ({ companyId: "co-1", userId: null, agentId: "agent-1", isAgent: true });

  it("a client managed by the restricted member: he is responsible and assignee", async () => {
    const w = await world();
    await w.run(ACTOR(), `company:${w.ids.acme}`);
    expect(responsible(w)).toEqual([{ assignee: JAN, responsibleUserId: JAN, systemOpened: true }]);
    expect(w.created[0]).not.toHaveProperty("projectId");
  });

  it("no client: today's input and the review is still created", async () => {
    const w = await world();
    await w.run(ACTOR(), null);
    expect(responsible(w)).toEqual([{ assignee: OWNER, responsibleUserId: null, systemOpened: null }]);
  });

  it("a client the owner manages: the owner, no responsible person", async () => {
    const w = await world();
    await w.run(ACTOR(), `company:${w.ids.other}`);
    expect(responsible(w)).toEqual([{ assignee: OWNER, responsibleUserId: null, systemOpened: null }]);
  });

  it.each([["off"], ["report"]] as const)("mode %s: today's input and the review is still created", async (mode) => {
    const w = await world({ mode });
    await w.run(ACTOR(), `company:${w.ids.acme}`);
    expect(responsible(w)).toEqual([{ assignee: OWNER, responsibleUserId: null, systemOpened: null }]);
  });

  it("the managers lookup throwing: today's input and the review is still created", async () => {
    const w = await world();
    (w.ctx.access as unknown as { members: { list: () => Promise<never> } }).members.list = async () => { throw new Error("members down"); };
    await w.run(ACTOR(), `company:${w.ids.acme}`);
    expect(responsible(w)).toEqual([{ assignee: OWNER, responsibleUserId: null, systemOpened: null }]);
  });
});

describe("SEO kind classes, every kind of the real tables", () => {
  const ask = (kind: string) =>
    copyClientApproverUserId(clientApproverCtx(), "plugin_x", { companyId: "co-1", kind, classes: SEO_APPROVAL_CLASSES, scope: { kind: "company", id: "acme" } });
  it.each(SEO_APPROVAL_CLASSES.his.map((k) => [k]))("his kind %s about his company goes to him", async (kind) => {
    expect(await ask(kind)).toBe(JAN);
  });
  it.each([...SEO_APPROVAL_CLASSES.owner, "never-listed-kind"].map((k) => [k]))("owner or unlisted kind %s goes to the owner", async (kind) => {
    expect(await ask(kind)).toBeNull();
  });
});
