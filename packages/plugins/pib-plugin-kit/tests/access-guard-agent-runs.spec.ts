/**
 * PAR-16697 stage 3a (plan revision 4, "Target design" 4): the guard judges an agent run by the kind core classed it
 * as and by the people on its tasks, on tools, actions and API routes alike. Core sends them on every call
 * (`onBehalfOfKind`, `onBehalfOfOrigin`, `onBehalfOfPeople`, stage 1c); these tests send what core sends.
 */
import { describe, expect, it } from "vitest";
import type { PluginApiRequestInput, PluginContext, ToolResult } from "@paperclipai/plugin-sdk";
import { ADMIN_ONLY, ANY_MEMBER, CHANGES_ACCESS, createAccessGuard, isAccessChange, permissionOf, type AccessCheck, type AccessTable } from "../src/access/guard.js";
import { CANNOT_VERIFY_ACCESS } from "../src/access/cache.js";
import { ACCESS_ME_ACTION } from "../src/access/me.js";
import { isRefusal } from "../src/access/refusal.js";

const CO = "11111111-1111-4111-8111-111111111111";
const AGENT = "22222222-2222-4222-8222-222222222222";
const RUN = "33333333-3333-4333-8333-333333333333";
const PLUGIN = "partnersinbiz.ads";
const TABLE: AccessTable = {
  view: { resource: "crm.contacts", action: "view" },
  scopedView: { resource: "crm.contacts", action: "view", scoped: true },
  admin: ADMIN_ONLY,
  grant: CHANGES_ACCESS(ADMIN_ONLY),
  editGrant: CHANGES_ACCESS({ resource: "crm.contacts", action: "edit" }),
  open: ANY_MEMBER("every page needs it"),
  "tool:view": { resource: "crm.contacts", action: "view" },
  "tool:admin": ADMIN_ONLY,
  "tool:grant": CHANGES_ACCESS(ADMIN_ONLY),
  "api:view": { resource: "crm.contacts", action: "view" },
  "api:admin": ADMIN_ONLY,
  "api:grant": CHANGES_ACCESS(ADMIN_ONLY),
};
const ALLOW_VIEW = { allow: ["crm.contacts:view", "crm.contacts:edit"], scopeOverrides: { crm: "all" } };
const LINKED_VIEW = (co: string) => ({ allow: ["crm.contacts:view"], linkedCompanyIds: [co] });
const NO_CLASS = "This run could not be classed as system work or as a person's work";

type Mode = "off" | "report" | "enforce" | null;

