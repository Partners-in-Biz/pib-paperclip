/**
 * PAR-15264 (rule PAR-10373): a limited person's contact, import and deal create on a real Postgres with the host's SQL
 * rules. The unit spec (`own-create.spec.ts`) runs the same rules on a fake database; this one covers what the fake cannot:
 * the dedupe reader past its default 10 rows, the multi-row insert as one all-or-nothing statement, the links, the owner
 * column and the deal's pipeline writes. It is NOT skipped in CI: `CI` set and no embedded Postgres fails the first test.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { accessCompanyScope, accessGrantScope } from "@partnersinbiz/pib-plugin-kit";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { ALL_MATCHES, contactsByEmail, contactsByPhone, insertContacts, insertLinks, removeContacts } from "../src/db.js";
import { createContact, linkContact } from "../src/domain.js";
import { NAMESPACE } from "../src/namespace.js";
import { embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";
import { runFor } from "@partnersinbiz/pib-plugin-kit/access-testing";

const available = await embeddedAvailable();
const CO = "co-1";
const JAN = "user-jan";
const KIM = "user-kim";
const N = NAMESPACE;
const at = "2026-11-01T00:00:00Z";
const member = (userId: string, role: string) => ({
  id: `m-${userId}`, companyId: CO, principalType: "user" as const, principalId: userId, status: "active" as const, membershipRole: role, grants: [], createdAt: at, updatedAt: at,
});
type Out = { id: string; name: string; matched?: boolean; custom: Record<string, unknown>; accountId: string | null; contacts: Array<{ id: string }>; deals: Array<{ id: string }> };
const MATCH = "A person with this email or phone is already in the CRM. Ask an owner or admin to give you access to them.";

describe("embedded Postgres is there when CI needs it", () => {
  it("is available (a skipped real-database spec would prove nothing)", () => {
    // Embedded Postgres initdb refuses to run as root (e.g. the VPS deploy runner); GitHub Actions runs non-root.
    if (process.env.CI && process.getuid?.() !== 0) expect(available).toBe(true);
  });
});

describe.skipIf(!available)("a limited person's contact, import and deal create on a real database", () => {
  let pg: PgHarness;
  let harness: ReturnType<typeof createTestHarness>;
  const q = async <T = Record<string, unknown>>(sql: string, values: unknown[] = []) => (await pg.client.query(sql, values)).rows as T[];

  beforeAll(async () => {
    pg = await startPg();
    harness = createTestHarness({ manifest, config: { timezone: "Africa/Johannesburg" } });
    harness.seed({ companies: [{ id: CO, issuePrefix: "PIB", name: "PiB" } as never], accessMembers: [member("owner", "owner"), member(JAN, "member"), member(KIM, "member")] as never });
    (harness.ctx as unknown as { db: unknown }).db = pg.ctx.db;
    await plugin.definition.setup(harness.ctx);
    await harness.ctx.state.set(accessCompanyScope(CO), { mode: "enforce", rev: 1, userIds: [], receivedAt: new Date().toISOString() });
    for (const user of [JAN, KIM]) await harness.ctx.state.set(accessGrantScope(CO, user), { preset: "clientManager" });
  }, 120_000);
  afterAll(async () => pg?.stop());
  beforeEach(async () => {
    await pg.reset();
    await q(`INSERT INTO ${N}.companies (id, company_id, name, domain, owner_user_id) VALUES ('acme', $1, 'Acme Plumbing', 'acme.co.za', $2), ('acme2', $1, 'Acme Two', null, $2), ('globex', $1, 'Globex', 'globex.test', null), ('kimco', $1, 'Kimco', null, $3)`, [CO, JAN, KIM]);
  });

  const act = <T = Out>(key: string, params: Record<string, unknown>, userId = JAN) => harness.performAction<T>(key, params, { companyId: CO, actor: { type: "user" as const, userId } });
  const tool = (name: string, params: Record<string, unknown>, userId = JAN) =>
    harness.executeTool<{ data?: Record<string, any>; error?: string }>(name, params, { companyId: CO, agentId: "agent-1", runId: "run-1", ...runFor(userId) });
  const person = (id: string, name: string, emails: string[], owner: string | null, createdAt: string, phones: string[] = []) =>
    q(`INSERT INTO ${N}.contacts (id, company_id, name, emails, phones, owner_user_id, created_at) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7)`, [id, CO, name, JSON.stringify(emails), JSON.stringify(phones), owner, createdAt]);
  const counts = async () => ({
    contacts: (await q<{ n: number }>(`SELECT count(*)::int AS n FROM ${N}.contacts`))[0]!.n,
    links: (await q<{ n: number }>(`SELECT count(*)::int AS n FROM ${N}.contact_companies`))[0]!.n,
    deals: (await q<{ n: number }>(`SELECT count(*)::int AS n FROM ${N}.deals`))[0]!.n,
    pipelines: (await q<{ n: number }>(`SELECT count(*)::int AS n FROM ${N}.pipelines`))[0]!.n,
  });

  it("the dedupe reader: the default stops at 10 matches, ALL_MATCHES does not, and phones match on their last 9 digits", async () => {
    for (let i = 0; i < 12; i++) await person(`o${i}`, `Other ${i}`, ["Shared@Acme.co.za "], null, `2025-01-${String(i + 1).padStart(2, "0")}T00:00:00Z`, ["+27 82 555 0100"]);
    expect(await contactsByEmail(pg.ctx, CO, "shared@acme.co.za")).toHaveLength(10);
    expect(await contactsByEmail(pg.ctx, CO, "shared@acme.co.za", ALL_MATCHES)).toHaveLength(12);
    expect(await contactsByPhone(pg.ctx, CO, "825550100", ALL_MATCHES)).toHaveLength(12);
    expect((await contactsByEmail(pg.ctx, CO, "shared@acme.co.za", ALL_MATCHES))[0]!.id).toBe("o0");
    expect(await contactsByEmail(pg.ctx, "co-2", "shared@acme.co.za", ALL_MATCHES)).toHaveLength(0);
  });

  it("create-contact: his match is found behind 12 other people's (the default read would have missed it), and used", async () => {
    for (let i = 0; i < 12; i++) await person(`o${i}`, `Other ${i}`, ["shared@acme.co.za"], null, `2025-01-${String(i + 1).padStart(2, "0")}T00:00:00Z`);
    await person("mine", "My Person", ["shared@acme.co.za"], JAN, "2026-06-01T00:00:00Z");
    const before = await counts();
    const out = await act("crm.create-contact", { name: "Shared S", emails: ["shared@acme.co.za"], companyRecordId: "acme" });
    expect(out.id).toBe("mine");
    expect(out.matched).toBe(true);
    expect(await counts()).toEqual({ ...before, links: before.links + 1 });
    expect((await q<{ account_id: string }>(`SELECT account_id FROM ${N}.contact_companies WHERE contact_id = 'mine'`)).map((r) => r.account_id)).toEqual(["acme"]);
  });

  it("create-contact: every match someone else's is one fixed refusal, with nothing written and one audit entry", async () => {
    for (let i = 0; i < 11; i++) await person(`o${i}`, `Other ${i}`, ["shared@acme.co.za"], i === 3 ? KIM : null, `2025-01-${String(i + 1).padStart(2, "0")}T00:00:00Z`);
    const before = await counts();
    const out = await tool("create-contact", { name: "Shared S", emails: ["shared@acme.co.za"], companyRecordId: "acme" });
    expect(out.error).toBe(MATCH);
    expect(JSON.stringify(out)).not.toMatch(/Other|user-kim|o3/);
    expect(await counts()).toEqual(before);
    expect(harness.activity.filter((a) => /not theirs/.test(a.message)).length).toBeGreaterThan(0);
  });

  it("create-contact on two companies: one contact row owned by him, two links; a company that is not his writes nothing", async () => {
    const out = await act("crm.create-contact", { name: "Two Cos", emails: ["two@acme.co.za"], companyRecordIds: ["acme", "company:acme2"], custom: { note: "x" } });
    expect(await q(`SELECT owner_user_id, custom, emails FROM ${N}.contacts WHERE id = $1`, [out.id])).toEqual([{ owner_user_id: JAN, custom: { note: "x" }, emails: ["two@acme.co.za"] }]);
    expect((await q<{ account_id: string }>(`SELECT account_id FROM ${N}.contact_companies WHERE contact_id = $1 ORDER BY account_id`, [out.id])).map((r) => r.account_id)).toEqual(["acme", "acme2"]);
    const before = await counts();
    await expect(act("crm.create-contact", { name: "Mix", companyRecordIds: ["acme", "globex"] })).rejects.toThrow("Company was not found");
    await expect(act("crm.create-contact", { name: "Flag", companyRecordId: "acme", custom: { canary: true } })).rejects.toThrow(/canary/);
    expect(await counts()).toEqual(before);
  });

  it("import: one multi-row insert for the people and one for their links; owner, links and a person listed twice", async () => {
    const out = await act("crm.import-contacts", {
      csv: ["name,emails,phones,tags,companies", "A One,a@acme.co.za,,t1,acme", "B Two,b@acme.co.za,0825550101,,acme;acme2", "A again,a@acme.co.za;a2@acme.co.za,,,acme", "C Three,,,,acme2"].join("\n"),
    });
    expect(out).toEqual({ created: 3, updated: 1 });
    const rows = await q(`SELECT name, owner_user_id, emails FROM ${N}.contacts ORDER BY name`);
    expect(rows).toEqual([
      { name: "A One", owner_user_id: JAN, emails: ["a@acme.co.za", "a2@acme.co.za"] },
      { name: "B Two", owner_user_id: JAN, emails: ["b@acme.co.za"] },
      { name: "C Three", owner_user_id: JAN, emails: [] },
    ]);
    expect((await q<{ n: number }>(`SELECT count(*)::int AS n FROM ${N}.contact_companies`))[0]!.n).toBe(4);
    expect((await act("crm.load", {})).contacts).toHaveLength(3);
  });

  it("import: one bad row among 40 refuses the whole file and the database holds exactly what it held before", async () => {
    await person("grace", "Grace", ["grace@globex.test"], null, "2025-01-01T00:00:00Z");
    const good = Array.from({ length: 39 }, (_, i) => `P${i},p${i}@acme.co.za,,,acme`);
    for (const bad of ["Bad,bad@globex.test,,,globex", "Dup,grace@globex.test,,,acme", "Flag,f@x.test,,canary,acme"]) {
      const before = await counts();
      const rows = ["name,emails,phones,tags,companies", ...good.slice(0, 20), bad, ...good.slice(20)];
      await expect(act("crm.import-contacts", { csv: rows.join("\n") })).rejects.toThrow(/Nothing was imported: 1 row was refused \(row 22 /);
      expect(await counts()).toEqual(before);
    }
  });

  it("import: his own contact is filled in; the same address on another person is not touched; 12 others sharing it do not hide his", async () => {
    for (let i = 0; i < 12; i++) await person(`o${i}`, `Other ${i}`, ["shared@acme.co.za"], null, `2025-01-${String(i + 1).padStart(2, "0")}T00:00:00Z`);
    await person("mine", "My Person", ["shared@acme.co.za"], JAN, "2026-06-01T00:00:00Z");
    const others = JSON.stringify(await q(`SELECT * FROM ${N}.contacts WHERE id LIKE 'o%' ORDER BY id`));
    expect(await act("crm.import-contacts", { csv: "name,emails,tags,companies\nShared S,shared@acme.co.za,vip,acme" })).toEqual({ created: 0, updated: 1 });
    expect((await q<{ tags: string[] }>(`SELECT tags FROM ${N}.contacts WHERE id = 'mine'`))[0]!.tags).toEqual(["vip"]);
    expect(JSON.stringify(await q(`SELECT * FROM ${N}.contacts WHERE id LIKE 'o%' ORDER BY id`))).toBe(others);
  });

  it("the multi-row insert is all-or-nothing: a duplicate id in the second row writes neither; removeContacts undoes a batch inside its workspace only", async () => {
    await person("taken", "Taken", [], null, "2025-01-01T00:00:00Z");
    const draft = (id: string) => createContact({ companyId: CO, name: id, emails: [`${id}@x.test`], id, ownerUserId: JAN });
    await expect(insertContacts(pg.ctx, [draft("new1"), draft("taken")])).rejects.toThrow();
    expect((await q<{ id: string }>(`SELECT id FROM ${N}.contacts ORDER BY id`)).map((r) => r.id)).toEqual(["taken"]);
    await insertContacts(pg.ctx, [draft("new1"), draft("new2")]);
    await insertLinks(pg.ctx, [linkContact({ companyId: CO, contactId: "new1", accountId: "acme" }), linkContact({ companyId: CO, contactId: "new2", accountId: "acme" })]);
    await q(`INSERT INTO ${N}.contacts (id, company_id, name) VALUES ('elsewhere', 'co-2', 'Else')`);
    await removeContacts(pg.ctx, CO, ["new1", "new2", "elsewhere"]);
    expect((await q<{ id: string }>(`SELECT id FROM ${N}.contacts ORDER BY id`)).map((r) => r.id)).toEqual(["elsewhere", "taken"]);
    await insertContacts(pg.ctx, []);
    await insertLinks(pg.ctx, []);
  });

  it("create-deal: his company writes the deal and its pipeline, owned by him; another company, none, or a flag writes nothing at all", async () => {
    const before = await counts();
    await expect(act("crm.create-deal", { title: "x", companyRecordId: "globex" })).rejects.toThrow("Company was not found");
    await expect(act("crm.create-deal", { title: "x" })).rejects.toThrow(/Name the company/);
    await expect(act("crm.create-deal", { title: "x", companyRecordId: "acme", owner_user_id: KIM })).rejects.toThrow(/owner or admin/);
    expect(await counts()).toEqual(before);
    const made = await act("crm.create-deal", { title: "Acme job", companyRecordId: "acme", amountMinor: 1200 });
    expect(await q(`SELECT account_id, owner_user_id, amount_minor FROM ${N}.deals WHERE id = $1`, [made.id])).toEqual([{ account_id: "acme", owner_user_id: JAN, amount_minor: "1200" }]);
    expect((await act("crm.load", {})).deals.map((d) => d.id)).toEqual([made.id]);
  });
});
