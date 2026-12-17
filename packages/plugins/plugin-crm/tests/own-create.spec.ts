/**
 * PAR-15264 (plan PAR-15255 section 3.1, G9): a limited person on enforce creates contacts, imports contacts and creates
 * deals on his own companies. Jan (preset Client manager, scope `linked`) owns Acme; Kim, a second limited member, owns
 * Kimco; Globex is nobody's of theirs. Per rule: a company that is not his is refused like a guessed id and nothing is
 * written; the field allowlist; the dedupe takes his match and never names another person's; one bad import row refuses
 * the whole import. The owner, and the switch off or on report, keep today's behaviour.
 */
import { describe, expect, it } from "vitest";
import { accessCompanyScope, accessGrantScope } from "@partnersinbiz/pib-plugin-kit";
import { CRM_TOOLS } from "../src/tools.js";
import { OWN_ALLOWED_FIELDS, OWN_IMPORT_COLUMNS, isRefusedOwnField } from "../src/own-fields.js";
import { boot, CO, company, contact, deal, seed } from "./helpers/crm.js";
import type { Route, Row, Store } from "./helpers/fake-db.js";
import { runFor } from "@partnersinbiz/pib-plugin-kit/access-testing";

type Out = { id: string; name: string; matched?: boolean; custom: Record<string, unknown>; accountId: string | null; contacts: Array<{ id: string }>; deals: Array<{ id: string }> };
const OWNER = "user-owner";
const JAN = "user-jan";
const KIM = "user-kim";
const at = "2026-11-01T00:00:00Z";
const member = (userId: string, role: string) => ({
  id: `m-${userId}`, companyId: CO, principalType: "user" as const, principalId: userId, status: "active" as const, membershipRole: role, grants: [], createdAt: at, updatedAt: at,
});
const MANAGED: Route = [/manager_user_ids @> jsonb_build_array/, (p, s) =>
  (s.companies ?? []).filter((row) => row.company_id === p[0] && (row.owner_user_id === p[1] || ((row.manager_user_ids as string[] | undefined) ?? []).includes(String(p[1])))).map((row) => ({ id: row.id }))];

const MATCH = "A person with this email or phone is already in the CRM. Ask an owner or admin to give you access to them.";
const NOT_FOUND_COMPANY = "Company was not found";
const CANARY = "The canary flag can only be set by an owner or admin.";

/** Acme (Jan's) with Ada; Globex (not his) with Grace; Kimco (Kim's) with Kai; Zed, Globex's oldest, shares Ada's address. */
function store(): Store {
  const base = seed();
  return {
    ...base,
    companies: [
      company("acme", "Acme Plumbing", { domain: "acme.co.za", owner_user_id: JAN }),
      company("globex", "Globex", { domain: "globex.test" }),
      company("kimco", "Kimco", { owner_user_id: KIM }),
    ],
    contacts: [
      contact("zed", "Zed Globex", { emails: ["ada@acme.co.za"], phones: ["+27 82 555 0100"], created_at: "2025-01-01T00:00:00Z" }),
      contact("ada", "Ada Lovelace", { emails: ["ada@acme.co.za"], created_at: "2025-06-01T00:00:00Z" }),
      contact("grace", "Grace Hopper", { emails: ["grace@globex.test"], phones: ["082 555 0199"] }),
      contact("kai", "Kai Kimco", { emails: ["kai@kimco.test"] }),
    ],
    contact_companies: [
      { id: "l0", company_id: CO, contact_id: "zed", account_id: "globex", role_label: "staff", created_at: at },
      { id: "l1", company_id: CO, contact_id: "ada", account_id: "acme", role_label: "owner", created_at: at },
      { id: "l2", company_id: CO, contact_id: "grace", account_id: "globex", role_label: "buyer", created_at: at },
      { id: "l3", company_id: CO, contact_id: "kai", account_id: "kimco", role_label: "staff", created_at: at },
    ],
    deals: [deal("d-globex", "Globex site", { account_id: "globex", contact_id: "grace" })],
  };
}