/** A plugin context with the switch row, members and grants; core reads and logs are recorded. */
function fake(mode: Mode, linkedCompanies?: (companyId: string, userId: string) => Promise<string[]>) {
  const state = new Map<string, unknown>();
  if (mode) state.set("company", { mode, rev: 1, userIds: [], receivedAt: new Date().toISOString() });
  const members: Array<{ principalType: string; principalId: string; status: string; membershipRole: string }> = [];
  const n = { members: 0, runs: 0 };
  let membersFail = false;
  const emitted: Array<{ name: string; payload: unknown }> = [];
  const logs: Array<{ message: string; meta: unknown }> = [];
  const actions = new Map<string, (p: Record<string, unknown>, c: unknown) => Promise<unknown>>();
  const tools = new Map<string, (p: unknown, r: unknown) => Promise<ToolResult>>();
  const ctx = {
    state: { get: async (s: { stateKey: string }) => state.get(s.stateKey) ?? null },
    access: {
      members: {
        list: async () => {
          n.members++;
          if (membersFail) throw new Error("members read failed");
          return members;
        },
      },
    },
    db: { query: async () => (n.runs++, [{ responsible_user_id: "own", status: "running" }]) },
    events: { on: () => undefined, emit: async (name: string, _c: string, payload: unknown) => void emitted.push({ name, payload }) },
    actions: { register: (k: string, h: (p: Record<string, unknown>, c: unknown) => Promise<unknown>) => void actions.set(k, h) },
    tools: { register: (k: string, _d: unknown, h: (p: unknown, r: unknown) => Promise<ToolResult>) => void tools.set(k, h) },
    logger: { info: (message: string, meta: unknown) => void logs.push({ message, meta }) },
  } as unknown as PluginContext;
  const seen: AccessCheck[] = [];
  const guard = createAccessGuard(ctx, { pluginKey: PLUGIN, table: TABLE, linkedCompanies });
  for (const key of Object.keys(TABLE).filter((k) => !k.includes(":"))) guard.action(key, async (_p, _c, check) => (seen.push(check), { done: key }));
  for (const name of ["view", "admin", "grant"]) {
    guard.tool(name, { displayName: name, description: name, parametersSchema: { type: "object" } }, async (_p, _r, check) => (seen.push(check), { content: name }));
    guard.apiRoute(name, async (_i, check) => (seen.push(check), { status: 200, body: { route: name } }));
  }
  return {
    ctx, n, emitted, logs, seen,
    member: (id: string, role: string, grant?: object, status = "active") => {
      members.push({ principalType: "user", principalId: id, status, membershipRole: role });
      if (grant) state.set(`u:${id}`, grant);
    },
    failMembers: () => void (membersFail = true),
    act: (key: string, actor: object) => actions.get(key)!({}, { actor: { companyId: CO, ...actor }, companyId: CO }),
    tool: (name: string, runCtx: object) => tools.get(name)!({}, { agentId: AGENT, runId: RUN, companyId: CO, projectId: "", ...runCtx }),
    route: (name: string, actor: object) =>
      guard.handleApiRequest({ routeKey: name, method: "GET", path: `/${name}`, params: {}, query: {}, body: null, actor: actor as unknown as PluginApiRequestInput["actor"], companyId: CO, headers: {} }),
  };
}
type Fake = ReturnType<typeof fake>;

/** What core sends for an agent's run (stage 1c). `userId` is today's `onBehalfOfUserId`, kept for older kits. */
const sent = (kind: string | undefined, people: string[] | undefined, userId: string | null = null, origin: string | null = null) => ({
  onBehalfOfUserId: userId,
  onBehalfOfRestricted: false,
  ...(kind === undefined ? {} : { onBehalfOfKind: kind, onBehalfOfOrigin: origin }),
  ...(people === undefined ? {} : { onBehalfOfPeople: people }),
});
const system = () => sent("agent_service", [], null, "routine_schedule");
const forPeople = (...people: string[]) => sent("person", people, people[0] ?? null);
const agentActor = (fields: object) => ({ type: "agent", userId: null, agentId: AGENT, runId: RUN, ...fields });
const routeAgent = (fields: object) => ({ actorType: "agent", actorId: AGENT, agentId: AGENT, runId: RUN, ...fields });

type Outcome = { passed: true } | { passed: false; reason: string };
/** One call on each path; a refusal is read in its own form (action refusal, tool error, 403). */
async function onPath(f: Fake, path: "action" | "tool" | "route", name: string, fields: object): Promise<Outcome> {
  if (path === "action") {
    const r = await f.act(name, agentActor(fields));
    return isRefusal(r) ? { passed: false, reason: (r as { message: string }).message } : { passed: true };
  }
  if (path === "tool") {
    const r = await f.tool(name, fields);
    return typeof r.error === "string" ? { passed: false, reason: r.error } : { passed: true };
  }
  const r = await f.route(name, routeAgent(fields));
  if (r.status === 403) return { passed: false, reason: (r.body as { message: string }).message };
  return { passed: true };
}
const PATHS = ["action", "tool", "route"] as const;
async function everyPath(f: Fake, name: string, fields: object): Promise<Outcome[]> {
  const out: Outcome[] = [];
  for (const p of PATHS) out.push(await onPath(f, p, name, fields));
  return out;
}
const passes = (o: Outcome[]) => o.every((x) => x.passed);
const refusedWith = (o: Outcome[], text: string) => o.every((x) => !x.passed && x.reason.includes(text));

