/**
 * PAR-20716 stage 1: the own-work marker. `OWN_WORK` in a grant's `linkedCompanyIds` lets a person limited to his own
 * companies also reach the company's own work (records with no client), but only in a plugin that asks for it (SEO,
 * Cockpit memory). It never reaches a decision's `companyIds`, so no plugin comparing CRM ids can match it, and
 * `isOwnClient` needs every caller to say whether own work can be his.
 */
import { describe, expect, it } from "vitest";
import type { PluginContext, ToolResult } from "@paperclipai/plugin-sdk";
import { createAccessGuard, type AccessCheck, type AccessTable } from "../src/access/guard.js";
import { isOwnClient, ownCompaniesOf } from "../src/access/own-clients.js";
import { OWN_WORK, clean, decideAccess, type Access, type Decision } from "../src/permissions.js";

const caller = { type: "user" as const, userId: "u1", agentId: null, runId: null };
const check = (decision: AccessCheck["decision"]): AccessCheck => ({ mode: "enforce", caller, decision });
const linked = (companyIds: string[], ownWork?: true) => (ownWork ? { allowed: true, scope: "linked", companyIds, ownWork } : { allowed: true, scope: "linked", companyIds }) as AccessCheck["decision"];

describe("the own-work marker in a decision", () => {
  const access = (linkedCompanyIds: string[]): Access => ({ userId: "stean", bypass: false, grant: clean({ preset: "clientManager", linkedCompanyIds }, "stean") });

  it("is taken out of companyIds and carried as ownWork: true; without it there is no ownWork key", () => {
    expect(decideAccess(access(["agri", OWN_WORK]), "seo.work", "view")).toEqual({ allowed: true, scope: "linked", companyIds: ["agri"], ownWork: true });
    expect(decideAccess(access([OWN_WORK]), "seo.work", "view")).toEqual({ allowed: true, scope: "linked", companyIds: [], ownWork: true });
    const plain = decideAccess(access(["agri"]), "seo.work", "view") as Extract<Decision, { scope: "linked" }>;
    expect(plain).toEqual({ allowed: true, scope: "linked", companyIds: ["agri"] });
    expect("ownWork" in plain).toBe(false);
  });
});

describe("ownCompaniesOf and own work", () => {
  it("leaves OWN_WORK out unless the plugin asks for it and the decision carries it", () => {
    expect([...ownCompaniesOf(check(linked(["agri"], true)))!]).toEqual(["agri"]);
    expect([...ownCompaniesOf(check(linked(["agri"], true)), { ownWork: true })!]).toEqual(["agri", OWN_WORK]);
    expect([...ownCompaniesOf(check(linked(["agri"])), { ownWork: true })!]).toEqual(["agri"]);
    // A stray "own" in companyIds (an older decision) is never read as the marker.
    expect([...ownCompaniesOf(check(linked(["agri", OWN_WORK])), { ownWork: true })!]).toEqual(["agri"]);
    expect(ownCompaniesOf(check({ allowed: true, scope: "all" }), { ownWork: true })).toBeNull();
  });
});

describe("isOwnClient with ownWork", () => {
  const ctx = {
    db: { query: async (_sql: string, params: unknown[]) => (params[1] === "jo" ? [{ account_ids: [OWN_WORK] }] : []) },
  } as unknown as PluginContext;
  const holder = new Set(["agri", OWN_WORK]);

  it("own work (null) is his only with ownWork: true and the marker in his set", async () => {
    expect(await isOwnClient(ctx, "ns", "c1", holder, null, { ownWork: true })).toBe(true);
    expect(await isOwnClient(ctx, "ns", "c1", holder, null, { ownWork: false })).toBe(false);
    expect(await isOwnClient(ctx, "ns", "c1", new Set(["agri"]), null, { ownWork: true })).toBe(false);
    expect(await isOwnClient(ctx, "ns", "c1", new Set(), null, { ownWork: true })).toBe(false);
  });

  it("the marker never matches a client named company:own or a contact whose account list says own", async () => {
    expect(await isOwnClient(ctx, "ns", "c1", holder, { kind: "company", id: OWN_WORK }, { ownWork: true })).toBe(false);
    expect(await isOwnClient(ctx, "ns", "c1", holder, { kind: "company", id: OWN_WORK }, { ownWork: false })).toBe(false);
    expect(await isOwnClient(ctx, "ns", "c1", holder, { kind: "contact", id: "jo" }, { ownWork: true })).toBe(false);
    expect(await isOwnClient(ctx, "ns", "c1", holder, { kind: "company", id: "agri" }, { ownWork: true })).toBe(true);
  });
});

// A run carrying people, as core sends it (PAR-16697): the guard with a CRM resolver, as SEO and the Cockpit build it.
const CO = "11111111-1111-4111-8111-111111111111";
const OWNER = "owner-peet";
const STEAN = "client-manager-stean";
const OTHER = "client-manager-other";
const TABLE: AccessTable = {
  "tool:list-backlinks": { resource: "seo.work", action: "view", scoped: true },
  "tool:memory-recall": { resource: "cockpit.dashboards", action: "view", scoped: true },
  "tool:company-brief": { resource: "cockpit.dashboards", action: "view" },
};

