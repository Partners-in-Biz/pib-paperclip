/**
 * W1-08 call sites: the footer facts reach composeEmail and handSentEmail, gatherPreflight gathers the address and the
 * UK count, and the approval shows the address and the LI assessment. Each fails when its wiring is removed.
 */
import { describe, expect, it, vi } from "vitest";
import { PIB_PLUGINS, PROSPECTING_ROUTE_EVENTS } from "@partnersinbiz/pib-plugin-kit";
import { composeEmail, handSentEmail } from "../src/mail.js";
import { countContactsInCountry } from "../src/db.js";
import { getCampaign, listSteps } from "../src/db.js";
import { gatherPreflight } from "../src/preflight.js";
import { preferencesSave } from "../src/preferences.js";
import { boot, campaign, contact, CO, seed, step, type Harness } from "./helpers/harness.js";

const ADDRESS = "12 Long St, Cape Town, 8001";
const SOURCE = "Companies House register";

async function setAddress(harness: Harness, postalAddress: string) {
  const saved = await preferencesSave(harness.ctx, { companyId: CO, actor: { type: "user", userId: "local-board" } }, { postalAddress });
  expect(saved.ok).toBe(true);
}

function store(campaignExtra: Record<string, unknown> = {}, contactExtra: Record<string, unknown> = {}) {
  const s = seed();
  s.crm_contacts = [contact("ada", "Ada Lovelace", ["ada@acme.test"], { tags: ["vip"], ...contactExtra }), contact("bob", "Bob Builder", ["bob@beta.test"], { tags: ["vip"], country: "GB" })];
  s.campaigns!.push(campaign("camp-1", { status: "draft", audience_tags: ["vip"], owner_user_id: "user-peet", ...campaignExtra }));
  s.campaign_steps!.push(step("camp-1", 1, "a", "Hi {{first_name|there}}", "Hello {{first_name}}. Reply STOP to stop these emails."));
  return s;
}

/** Answers the GB count (the fake db cannot run count(*)): a number, or "throw" for a failed read. */
function routeGbCount(harness: Harness, answer: number | "throw") {
  const db = harness.ctx.db as unknown as { query: (sql: string, params?: unknown[]) => Promise<unknown[]> };
  const query = db.query.bind(db);
  db.query = async (sql, params) => {
    if (/count\(\*\) AS n FROM \S+\.crm_contacts/.test(sql)) {
      if (answer === "throw") throw new Error("count down");
      return [{ n: String(answer) }];
    }
    return query(sql, params);
  };
}

async function inputs(harness: Harness) {
  const camp = (await getCampaign(harness.ctx, "camp-1"))!;
  return { camp, steps: await listSteps(harness.ctx, "camp-1") };
}

