/**
 * W1-22 (PAR-20840, plan PAR-20807 rev 3, 5.2 step 5; B1, S4): an ICP campaign's approved tranche goes into the CRM
 * and nobody is enrolled. Real Postgres behind the worker; Prospecting is played by the test on the kit route. Proof:
 * the result carries the CRM's own import with the tag and the five fields, the campaign has zero enrollments (B1),
 * and promotion is refused before approval, for an agent, and when Prospecting says the tranche changed.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { outboundTag, PIB_PLUGINS, PROSPECTING_ROUTE_EVENTS, savePreferences } from "@partnersinbiz/pib-plugin-kit";
import { parseCsv } from "../src/audience-import.js";
import { campaignsPreferences } from "../src/preferences.js";
import { NAMESPACE } from "../src/namespace.js";
import { parsePromotion, promotionCsv } from "../src/promote.js";
import { trancheApprovals, type TrancheReading } from "../src/tranche-approval.js";
import { boot, CO, setRoles } from "./helpers/harness.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const T = `${NAMESPACE}.campaigns`;
const H = (c: string) => c.repeat(64);
const ICP = "icp-uk";
const TAG = outboundTag(ICP);
/** The header the CRM's import reads (plugin-crm `importContacts`, `tests/dedupe.spec.ts` W1-22 case). */
const CRM_HEADER = "name,emails,lifecycle,tags,source,lawful_basis,country,entity_type,icp_id";

function reading(): TrancheReading {
  return {
    icp: { id: ICP, name: "UK dentists", scope: "own", status: "active", criteria: { markets: ["GB"] }, criteriaHash: H("a") },
    tranche: { count: 2, accepted: 2, awaiting: 0, hash: H("b"), byBasis: { legitimate_interest: 2 }, byCountry: { GB: 2 }, clientsExcluded: 0, samples: [] },
  };
}

function promotion(over: Record<string, unknown> = {}) {
  return {
    icpId: ICP, icpName: "UK dentists", tag: TAG, approvalId: "x", total: 3, promoted: 0, droppedClients: 1, pendingTotal: 2,
    pending: [
      { candidateId: "c1", key: H("1"), personName: "Ann Molar", email: "ann@smile.test", country: "GB", entityType: "company", basis: "legitimate_interest" },
      { candidateId: "c2", key: H("2"), personName: "Bob, \"the\"\nBoss", email: "BOB@smile.test", country: "GB", entityType: "company", basis: "consent_request" },
    ],
    ...over,
  };
}

describe("promotion (pure)", () => {
  it("the import is the CRM's own format: lifecycle lead, the tag and the five fields; scraped text stays one cell", () => {
    const p = parsePromotion(promotion(), ICP)!;
    const rows = parseCsv(promotionCsv(p, ICP, "Prospecting: ICP UK dentists"));
    expect(rows[0]!.join(",")).toBe(CRM_HEADER);
    expect(rows[1]).toEqual(["Ann Molar", "ann@smile.test", "lead", TAG, "Prospecting: ICP UK dentists", "legitimate_interest", "GB", "company", ICP]);
    // A consent request is not consent (B4): no basis is written. The name's comma, quotes and line break stay in one cell.
    expect(rows[2]).toEqual(["Bob, \"the\" Boss", "bob@smile.test", "lead", TAG, "Prospecting: ICP UK dentists", "", "GB", "company", ICP]);
    expect(rows).toHaveLength(3);
  });

  it("an answer with another ICP's tag, a bad address or a bad count is refused", () => {
    expect(parsePromotion(promotion({ tag: outboundTag("icp-other") }), ICP)).toBeNull();
    expect(parsePromotion(promotion({ pending: [{ candidateId: "c1", email: "not an address" }] }), ICP)).toBeNull();
    expect(parsePromotion(promotion({ total: -1 }), ICP)).toBeNull();
    expect(parsePromotion(null, ICP)).toBeNull();
  });
});

