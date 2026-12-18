/**
 * W1-07 (B3, B6, S6): the email gate in the audience. Real Postgres through the embedded harness.
 * - `off` is today's answer; `warn` keeps the same people and counts; `enforce` leaves them out.
 * - The canary five on an icp campaign: under `enforce` exactly {GB company} is eligible (B6).
 * - An icp campaign fails closed on a failed read (S6), and an opt-out under any sender excludes (B3).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { launchAudience } from "../src/audience.js";
import { addressHash, addSuppression } from "../src/db.js";
import { campaignSenderKey, type CampaignDraft, type CampaignStepDraft } from "../src/domain.js";
import { gateApprovalLines } from "../src/left-out.js";
import { NAMESPACE } from "../src/namespace.js";
// The gate is set as stored (a fixture): the owner's editor, with its pending loosenings, is outreach-editor.pg.spec.ts.
import { savePreferences } from "@partnersinbiz/pib-plugin-kit";
import { campaignsPreferences } from "../src/preferences.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const N = NAMESPACE;
const CO = "c";
const CANARY = ["za-no-basis", "za-customer", "gb-company", "gb-sole-trader", "de"];

describe("gateApprovalLines (the approval's count per reason)", () => {
  it("shows each reason with its count, unknown on a failed read, and the warn line", () => {
    expect(gateApprovalLines({ eligible: [1], reasons: { client: 1, country_blocked: 1, needs_consent: 2 }, gate: "enforce", gateWarnings: {} })).toEqual([
      "- **Left out, by reason:** 1 current or former client, 1 country does not allow it, 2 needs recorded consent. 1 get it. A cold campaign never reaches a current or former client.",
      "- **Email gate (enforce):** contacts without a lawful basis for their country are left out (counted above).",
    ]);
    expect(gateApprovalLines({ eligible: [], reasons: null, gate: null, gateWarnings: null })[0]).toContain("unknown (a read failed)");
    expect(gateApprovalLines({ eligible: [1, 2], reasons: {}, gate: "warn", gateWarnings: { unknown_country: 1 } })).toEqual([
      "- **Left out, by reason:** nobody. 2 get it.",
      "- **Email gate (warn):** they still get it, but the rules would leave out 1 no country on record.",
    ]);
  });
});

describe.skipIf(!available)("email gate in launchAudience (postgres)", () => {
  let h: PgHarness;
  beforeAll(async () => {
    h = await startPg();
  }, 60_000);
  afterAll(async () => {
    await h?.stop();
  });
  const q = (sql: string, params: unknown[] = []) => h.client.query(sql, params);
  const contact = (id: string, f: { country?: string | null; entity?: string | null; basis?: string | null; lifecycle?: string | null; tags?: string[] } = {}) =>
    q(
      `INSERT INTO ${N}.crm_contacts (id, company_id, name, emails, phones, lifecycle, tags, account_ids, updated_at, country, entity_type, lawful_basis)
       VALUES ($1, $2, $1, $3, '{}', $4, $5, '{}', now(), $6, $7, $8)`,
      [id, CO, [`${id}@firm.example`], f.lifecycle === undefined ? "lead" : f.lifecycle, f.tags ?? [], f.country ?? null, f.entity ?? null, f.basis ?? null],
    );
  beforeEach(async () => {
    await h.reset();
    // The W1-07 canary five (plan PAR-20807 rev 3, section 15).
    await contact("za-no-basis", { country: "ZA" });
    await contact("za-customer", { country: "ZA", lifecycle: "customer" });
    await contact("gb-company", { country: "GB", entity: "company", basis: "legitimate_interest" });
    await contact("gb-sole-trader", { country: "GB", entity: "sole_trader", basis: "legitimate_interest" });
    await contact("de", { country: "DE", entity: "company", basis: "legitimate_interest" });
  });

  const draft = (extra: Partial<CampaignDraft> = {}): CampaignDraft => ({
    id: "cmp-x", companyId: CO, name: "Cold", description: "", status: "draft", fromName: "PiB", fromLocal: "hello", replyTo: null, audienceTags: [],
    startAt: null, endAt: null, approvalIssueId: null, winnerVariant: null, clientKind: null, clientRef: null, clientName: null,
    audienceMode: "tags", delivery: "email", ownerUserId: "user-peet", ownerAgentId: null, ...extra,
  } as CampaignDraft);
  const icp = draft({ icpId: "icp-1" });
  const manual = draft({ status: "active" });
  const steps: CampaignStepDraft[] = [];
  const setGate = async (value: "off" | "warn" | "enforce") => {
    const saved = await savePreferences(h.ctx, { companyId: CO, actor: { type: "user", userId: "local-board" } }, campaignsPreferences, { emailBasisGate: value });
    expect(saved.ok).toBe(true);
  };
  const ids = (list: Array<{ id: string }>) => list.map((c) => c.id).sort();
  const run = (campaign: CampaignDraft, ctx = h.ctx) => launchAudience(ctx, CO, campaign, steps, CANARY);

  it("the default is off: an icp campaign keeps today's answer (only the client is out)", async () => {
    const audience = await run(icp);
    expect(audience.gate).toBe("off");
    expect(ids(audience.eligible)).toEqual(["de", "gb-company", "gb-sole-trader", "za-no-basis"]);
    expect(audience.reasons).toEqual({ client: 1 });
  });

  it("canary (B6): under enforce exactly {GB company} is eligible, with a count per reason", async () => {
    await setGate("enforce");
    const audience = await run(icp);
    expect(ids(audience.eligible)).toEqual(["gb-company"]);
    expect(audience.reasons).toEqual({ client: 1, needs_consent: 2, country_blocked: 1 });
    expect(Object.fromEntries(audience.leftOut.map((p) => [p.contactId, p.reason]))).toEqual({
      "za-customer": "client", "za-no-basis": "needs_consent", "gb-sole-trader": "needs_consent", de: "country_blocked",
    });
  });

  it("warn keeps the same set as off and counts who the rules would leave out", async () => {
    const off = await run(icp);
    await setGate("warn");
    const warn = await run(icp);
    expect(ids(warn.eligible)).toEqual(ids(off.eligible));
    expect(warn.reasons).toEqual(off.reasons);
    expect(warn.gateWarnings).toEqual({ needs_consent: 2, country_blocked: 1 });
    expect(warn.leftOut.filter((p) => p.warnOnly).map((p) => p.contactId).sort()).toEqual(["de", "gb-sole-trader", "za-no-basis"]);
  });

  it("a running manual campaign reaches the same set under warn as under off (today's answer)", async () => {
    await addSuppression(h.ctx, { companyId: CO, email: "de@firm.example", reason: "unsubscribe", scope: "marketing", source: "test", contactId: null, campaignId: null, senderKey: "" });
    const off = await run(manual);
    expect(ids(off.eligible)).toEqual(["gb-company", "gb-sole-trader", "za-customer", "za-no-basis"]);
    expect(off.suppressedCount).toBe(1);
    expect(off.clientExcluded).toBe(0);
    await setGate("warn");
    const warn = await run(manual);
    expect(ids(warn.eligible)).toEqual(ids(off.eligible));
    expect(warn.suppressedCount).toBe(1);
    // The customer passes the verdict (s69(3)) on a manual campaign; the other two would not.
    expect(warn.gateWarnings).toEqual({ needs_consent: 2 });
  });

  it("B3: unsubscribed under sender A, excluded from an icp campaign of sender B; a manual one of sender B is per sender", async () => {
    const senderA = campaignSenderKey({ clientKind: "company", clientRef: "acme" });
    expect(senderA).not.toBe(campaignSenderKey(icp));
    await addSuppression(h.ctx, { companyId: CO, email: "gb-company@firm.example", reason: "unsubscribe", scope: "marketing", source: "test", contactId: null, campaignId: null, senderKey: senderA });
    const cold = await run(icp);
    expect(cold.eligible.map((c) => c.id)).not.toContain("gb-company");
    expect(cold.leftOut.find((p) => p.contactId === "gb-company")?.reason).toBe("suppressed");
    expect(ids((await run(manual)).eligible)).toContain("gb-company");
  });

  it("B3: an erasure (the address hash) and a CRM opt-out tag exclude from an icp campaign", async () => {
    await q(`INSERT INTO ${N}.suppressions (company_id, email, reason, scope, source, sender_key) VALUES ($1, $2, 'manual', 'marketing', 'test', '')`, [CO, addressHash("gb-sole-trader@firm.example")]);
    await q(`UPDATE ${N}.crm_contacts SET tags = ARRAY['unsubscribed'] WHERE id = 'za-no-basis'`);
    const cold = await run(icp);
    expect(ids(cold.eligible)).toEqual(["de", "gb-company"]);
    expect(cold.reasons).toEqual({ client: 1, suppressed: 2 });
  });

  it("S6: a failed read of the gate, the suppressions or the rules leaves everyone out of an icp campaign, counts unknown", async () => {
    const stateDown = { ...h.ctx, state: { get: async () => { throw new Error("state down"); }, set: async () => undefined } } as unknown as typeof h.ctx;
    const gateFailed = await run(icp, stateDown);
    expect(gateFailed).toMatchObject({ rulesUnreadable: true, eligible: [], reasons: null, suppressedCount: null, clientExcluded: null, gate: null });
    const failing = (table: string) => ({
      ...h.ctx,
      db: { ...h.ctx.db, query: async (sql: string, params?: unknown[]) => { if (sql.includes(`.${table}`)) throw new Error(`${table} down`); return h.ctx.db.query(sql, params); } },
    }) as typeof h.ctx;
    expect(await run(icp, failing("suppressions"))).toMatchObject({ rulesUnreadable: true, eligible: [], reasons: null });
    await setGate("enforce");
    expect(await run(icp, failing("outreach_rules"))).toMatchObject({ rulesUnreadable: true, eligible: [], reasons: null });
    // A manual campaign: a failed gate read is off (today's answer); a failed rules read under warn shows unknown, same set.
    expect(ids((await run(manual, stateDown)).eligible)).toEqual(["de", "gb-company", "gb-sole-trader", "za-customer", "za-no-basis"]);
    await setGate("warn");
    const warnUnknown = await run(manual, failing("outreach_rules"));
    expect(warnUnknown.gateWarnings).toBeNull();
    expect(ids(warnUnknown.eligible)).toHaveLength(5);
  });
});