describe("the flag for entries that change access (D1)", () => {
  it("CHANGES_ACCESS flags ADMIN_ONLY and a permission entry; the flagged ADMIN_ONLY reads as ADMIN_ONLY", () => {
    expect(isAccessChange(TABLE.grant)).toBe(true);
    expect(isAccessChange(TABLE.editGrant)).toBe(true);
    for (const key of ["view", "admin", "open", "scopedView"]) expect(isAccessChange(TABLE[key]), key).toBe(false);
    expect(isAccessChange(undefined)).toBe(false);
    expect(permissionOf(TABLE.grant)).toBe(ADMIN_ONLY);
    expect(permissionOf(TABLE.editGrant)).toBe("crm.contacts:edit");
    expect(Object.isFrozen(CHANGES_ACCESS(ADMIN_ONLY))).toBe(true);
  });
});

describe("agent runs under enforce, on tool, action and route", () => {
  it("proven system work with an empty list passes, ADMIN_ONLY too, with scope all; logged with agent, origin and key", async () => {
    const f = fake("enforce");
    for (const name of ["view", "admin"]) expect(passes(await everyPath(f, name, system())), name).toBe(true);
    expect(await f.act("open", agentActor(system()))).toEqual({ done: "open" });
    expect(f.seen.every((c) => c.decision.scope === "all")).toBe(true);
    expect(f.n.members).toBe(0);
    expect(f.logs).toContainEqual({
      message: "Access: system work passed",
      meta: { pluginKey: PLUGIN, companyId: CO, agentId: AGENT, runId: RUN, origin: "routine_schedule", key: "tool:admin", mode: "enforce" },
    });
    expect(f.emitted.filter((e) => e.name === "access.refusal")).toEqual([]);
  });

  it("a flagged entry is refused for a system run and for a run with only the owner on its list; the owner's own call passes", async () => {
    const f = fake("enforce");
    f.member("own", "owner");
    f.member("op", "operator", ALLOW_VIEW);
    for (const fields of [system(), forPeople("own"), forPeople("op")]) {
      expect(refusedWith(await everyPath(f, "grant", fields), "change access")).toBe(true);
      expect(await f.act("editGrant", agentActor(fields))).toMatchObject({ refused: true });
    }
    expect(await f.act("grant", { type: "user", userId: "own" })).toEqual({ done: "grant" });
    expect(await f.act("editGrant", { type: "user", userId: "op" })).toEqual({ done: "editGrant" });
  });

  it("a member without the key is refused on tool, action and route; with it he passes", async () => {
    const f = fake("enforce");
    f.member("bare", "operator");
    f.member("op", "operator", ALLOW_VIEW);
    expect(PATHS.map(() => false)).toEqual((await everyPath(f, "view", forPeople("bare"))).map((o) => o.passed));
    expect(passes(await everyPath(f, "view", forPeople("op")))).toBe(true);
    expect(refusedWith(await everyPath(f, "admin", forPeople("op")), "Only an owner or admin")).toBe(true);
  });

  it("member plus owner is judged as the member, whoever onBehalfOfUserId names", async () => {
    const f = fake("enforce");
    f.member("own", "owner");
    f.member("bare", "operator");
    f.member("op", "operator", ALLOW_VIEW);
    // The owner's routine run, and a member commented on its task: core still names the owner as onBehalfOfUserId.
    expect((await everyPath(f, "view", sent("person", ["own", "bare"], "own"))).some((o) => o.passed)).toBe(false);
    expect(passes(await everyPath(f, "view", sent("agent_service", ["own", "op"], null)))).toBe(true);
    expect((await everyPath(f, "admin", sent("person", ["own", "op"], "own"))).some((o) => o.passed)).toBe(false);
    expect(passes(await everyPath(f, "admin", forPeople("own")))).toBe(true);
  });

  it("two members, one lacking the key: refused, and the report names the one refused", async () => {
    const f = fake("enforce");
    f.member("op", "operator", ALLOW_VIEW);
    f.member("bare", "operator");
    expect((await everyPath(f, "view", forPeople("op", "bare"))).some((o) => o.passed)).toBe(false);
    expect(f.emitted.filter((e) => e.name === "access.refusal").map((e) => e.payload)).toContainEqual(
      { companyId: CO, pluginKey: PLUGIN, userId: "bare", key: "tool:view", permission: "crm.contacts:view", viaAgentId: AGENT },
    );
  });

  it("two limited people with a scope other than all on the key: refused; one: his scope, as today", async () => {
    const resolver = async (_co: string, userId: string) => [`crm-${userId}`];
    const f = fake("enforce", resolver);
    f.member("own", "owner");
    f.member("cm1", "operator", LINKED_VIEW("crm-1"));
    f.member("cm2", "operator", LINKED_VIEW("crm-2"));
    f.member("op", "operator", ALLOW_VIEW);
    expect(refused(await f.act("scopedView", agentActor(forPeople("cm1", "cm2"))))).toBe(true);
    expect(await f.act("scopedView", agentActor(forPeople("own", "cm1", "op")))).toEqual({ done: "scopedView" });
    expect(f.seen.at(-1)?.decision).toEqual({ allowed: true, scope: "linked", companyIds: ["crm-cm1"] });
    // An own-companies decision on an entry that is not scoped is refused, as for his own call.
    expect(refused(await f.act("view", agentActor(forPeople("cm1"))))).toBe(true);
  });

  it("kind none, and no kind sent (a core older than stage 1, or older than H3), are refused", async () => {
    const f = fake("enforce");
    f.member("own", "owner");
    expect(refusedWith(await everyPath(f, "view", sent("none", [], null)), NO_CLASS)).toBe(true);
    expect(refusedWith(await everyPath(f, "view", sent("none", ["own"], "own")), NO_CLASS)).toBe(true);
    expect(refusedWith(await everyPath(f, "view", sent(undefined, undefined, "own")), NO_CLASS)).toBe(true);
    expect(refusedWith(await everyPath(f, "view", {}), NO_CLASS)).toBe(true);
    expect(refusedWith(await everyPath(f, "view", sent("unknown-kind", [], null)), NO_CLASS)).toBe(true);
    expect(f.n.runs).toBe(0);
  });

  it("stage 5: no run lookup for an agent the host sent no person for; access.me is closed, nothing read", async () => {
    const f = fake("enforce");
    f.member("own", "owner");
    // The fake database answers any run read with a running run of the owner: the fallback used to open the page.
    for (const fields of [{}, { runId: null }]) {
      expect(await f.act(ACCESS_ME_ACTION, agentActor(fields))).toEqual({ mode: "enforce", open: false, permissions: [] });
    }
    expect(f.n.runs).toBe(0);
  });

  it("a removed or suspended member, or someone who is not a member, refuses the call", async () => {
    const f = fake("enforce");
    f.member("own", "owner");
    f.member("gone", "operator", ALLOW_VIEW, "suspended");
    f.member("was-owner", "owner", undefined, "removed");
    for (const people of [["own", "gone"], ["was-owner"], ["stranger"]]) {
      expect(refusedWith(await everyPath(f, "view", forPeople(...people)), "not an active member"), people.join()).toBe(true);
    }
  });

  it("an empty list with kind person is refused; a kind with no people sent is refused", async () => {
    const f = fake("enforce");
    expect((await everyPath(f, "view", sent("person", [], null))).some((o) => o.passed)).toBe(false);
    expect((await everyPath(f, "view", sent("agent_service", undefined, null))).some((o) => o.passed)).toBe(false);
  });

  it("a failed members read refuses with CANNOT_VERIFY_ACCESS", async () => {
    const f = fake("enforce");
    f.failMembers();
    expect(refusedWith(await everyPath(f, "view", forPeople("op")), CANNOT_VERIFY_ACCESS)).toBe(true);
    // System work with nobody on the list reads no member, so a failing read does not stop it.
    expect(passes(await everyPath(f, "view", system()))).toBe(true);
  });

  it("an agent key with no run gets no full access: core sends none for it, or the key's person", async () => {
    const f = fake("enforce");
    f.member("op", "operator", ALLOW_VIEW);
    f.member("bare", "operator");
    expect((await everyPath(f, "view", { ...sent("none", [], null), runId: "" })).some((o) => o.passed)).toBe(false);
    expect(await f.act("view", { ...agentActor(forPeople("op")), runId: null })).toEqual({ done: "view" });
    expect(refused(await f.act("view", { ...agentActor(forPeople("bare")), runId: null }))).toBe(true);
  });

  it("core's restricted mark with the switch off and a row: decided as under enforce, by the new rules", async () => {
    const f = fake("off");
    f.member("bare", "operator");
    expect(refused(await f.act("view", agentActor({ ...forPeople("bare"), onBehalfOfRestricted: true })))).toBe(true);
    expect(refused(await f.act("grant", agentActor({ ...system(), onBehalfOfUserId: "bare", onBehalfOfRestricted: true })))).toBe(true);
  });
});

