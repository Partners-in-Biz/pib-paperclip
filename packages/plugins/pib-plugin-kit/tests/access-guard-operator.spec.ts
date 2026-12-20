/**
 * PAR-17855 stage 1 (plan revision 2, "Target design" 1): one access-change entry may carry the mark
 * `operatorApplies`, and a guard given `accessOperator` lets an agent run through it only when, in order:
 * the run is a person's work or system work from a fixed list of origins; everyone on its tasks is an active owner or
 * admin; the operator named by the plugin is a real user (not `local-board`) and an active owner or admin; every read
 * succeeded and the switch was read from a real row. With no option, or no mark, the entry refuses every agent run as
 * before (shipped dark).
 */
import { describe, expect, it } from "vitest";
import type { PluginContext, ToolResult } from "@paperclipai/plugin-sdk";
import { ADMIN_ONLY, CHANGES_ACCESS, OPERATOR_ORIGINS, createAccessGuard, isAccessChange, isAdminOnly, isOperatorApplied, type AccessCaller, type AccessCheck, type AccessTable } from "../src/access/guard.js";
import { accessCacheFor } from "../src/access/cache.js";
import { LOCAL_BOARD_USER_ID } from "../src/cockpit.js";

const CO = "11111111-1111-4111-8111-111111111111";
const AGENT = "22222222-2222-4222-8222-222222222222";
const RUN = "33333333-3333-4333-8333-333333333333";
const OWNER = "owner-user";
const OP = "qa-agent-user";
const PLUGIN = "partnersinbiz.cockpit";
const TABLE: AccessTable = {
  "tool:marked": CHANGES_ACCESS(ADMIN_ONLY, { operatorApplies: true }),
  "tool:flagged": CHANGES_ACCESS(ADMIN_ONLY),
  marked: CHANGES_ACCESS(ADMIN_ONLY, { operatorApplies: true }),
};

type Mode = "off" | "report" | "enforce";
interface Opts {
  mode?: Mode;
  /** The operator the plugin names; a function to throw or see the caller. Absent: no option at all. */
  operator?: string | null | ((companyId: string, caller: AccessCaller) => Promise<string | null>);
  now?: () => number;
  switchFails?: boolean;
}

function fake(opts: Opts = {}) {
  const state = new Map<string, unknown>();
  state.set("company", { mode: opts.mode ?? "enforce", rev: 1, userIds: [], receivedAt: new Date().toISOString() });
  const members: Array<{ principalType: string; principalId: string; status: string; membershipRole: string }> = [];
  let membersFail = false;
  const logs: Array<{ message: string; meta: unknown }> = [];
  const tools = new Map<string, (p: unknown, r: unknown) => Promise<ToolResult>>();
  const actions = new Map<string, (p: Record<string, unknown>, c: unknown) => Promise<unknown>>();
  const ctx = {
    state: {
      get: async (s: { stateKey: string }) => {
        if (opts.switchFails && s.stateKey === "company") throw new Error("state read failed");
        return state.get(s.stateKey) ?? null;
      },
    },
    access: { members: { list: async () => { if (membersFail) throw new Error("members read failed"); return members; } } },
    events: { on: () => undefined, emit: async () => undefined },
    actions: { register: (k: string, h: (p: Record<string, unknown>, c: unknown) => Promise<unknown>) => void actions.set(k, h) },
    tools: { register: (k: string, _d: unknown, h: (p: unknown, r: unknown) => Promise<ToolResult>) => void tools.set(k, h) },
    logger: { info: (message: string, meta: unknown) => void logs.push({ message, meta }) },
  } as unknown as PluginContext;
  if (opts.now) accessCacheFor(ctx, { now: opts.now });
  const seen: AccessCheck[] = [];
  const asked: AccessCaller[] = [];
  const op = opts.operator;
  const guard = createAccessGuard(ctx, {
    pluginKey: PLUGIN,
    table: TABLE,
    ...(op === undefined ? {} : { accessOperator: typeof op === "function" ? op : async (_c: string, caller: AccessCaller) => (asked.push(caller), op) }),
  });
  for (const name of ["marked", "flagged"]) guard.tool(name, { displayName: name, description: name, parametersSchema: { type: "object" } }, async (_p, _r, check) => (seen.push(check), { content: name }));
  guard.action("marked", async (_p, _c, check) => (seen.push(check), { done: true }));
  return {
    logs, seen, asked,
    member: (id: string, role: string, status = "active") => void members.push({ principalType: "user", principalId: id, status, membershipRole: role }),
    clearMembers: () => void members.splice(0),
    failMembers: () => void (membersFail = true),
    tool: (name: string, fields: object) => tools.get(name)!({}, { agentId: AGENT, runId: RUN, companyId: CO, projectId: "", ...fields }),
    act: (actor: object) => actions.get("marked")!({}, { actor: { companyId: CO, ...actor }, companyId: CO }),
  };
}

