/**
 * W1-09 (B3, domain; plan PAR-20807 rev 3, M15): a whole domain is out of every audience before a lead exists.
 * Real Postgres. Covers the AHS Law row (migration 029), the audience (an address at the domain, a contact linked to the
 * CRM company with that domain), the sender rules, the agent tool (add only) and the owner-only release through the real action route.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestHarness, type TestHarness } from "@paperclipai/plugin-sdk/testing";
import { HANDOFF_EVENTS } from "@partnersinbiz/pib-plugin-kit";
import { launchAudience } from "../src/audience.js";
import { campaignSenderKey, type CampaignDraft, type CampaignStepDraft } from "../src/domain.js";
import manifest from "../src/manifest.js";
import { NAMESPACE } from "../src/namespace.js";
import { domainCovers, normalizeDomain, reannounceSuppressedDomains } from "../src/suppress.js";
import plugin from "../src/worker.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const N = NAMESPACE;
const CO = "b2b8f471-edba-4d05-abce-f15e99a94d9a";
const AGENT = "agent-sam";
const OWNER = "user-owner";
const ADMIN = "user-admin";

describe("normalizeDomain and domainCovers", () => {
  it("reads a domain from a URL, an @domain or an address host, and refuses anything else", () => {
    expect(normalizeDomain("AHSLaw.co.za")).toBe("ahslaw.co.za");
    expect(normalizeDomain("https://www.ahslaw.co.za/contact?x=1")).toBe("ahslaw.co.za");
    expect(normalizeDomain("@ahslaw.co.za")).toBe("ahslaw.co.za");
    expect(normalizeDomain("rs@ahslaw.co.za")).toBe("ahslaw.co.za");
    for (const bad of ["", "localhost", "a b.com", "-x.com", 5, null]) expect(normalizeDomain(bad)).toBeNull();
  });

  it("covers the domain and its subdomains, not a look-alike", () => {
    expect(domainCovers("ahslaw.co.za", "ahslaw.co.za")).toBe(true);
    expect(domainCovers("ahslaw.co.za", "mail.ahslaw.co.za")).toBe(true);
    expect(domainCovers("ahslaw.co.za", "notahslaw.co.za")).toBe(false);
    expect(domainCovers("ahslaw.co.za", "ahslaw.co.za.evil.test")).toBe(false);
  });
});

describe.skipIf(!available)("domain suppression (postgres)", () => {
  let h: PgHarness;
  let ahsRowAfterMigration: Array<Record<string, unknown>>;
  beforeAll(async () => {
    h = await startPg();
    ahsRowAfterMigration = (await h.client.query(`SELECT * FROM ${N}.suppressed_domains WHERE company_id = $1`, [CO])).rows as Array<Record<string, unknown>>;
  }, 60_000);
  afterAll(async () => {
    await h?.stop();
  });
  const q = (sql: string, params: unknown[] = []) => h.client.query(sql, params);
  const contact = (id: string, emails: string[], accountIds: string[] = []) =>
    q(`INSERT INTO ${N}.crm_contacts (id, company_id, name, emails, phones, lifecycle, tags, account_ids, updated_at) VALUES ($1, $2, $1, $3, '{}', 'lead', '{}', $4, now())`, [id, CO, emails, accountIds]);
  const crmCompany = (id: string, domain: string | null, lifecycle = "lead") => q(`INSERT INTO ${N}.crm_companies (id, company_id, name, domain, lifecycle, updated_at) VALUES ($1, $2, $1, $3, $4, now())`, [id, CO, domain, lifecycle]);
  const addRow = (domain: string, senderKey = "") => q(`INSERT INTO ${N}.suppressed_domains (company_id, domain, sender_key, reason, source) VALUES ($1, $2, $3, 'test', 'test')`, [CO, domain, senderKey]);
  const ids = (list: Array<{ id: string }>) => list.map((c) => c.id).sort();
  const draft = (extra: Partial<CampaignDraft> = {}): CampaignDraft => ({
    id: "cmp-x", companyId: CO, name: "Cold", description: "", status: "draft", fromName: "PiB", fromLocal: "hello", replyTo: null, audienceTags: [],
    startAt: null, endAt: null, approvalIssueId: null, winnerVariant: null, clientKind: null, clientRef: null, clientName: null,
    audienceMode: "tags", delivery: "email", ownerUserId: "user-peet", ownerAgentId: null, ...extra,
  } as CampaignDraft);
  const icp = draft({ icpId: "icp-1" });
  const manual = draft({ status: "active" });
  const steps: CampaignStepDraft[] = [];
  const CONTACTS = ["at-domain", "at-subdomain", "linked", "other"];
  const run = (campaign: CampaignDraft) => launchAudience(h.ctx, CO, campaign, steps, CONTACTS);

  beforeEach(async () => {
    await h.reset();
    await crmCompany("co-ahs", "ahslaw.co.za");
    await crmCompany("co-other", "other.example");
    await contact("at-domain", ["rs@AHSLaw.co.za"]);
    await contact("at-subdomain", ["x@mail.ahslaw.co.za"]);
    await contact("linked", ["partner@gmail.example"], ["co-ahs"]);
    await contact("other", ["o@other.example"], ["co-other"]);
  });

  it("migration 029 puts the AHS Law row on the own company, for every sender", () => {
    expect(ahsRowAfterMigration).toHaveLength(1);
    expect(ahsRowAfterMigration[0]).toMatchObject({ company_id: CO, domain: "ahslaw.co.za", sender_key: "", source: "migration:PAR-20825" });
  });

  it("an address at the domain and a contact linked to that company are out with domain_suppressed, on an icp and a manual campaign", async () => {
    await addRow("ahslaw.co.za");
    for (const campaign of [icp, manual]) {
      const audience = await run(campaign);
      expect(ids(audience.eligible)).toEqual(["other"]);
      expect(audience.reasons).toMatchObject({ domain_suppressed: 3 });
      expect(Object.fromEntries(audience.leftOut.map((p) => [p.contactId, p.reason]))).toEqual({ "at-domain": "domain_suppressed", "at-subdomain": "domain_suppressed", linked: "domain_suppressed" });
    }
  });

  it("AHS Law is a client: its linked contact still shows as domain_suppressed on an icp campaign, not as a client", async () => {
    await q(`UPDATE ${N}.crm_companies SET lifecycle = 'customer' WHERE id = 'co-ahs'`);
    await addRow("ahslaw.co.za");
    const audience = await run(icp);
    expect(ids(audience.eligible)).toEqual(["other"]);
    expect(audience.leftOut.find((p) => p.contactId === "linked")?.reason).toBe("domain_suppressed");
  });

  it("with no row nothing changes", async () => {
    const audience = await run(manual);
    expect(ids(audience.eligible)).toEqual(CONTACTS.slice().sort());
    expect(audience.reasons).toEqual({});
  });

  it("a row for one sender applies to that sender's campaigns; an icp campaign honours a row under any sender (B3)", async () => {
    const acme = { clientKind: "company" as const, clientRef: "acme" };
    await addRow("ahslaw.co.za", campaignSenderKey(acme));
    expect(ids((await run(manual)).eligible)).toEqual(CONTACTS.slice().sort());
    expect(ids((await run(draft({ status: "active", ...acme }))).eligible)).toEqual(["other"]);
    expect(ids((await run(icp)).eligible)).toEqual(["other"]);
  });

  it("S6: an icp campaign whose domain read fails leaves everyone out", async () => {
    await addRow("ahslaw.co.za");
    const failing = { ...h.ctx, db: { ...h.ctx.db, query: async (sql: string, params?: unknown[]) => { if (sql.includes(".suppressed_domains")) throw new Error("down"); return h.ctx.db.query(sql, params); } } } as typeof h.ctx;
    expect(await launchAudience(failing, CO, icp, steps, CONTACTS)).toMatchObject({ rulesUnreadable: true, eligible: [], reasons: null });
  });

  describe("tool and action route", () => {
    let harness: TestHarness;
    beforeEach(async () => {
      harness = createTestHarness({ manifest, config: { timezone: "UTC", publicBaseUrl: "https://paperclip.test" } });
      const at = new Date().toISOString();
      const member = (userId: string, role: string) => ({ id: `m-${userId}`, companyId: CO, principalType: "user", principalId: userId, status: "active", membershipRole: role, grants: [], createdAt: at, updatedAt: at }) as never;
      harness.seed({
        companies: [{ id: CO, issuePrefix: "PIB", name: "PiB" } as never],
        agents: [{ id: AGENT, companyId: CO, name: AGENT, status: "idle" } as never],
        accessMembers: [member(OWNER, "owner"), member(ADMIN, "admin")],
      });
      (harness.ctx as unknown as { db: unknown }).db = h.ctx.db;
      await plugin.definition.setup(harness.ctx);
    });
    const tool = <T = Record<string, unknown>>(name: string, params: Record<string, unknown>) => harness.executeTool<T>(name, params, { companyId: CO, agentId: AGENT, runId: "run-1", projectId: "proj-1" } as never);
    const act = (key: string, params: Record<string, unknown>, actor: Record<string, unknown>) => harness.performAction<Record<string, unknown>>(key, params, { companyId: CO, actor } as never);
    const rows = async () => (await q(`SELECT domain, sender_key FROM ${N}.suppressed_domains WHERE company_id = $1 ORDER BY domain`, [CO])).rows;

    it("an agent adds a row (normalised, once) and tells the other plugins; it cannot add a free mail domain", async () => {
      const emit = vi.spyOn(harness.ctx.events, "emit");
      const first = await tool("suppress-domain", { domain: "https://www.AHSLaw.co.za/", reason: "client" });
      expect(first.data ?? first).toMatchObject({ domain: "ahslaw.co.za", added: true });
      expect(await tool("suppress-domain", { domain: "ahslaw.co.za" })).toMatchObject({});
      expect(await rows()).toEqual([{ domain: "ahslaw.co.za", sender_key: "" }]);
      const event = emit.mock.calls.find(([name]) => name === HANDOFF_EVENTS.contactSuppressed)?.[2] as Record<string, unknown>;
      expect(event).toMatchObject({ domain: "ahslaw.co.za", email: "", key: "suppress-domain:ahslaw.co.za:all" });
      expect(JSON.stringify(await tool("suppress-domain", { domain: "gmail.com" }))).toMatch(/free mail/);
      expect(await rows()).toHaveLength(1);
    });

    it("an agent can add a row but not remove one: the real action route refuses it, and so does an admin; the owner may", async () => {
      await tool("suppress-domain", { domain: "ahslaw.co.za" });
      const agent = { type: "agent", agentId: AGENT, userId: null, runId: "run-1" };
      await expect(act("campaigns.unsuppress-domain", { domain: "ahslaw.co.za" }, agent)).rejects.toThrow(/Only the company owner/);
      await expect(act("campaigns.unsuppress-domain", { domain: "ahslaw.co.za" }, { type: "user", userId: ADMIN })).rejects.toThrow(/Only the company owner/);
      expect(await rows()).toEqual([{ domain: "ahslaw.co.za", sender_key: "" }]);
      expect(await act("campaigns.unsuppress-domain", { domain: "ahslaw.co.za" }, { type: "user", userId: OWNER })).toMatchObject({ removed: true });
      expect(await rows()).toEqual([]);
    });

    it("after the release the list shows the row and then the audience lets the domain through", async () => {
      await tool("suppress-domain", { domain: "ahslaw.co.za" });
      const listed = await act("campaigns.suppressed-domains", {}, { type: "user", userId: OWNER });
      expect(listed.domains).toMatchObject([{ domain: "ahslaw.co.za", sender: "every sender" }]);
      expect(JSON.stringify(await tool("list-suppressed-domains", {}))).toContain("ahslaw.co.za");
      await act("campaigns.unsuppress-domain", { domain: "ahslaw.co.za" }, { type: "user", userId: OWNER });
      expect(ids((await run(icp)).eligible)).toEqual(CONTACTS.slice().sort());
    });

    it("the hourly job announces the rows made in the last 3 days again", async () => {
      await tool("suppress-domain", { domain: "ahslaw.co.za" });
      await q(`UPDATE ${N}.suppressed_domains SET source = 'partnersinbiz.campaigns'`);
      const emit = vi.spyOn(harness.ctx.events, "emit");
      expect(await reannounceSuppressedDomains(harness.ctx)).toBe(1);
      expect(emit).toHaveBeenCalledWith(HANDOFF_EVENTS.contactSuppressed, CO, expect.objectContaining({ domain: "ahslaw.co.za" }));
    });
  });
});