async function world(mode: "off" | "report" | "enforce" | null) {
  const booted = await boot({ store: store(), routes: [MANAGED] });
  const { harness } = booted;
  harness.seed({ accessMembers: [member(OWNER, "owner"), member(JAN, "member"), member(KIM, "member")] as never });
  if (mode) await harness.ctx.state.set(accessCompanyScope(CO), { mode, rev: 1, userIds: [], receivedAt: new Date().toISOString() });
  for (const user of [JAN, KIM]) await harness.ctx.state.set(accessGrantScope(CO, user), { preset: "clientManager" });
  const act = <T = Out>(key: string, params: Record<string, unknown>, userId = JAN) =>
    harness.performAction<T>(key, params, { companyId: CO, actor: { type: "user" as const, userId } });
  const tool = (name: string, params: Record<string, unknown>, userId = JAN) =>
    harness.executeTool<{ data?: Record<string, any>; error?: string }>(name, params, { companyId: CO, agentId: "agent-1", runId: "run-1", ...runFor(userId) });
  const rows = booted.store as Record<string, Array<Row>>;
  const snap = () => JSON.stringify({ contacts: rows.contacts, links: rows.contact_companies, deals: rows.deals, activities: rows.activities ?? [], handoffs: rows.handoffs ?? [] });
  return { ...booted, rows, act, tool, snap };
}

const csv = (...lines: string[]) => ["name,emails,phones,tags,companies", ...lines].join("\n");