describe("W1-08 footer facts on the shipped sends", () => {
  it("composeEmail and handSentEmail carry the address and the contact's source, in text and HTML", async () => {
    const { harness } = await boot({ store: store({}, { basis_source: SOURCE }) });
    await setAddress(harness, ADDRESS);
    const { camp, steps } = await inputs(harness);
    const ada = { id: "ada", name: "Ada Lovelace", emails: ["ada@acme.test"], account_ids: [] as string[] };
    const composed = await composeEmail(harness.ctx, { companyId: CO, step: steps[0]!, contact: ada, email: "ada@acme.test", senderKey: "own", senderName: "Acme", campaign: camp });
    expect(composed.text).toContain(`Our address: ${ADDRESS}.`);
    expect(composed.text).toContain(`We got your details from: ${SOURCE}.`);
    expect(composed.html).toContain(`Our address: ${ADDRESS}.`);
    expect(composed.html).toContain(`We got your details from: ${SOURCE}.`);
    const hand = await handSentEmail(harness.ctx, { companyId: CO, campaign: camp, step: steps[0]!, contact: ada });
    expect(hand.text).toContain(`Our address: ${ADDRESS}.`);
    expect(hand.text).toContain(`We got your details from: ${SOURCE}.`);
    // No address on file for this person (no email): the reply-STOP-only branch carries them too.
    const noMail = await handSentEmail(harness.ctx, { companyId: CO, campaign: camp, step: steps[0]!, contact: { ...ada, emails: [] } });
    expect(noMail.text).toContain(`Our address: ${ADDRESS}.`);
    expect(noMail.text).toContain(`We got your details from: ${SOURCE}.`);
  });

  it("no setting and no source: the footer is the one it always was", async () => {
    const { harness } = await boot({ store: store() });
    const { camp, steps } = await inputs(harness);
    const ada = { id: "ada", name: "Ada Lovelace", emails: ["ada@acme.test"], account_ids: [] as string[] };
    const composed = await composeEmail(harness.ctx, { companyId: CO, step: steps[0]!, contact: ada, email: "ada@acme.test", senderKey: "own", senderName: "Acme", campaign: camp });
    expect(composed.text).not.toContain("Our address");
    expect(composed.text).not.toContain("We got your details");
    expect(composed.html).not.toContain("Our address");
  });

  it("a member: contact id has no CRM source, but the address still shows", async () => {
    const { harness } = await boot({ store: store({}, { basis_source: SOURCE }) });
    await setAddress(harness, ADDRESS);
    const { camp, steps } = await inputs(harness);
    const member = { id: "member:m1", name: "Mia", emails: ["mia@x.test"], account_ids: [] as string[] };
    const composed = await composeEmail(harness.ctx, { companyId: CO, step: steps[0]!, contact: member, email: "mia@x.test", senderKey: "own", senderName: "Acme", campaign: camp });
    expect(composed.text).toContain("Our address");
    expect(composed.text).not.toContain("We got your details");
  });

  it("a failing basis_source read still sends the footer (without the source)", async () => {
    const { harness } = await boot({ store: store({}, { basis_source: SOURCE }) });
    await setAddress(harness, ADDRESS);
    const { camp, steps } = await inputs(harness);
    const db = harness.ctx.db as unknown as { query: (sql: string, params?: unknown[]) => Promise<unknown[]> };
    const query = db.query.bind(db);
    db.query = async (sql, params) => {
      if (/SELECT basis_source FROM/.test(sql)) throw new Error("basis down");
      return query(sql, params);
    };
    const ada = { id: "ada", name: "Ada Lovelace", emails: ["ada@acme.test"], account_ids: [] as string[] };
    const composed = await composeEmail(harness.ctx, { companyId: CO, step: steps[0]!, contact: ada, email: "ada@acme.test", senderKey: "own", senderName: "Acme", campaign: camp });
    expect(composed.text).toContain("Our address");
    expect(composed.text).toContain("reply STOP");
    expect(composed.text).not.toContain("We got your details");
  });
});

describe("W1-08 gatherPreflight", () => {
  it("a cold campaign with an empty address errors no-postal-address", async () => {
    const { harness } = await boot({ store: store({ icp_id: "icp-1" }) });
    routeGbCount(harness, 0);
    const { camp, steps } = await inputs(harness);
    const result = await gatherPreflight(harness.ctx, CO, camp, steps, { network: false, audience: false });
    expect(result.errors.map((e) => e.code)).toContain("no-postal-address");
    await setAddress(harness, ADDRESS);
    expect((await gatherPreflight(harness.ctx, CO, camp, steps, { network: false, audience: false })).errors.map((e) => e.code)).not.toContain("no-postal-address");
  });

  it("a normal campaign needs the address once the gate is warn", async () => {
    const { harness } = await boot({ store: store() });
    const { camp, steps } = await inputs(harness);
    expect((await gatherPreflight(harness.ctx, CO, camp, steps, { network: false, audience: false })).errors.map((e) => e.code)).not.toContain("no-postal-address");
    await preferencesSave(harness.ctx, { companyId: CO, actor: { type: "user", userId: "local-board" } }, { emailBasisGate: "warn" });
    expect((await gatherPreflight(harness.ctx, CO, camp, steps, { network: false, audience: false })).errors.map((e) => e.code)).toContain("no-postal-address");
  });

  it("a cold campaign with UK contacts and no assessment errors; a failing count fails closed", async () => {
    const { harness } = await boot({ store: store({ icp_id: "icp-1" }) });
    await setAddress(harness, ADDRESS);
    routeGbCount(harness, 2);
    const { camp: draft, steps } = await inputs(harness);
    // A cold campaign's audience is its launch plan (S5-07), never its tags.
    const camp = { ...draft, icpSnapshot: { launch: { kind: "launch", requestedAt: "2026-12-02T00:00:00Z", criteriaHash: "a".repeat(64), promotedHash: "c".repeat(64), promoted: 2, contactIds: ["ada", "bob"] } } };
    const run = async (c = camp) => (await gatherPreflight(harness.ctx, CO, c, steps, { network: false, audience: true })).errors.map((e) => e.code);
    expect(await run()).toContain("no-li-assessment");
    expect(await run({ ...camp, liAssessment: "Interest: B2B; necessity: ..." })).not.toContain("no-li-assessment");
    const failing = (await boot({ store: store({ icp_id: "icp-1" }) })).harness;
    await setAddress(failing, ADDRESS);
    routeGbCount(failing, "throw");
    const result = await gatherPreflight(failing.ctx, CO, camp, steps, { network: false, audience: true });
    expect(result.errors.map((e) => e.code)).toContain("li-assessment-unknown");
  });
});