const sent = (kind: string | undefined, people: string[] | undefined, origin: string | null = null) => ({
  onBehalfOfUserId: people?.[0] ?? null,
  onBehalfOfRestricted: false,
  ...(kind === undefined ? {} : { onBehalfOfKind: kind, onBehalfOfOrigin: origin }),
  ...(people === undefined ? {} : { onBehalfOfPeople: people }),
});
const forOwner = () => sent("person", [OWNER]);

/** A company with the owner and QA Agent as admin. */
function ready(opts: Opts = {}) {
  const f = fake({ operator: OP, ...opts });
  f.member(OWNER, "owner");
  f.member(OP, "admin");
  return f;
}
const refused = (r: ToolResult) => typeof r.error === "string";

describe("the operatorApplies mark", () => {
  it("is an admin-only access change and is told apart from the plain flag", () => {
    expect(isAccessChange(TABLE["tool:marked"])).toBe(true);
    expect(isAdminOnly(TABLE["tool:marked"])).toBe(true);
    expect(isOperatorApplied(TABLE["tool:marked"])).toBe(true);
    expect(isOperatorApplied(TABLE["tool:flagged"])).toBe(false);
    expect(isOperatorApplied(ADMIN_ONLY)).toBe(false);
  });

  it("lists exactly the five system origins, written out", () => {
    expect([...OPERATOR_ORIGINS].sort()).toEqual(["blocked_issue_sweeper", "plugin_job", "recovery_liveness", "routine_schedule", "sla_watchdog_timer"]);
  });
});

describe("passing: enforce, an owner or proven system work behind the run, operator an admin", () => {
  it("a person's run with only the owner on its tasks reaches the handler, and the check names the operator", async () => {
    const f = ready();
    const r = await f.tool("marked", forOwner());
    expect(refused(r)).toBe(false);
    expect(f.seen[0]).toMatchObject({ mode: "enforce", decision: { allowed: true, scope: "all" }, operatorUserId: OP });
    expect(f.asked[0]).toMatchObject({ type: "agent", agentId: AGENT, runId: RUN });
    const line = f.logs.find((l) => /operator/i.test(l.message));
    expect(line?.meta).toMatchObject({ pluginKey: PLUGIN, companyId: CO, agentId: AGENT, runId: RUN, operatorUserId: OP, key: "tool:marked" });
  });

  it.each(["routine_schedule", "blocked_issue_sweeper", "sla_watchdog_timer", "recovery_liveness", "plugin_job"])("system work from %s with nobody on its tasks", async (origin) => {
    const f = ready();
    const r = await f.tool("marked", sent("agent_service", [], origin));
    expect(refused(r)).toBe(false);
    expect(f.seen[0]?.operatorUserId).toBe(OP);
  });

  it("an action entry with the mark passes the same way", async () => {
    const f = ready();
    await f.act({ type: "agent", agentId: AGENT, runId: RUN, ...forOwner() });
    expect(f.seen[0]?.operatorUserId).toBe(OP);
  });
});