describe("PAR-15264: create-contact for a limited person", () => {
  it("naming one of his companies: created, owned by him, linked, and it is his", async () => {
    const { act, tool, rows } = await world("enforce");
    const made = await act("crm.create-contact", { name: "Nia New", emails: ["nia@acme.co.za"], companyRecordId: "company:acme" });
    const row = rows.contacts.find((c) => c.id === made.id)!;
    expect(row.owner_user_id).toBe(JAN);
    expect(rows.contact_companies.filter((l) => l.contact_id === made.id).map((l) => l.account_id)).toEqual(["acme"]);
    expect((await act("crm.load", {})).contacts.map((c) => c.id)).toContain(made.id);
    const viaTool = await tool("create-contact", { name: "Tom Tool", companyRecordIds: ["acme"] });
    expect(rows.contacts.find((c) => c.id === viaTool.data!.id)!.owner_user_id).toBe(JAN);
  });

  it("naming one of his companies and one other: refused like a guessed id, nothing written", async () => {
    const { act, tool, snap } = await world("enforce");
    const before = snap();
    await expect(act("crm.create-contact", { name: "Mix", companyRecordIds: ["acme", "globex"] })).rejects.toThrow(NOT_FOUND_COMPANY);
    expect((await tool("create-contact", { name: "Mix", companyRecordIds: ["acme", "globex"] })).error).toBe(NOT_FOUND_COMPANY);
    await expect(act("crm.create-contact", { name: "Only other", companyRecordId: "globex" })).rejects.toThrow(NOT_FOUND_COMPANY);
    await expect(act("crm.create-contact", { name: "Guess", companyRecordId: "nope" })).rejects.toThrow(NOT_FOUND_COMPANY);
    // Another limited member's company is refused with the same answer.
    await expect(act("crm.create-contact", { name: "Kim's", companyRecordId: "kimco" })).rejects.toThrow(NOT_FOUND_COMPANY);
    expect(snap()).toBe(before);
  });

  it("naming no company: refused, nothing written", async () => {
    const { act, snap } = await world("enforce");
    const before = snap();
    await expect(act("crm.create-contact", { name: "Loose" })).rejects.toThrow(/Name the company/);
    expect(snap()).toBe(before);
  });

  it("field allowlist: the canary key and tag, the owner, the assignee and a share are refused, at the top and inside custom", async () => {
    const { act, tool, snap } = await world("enforce");
    const before = snap();
    const named = { name: "Flag", companyRecordId: "acme" };
    for (const flag of [{ custom: { canary: true } }, { custom: { Canary: false } }, { tags: ["Canary"] }]) {
      await expect(act("crm.create-contact", { ...named, ...flag })).rejects.toThrow(CANARY);
      expect((await tool("create-contact", { ...named, ...flag })).error).toBe(CANARY);
    }
    for (const flag of [{ owner_user_id: KIM }, { ownerUserId: KIM }, { assigneeAgentId: "a" }, { share: [KIM] }, { custom: { dryRun: true } }, { custom: { owner_user_id: KIM } }, { humanOwned: ["name"] }]) {
      await expect(act("crm.create-contact", { ...named, ...flag })).rejects.toThrow(/can only be set by an owner or admin/);
    }
    expect(snap()).toBe(before);
    expect((await act("crm.create-contact", { ...named, custom: { note: "met at the expo" } })).custom).toEqual({ note: "met at the expo" });
  });

  it("dedupe with mixed matches: his match is used (the oldest, someone else's, is not touched) and the answer names no one else", async () => {
    const { act, rows } = await world("enforce");
    const zedBefore = JSON.stringify(rows.contacts.find((c) => c.id === "zed"));
    const out = await act("crm.create-contact", { name: "Ada L", emails: ["ada@acme.co.za"], phones: ["0825550100"], companyRecordId: "acme", tags: ["vip"] });
    expect(out.id).toBe("ada");
    expect(out.matched).toBe(true);
    expect(JSON.stringify(out)).not.toMatch(/zed|globex/i);
    expect(JSON.stringify(rows.contacts.find((c) => c.id === "zed"))).toBe(zedBefore);
    expect(rows.contacts.filter((c) => c.name === "Ada L")).toHaveLength(0);
    expect(rows.contacts.find((c) => c.id === "ada")!.tags).toContain("vip");
  });

  it("dedupe where every match is someone else's: one fixed answer, no name, nothing written, one audit entry", async () => {
    const { act, tool, snap, harness } = await world("enforce");
    const before = snap();
    const answers: unknown[] = [];
    for (const params of [{ emails: ["grace@globex.test"] }, { phones: ["+27 82 555 0199"] }]) {
      await expect(act("crm.create-contact", { name: "Gracie", companyRecordId: "acme", ...params })).rejects.toThrow(new RegExp(`^${MATCH.replace(/[.]/g, "\\.")}$`));
      const viaTool = await tool("create-contact", { name: "Gracie", companyRecordId: "acme", ...params });
      answers.push(viaTool);
      expect(viaTool.error).toBe(MATCH);
      expect(JSON.stringify(viaTool)).not.toMatch(/grace|hopper|globex|owner_user|ownerUserId/i);
    }
    expect(answers[0]).toEqual(answers[1]);
    expect(snap()).toBe(before);
    const audits = harness.activity.filter((a) => /not theirs/.test(a.message));
    expect(audits).toHaveLength(4);
    expect(audits[0]).toMatchObject({ entityType: "crm_contact", metadata: { userId: JAN, attemptedName: "Gracie" } });
    expect(JSON.stringify(audits)).not.toMatch(/grace@|hopper/i);
  });

  it("two scopes: Kim never matches or reaches Jan's contact, and Jan never Kim's", async () => {
    const { act, snap } = await world("enforce");
    const before = snap();
    await expect(act("crm.create-contact", { name: "Poacher", emails: ["ada@acme.co.za"], companyRecordId: "kimco" }, KIM)).rejects.toThrow(new RegExp(`^${MATCH.replace(/[.]/g, "\\.")}$`));
    await expect(act("crm.create-contact", { name: "Poacher", emails: ["kai@kimco.test"], companyRecordId: "acme" })).rejects.toThrow(MATCH);
    await expect(act("crm.create-contact", { name: "Poacher", emails: ["ada@acme.co.za"], companyRecordId: "acme" }, KIM)).rejects.toThrow(NOT_FOUND_COMPANY);
    expect(snap()).toBe(before);
    expect((await act("crm.create-contact", { name: "Kai K", emails: ["kai@kimco.test"], companyRecordId: "kimco" }, KIM)).id).toBe("kai");
  });
});