describe("W1-08 approval", () => {
  const request = (harness: Harness) => harness.executeTool<{ data?: Record<string, unknown>; error?: string }>("request-campaign-approval", { campaignId: "camp-1" }, { companyId: CO, agentId: "agent-camp" });

  it("shows the footer address and the assessment text when one is written", async () => {
    const { harness } = await boot({ store: store({ li_assessment: "Purpose: B2B outreach. Necessity: no lighter way. Balance: work address." }) });
    await setAddress(harness, ADDRESS);
    const result = await request(harness);
    expect(result.error).toBeUndefined();
    const issue = await harness.ctx.issues.get(String(result.data!.approvalIssueId), CO);
    expect(issue!.description).toContain(`- **Footer address:** ${ADDRESS}`);
    expect(issue!.description).toContain("- **Legitimate-interest assessment (UK):** Purpose: B2B outreach. Necessity: no lighter way. Balance: work address.");
  });

  it("with no address it says not set, and no assessment line on a normal campaign", async () => {
    const plain = await boot({ store: store() });
    const result = await request(plain.harness);
    const issue = await plain.harness.ctx.issues.get(String(result.data!.approvalIssueId), CO);
    expect(issue!.description).toContain("- **Footer address:** not set.");
    expect(issue!.description).not.toContain("Legitimate-interest assessment");
  });
});

describe("W1-08 approval of a cold campaign", () => {
  it("says no assessment is written (no UK contacts, so it still goes ahead)", async () => {
    const { harness } = await boot({ store: store({ icp_id: "icp-1" }) });
    await setAddress(harness, ADDRESS);
    routeGbCount(harness, 0);
    // Prospecting answers the tranche read an ICP campaign's approval makes (W1-21).
    const H = (c: string) => c.repeat(64);
    vi.mocked(harness.ctx.events.emit).mockImplementation(async (name: string, companyId: string, payload: unknown) => {
      if (name !== PROSPECTING_ROUTE_EVENTS.trancheRequested) return;
      const snapshot = { icp: { id: "icp-1", name: "ICP", scope: "own", status: "active", criteria: {}, criteriaHash: H("a") }, tranche: { count: 1, hash: H("b"), byBasis: {}, byCountry: {}, clientsExcluded: 0, samples: [] } };
      setTimeout(() => void harness.emit(`plugin.${PIB_PLUGINS.prospecting}.${PROSPECTING_ROUTE_EVENTS.trancheRead}`, { requestId: (payload as { requestId: string }).requestId, snapshot }, { companyId }), 1);
    });
    const result = await harness.executeTool<{ data?: Record<string, unknown>; error?: string }>("request-campaign-approval", { campaignId: "camp-1" }, { companyId: CO, agentId: "agent-camp" });
    expect(result.error).toBeUndefined();
    const issue = await harness.ctx.issues.get(String(result.data!.approvalIssueId), CO);
    expect(issue!.description).toContain("- **Legitimate-interest assessment (UK):** none written.");
  });
});

describe("countContactsInCountry", () => {
  it("returns 0 for an empty list and null on a database error", async () => {
    const { harness } = await boot({ store: store() });
    expect(await countContactsInCountry(harness.ctx, CO, [], "GB")).toBe(0);
    routeGbCount(harness, "throw");
    expect(await countContactsInCountry(harness.ctx, CO, ["bob"], "GB")).toBeNull();
  });
});