describe("unchanged: a person's own call, and modes off and report", () => {
  it("a person's own call is judged by his own id; kind and people the host sends with it change nothing", async () => {
    const f = fake("enforce");
    f.member("own", "owner");
    f.member("bare", "operator");
    f.member("op", "operator", ALLOW_VIEW);
    const own = (userId: string, people: string[]) => ({ type: "user", userId, ...sent("person", people, userId) });
    expect(await f.act("view", own("own", ["own", "bare"]))).toEqual({ done: "view" });
    expect(await f.act("grant", own("own", ["own"]))).toEqual({ done: "grant" });
    expect(await f.act("view", own("op", ["op"]))).toEqual({ done: "view" });
    expect(await f.act("view", own("bare", ["bare"]))).toEqual({ code: "PERMISSION_DENIED", message: "No access has been granted to you", ok: false, refused: true });
    expect(await f.route("view", { actorType: "user", actorId: "op", userId: "op", ...sent("none", []) })).toEqual({ status: 200, body: { route: "view" } });
  });

  it("off, or no row: every agent call reaches its handler with scope all, no reads and no reports", async () => {
    for (const mode of ["off", null] as const) {
      const f = fake(mode);
      for (const fields of [system(), forPeople("bare"), sent("none", []), {}]) {
        expect(passes(await everyPath(f, "grant", fields))).toBe(true);
        expect(await f.act("view", agentActor(fields))).toEqual({ done: "view" });
      }
      expect(f.seen.map((c) => c.mode)).toEqual(f.seen.map(() => "off"));
      expect(f.seen.every((c) => c.decision.scope === "all")).toBe(true);
      expect(f.n).toEqual({ members: 0, runs: 0 });
      expect(f.emitted.filter((e) => e.name === "access.refusal")).toEqual([]);
    }
  });

  it("report: every agent call passes with scope all, and the report records what enforce would refuse", async () => {
    const f = fake("report");
    f.member("own", "owner");
    f.member("bare", "operator");
    expect(await f.act("grant", agentActor(system()))).toEqual({ done: "grant" });
    expect(await f.tool("view", forPeople("bare"))).toEqual({ content: "view" });
    expect(await f.route("view", routeAgent(sent("none", [])))).toEqual({ status: 200, body: { route: "view" } });
    expect(await f.act("view", agentActor(system()))).toEqual({ done: "view" });
    expect(f.seen.every((c) => c.mode === "report" && c.decision.scope === "all")).toBe(true);
    expect(f.emitted.map((e) => e.payload)).toEqual([
      { companyId: CO, pluginKey: PLUGIN, userId: null, key: "grant", permission: ADMIN_ONLY, viaAgentId: AGENT },
      { companyId: CO, pluginKey: PLUGIN, userId: "bare", key: "tool:view", permission: "crm.contacts:view", viaAgentId: AGENT },
      { companyId: CO, pluginKey: PLUGIN, userId: null, key: "api:view", permission: "crm.contacts:view", viaAgentId: AGENT },
    ]);
  });
});