describe("PAR-15264: create-deal for a limited person", () => {
  it("his company: created, owned by him, and it is his", async () => {
    const { act, rows } = await world("enforce");
    const made = await act("crm.create-deal", { title: "Acme job", companyRecordId: "acme", amountMinor: 5000 });
    expect(rows.deals.find((d) => d.id === made.id)!.owner_user_id).toBe(JAN);
    expect((await act("crm.load", {})).deals.map((d) => d.id)).toContain(made.id);
    expect((await act("crm.create-deal", { title: "With Ada", companyRecordId: "acme", contactId: "ada" })).accountId).toBe("acme");
  });

  it("another company, no company, another person's contact or a guessed id: refused, nothing written (not even the default pipeline)", async () => {
    const { act, tool, snap, rows } = await world("enforce");
    const before = snap();
    const pipelines = JSON.stringify(rows.pipelines ?? []);
    await expect(act("crm.create-deal", { title: "x", companyRecordId: "globex" })).rejects.toThrow(NOT_FOUND_COMPANY);
    expect((await tool("create-deal", { title: "x", companyRecordId: "kimco" })).error).toBe(NOT_FOUND_COMPANY);
    await expect(act("crm.create-deal", { title: "x", companyRecordId: "nope" })).rejects.toThrow(NOT_FOUND_COMPANY);
    await expect(act("crm.create-deal", { title: "x" })).rejects.toThrow(/Name the company/);
    await expect(act("crm.create-deal", { title: "x", companyRecordId: "acme", contactId: "grace" })).rejects.toThrow("Contact was not found");
    expect(snap()).toBe(before);
    expect(JSON.stringify(rows.pipelines ?? [])).toBe(pipelines);
  });

  it("the canary flag, the owner and a share are refused", async () => {
    const { act, tool, snap } = await world("enforce");
    const before = snap();
    for (const flag of [{ custom: { canary: true } }, { canary: true }, { owner_user_id: KIM }, { ownerUserId: KIM }, { share: ["x"] }, { assigneeAgentId: "a" }]) {
      await expect(act("crm.create-deal", { title: "x", companyRecordId: "acme", ...flag })).rejects.toThrow(/can only be set by an owner or admin/);
      expect((await tool("create-deal", { title: "x", companyRecordId: "acme", ...flag })).error).toMatch(/can only be set by an owner or admin/);
    }
    expect(snap()).toBe(before);
  });
});

