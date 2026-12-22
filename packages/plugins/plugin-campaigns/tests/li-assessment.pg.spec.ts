/**
 * S5-13 (PAR-22267): only the company owner writes the UK legitimate-interest assessment, through the action route.
 * Real Postgres behind the worker; Prospecting is played by the test on the kit route.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestHarness, type TestHarness } from "@paperclipai/plugin-sdk/testing";
import { PROSPECTING_ROUTE_EVENTS, PIB_PLUGINS, savePreferences } from "@partnersinbiz/pib-plugin-kit";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { NAMESPACE as N } from "../src/namespace.js";
import { campaignsPreferences } from "../src/preferences.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const CO = "co-1";
const OWNER = "user-owner";
const AGENT = "agent-camp";
const TEXT = "Interest: B2B bookings. Necessity: named staff decide. Balance: one email, one opt-out.";

describe.skipIf(!available)("UK legitimate-interest assessment (postgres)", () => {
  let pg: PgHarness;
  let harness: TestHarness;
  let campaignId: string;
  beforeAll(async () => {
    pg = await startPg();
  }, 60_000);
  afterAll(async () => {
    await pg?.stop();
  });

  const ACTORS = {
    owner: { type: "user", userId: OWNER },
    admin: { type: "user", userId: "user-admin" },
    agentKey: { type: "agent", userId: null, agentId: AGENT, onBehalfOfUserId: OWNER },
    runJwt: { type: "agent", userId: null, agentId: AGENT, runId: "run-1", onBehalfOfUserId: OWNER },
    ownerWithAgent: { type: "user", userId: OWNER, agentId: AGENT },
  };
  const act = <T = Record<string, unknown>>(key: string, params: Record<string, unknown>, actor: Record<string, unknown> = ACTORS.owner) =>
    harness.performAction<T>(key, params, { companyId: CO, actor } as never);
  type ToolReply = { error?: string; data: { id: string; errors: { code: string }[] } };
  const tool = (name: string, params: Record<string, unknown>) =>
    harness.executeTool(name, params, { companyId: CO, agentId: AGENT, runId: "run-1", projectId: "" } as never) as Promise<ToolReply>;
  const save = (text: string, actor?: Record<string, unknown>) => act("campaigns.set-li-assessment", { campaignId, text }, actor);
  const row = async () => (await pg.client.query(`SELECT li_assessment, approval_issue_id FROM ${N}.campaigns WHERE id = $1`, [campaignId])).rows[0] as { li_assessment: string | null; approval_issue_id: string | null };
  const saves = () => harness.activity.filter((a) => a.metadata?.action === "set-li-assessment");
  const codes = async () => (await tool("preflight-campaign", { campaignId, links: false })).data.errors.map((e) => e.code);

  beforeEach(async () => {
    await pg.reset();
    harness = createTestHarness({ manifest, config: { timezone: "UTC", publicBaseUrl: "https://paperclip.test" } });
    const at = new Date().toISOString();
    const member = (userId: string, role: string) => ({ id: `m-${userId}`, companyId: CO, principalType: "user", principalId: userId, status: "active", membershipRole: role, grants: [], createdAt: at, updatedAt: at }) as never;
    harness.seed({
      companies: [{ id: CO, issuePrefix: "PIB", name: "PiB" } as never],
      agents: [{ id: AGENT, companyId: CO, name: AGENT, status: "idle" } as never],
      accessMembers: [member(OWNER, "owner"), member("user-admin", "admin")],
    });
    (harness.ctx as unknown as { db: unknown }).db = pg.ctx.db;
    vi.spyOn(harness.ctx.events, "emit").mockImplementation(async (name: string, companyId: string, payload: unknown) => {
      if (name !== PROSPECTING_ROUTE_EVENTS.trancheRequested) return;
      const snapshot = {
        icp: { id: "icp-uk", name: "UK dentists", scope: "own", status: "active", criteria: { markets: ["GB"] }, criteriaHash: "a".repeat(64) },
        tranche: { count: 1, hash: "b".repeat(64), byBasis: { legitimate_interest: 1 }, byCountry: { GB: 1 }, clientsExcluded: 0, samples: [] },
      };
      setTimeout(() => void harness.emit(`plugin.${PIB_PLUGINS.prospecting}.${PROSPECTING_ROUTE_EVENTS.trancheRead}`, { snapshot, requestId: (payload as { requestId: string }).requestId }, { companyId }), 5);
    });
    await plugin.definition.setup(harness.ctx);
    const saved = await savePreferences(harness.ctx, { companyId: CO, actor: { type: "user", userId: "local-board" } }, campaignsPreferences, { postalAddress: "1 Main Road, Cape Town" });
    if (!saved.ok) throw new Error("preferences not saved");
    await pg.client.query(`INSERT INTO ${N}.crm_contacts (id, company_id, name, emails, tags, updated_at, country, entity_type, lawful_basis, lifecycle) VALUES ('ada', $1, 'Ada', ARRAY['ada@smile.test'], ARRAY['vip'], now(), 'GB', 'company', 'legitimate_interest', 'lead')`, [CO]);
    const made = await tool("create-campaign", { name: "UK dental", icpId: "icp-uk", audienceTags: ["vip"], liAssessment: "written by an agent" });
    campaignId = made.data.id;
    await tool("add-campaign-step", { campaignId, subject: "Hi", body: "Hello. Reply STOP to stop these emails." });
  });

  it("refuses an agent and any other person through the action route, and no create path writes it", async () => {
    for (const actor of [ACTORS.admin, ACTORS.agentKey, ACTORS.runJwt, ACTORS.ownerWithAgent]) {
      expect(await save(TEXT, actor)).toMatchObject({ ok: false, refused: true, message: expect.stringMatching(/Only the company owner/) });
    }
    expect((await row()).li_assessment).toBeNull();
    expect(saves()).toEqual([]);
  });

  it("the owner saves it: preflight passes only with it, and the activity log names who", async () => {
    // An ICP campaign's audience is its launch plan, never a tag (S5-07).
    const launch = { kind: "launch", requestedAt: "", criteriaHash: "a".repeat(64), promotedHash: "b".repeat(64), promoted: 1, contactIds: ["ada"] };
    await pg.client.query(`UPDATE ${N}.campaigns SET icp_snapshot = $2::jsonb WHERE id = $1`, [campaignId, JSON.stringify({ launch })]);
    expect(await codes()).toContain("no-li-assessment");
    expect(await save(TEXT)).toMatchObject({ liAssessment: TEXT, approvalReset: false });
    expect(await codes()).not.toContain("no-li-assessment");
    expect(saves()).toHaveLength(1);
    expect(saves()[0]!.metadata).toMatchObject({ actor: `user:${OWNER}`, text: TEXT });
    await save("   ");
    expect((await row()).li_assessment).toBeNull();
    expect(await codes()).toContain("no-li-assessment");
  });

  it("a changed text cancels an open approval, an unchanged one keeps it; the approval shows the text", async () => {
    await save(TEXT);
    const requested = await tool("request-campaign-approval", { campaignId });
    expect(requested.error).toBeUndefined();
    const issueId = (await row()).approval_issue_id!;
    expect((await harness.ctx.issues.get(issueId, CO))!.description).toContain(`**Legitimate-interest assessment (UK):** ${TEXT}`);
    expect(await save(TEXT)).toMatchObject({ approvalReset: false });
    expect((await row()).approval_issue_id).toBe(issueId);
    expect(await save(`${TEXT} Updated.`)).toMatchObject({ approvalReset: true });
    expect((await harness.ctx.issues.get(issueId, CO))!.status).toBe("cancelled");
    expect((await row()).approval_issue_id).toBeNull();
  });

  it("refuses a text the approval would cut, and a campaign that is not an ICP draft; the page says who may write", async () => {
    expect(await save("x".repeat(1501))).toMatchObject({ ok: false, refused: true });
    const plain = (await tool("create-campaign", { name: "Plain" })).data.id;
    expect(await act("campaigns.set-li-assessment", { campaignId: plain, text: TEXT })).toMatchObject({ ok: false, refused: true });
    const detail = async (id: string, actor: Record<string, unknown>) => (await act<{ liAssessment: unknown }>("campaigns.detail", { campaignId: id }, actor)).liAssessment;
    expect(await detail(campaignId, ACTORS.owner)).toEqual({ text: "", canWrite: true });
    expect(await detail(campaignId, ACTORS.admin)).toEqual({ text: "", canWrite: false });
    expect(await detail(plain, ACTORS.owner)).toBeNull();
    await pg.client.query(`UPDATE ${N}.campaigns SET status = 'active' WHERE id = $1`, [campaignId]);
    expect(await save(TEXT)).toMatchObject({ ok: false, refused: true });
    expect((await row()).li_assessment).toBeNull();
  });
});