describe.skipIf(!available)("promote-tranche (postgres)", () => {
  let pg: PgHarness;
  beforeAll(async () => { pg = await startPg(); }, 60_000);
  afterAll(async () => { await pg?.stop(); });
  beforeEach(async () => { await pg.reset(); });

  async function setup() {
    const { harness } = await boot({ config: { timezone: "Africa/Johannesburg", publicBaseUrl: "https://paperclip.test" }, agents: [{ id: "agent-camp", status: "idle" }] });
    (harness.ctx as unknown as { db: unknown }).db = pg.ctx.db;
    const saved = await savePreferences(harness.ctx, { companyId: CO, actor: { type: "user", userId: "local-board" } }, campaignsPreferences, { postalAddress: "1 Main Road, Cape Town" });
    if (!saved.ok) throw new Error("preferences not saved");
    (harness.ctx as unknown as { http: unknown }).http = { fetch: vi.fn(async () => new Response("ok", { status: 200 })) };
    // Prospecting, played by the test.
    let answer: () => { name: string; body: Record<string, unknown> } = () => ({ name: PROSPECTING_ROUTE_EVENTS.promoteRead, body: { promotion: promotion() } });
    const asked: Array<Record<string, unknown>> = [];
    vi.mocked(harness.ctx.events.emit).mockImplementation(async (name: string, companyId: string, payload: unknown) => {
      const p = payload as Record<string, unknown>;
      const a = name === PROSPECTING_ROUTE_EVENTS.trancheRequested ? { name: PROSPECTING_ROUTE_EVENTS.trancheRead, body: { snapshot: reading() } } : name === PROSPECTING_ROUTE_EVENTS.promoteRequested ? (asked.push(p), answer()) : null;
      if (a) setTimeout(() => void harness.emit(`plugin.${PIB_PLUGINS.prospecting}.${a.name}`, { ...a.body, requestId: p.requestId }, { companyId }), 5);
    });
    const tool = async (name: string, params: Record<string, unknown>) =>
      harness.executeTool<{ data?: Record<string, unknown>; error?: string }>(name, params, { companyId: CO, agentId: "agent-camp", runId: "run-1", projectId: "" } as never);
    const made = await tool("create-campaign", { name: "UK dental", icpId: ICP, audienceTags: ["vip"], liAssessment: "Dentists buy check-up reminders; short, one opt-out." });
    const campaignId = String((made.data as { campaignId?: string; id?: string }).campaignId ?? (made.data as { id?: string }).id);
    await tool("add-campaign-step", { campaignId, subject: "Hi {{first_name|there}}", body: "Hello from Smile. Reply STOP to stop these emails." });
    await setRoles(harness, { ownerUserId: "user-owner" });
    const person = { companyId: CO, actor: { type: "user", userId: "user-owner" } as never };
    const promote = (actor = person) => harness.performAction<Record<string, unknown>>("campaigns.promote-tranche", { campaignId }, actor);
    const approve = async () => {
      const out = await tool("request-campaign-approval", { campaignId });
      if (!out.data) throw new Error(`request-campaign-approval failed: ${out.error}`);
      const row = (await pg.client.query(`SELECT icp_snapshot FROM ${T} WHERE id = $1`, [campaignId])).rows[0] as { icp_snapshot: Record<string, unknown> };
      await harness.performAction("campaigns.approve", { campaignId, audienceHash: row.icp_snapshot.audienceHash }, person);
      const issue = (await pg.client.query(`SELECT approval_issue_id FROM ${T} WHERE id = $1`, [campaignId])).rows[0] as { approval_issue_id: string };
      return String(issue.approval_issue_id);
    };
    return { harness, campaignId, promote, approve, asked, setAnswer: (fn: typeof answer) => { answer = fn; } };
  }

  it("B1 canary shape: the approved tranche comes back as the CRM import with the tag and five fields; nobody is enrolled", async () => {
    const s = await setup();
    await expect(s.promote()).rejects.toThrow(/Approve the tranche first/);
    const issueId = await s.approve();
    const out = await s.promote();
    expect(s.asked).toEqual([{ icpId: ICP, approvalId: issueId, trancheHash: H("b"), requestId: expect.any(String) }]);
    expect(out).toMatchObject({ campaignId: s.campaignId, tag: TAG, total: 3, promoted: 0, droppedClients: 1, pendingTotal: 2, sending: 2, enrolled: 0, crm: { plugin: "partnersinbiz.crm", action: "crm.import-contacts" } });
    const csv = String((out.crm as { params: { csv: string } }).params.csv);
    expect(csv.split("\n")[0]).toBe(CRM_HEADER);
    expect(parseCsv(csv)[1]).toEqual(["Ann Molar", "ann@smile.test", "lead", TAG, "Prospecting: ICP UK dentists, campaign UK dental", "legitimate_interest", "GB", "company", ICP]);
    expect((await pg.client.query(`SELECT count(*)::int AS n FROM ${NAMESPACE}.campaign_enrollments`)).rows[0]).toEqual({ n: 0 });
    expect((await pg.client.query(`SELECT status FROM ${T} WHERE id = $1`, [s.campaignId])).rows[0]).toEqual({ status: "draft" });
    // Reconciled: nothing pending, so no import to send.
    s.setAnswer(() => ({ name: PROSPECTING_ROUTE_EVENTS.promoteRead, body: { promotion: promotion({ promoted: 2, pendingTotal: 0, pending: [] }) } }));
    expect(await s.promote()).toMatchObject({ promoted: 2, pendingTotal: 0, sending: 0, enrolled: 0, crm: null });
  });

  it("W2-13: the approval freezes the ICP until Prospecting answers a promotion, also when every lead was a client", async () => {
    const s = await setup();
    const issueId = await s.approve();
    const frozen = () => trancheApprovals(s.harness.ctx, CO);
    s.setAnswer(() => ({ name: PROSPECTING_ROUTE_EVENTS.promoteFailed, body: { reason: "tranche_changed" } }));
    await expect(s.promote()).rejects.toThrow();
    expect(await frozen()).toEqual([{ icpId: ICP, approvalId: issueId }]);
    s.setAnswer(() => ({ name: PROSPECTING_ROUTE_EVENTS.promoteRead, body: { promotion: promotion({ total: 2, droppedClients: 2, pendingTotal: 0, pending: [] }) } }));
    await s.promote();
    expect(await frozen()).toEqual([]);
    await s.promote(); // reconcile still works on the marked snapshot
  });

  it("an agent, a changed tranche, a silent Prospecting or a wrong answer adds nobody", async () => {
    const s = await setup();
    await s.approve();
    await expect(s.promote({ companyId: CO, actor: { type: "agent", agentId: "agent-camp" } as never })).rejects.toThrow(/A person adds an approved tranche/);
    s.setAnswer(() => ({ name: PROSPECTING_ROUTE_EVENTS.promoteFailed, body: { reason: "tranche_changed" } }));
    await expect(s.promote()).rejects.toThrow(/no longer the tranche that was approved/);
    s.setAnswer(() => ({ name: PROSPECTING_ROUTE_EVENTS.promoteFailed, body: { reason: "client_check_unavailable" } }));
    await expect(s.promote()).rejects.toThrow(/client check could not read/);
    s.setAnswer(() => ({ name: PROSPECTING_ROUTE_EVENTS.promoteRead, body: { promotion: promotion({ tag: "outbound:other" }) } }));
    await expect(s.promote()).rejects.toThrow(/Prospecting could not be read/);
  });
});