describe("PAR-15264: import-contacts for a limited person", () => {
  it("every row names his company: all created and linked, owned by him; a person listed twice in the file is one", async () => {
    const { act, rows } = await world("enforce");
    const out = await act("crm.import-contacts", {
      csv: csv("Nia N,nia@acme.co.za,,lead;vip,company:acme", "Nia again,nia@acme.co.za;n2@acme.co.za,,,acme", "Omar O,omar@acme.co.za,,,acme"),
    });
    expect(out).toEqual({ created: 2, updated: 1 });
    const nia = rows.contacts.find((c) => c.name === "Nia N")!;
    expect(nia.owner_user_id).toBe(JAN);
    expect(nia.emails).toEqual(["nia@acme.co.za", "n2@acme.co.za"]);
    expect(rows.contact_companies.filter((l) => l.contact_id === nia.id).map((l) => l.account_id)).toEqual(["acme"]);
    expect(rows.contacts.filter((c) => c.owner_user_id === JAN)).toHaveLength(2);
  });

  it("one bad row refuses the whole import with the row numbers, and nothing is written", async () => {
    const { act, tool, snap } = await world("enforce");
    const before = snap();
    const good = "Good G,good@acme.co.za,,,acme";
    for (const bad of [
      "Bad B,bad@globex.test,,,globex",
      "Mix M,mix@acme.co.za,,,acme;globex",
      "No Co,noco@acme.co.za,,,",
      "Flag F,f@acme.co.za,,Canary,acme",
      "Dup D,grace@globex.test,,,acme",
      "Dup P,,0825550199,,acme",
      "Kimmy,kai@kimco.test,,,acme",
    ]) {
      await expect(act("crm.import-contacts", { csv: csv(good, bad, good.replace("good@", "good2@")) })).rejects.toThrow(/Nothing was imported: 1 row was refused \(row 3 /);
      expect((await tool("import-contacts", { csv: csv(good, bad) })).error).toMatch(/Nothing was imported.*row 3/);
    }
    const two = await tool("import-contacts", { csv: csv("A,,,,globex", "B,,,,acme", "C,,,,kimco") });
    expect(two.error).toMatch(/2 rows were refused \(row 2 .*; row 4 /);
    expect(snap()).toBe(before);
  });

  it("a refused match names no one: the answer and the audit entry hold no address, name or company", async () => {
    const { act, harness } = await world("enforce");
    const error = await act("crm.import-contacts", { csv: csv("Bad,grace@globex.test,,,acme") }).catch((e: Error) => e.message);
    expect(error).toBe("Nothing was imported: 1 row was refused (row 2 matches a person who is already in the CRM).");
    expect(JSON.stringify(harness.activity.filter((a) => /not theirs/.test(a.message)))).not.toMatch(/grace|hopper|globex/i);
  });

  it("his own contact in the file is filled in and linked to the company named; the oldest match of another person is not touched", async () => {
    const { act, rows } = await world("enforce");
    const zed = JSON.stringify(rows.contacts.find((c) => c.id === "zed"));
    const out = await act("crm.import-contacts", { csv: csv("Ada L,ada@acme.co.za,,vip,acme") });
    expect(out).toEqual({ created: 0, updated: 1 });
    expect(rows.contacts.find((c) => c.id === "ada")!.tags).toContain("vip");
    expect(JSON.stringify(rows.contacts.find((c) => c.id === "zed"))).toBe(zed);
    expect(rows.contact_companies.filter((l) => l.contact_id === "ada" && l.account_id === "acme")).toHaveLength(1);
  });

  it("keeps the outreach facts (country, entity_type, icp_id) on custom for his rows; a bad value is left out (PAR-20821)", async () => {
    const { act, rows } = await world("enforce");
    const out = await act("crm.import-contacts", {
      csv: [
        "name,emails,companies,source,lawful_basis,country,entity_type,icp_id",
        "Nia N,nia@acme.co.za,acme,expo,legitimate_interest,za,Sole_Trader,icp-1",
        "Omar O,omar@acme.co.za,acme,,,Narnia,partnership,",
      ].join("\n"),
    });
    expect(out).toEqual({ created: 2, updated: 0 });
    const custom = (name: string) => {
      const value = rows.contacts.find((c) => c.name === name)!.custom;
      return typeof value === "string" ? JSON.parse(value) : value;
    };
    expect(custom("Nia N")).toEqual({ import_source: "expo", lawful_basis: "legitimate_interest", country: "ZA", entity_type: "sole_trader", icp_id: "icp-1" });
    expect(custom("Omar O")).toEqual({});
  });

  it("a file with no companies column, a column he may not set, or too many rows is refused", async () => {
    const { act, snap } = await world("enforce");
    const before = snap();
    await expect(act("crm.import-contacts", { csv: "name,emails\nA,a@acme.co.za" })).rejects.toThrow(/needs a companies column/);
    await expect(act("crm.import-contacts", { csv: "name,companies,owner_user_id\nA,acme,user-kim" })).rejects.toThrow(/column "owner_user_id".*Nothing was imported/);
    await expect(act("crm.import-contacts", { csv: "name,companies,canary\nA,acme,true" })).rejects.toThrow(/column "canary"/);
    await expect(act("crm.import-contacts", { csv: csv(...Array.from({ length: 501 }, (_, i) => `P${i},,,,acme`)) })).rejects.toThrow(/at most 500/);
    expect(snap()).toBe(before);
  });
});

describe("PAR-15264: the owner and the switch keep today's behaviour", () => {
  it.each([null, "off", "report"] as const)("switch %s: Jan creates a contact with no company, imports with no companies column and matches anyone's", async (mode) => {
    const { act, rows } = await world(mode);
    expect((await act("crm.create-contact", { name: "Loose" })).name).toBe("Loose");
    expect((await act("crm.create-contact", { name: "Ada x", emails: ["ada@acme.co.za"] })).id).toBe("zed");
    expect(await act("crm.import-contacts", { csv: "name,emails\nImp I,imp@x.test" })).toEqual({ created: 1, updated: 0 });
    expect(rows.contact_companies).toHaveLength(4);
    // Today's rule for a member with scope all: his own company works, another's is "not visible".
    expect((await act("crm.create-deal", { title: "Mine", companyRecordId: "acme" })).accountId).toBe("acme");
    await expect(act("crm.create-deal", { title: "Anywhere", companyRecordId: "globex" })).rejects.toThrow("Record is not visible");
  });

  it("the owner on enforce: no company needed, any match, any company", async () => {
    const { act } = await world("enforce");
    expect((await act("crm.create-contact", { name: "Owner made" }, OWNER)).name).toBe("Owner made");
    expect((await act("crm.create-contact", { name: "Ada y", emails: ["ada@acme.co.za"] }, OWNER)).id).toBe("zed");
    expect((await act("crm.create-contact", { name: "Flag", custom: { canary: true } }, OWNER)).custom).toEqual({ canary: true });
    expect((await act("crm.create-deal", { title: "Globex", companyRecordId: "globex" }, OWNER)).accountId).toBe("globex");
    expect(await act("crm.import-contacts", { csv: "name,emails\nImp I,imp@x.test" }, OWNER)).toEqual({ created: 1, updated: 0 });
  });
});

describe("PAR-15264: the field allowlist covers every key of the three tools", () => {
  const schemaKeys = (name: string) => Object.keys((CRM_TOOLS.find((tool) => tool.name === name)!.parametersSchema as { properties: Record<string, unknown> }).properties).sort();

  it("a key in a tool's schema that is neither allowed nor refused fails here: classify it on purpose", () => {
    for (const name of Object.keys(OWN_ALLOWED_FIELDS) as Array<keyof typeof OWN_ALLOWED_FIELDS>) {
      const unclassified = schemaKeys(name).filter((key) => !OWN_ALLOWED_FIELDS[name].includes(key as never) && !isRefusedOwnField(key));
      expect(unclassified, name).toEqual([]);
      for (const key of OWN_ALLOWED_FIELDS[name]) expect(isRefusedOwnField(key), `${name}.${key}`).toBe(false);
      for (const key of OWN_ALLOWED_FIELDS[name]) expect(schemaKeys(name), name).toContain(key);
    }
    for (const column of OWN_IMPORT_COLUMNS) expect(isRefusedOwnField(column), column).toBe(false);
  });

  it("the refused names match however they are written", () => {
    for (const key of ["owner_user_id", "ownerUserId", "Owner-User-Id", "canary", "CANARY", "dryRun", "dry_run", "share", "shared_with", "assignee_agent_id", "human_owned_fields", "grants"]) {
      expect(isRefusedOwnField(key), key).toBe(true);
    }
    for (const key of ["name", "emails", "companies", "source", "lawful_basis", "custom"]) expect(isRefusedOwnField(key), key).toBe(false);
  });
});