describe("mixed versions", () => {
  it("a refusal report keeps the fields an older Setup reads; the host's onBehalfOf keeps userId and restricted", async () => {
    const f = fake("enforce");
    f.member("bare", "operator");
    await f.tool("view", forPeople("bare"));
    const [report] = f.emitted;
    expect(Object.keys(report!.payload as object).sort()).toEqual(["companyId", "key", "permission", "pluginKey", "userId", "viaAgentId"]);
    expect(f.seen).toEqual([]);
    const g = fake("off");
    await g.tool("view", forPeople("bare"));
    expect(g.seen[0]!.caller.onBehalfOf).toMatchObject({ userId: "bare", restricted: false });
  });
});

const refused = (r: unknown) => isRefusal(r) && (r as { code: string }).code === "PERMISSION_DENIED";

describe("a run woken by a plugin job's issue (PAR-17962 Q&A 11)", () => {
  // Social's rows for the fixes the readiness issue asks for (plugin-social/src/access-table.ts), copied: the kit
  // cannot import a plugin. The host classes a wake with no actor as `agent_service`, origin `plugin_job`, and a
  // plugin-created issue with no creator carries no people (server test plugin-job-wake-access.test.ts).
  const SOCIAL: AccessTable = {
    "tool:update-post": { resource: "social.posts", action: "edit", scoped: true },
    "tool:request-review": { resource: "social.posts", action: "edit", scoped: true },
    "tool:schedule-post": { resource: "social.posts", action: "approve", scoped: true },
  };
  const job = () => sent("agent_service", [], null, "plugin_job");

  function socialGuard(mode: Mode) {
    const state = new Map<string, unknown>([["company", { mode, rev: 1, userIds: [], receivedAt: new Date().toISOString() }]]);
    const emitted: Array<{ name: string; payload: unknown }> = [];
    const logs: Array<{ message: string; meta: unknown }> = [];
    const tools = new Map<string, (p: unknown, r: unknown) => Promise<ToolResult>>();
    const ctx = {
      state: { get: async (s: { stateKey: string }) => state.get(s.stateKey) ?? null },
      access: { members: { list: async () => [] } },
      db: { query: async () => [] },
      events: { on: () => undefined, emit: async (name: string, _c: string, payload: unknown) => void emitted.push({ name, payload }) },
      actions: { register: () => undefined },
      tools: { register: (k: string, _d: unknown, h: (p: unknown, r: unknown) => Promise<ToolResult>) => void tools.set(k, h) },
      logger: { info: (message: string, meta: unknown) => void logs.push({ message, meta }) },
    } as unknown as PluginContext;
    const guard = createAccessGuard(ctx, { pluginKey: "partnersinbiz.social", table: SOCIAL });
    const seen: AccessCheck[] = [];
    for (const key of Object.keys(SOCIAL)) {
      const name = key.slice("tool:".length);
      guard.tool(name, { displayName: name, description: name, parametersSchema: { type: "object" } }, async (_p, _r, check) => (seen.push(check), { content: name }));
    }
    const call = (name: string) => tools.get(name)!({}, { agentId: AGENT, runId: RUN, companyId: CO, projectId: "", ...job() });
    return { call, emitted, logs, seen };
  }

  for (const mode of ["enforce", "report"] as const) {
    it(`${mode}: update-post, request-review and schedule-post pass with scope all`, async () => {
      const g = socialGuard(mode);
      for (const name of ["update-post", "request-review", "schedule-post"]) {
        const result = await g.call(name);
        expect(result.error, name).toBeUndefined();
        expect(result.content).toBe(name);
      }
      expect(g.seen.map((c) => c.decision.scope)).toEqual(["all", "all", "all"]);
      expect(g.emitted.filter((e) => e.name === "access.refusal")).toEqual([]);
      if (mode === "enforce") {
        expect(g.logs).toContainEqual({
          message: "Access: system work passed",
          meta: { pluginKey: "partnersinbiz.social", companyId: CO, agentId: AGENT, runId: RUN, origin: "plugin_job", key: "tool:schedule-post", mode },
        });
      }
    });
  }
});