describe("refused: the run", () => {
  it.each([
    ["an origin not on the list", sent("agent_service", [], "mail_inbound"), /system work from this origin/i],
    ["system work with no origin", sent("agent_service", [], null), /system work from this origin/i],
    ["kind none", sent("none", []), /could not be classed/i],
    ["no kind (an older core)", sent(undefined, [OWNER]), /could not be classed/i],
    ["a person's run with nobody on it", sent("person", []), /names nobody/i],
    ["people not sent", sent("person", undefined), /Cannot verify the people/i],
  ])("%s", async (_label, fields, reason) => {
    const f = ready();
    const r = await f.tool("marked", fields);
    expect(r.error).toMatch(reason);
    expect(f.seen).toHaveLength(0);
  });

  it("a limited member on the run's tasks", async () => {
    const f = ready();
    f.member("limited", "member");
    const r = await f.tool("marked", sent("person", [OWNER, "limited"]));
    expect(r.error).toMatch(/owner or admin/);
  });

  it("a person on the run's tasks who is not a member", async () => {
    const f = ready();
    expect(refused(await f.tool("marked", sent("person", [OWNER, "stranger"])))).toBe(true);
  });
});

describe("refused: the operator", () => {
  it.each([
    ["unset", null, /no operator/i],
    ["local-board", LOCAL_BOARD_USER_ID, /local board/i],
    ["a plain member", "plain", /operator .*owner or admin/i],
    ["an archived admin", "archived", /operator .*owner or admin/i],
    ["a user of another company", "elsewhere", /operator .*owner or admin/i],
  ])("%s", async (_label, operator, reason) => {
    const f = ready({ operator });
    f.member("plain", "member");
    f.member("archived", "admin", "archived");
    const r = await f.tool("marked", forOwner());
    expect(r.error).toMatch(reason);
    expect(f.seen).toHaveLength(0);
  });

  it("the plugin's operator read throws", async () => {
    const f = ready({ operator: async () => { throw new Error("config read failed"); } });
    expect((await f.tool("marked", forOwner())).error).toMatch(/Cannot verify your access/);
  });

  it("the members read throws, with a warm cache entry older than 30 seconds", async () => {
    let t = 1_000_000;
    const f = ready({ now: () => t });
    expect(refused(await f.tool("marked", forOwner()))).toBe(false);
    t += 31_000;
    f.failMembers();
    expect(refused(await f.tool("marked", forOwner()))).toBe(true);
  });

  it("the operator stops being an admin: refused within the cache window's end", async () => {
    let t = 1_000_000;
    const f = ready({ now: () => t });
    expect(refused(await f.tool("marked", forOwner()))).toBe(false);
    f.clearMembers();
    f.member(OWNER, "owner");
    f.member(OP, "member");
    t += 31_000;
    expect(refused(await f.tool("marked", forOwner()))).toBe(true);
  });

  it("the access switch read throws (no real row): refused, though the guard reads it as enforce", async () => {
    const f = ready({ switchFails: true });
    expect(refused(await f.tool("marked", forOwner()))).toBe(true);
  });
});

describe("unchanged: shipped dark", () => {
  it("the mark without the option refuses every agent run, as the plain flag does", async () => {
    const f = fake();
    f.member(OWNER, "owner");
    expect((await f.tool("marked", forOwner())).error).toMatch(/Only a person can change access/);
  });

  it("the option without the mark changes nothing for a flagged entry", async () => {
    const f = ready();
    expect((await f.tool("flagged", forOwner())).error).toMatch(/Only a person can change access/);
    expect(f.asked).toHaveLength(0);
  });

  it("a person's own call is judged as before and names no operator", async () => {
    const f = ready();
    f.member("limited", "member");
    await f.act({ type: "user", userId: OWNER });
    expect(f.seen[0]).toMatchObject({ mode: "enforce" });
    expect(f.seen[0]?.operatorUserId).toBeUndefined();
    const before = f.seen.length;
    await f.act({ type: "user", userId: "limited" });
    expect(f.seen).toHaveLength(before);
  });

  it.each(["report", "off"] as const)("under %s the call passes as before and no operator is named", async (mode) => {
    const f = ready({ mode });
    expect(refused(await f.tool("marked", forOwner()))).toBe(false);
    expect(f.seen[0]?.operatorUserId).toBeUndefined();
  });
});
