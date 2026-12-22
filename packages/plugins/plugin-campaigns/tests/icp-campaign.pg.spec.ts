/**
 * W1-14 (PAR-20835, plan PAR-20807 rev 3, 5.1 and 5.5; proof S3): a campaign built from an ICP, Prospecting's
 * request/reply route, and the person-only `pool_policy`. Real Postgres; the worker's real setup, its real action
 * route (access guard and handler) and tool route, with the actor shapes the host builds (`routes/plugins.ts`
 * `performActionActorContext`): a person's session (type user), an agent key (type agent, no run) and a run JWT
 * (type agent, a run id). The server-side proof of the same actors through the HTTP route is
 * `server/src/__tests__/campaigns-pool-policy-real-route.test.ts`.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestHarness, type TestHarness } from "@paperclipai/plugin-sdk/testing";
import { CAMPAIGNS_ROUTE_EVENTS, PIB_PLUGINS, savePreferences } from "@partnersinbiz/pib-plugin-kit";
import { intersectWithRules, parsePoolPolicy } from "../src/icp-campaign.js";
import manifest from "../src/manifest.js";
import { NAMESPACE } from "../src/namespace.js";
import { campaignsPreferences } from "../src/preferences.js";
import { CAMPAIGN_TOOLS } from "../src/tools.js";
import { trancheApprovals } from "../src/tranche-approval.js";
import plugin from "../src/worker.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const N = NAMESPACE;
const A = "b2b8f471-edba-4d05-abce-f15e99a94d9a";
const B = "0b7d5c1e-2f4a-4c3b-9d8e-1a2b3c4d5e6f";
const OWNER = "user-owner";
const MEMBER = "user-member";
const AGENT = "agent-nia";

describe("pool policy rules (pure)", () => {
  it("countries are intersected with the rules: a blocked country is dropped, never added", () => {
    expect(intersectWithRules(["DE", "FR", "GB", "US", "ZA"], {})).toEqual({ kept: ["GB", "US", "ZA"], dropped: ["DE", "FR"] });
    // An owner row that opened FR keeps it; one that blocked US drops it; DE stays shut whatever a row says.
    expect(intersectWithRules(["DE", "FR", "US"], { FR: "corporate_only", US: "blocked", DE: "opt_out" })).toEqual({ kept: ["FR"], dropped: ["DE", "US"] });
  });

  it("parses and merges over the current policy; bad values are refused", () => {
    expect(parsePoolPolicy({ minFit: 60, allowedCountries: ["za", "ZA", "gb"] }, null)).toEqual({ minFit: 60, trancheSize: null, dailyCap: null, allowedCountries: ["GB", "ZA"] });
    expect(parsePoolPolicy({ dailyCap: "20" }, { minFit: 60, trancheSize: 25, allowedCountries: ["ZA"] })).toEqual({ minFit: 60, trancheSize: 25, dailyCap: 20, allowedCountries: ["ZA"] });
    expect(() => parsePoolPolicy({ minFit: 101 }, null)).toThrow(/minFit must be a whole number from 0 to 100/);
    expect(() => parsePoolPolicy({ trancheSize: 0 }, null)).toThrow(/trancheSize/);
    expect(() => parsePoolPolicy({ allowedCountries: ["South Africa"] }, null)).toThrow(/two-letter/);
  });

  it("no agent tool can carry a pool policy", () => {
    for (const tool of CAMPAIGN_TOOLS) {
      const props = Object.keys((tool.parametersSchema as { properties?: Record<string, unknown> }).properties ?? {});
      expect(props.filter((p) => /pool/i.test(p)), tool.name).toEqual([]);
    }
  });
});

describe.skipIf(!available)("ICP campaigns, the Prospecting route and the pool policy (postgres)", () => {
  let h: PgHarness;
  beforeAll(async () => {
    h = await startPg();
  }, 60_000);
  afterAll(async () => {
    await h?.stop();
  });
  const q = (sql: string, params: unknown[] = []) => h.client.query(sql, params);

  let harness: TestHarness;
  let emit: { mock: { calls: unknown[][] }; mockClear(): void };
  beforeEach(async () => {
    await h.reset();
    harness = createTestHarness({ manifest, config: { timezone: "UTC", publicBaseUrl: "https://paperclip.test" } });
    const at = new Date().toISOString();
    const member = (companyId: string, userId: string, role: string) => ({ id: `m-${companyId}-${userId}`, companyId, principalType: "user", principalId: userId, status: "active", membershipRole: role, grants: [], createdAt: at, updatedAt: at }) as never;
    harness.seed({
      companies: [{ id: A, issuePrefix: "PIB", name: "PiB" } as never, { id: B, issuePrefix: "ACM", name: "Acme" } as never],
      agents: [{ id: AGENT, companyId: A, name: AGENT, status: "idle" } as never],
      accessMembers: [member(A, OWNER, "owner"), member(A, MEMBER, "member")],
    });
    (harness.ctx as unknown as { db: unknown }).db = h.ctx.db;
    emit = vi.spyOn(harness.ctx.events, "emit") as unknown as typeof emit;
    await plugin.definition.setup(harness.ctx);
  });

  const ACTORS = {
    session: { type: "user", userId: MEMBER, agentId: null },
    agentKey: { type: "agent", userId: null, agentId: AGENT, runId: null, onBehalfOfUserId: OWNER },
    runJwt: { type: "agent", userId: null, agentId: AGENT, runId: "run-1", onBehalfOfUserId: OWNER },
  } as const;
  const act = <T = Record<string, unknown>>(key: string, params: Record<string, unknown>, actor: Record<string, unknown>, companyId = A) =>
    harness.performAction<T>(key, params, { companyId, actor } as never);
  const tool = <T = Record<string, unknown>>(name: string, params: Record<string, unknown>) =>
    harness.executeTool<T>(name, params, { companyId: A, agentId: AGENT, runId: "run-1", projectId: "proj-1" } as never);
  const campaigns = async (companyId = A) =>
    (await q(`SELECT id, name, status, autopilot_mode, icp_id, owner_user_id, owner_agent_id, launched_at, approval_issue_id, pool_policy FROM ${N}.campaigns WHERE company_id = $1 ORDER BY created_at, id`, [companyId])).rows as Array<Record<string, unknown>>;
  const request = async (caller: string, payload: Record<string, unknown>, companyId = A) => {
    emit.mockClear();
    await harness.emit(`plugin.${caller}.${CAMPAIGNS_ROUTE_EVENTS.draftRequested}`, payload, { companyId });
    return emit.mock.calls.filter((c) => c[0] === CAMPAIGNS_ROUTE_EVENTS.draftCreated || c[0] === CAMPAIGNS_ROUTE_EVENTS.draftFailed).map((c) => ({ name: c[0], companyId: c[1], payload: c[2] as Record<string, unknown> }));
  };

  it("canary: one ICP gives one draft campaign with icp_id, mode safe, not launched; asking again returns it", async () => {
    const requestId = randomUUID();
    const [reply] = await request(PIB_PLUGINS.prospecting, { requestId, name: "Cape Town accountants", icpId: "icp-1" });
    const rows = await campaigns();
    expect(rows).toEqual([expect.objectContaining({ name: "Cape Town accountants", status: "draft", autopilot_mode: "safe", icp_id: "icp-1", owner_user_id: null, owner_agent_id: null, launched_at: null, approval_issue_id: null, pool_policy: null })]);
    expect(reply).toEqual({ name: CAMPAIGNS_ROUTE_EVENTS.draftCreated, companyId: A, payload: { requestId, campaign: { id: rows[0]!.id, status: "draft", autopilotMode: "safe", icpId: "icp-1", existing: false } } });

    const [again] = await request(PIB_PLUGINS.prospecting, { requestId: randomUUID(), name: "Other name", icpId: "icp-1" });
    expect(again!.payload.campaign).toMatchObject({ id: rows[0]!.id, existing: true });
    expect(await campaigns()).toHaveLength(1);
    // Nothing was enrolled or sent.
    expect((await q(`SELECT count(*)::int AS n FROM ${N}.campaign_enrollments`)).rows).toEqual([{ n: 0 }]);
    expect((await q(`SELECT count(*)::int AS n FROM ${N}.outbox`)).rows).toEqual([{ n: 0 }]);
  });

  it("the route hears only allow-listed callers, scopes by the host's company, and refuses a bad request", async () => {
    expect(await request("partnersinbiz.social", { requestId: randomUUID(), name: "Not allowed", icpId: "icp-1" })).toEqual([]);
    expect(await campaigns()).toEqual([]);
    // The same ICP id in company B is B's own draft; A sees nothing of it.
    await request(PIB_PLUGINS.prospecting, { requestId: randomUUID(), name: "B's", icpId: "icp-1" }, B);
    expect(await campaigns(B)).toHaveLength(1);
    expect(await campaigns(A)).toEqual([]);
    for (const bad of [{ name: "No ICP" }, { icpId: "icp-2" }, { name: "Bad client", icpId: "icp-2", client: "contact:x" }]) {
      const [reply] = await request(PIB_PLUGINS.prospecting, { requestId: randomUUID(), ...bad });
      expect(reply).toMatchObject({ name: CAMPAIGNS_ROUTE_EVENTS.draftFailed, payload: { reason: "invalid_input" } });
    }
    // A brand the CRM does not know: refused with the reason, nothing made.
    const [unknown] = await request(PIB_PLUGINS.prospecting, { requestId: randomUUID(), name: "Brand", icpId: "icp-3", client: "company:nope" });
    expect(unknown).toMatchObject({ name: CAMPAIGNS_ROUTE_EVENTS.draftFailed, payload: { reason: expect.stringMatching(/was not found/) } });
    expect(await campaigns(A)).toEqual([]);
    // No request id: no reply and no draft.
    expect(await request(PIB_PLUGINS.prospecting, { name: "x", icpId: "icp-4" })).toEqual([]);
    expect(await campaigns(A)).toEqual([]);
  });

  it("suppressions.check answers from Campaigns' own list (older than the caller's install)", async () => {
    await tool("suppress-address", { email: "old@hooli.test", reason: "unsubscribe" });
    emit.mockClear();
    const requestId = randomUUID();
    await harness.emit(`plugin.${PIB_PLUGINS.prospecting}.${CAMPAIGNS_ROUTE_EVENTS.suppressionsRequested}`, { requestId, emails: ["old@hooli.test", "new@hooli.test"], senderKey: "own" }, { companyId: A });
    expect(emit.mock.calls.find((c) => c[0] === CAMPAIGNS_ROUTE_EVENTS.suppressionsRead)?.[2]).toEqual({ requestId, suppressed: ["old@hooli.test"] });
  });

  it("W2-13: the tranche approvals route answers the ICP approvals asked for and not refused, per company; a failed read answers failed", async () => {
    const [first] = await request(PIB_PLUGINS.prospecting, { requestId: randomUUID(), name: "UK dental", icpId: "icp-1" });
    await request(PIB_PLUGINS.prospecting, { requestId: randomUUID(), name: "Vets", icpId: "icp-2" });
    const id = (first!.payload.campaign as { id: string }).id;
    await q(`UPDATE ${N}.campaigns SET approval_issue_id = 'issue-1' WHERE id = $1`, [id]);
    const ask = async (companyId: string) => {
      emit.mockClear();
      const requestId = randomUUID();
      await harness.emit(`plugin.${PIB_PLUGINS.prospecting}.${CAMPAIGNS_ROUTE_EVENTS.approvalsRequested}`, { requestId }, { companyId });
      return emit.mock.calls.find((c) => c[0] === CAMPAIGNS_ROUTE_EVENTS.approvalsRead || c[0] === CAMPAIGNS_ROUTE_EVENTS.approvalsFailed)?.slice(0, 3) as [string, string, Record<string, unknown>];
    };
    const [name, companyId, payload] = await ask(A);
    expect([name, companyId, payload.approvals]).toEqual([CAMPAIGNS_ROUTE_EVENTS.approvalsRead, A, [{ icpId: "icp-1", approvalId: "issue-1" }]]);
    expect((await ask(B))[2].approvals).toEqual([]);
    // A plugin not on the caller list is not heard.
    emit.mockClear();
    await harness.emit(`plugin.partnersinbiz.crm.${CAMPAIGNS_ROUTE_EVENTS.approvalsRequested}`, { requestId: randomUUID() }, { companyId: A });
    expect(emit.mock.calls.filter((c) => c[0] === CAMPAIGNS_ROUTE_EVENTS.approvalsRead)).toEqual([]);
    // The read throws: failed, never an empty list.
    const db = harness.ctx.db as unknown as { query: (sql: string, p?: unknown[]) => Promise<unknown[]> };
    const query = db.query;
    db.query = async (sql, p) => { if (sql.includes("approval_issue_id IS NOT NULL")) throw new Error("db down"); return query(sql, p); };
    try {
      const [failedName, , failed] = await ask(A);
      expect([failedName, failed.reason]).toEqual([CAMPAIGNS_ROUTE_EVENTS.approvalsFailed, "db down"]);
    } finally {
      db.query = query;
    }
  });

  it("W2-13: a client's approval stops freezing its ICP once approved; own and own-brand ones freeze until promoted", async () => {
    const made: Record<string, string> = {};
    for (const icp of ["own", "client", "brand", "asked", "done"]) {
      const [r] = await request(PIB_PLUGINS.prospecting, { requestId: randomUUID(), name: icp, icpId: `icp-${icp}` });
      made[icp] = (r!.payload.campaign as { id: string }).id;
    }
    const set = (icp: string, ref: string | null, snapshot: Record<string, unknown>) =>
      q(`UPDATE ${N}.campaigns SET approval_issue_id = $2, client_kind = $3, client_ref = $4, icp_snapshot = $5::jsonb WHERE id = $1`, [made[icp], `issue-${icp}`, ref ? "company" : null, ref, JSON.stringify(snapshot)]);
    const approved = (icp: string) => ({ approvedAt: "2026-12-22T00:00:00Z", approvalIssueId: `issue-${icp}` });
    await q(`INSERT INTO ${N}.crm_companies (id, company_id, name, updated_at) VALUES ('velox-1', $1, 'Velox', now()), ('acme-1', $1, 'Acme', now())`, [A]);
    await set("own", null, approved("own"));
    await set("client", "acme-1", approved("client"));
    await set("brand", "velox-1", approved("brand"));
    await set("asked", "acme-1", approved("older")); // an older approval does not release the one asked for now
    await set("done", null, { ...approved("done"), promotedAt: "2026-12-22T01:00:00Z" });
    const state = harness.ctx.state;
    const saved = await savePreferences(harness.ctx, { companyId: A, actor: { type: "user", userId: "local-board" } }, campaignsPreferences, { ownBrands: "velox-1 Velox" });
    expect(saved.ok).toBe(true);
    const frozen = async () => (await trancheApprovals(harness.ctx, A)).map((a) => a.icpId).sort();
    expect(await frozen()).toEqual(["icp-asked", "icp-brand", "icp-own"]);
    // The brand list cannot be read: a failure, never "no brands" (that would release the brand's ICP).
    const get = state.get;
    state.get = async () => { throw new Error("state down"); };
    try {
      await expect(frozen()).rejects.toThrow("state down");
    } finally {
      state.get = get;
    }
    // Over the limit: a failure, never a cut list.
    await q(`INSERT INTO ${N}.campaigns SELECT (jsonb_populate_record(c, jsonb_build_object('id', gen_random_uuid(), 'icp_id', 'icp-n' || n))).* FROM ${N}.campaigns c, generate_series(1, 500) n WHERE c.id = $1`, [made.own]);
    await expect(frozen()).rejects.toThrow("too_many_approvals");
  });

  it("create-campaign takes icpId (tool and page): a draft in Safe, email steps only; Auto still refused", async () => {
    const made = await tool<{ data?: Record<string, unknown>; error?: string }>("create-campaign", { name: "UK dental", icpId: "icp-uk" });
    const out = (made.data ?? made) as Record<string, unknown>;
    expect(out).toMatchObject({ status: "draft", autopilotMode: "safe", icpId: "icp-uk" });
    expect(await campaigns()).toEqual([expect.objectContaining({ icp_id: "icp-uk", autopilot_mode: "safe", owner_agent_id: AGENT, launched_at: null })]);
    const id = out.id as string;
    expect(JSON.stringify(await tool("add-campaign-step", { campaignId: id, channel: "sms", body: "Hi" }))).toMatch(/email steps only/);
    expect(JSON.stringify(await tool("add-campaign-step", { campaignId: id, channel: "email", subject: "Hello", body: "Hi" }))).not.toMatch(/error/);
    // A person naming Off for an ICP campaign is refused (it starts in Safe); Auto stays refused for everyone.
    await expect(act("campaigns.create-campaign", { name: "x", icpId: "icp-uk", autopilotMode: "off" }, ACTORS.session)).rejects.toThrow(/starts in Safe/);
    await expect(act("campaigns.create-campaign", { name: "x", icpId: "icp-uk", autopilotMode: "full" }, ACTORS.session)).rejects.toThrow(/a person raises it to Auto/);
    expect(JSON.stringify(await tool("create-campaign", { name: "x", icpId: "../etc" }))).toMatch(/icpId must be/);
    // The ICP link never changes on edit.
    expect(JSON.stringify(await tool("update-campaign", { campaignId: id, icpId: "icp-other" }))).toMatch(/does not change/);
    expect(await campaigns()).toHaveLength(1);
  });

  it("S3: the pool policy is a signed-in person's; agent key and run JWT are refused on the action and every tool", async () => {
    const made = await tool<{ data?: Record<string, unknown> }>("create-campaign", { name: "ZA SMEs", icpId: "icp-za" });
    const id = ((made.data ?? made) as Record<string, unknown>).id as string;
    const policy = { campaignId: id, minFit: 60, trancheSize: 25, dailyCap: 20, allowedCountries: ["ZA"] };
    for (const actor of [ACTORS.agentKey, ACTORS.runJwt]) {
      await expect(act("campaigns.pool-policy-save", policy, actor)).rejects.toThrow(/Only a signed-in person/);
    }
    // A "user" the host marks with an agent id is an agent too.
    await expect(act("campaigns.pool-policy-save", policy, { type: "user", userId: MEMBER, agentId: AGENT })).rejects.toThrow(/Only a signed-in person/);
    for (const [name, params] of [["update-campaign", { campaignId: id, poolPolicy: { minFit: 0 } }], ["create-campaign", { name: "y", icpId: "icp-za", poolPolicy: { minFit: 0 } }]] as const) {
      expect(JSON.stringify(await tool(name, params)), name).toMatch(/Only a signed-in person/);
    }
    await expect(act("campaigns.create-campaign", { name: "y", icpId: "icp-za", poolPolicy: { minFit: 0 } }, ACTORS.agentKey)).rejects.toThrow(/Only a signed-in person/);
    expect((await campaigns()).map((r) => r.pool_policy)).toEqual([null]);

    const saved = await act<{ poolPolicy: Record<string, unknown>; droppedCountries: string[] }>("campaigns.pool-policy-save", policy, ACTORS.session);
    expect(saved).toMatchObject({ poolPolicy: { minFit: 60, trancheSize: 25, dailyCap: 20, allowedCountries: ["ZA"], setBy: `user:${MEMBER}` }, droppedCountries: [] });
    expect((await campaigns())[0]!.pool_policy).toMatchObject({ minFit: 60, allowedCountries: ["ZA"] });
  });

  it("S3: a country outside the outreach rules is dropped, not added (defaults and owner rows)", async () => {
    const made = await tool<{ data?: Record<string, unknown> }>("create-campaign", { name: "Wide", icpId: "icp-w" });
    const id = ((made.data ?? made) as Record<string, unknown>).id as string;
    // The owner tightened US to blocked (a tightening applies at once).
    await act("campaigns.outreach-rules-change", { country: "US", regime: "blocked" }, { type: "user", userId: OWNER });
    const saved = await act<{ poolPolicy: { allowedCountries: string[] }; droppedCountries: string[] }>("campaigns.pool-policy-save", { campaignId: id, allowedCountries: ["ZA", "GB", "US", "DE", "FR", "NL"] }, ACTORS.session);
    expect(saved.poolPolicy.allowedCountries).toEqual(["GB", "ZA"]);
    expect(saved.droppedCountries).toEqual(["DE", "FR", "NL", "US"]);
    expect((await campaigns())[0]!.pool_policy).toMatchObject({ allowedCountries: ["GB", "ZA"] });
    // A campaign without an ICP has no pool policy; another company's campaign is not found.
    const plain = await tool<{ data?: Record<string, unknown> }>("create-campaign", { name: "Plain" });
    await expect(act("campaigns.pool-policy-save", { campaignId: ((plain.data ?? plain) as Record<string, unknown>).id, minFit: 1 }, ACTORS.session)).rejects.toThrow(/built from an ICP/);
    await expect(act("campaigns.pool-policy-save", { campaignId: id, minFit: 1 }, ACTORS.session, B)).rejects.toThrow(/not found/);
  });
});
