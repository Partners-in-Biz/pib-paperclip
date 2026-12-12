/** Default destination set: the pure warnings and `set-default-destinations` (PAR-17962, T4). */
import { describe, expect, it } from "vitest";
import { destinationWarnings, isPersonalAccount, getDefaultDestinations, setDefaultDestinationsRecord } from "../src/default-destinations.js";
import type { AccountRow } from "../src/db.js";
import { ACCESS_TABLE } from "../src/access-table.js";
import { SOCIAL_TOOLS } from "../src/tools.js";
import { fakeCtx } from "./helpers.js";

const VIEWER = { companyId: "co", userId: "user-1", agentId: null, runId: null, isAgent: false };
const acct = (id: string, extra: Partial<AccountRow> = {}) =>
  ({ id, company_id: "co", platform: "linkedin", scope: "org", status: "connected", display_name: `Acc ${id}`, client_kind: null, client_ref: null, client_name: null, meta: {}, ...extra }) as AccountRow;

function setup(accounts: AccountRow[]) {
  const store = new Map<string, unknown>();
  const ctx = fakeCtx(
    { state: { get: async (k: { stateKey: string; namespace?: string }) => store.get(`${k.namespace}:${k.stateKey}`) ?? null, set: async (k: { stateKey: string; namespace?: string }, v: unknown) => void store.set(`${k.namespace}:${k.stateKey}`, v) } },
    { queryResult: (sql, params) => (sql.includes("id = ANY") ? accounts.filter((a) => (JSON.parse(String(params[1])) as string[]).includes(a.id)) : []) },
  );
  return { ctx, store };
}

describe("destinationWarnings", () => {
  it("launch-post case: a personal account outside the set gives two warnings (one each way)", () => {
    const w = destinationWarnings([acct("a1"), acct("p1", { meta: { kind: "person" } })], ["a1"], true);
    expect(w).toHaveLength(2);
    expect(w.some((x) => x.includes("outside this scope's default accounts"))).toBe(true);
    expect(w.some((x) => x.includes("personal account"))).toBe(true);
  });
  it("no set saved: only the personal warning", () => {
    expect(destinationWarnings([acct("a1"), acct("p1", { scope: "personal" })], null, true)).toHaveLength(1);
    expect(destinationWarnings([acct("a1")], null, true)).toEqual([]);
  });
  it("an org account with meta.kind=person counts as personal; a plain org account does not", () => {
    expect(isPersonalAccount(acct("p", { meta: { kind: "person" } }))).toBe(true);
    expect(isPersonalAccount(acct("o", { meta: { kind: "organization" } }))).toBe(false);
  });
  it("a personal post to a personal account is not warned", () => {
    expect(destinationWarnings([acct("p1", { scope: "personal" })], null, false)).toEqual([]);
  });
});

describe("set-default-destinations", () => {
  it("saves and returns the set, and reads it back", async () => {
    const { ctx } = setup([acct("a1"), acct("a2")]);
    const out = await setDefaultDestinationsRecord(ctx, VIEWER, { accountIds: ["a1", "a2", "a1"] });
    expect(out.accountIds).toEqual(["a1", "a2"]);
    expect((await getDefaultDestinations(ctx, "co", null))?.accountIds).toEqual(["a1", "a2"]);
    await setDefaultDestinationsRecord(ctx, VIEWER, { accountIds: [] });
    expect(await getDefaultDestinations(ctx, "co", null)).toBeNull();
  });
  it("refuses another scope's account and a personal account", async () => {
    const { ctx } = setup([acct("other", { client_kind: "company", client_ref: "c1", client_name: "Acme" }), acct("p1", { scope: "personal" }), acct("m", { meta: { kind: "person" } })]);
    await expect(setDefaultDestinationsRecord(ctx, VIEWER, { accountIds: ["other"] })).rejects.toThrow(/another scope/);
    await expect(setDefaultDestinationsRecord(ctx, VIEWER, { accountIds: ["p1"] })).rejects.toThrow(/personal account/);
    await expect(setDefaultDestinationsRecord(ctx, VIEWER, { accountIds: ["m"] })).rejects.toThrow(/personal account/);
    await expect(setDefaultDestinationsRecord(ctx, VIEWER, { accountIds: ["missing"] })).rejects.toThrow(/not found/);
  });
  it("is a registered tool with access-table rows", () => {
    expect(SOCIAL_TOOLS.map((t) => t.name)).toContain("set-default-destinations");
    expect(ACCESS_TABLE["tool:set-default-destinations"]).toBeDefined();
    expect(ACCESS_TABLE["social.set-default-destinations"]).toBeDefined();
  });
});
