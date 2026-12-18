/**
 * W1-06 (B4, S8): the verdict reads rows only from Campaigns `channel_consents` and `outreach_rules`.
 * Real Postgres through the embedded harness.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { upsertConsent } from "../src/db.js";
import { basisVerdicts } from "../src/outreach-rules.js";
import { NAMESPACE } from "../src/namespace.js";
import { boot, CO } from "./helpers/harness.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const available = await embeddedAvailable();
const N = NAMESPACE;

describe("channel consent store: the only one the gate reads (S8)", () => {
  it("outreach-rules.ts reads channel_consents and never CRM consent_records", () => {
    const src = readFileSync(join(import.meta.dirname, "../src/outreach-rules.ts"), "utf8");
    const code = src.split("\n").filter((l) => !l.trim().startsWith("*") && !l.trim().startsWith("/*") && !l.trim().startsWith("//")).join("\n");
    expect(code).toContain("channel_consents");
    expect(code).not.toMatch(/consent_records/);
  });
  it("record-channel-consent with channel email is still refused", async () => {
    const { harness } = await boot({});
    const result = await harness.executeTool<{ error?: string }>("record-channel-consent", { channel: "email", contactIds: ["ada"], evidence: "Said yes on the form on 1 December" }, { companyId: CO, agentId: "agent-camp" });
    expect(result.error).toMatch(/channel must be sms or whatsapp/);
  });
});

describe.skipIf(!available)("basisVerdicts (postgres)", () => {
  let h: PgHarness;
  beforeAll(async () => {
    h = await startPg();
  }, 60_000);
  afterAll(async () => {
    await h?.stop();
  });
  beforeEach(async () => {
    await h.reset();
  });
  const q = (sql: string, params: unknown[] = []) => h.client.query(sql, params);
  const contact = (id: string, email: string, f: { country?: string | null; entity?: string | null; basis?: string | null; phones?: string[]; lifecycle?: string; accounts?: string[] } = {}) =>
    q(
      `INSERT INTO ${N}.crm_contacts (id, company_id, name, emails, phones, lifecycle, account_ids, updated_at, country, entity_type, lawful_basis)
       VALUES ($1, $2, $1, $3, $4, $5, $6, now(), $7, $8, $9)`,
      [id, CO, [email], f.phones ?? [], f.lifecycle ?? "lead", f.accounts ?? [], f.country ?? null, f.entity ?? null, f.basis ?? null],
    );
  const consent = (address: string, over: Record<string, unknown> = {}) =>
    upsertConsent(h.ctx, { companyId: CO, channel: "email", address, senderKey: "", granted: true, basis: "consent", source: "form", evidence: "Ticked the box on the signup form", contactId: null, recordedAt: "2026-12-01T00:00:00Z", recordedBy: null, ...over } as never);
  const verdict = async (id: string, senderKey = "") => (await basisVerdicts(h.ctx, CO, [id], senderKey)).get(id)!;

  it("custom.lawful_basis=consent without a row fails", async () => {
    await contact("c1", "a@firm.example", { country: "ZA", basis: "consent" });
    expect(await verdict("c1")).toMatchObject({ allowed: false, reason: "needs_consent" });
  });

  it("an import-sourced email consent row fails; a form row passes; a reply row passes", async () => {
    await contact("c1", "a@firm.example", { country: "ZA" });
    await consent("a@firm.example", { source: "import" });
    expect(await verdict("c1")).toMatchObject({ allowed: false, reason: "needs_consent" });
    await consent("a@firm.example", { source: "form" });
    expect(await verdict("c1")).toMatchObject({ allowed: true, basis: "consent" });
    await consent("a@firm.example", { source: "reply", recordedAt: "2026-12-02T00:00:00Z" });
    expect(await verdict("c1")).toMatchObject({ allowed: true, basis: "consent" });
    await consent("a@firm.example", { granted: false, recordedAt: "2026-12-03T00:00:00Z" });
    expect(await verdict("c1")).toMatchObject({ allowed: false });
  });

  it("consent given to sender A does not count for sender B", async () => {
    await contact("c1", "a@firm.example", { country: "ZA" });
    await consent("a@firm.example", { senderKey: "client:acme" });
    expect(await verdict("c1", "client:acme")).toMatchObject({ allowed: true });
    expect(await verdict("c1", "")).toMatchObject({ allowed: false, reason: "needs_consent" });
  });

  it("a GB-declared .co.za contact gets ZA rules", async () => {
    await contact("c1", "a@firm.co.za", { country: "GB", entity: "company", basis: "legitimate_interest" });
    await contact("c2", "b@plain.example", { country: "GB", entity: "company", basis: "legitimate_interest", phones: ["+27 82 000 0000"] });
    await contact("c3", "c@plain.example", { country: "GB", entity: "company", basis: "legitimate_interest" });
    const all = await basisVerdicts(h.ctx, CO, ["c1", "c2", "c3"], "");
    expect(all.get("c1")).toMatchObject({ allowed: false, reason: "needs_consent", country: "ZA", zaOverride: true });
    expect(all.get("c2")).toMatchObject({ allowed: false, reason: "needs_consent", country: "ZA" });
    expect(all.get("c3")).toMatchObject({ allowed: true, basis: "legitimate_interest", country: "GB" });
  });

  it("a company at a .co.za domain, and entity unknown in GB, and a missing country", async () => {
    await q(`INSERT INTO ${N}.crm_companies (id, company_id, name, domain, lifecycle, updated_at) VALUES ('acme', $1, 'Acme', 'acme.co.za', 'prospect', now())`, [CO]);
    await contact("c1", "a@gmail.example", { country: "GB", entity: "company", basis: "legitimate_interest", accounts: ["acme"] });
    await contact("c2", "b@x.example", { country: "GB", entity: "unknown", basis: "legitimate_interest" });
    await contact("c3", "c@x.example", {});
    const all = await basisVerdicts(h.ctx, CO, ["c1", "c2", "c3", "missing"], "");
    expect(all.get("c1")).toMatchObject({ allowed: false, country: "ZA" });
    expect(all.get("c2")).toMatchObject({ allowed: false, reason: "needs_consent" });
    expect(all.get("c3")).toMatchObject({ allowed: false, reason: "unknown_country" });
    expect(all.get("missing")).toMatchObject({ allowed: false, reason: "unknown_country" });
  });

  it("company country ZA forces ZA rules, with no other ZA signal (W1-29, PAR-20856)", async () => {
    await q(`INSERT INTO ${N}.crm_companies (id, company_id, name, domain, lifecycle, updated_at, country) VALUES ('za-co', $1, 'Za Co', 'zaco.example', 'prospect', now(), 'ZA')`, [CO]);
    await q(`INSERT INTO ${N}.crm_companies (id, company_id, name, domain, lifecycle, updated_at, country) VALUES ('gb-co', $1, 'Gb Co', 'gbco.example', 'prospect', now(), 'GB')`, [CO]);
    // A second company with no country does not hide the ZA one.
    await q(`INSERT INTO ${N}.crm_companies (id, company_id, name, domain, lifecycle, updated_at) VALUES ('plain', $1, 'Plain', 'plain.example', 'prospect', now())`, [CO]);
    await contact("c1", "a@plain.example", { country: "GB", entity: "company", basis: "legitimate_interest", accounts: ["plain", "za-co"] });
    await contact("c2", "b@plain.example", { country: "GB", entity: "company", basis: "legitimate_interest", accounts: ["gb-co"] });
    const all = await basisVerdicts(h.ctx, CO, ["c1", "c2"], "");
    expect(all.get("c1")).toMatchObject({ allowed: false, reason: "needs_consent", country: "ZA", regime: "consent_required", zaOverride: true });
    expect(all.get("c2")).toMatchObject({ allowed: true, basis: "legitimate_interest", country: "GB" });
    // A deleted ZA company is no signal.
    await q(`UPDATE ${N}.crm_companies SET deleted = true WHERE id = 'za-co'`);
    expect((await basisVerdicts(h.ctx, CO, ["c1"], "")).get("c1")).toMatchObject({ allowed: true, country: "GB" });
  });

  it("owner rows override the defaults; DE stays blocked", async () => {
    await contact("c1", "a@x.example", { country: "FR", basis: "legitimate_interest" });
    await contact("c2", "b@x.example", { country: "DE", basis: "legitimate_interest" });
    expect((await verdict("c1")).reason).toBe("country_blocked");
    await q(`INSERT INTO ${N}.outreach_rules (company_id, country, regime, updated_by) VALUES ($1, 'FR', 'opt_out', 'u'), ($1, 'DE', 'opt_out', 'u')`, [CO]);
    expect(await verdict("c1")).toMatchObject({ allowed: true });
    expect(await verdict("c2")).toMatchObject({ allowed: false, reason: "country_blocked" });
  });

  it("a customer (lifecycle, or at a customer company) takes the s69(3) route but never DE", async () => {
    await q(`INSERT INTO ${N}.crm_companies (id, company_id, name, lifecycle, updated_at) VALUES ('cust', $1, 'Cust', 'customer', now())`, [CO]);
    await contact("c1", "a@x.example", { country: "ZA", lifecycle: "customer" });
    await contact("c2", "b@x.example", { country: "ZA", accounts: ["cust"] });
    await contact("c3", "c@x.example", { country: "DE", lifecycle: "customer" });
    const all = await basisVerdicts(h.ctx, CO, ["c1", "c2", "c3"], "");
    expect(all.get("c1")).toMatchObject({ allowed: true, basis: "existing_customer" });
    expect(all.get("c2")).toMatchObject({ allowed: true, basis: "existing_customer" });
    expect(all.get("c3")).toMatchObject({ allowed: false, reason: "country_blocked" });
  });
});
