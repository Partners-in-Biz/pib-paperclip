/**
 * W1-27 (PAR-20833, plan PAR-20807 rev 3, section 7 send-path table; proof B2, B3, S6): the gate holds at each step
 * send, not only at audience selection. Real Postgres through the embedded harness.
 * - B2: the basis is removed after launch, so step 2 is not sent (`stop`).
 * - B3: unsubscribed under sender A, the icp step under sender B is not sent.
 * - S6: a read that throws holds an icp step (`hold`: nothing sent, the enrollment untouched).
 * - `off`/`warn` on a manual campaign is today's answer: `send`, no read at all.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addSuppression } from "../src/db.js";
import { campaignSenderKey, type CampaignDraft, type CampaignStepDraft } from "../src/domain.js";
import { stepGate } from "../src/mail.js";
import { NAMESPACE } from "../src/namespace.js";
// The gate is set as stored (a fixture): the owner's editor, with its pending loosenings, is outreach-editor.pg.spec.ts.
import { savePreferences } from "@partnersinbiz/pib-plugin-kit";
import { campaignsPreferences } from "../src/preferences.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const N = NAMESPACE;
const CO = "c";

describe.skipIf(!available)("send-time gate (postgres)", () => {
  let h: PgHarness;
  beforeAll(async () => {
    h = await startPg();
  }, 60_000);
  afterAll(async () => {
    await h?.stop();
  });
  const q = (sql: string, params: unknown[] = []) => h.client.query(sql, params);

  beforeEach(async () => {
    await h.reset();
    // A GB company contact with a basis: passes the verdict under enforce.
    await q(
      `INSERT INTO ${N}.crm_contacts (id, company_id, name, emails, phones, lifecycle, tags, account_ids, updated_at, country, entity_type, lawful_basis)
       VALUES ('gb', $1, 'Gill Bates', ARRAY['gill@firm.example']::text[], '{}', 'lead', '{}', '{}', now(), 'GB', 'company', 'legitimate_interest')`,
      [CO],
    );
  });

  const draft = (extra: Partial<CampaignDraft> = {}): CampaignDraft => ({
    id: "cmp-x", companyId: CO, name: "Run", description: "", status: "active", fromName: "PiB", fromLocal: "hello", replyTo: null, audienceTags: [],
    startAt: null, endAt: null, approvalIssueId: null, winnerVariant: null, clientKind: null, clientRef: null, clientName: null,
    audienceMode: "tags", delivery: "email", ownerUserId: "user-peet", ownerAgentId: null, ...extra,
  } as CampaignDraft);
  const step2: CampaignStepDraft = { position: 2, delayDays: 3, subject: "Following up", body: "Any thoughts?", htmlBody: null, variant: "a" };
  const icp = draft({ icpId: "icp-1" });
  const manual = draft();
  const setGate = async (value: "off" | "warn" | "enforce") => {
    const saved = await savePreferences(h.ctx, { companyId: CO, actor: { type: "user", userId: "local-board" } }, campaignsPreferences, { emailBasisGate: value });
    expect(saved.ok).toBe(true);
  };
  const gate = (campaign: CampaignDraft, ctx = h.ctx, tags: string[] = []) => stepGate(ctx, { companyId: CO, campaign, step: step2, contactId: "gb", tags });
  /** Every db read throws: proves a path reads nothing. */
  const noReads = () => ({ ...h.ctx, db: { ...h.ctx.db, query: async () => { throw new Error("no read expected"); } } }) as typeof h.ctx;
  const failing = (table: string) => ({
    ...h.ctx,
    db: { ...h.ctx.db, query: async (sql: string, params?: unknown[]) => { if (sql.includes(`.${table}`)) throw new Error(`${table} down`); return h.ctx.db.query(sql, params); } },
  }) as typeof h.ctx;

  it("B2: under enforce, step 2 goes while the basis holds and is not sent once the basis is removed after launch", async () => {
    await setGate("enforce");
    expect(await gate(manual)).toBe("send");
    expect(await gate(icp)).toBe("send");
    await q(`UPDATE ${N}.crm_contacts SET lawful_basis = NULL WHERE id = 'gb'`);
    expect(await gate(manual)).toBe("stop");
    expect(await gate(icp)).toBe("stop");
  });

  it("B2 at the client rule (W1-23): a contact who became a customer after launch gets no icp step 2", async () => {
    expect(await gate(icp)).toBe("send");
    await q(`UPDATE ${N}.crm_contacts SET lifecycle = 'customer' WHERE id = 'gb'`);
    expect(await gate(icp)).toBe("stop");
    // An `outbound:*` contact on a manual campaign is checked the same way (the stored tags decide).
    expect(await gate(manual)).toBe("send");
    await q(`UPDATE ${N}.crm_contacts SET tags = ARRAY['outbound:icp-1']::text[] WHERE id = 'gb'`);
    expect(await gate(manual, h.ctx, ["outbound:icp-1"])).toBe("stop");
  });

  it("B3: unsubscribed under sender A, the icp step under sender B is not sent; a manual off campaign of B is per sender (today)", async () => {
    const senderA = campaignSenderKey({ clientKind: "company", clientRef: "acme" });
    expect(senderA).not.toBe(campaignSenderKey(icp));
    await addSuppression(h.ctx, { companyId: CO, email: "gill@firm.example", reason: "unsubscribe", scope: "marketing", source: "test", contactId: null, campaignId: null, senderKey: senderA });
    expect(await gate(icp)).toBe("stop");
    expect(await gate(manual)).toBe("send");
  });

  it("B3: a domain row under any sender stops an icp step", async () => {
    await q(`INSERT INTO ${N}.suppressed_domains (company_id, domain, sender_key, reason, source) VALUES ($1, 'firm.example', 'company:acme', 'test', 'test')`, [CO]);
    expect(await gate(icp)).toBe("stop");
  });

  it("S6: a read that throws holds an icp step (suppressions, client check, the gate setting, the rules)", async () => {
    expect(await gate(icp, failing("suppressions"))).toBe("hold");
    expect(await gate(icp, failing("crm_contacts"))).toBe("hold");
    const stateDown = { ...h.ctx, state: { get: async () => { throw new Error("state down"); }, set: async () => undefined } } as unknown as typeof h.ctx;
    expect(await gate(icp, stateDown)).toBe("hold");
    await setGate("enforce");
    expect(await gate(icp, failing("outreach_rules"))).toBe("hold");
    // A manual campaign under enforce cannot go on without the rules either.
    expect(await gate(manual, failing("outreach_rules"))).toBe("hold");
  });

  it("off and warn on a manual campaign are today's answer: send, without reading anything", async () => {
    expect(await gate(manual, noReads())).toBe("send");
    await setGate("warn");
    expect(await gate(manual, noReads())).toBe("send");
    await q(`UPDATE ${N}.crm_contacts SET lawful_basis = NULL, country = NULL WHERE id = 'gb'`);
    expect(await gate(manual)).toBe("send");
  });
});