function fake(grants: Record<string, { linkedCompanyIds: string[] } | undefined>, resolve: (userId: string) => string[]) {
  const state = new Map<string, unknown>([["company", { mode: "enforce", rev: 1, userIds: [STEAN, OTHER], receivedAt: new Date().toISOString() }]]);
  for (const [userId, grant] of Object.entries(grants)) {
    if (grant) state.set(`u:${userId}`, { preset: "clientManager", allow: ["cockpit.dashboards:view"], ...grant });
  }
  const members = [OWNER, STEAN, OTHER].map((id) => ({ principalType: "user", principalId: id, status: "active", membershipRole: id === OWNER ? "owner" : "operator" }));
  const tools = new Map<string, (p: unknown, r: unknown) => Promise<ToolResult>>();
  const ctx = {
    state: { get: async (s: { stateKey: string }) => state.get(s.stateKey) ?? null },
    access: { members: { list: async () => members } },
    events: { on: () => undefined, emit: async () => undefined },
    actions: { register: () => undefined },
    tools: { register: (k: string, _d: unknown, h: (p: unknown, r: unknown) => Promise<ToolResult>) => void tools.set(k, h) },
    logger: { info: () => undefined },
  } as unknown as PluginContext;
  const seen: AccessCheck[] = [];
  const guard = createAccessGuard(ctx, { pluginKey: "partnersinbiz.seo", table: TABLE, linkedCompanies: async (_c, userId) => resolve(userId) });
  for (const key of Object.keys(TABLE)) {
    const name = key.slice("tool:".length);
    guard.tool(name, { displayName: name, description: name, parametersSchema: { type: "object" } }, async (_p, _r, c) => (seen.push(c), { content: name }));
  }
  const call = (name: string, people: string[] | undefined, kind: "person" | "agent_service" | "none" = "person") =>
    tools.get(name)!({}, {
      agentId: "agent", runId: "run", companyId: CO, projectId: "",
      onBehalfOfUserId: people?.[0] ?? null, onBehalfOfRestricted: false, onBehalfOfKind: kind, onBehalfOfOrigin: null, onBehalfOfPeople: people,
    });
  return { call, seen };
}

describe("the guard carries the marker from the grant, never from the resolver", () => {
  it("grant holds own: the resolver's companies plus ownWork: true; a resolver id equal to own is dropped", async () => {
    const g = fake({ [STEAN]: { linkedCompanyIds: [OWN_WORK] } }, () => ["agri", OWN_WORK]);
    expect(await g.call("list-backlinks", [STEAN])).toEqual({ content: "list-backlinks" });
    expect(g.seen.at(-1)?.decision).toEqual({ allowed: true, scope: "linked", companyIds: ["agri"], ownWork: true });
  });

  it("grant without own: no ownWork, even when the resolver returns own", async () => {
    const g = fake({ [STEAN]: { linkedCompanyIds: [] } }, () => [OWN_WORK, "agri"]);
    await g.call("memory-recall", [STEAN]);
    expect(g.seen.at(-1)?.decision).toEqual({ allowed: true, scope: "linked", companyIds: ["agri"] });
  });

  it("Stean plus a second limited person is still refused (TWO_LIMITS); Stean plus the owner carries his scope", async () => {
    const g = fake({ [STEAN]: { linkedCompanyIds: [OWN_WORK] }, [OTHER]: { linkedCompanyIds: [] } }, (u) => (u === STEAN ? ["agri"] : ["beta"]));
    expect((await g.call("list-backlinks", [STEAN, OTHER])).error).toMatch(/more than one person whose access to this is limited/);
    expect(await g.call("list-backlinks", [OWNER, STEAN])).toEqual({ content: "list-backlinks" });
    expect(g.seen.at(-1)?.decision).toEqual({ allowed: true, scope: "linked", companyIds: ["agri"], ownWork: true });
  });

  it("a person run naming nobody, an unclassed run and an absent grant are refused; the marker opens no unscoped row", async () => {
    const g = fake({ [STEAN]: { linkedCompanyIds: [OWN_WORK] } }, () => ["agri"]);
    expect((await g.call("list-backlinks", [])).error).toMatch(/names nobody/);
    expect((await g.call("list-backlinks", [STEAN], "none")).error).toMatch(/could not be classed/);
    expect((await g.call("list-backlinks", undefined)).error).toMatch(/Cannot verify the people/);
    const noGrant = fake({}, () => ["agri"]);
    expect((await noGrant.call("list-backlinks", [OTHER])).error).toMatch(/Access refused/);
    // Rollback guard: a row that is not `scoped` (company-brief; the memory rows before PAR-20716) keeps today's refusal.
    expect((await g.call("company-brief", [STEAN])).error).toMatch(/limited to their own companies/);
  });
});
