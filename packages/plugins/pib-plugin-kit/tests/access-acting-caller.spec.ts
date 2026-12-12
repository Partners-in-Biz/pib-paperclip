/**
 * PAR-16004 (G12): a guarded call's check is readable by the code it starts, and the kit `driveSave` sends that
 * call's person to the CRM as `actingCaller`. Outside a guarded call (a job, a catch-up) a save carries no person.
 */
import { describe, expect, it } from "vitest";
import type { PluginContext, ToolResult } from "@paperclipai/plugin-sdk";
import { ANY_MEMBER, createAccessGuard, currentAccessCheck, type AccessCheck, type AccessTable } from "../src/access/guard.js";
import { actingCallerNow, driveSave, DRIVE_EVENTS } from "../src/drive.js";
import { driveList, DRIVE_READ_EVENTS } from "../src/drive-read.js";
import { runAsGuardedAction, runFor } from "../src/access/testing.js";

const CO = "11111111-1111-4111-8111-111111111111";
const AGENT = "22222222-2222-4222-8222-222222222222";
const RUN = "33333333-3333-4333-8333-333333333333";
const TABLE: AccessTable = { act: ANY_MEMBER("test"), "tool:look": ANY_MEMBER("test"), "api:look": ANY_MEMBER("test") };

function fake(mode: "off" | "enforce" = "off") {
  const row = { mode, rev: 1, userIds: [], receivedAt: new Date().toISOString() };
  const emitted: Array<{ name: string; payload: Record<string, unknown> }> = [];
  const actions = new Map<string, (p: Record<string, unknown>, c: unknown) => Promise<unknown>>();
  const tools = new Map<string, (p: unknown, r: unknown) => Promise<ToolResult>>();
  const ctx = {
    state: { get: async (s: { stateKey: string }) => (s.stateKey === "company" ? row : null) },
    access: { members: { list: async () => ["owner-1", "r-1"].map((principalId) => ({ principalType: "user", principalId, status: "active", membershipRole: "owner" })) } },
    db: { query: async () => [] },
    events: { on: () => undefined, emit: async (name: string, _c: string, payload: Record<string, unknown>) => void emitted.push({ name, payload }) },
    actions: { register: (k: string, h: (p: Record<string, unknown>, c: unknown) => Promise<unknown>) => void actions.set(k, h) },
    tools: { register: (k: string, _d: unknown, h: (p: unknown, r: unknown) => Promise<ToolResult>) => void tools.set(k, h) },
    logger: { info: () => undefined, warn: () => undefined },
  } as unknown as PluginContext;
  return { ctx, emitted, actions, tools, guard: createAccessGuard(ctx, { pluginKey: "partnersinbiz.ads", table: TABLE }) };
}

const save = (ctx: Pick<PluginContext, "events">) =>
  driveSave(ctx, { companyId: CO, kind: "client", name: "a.pdf", mimeType: "application/pdf", bytes: Buffer.from("x"), client: { kind: "company", ref: "co-a" }, timeoutMs: 20 });
const saveRequests = (emitted: Array<{ name: string; payload: Record<string, unknown> }>) => emitted.filter((e) => e.name === DRIVE_EVENTS.saveRequested);

describe("guarded call scope (currentAccessCheck)", () => {
  it("an action, a tool and an API route handler each run inside their check; outside there is none", async () => {
    const f = fake();
    const seen: Array<{ inside?: AccessCheck; check: AccessCheck }> = [];
    f.guard.action("act", async (_p, _c, check) => (seen.push({ inside: currentAccessCheck(), check }), { ok: true }));
    f.guard.tool("look", { displayName: "Look", description: "Look", parametersSchema: { type: "object" } }, async (_p, _r, check) => (seen.push({ inside: currentAccessCheck(), check }), { content: "ok" }));
    f.guard.apiRoute("look", async (_i, check) => (seen.push({ inside: currentAccessCheck(), check }), { status: 200, body: {} }));

    await f.actions.get("act")!({}, { companyId: CO, actor: { type: "user", userId: "owner-1" } });
    await f.tools.get("look")!({}, { agentId: AGENT, runId: RUN, companyId: CO, projectId: "" });
    await f.guard.handleApiRequest({ routeKey: "look", companyId: CO, actor: { actorType: "user", userId: "owner-1" } } as never);

    expect(seen).toHaveLength(3);
    for (const s of seen) expect(s.inside).toBe(s.check);
    expect(currentAccessCheck()).toBeUndefined();
  });

  it("work the handler starts without waiting (fire-and-forget) keeps the check", async () => {
    const f = fake();
    let later: AccessCheck | undefined;
    let done!: () => void;
    const finished = new Promise<void>((resolve) => (done = resolve));
    f.guard.action("act", async () => {
      void new Promise((resolve) => setTimeout(resolve, 5)).then(() => ((later = currentAccessCheck()), done()));
      return { ok: true };
    });
    await f.actions.get("act")!({}, { companyId: CO, actor: { type: "agent", agentId: AGENT, runId: RUN, onBehalfOfUserId: "r-1", onBehalfOfRestricted: true, onBehalfOfKind: "person", onBehalfOfPeople: ["r-1"] } });
    await finished;
    expect(later?.caller).toMatchObject({ type: "agent", agentId: AGENT, runId: RUN, onBehalfOf: { userId: "r-1", restricted: true } });
  });

  it("decide answers as the call would: a refusal under enforce, the check otherwise", async () => {
    const f = fake("enforce");
    expect(await f.guard.decide(CO, "act", { type: "user", userId: "stranger", agentId: null, runId: null })).toHaveProperty("refused");
    const ok = await f.guard.decide(CO, "act", { type: "user", userId: "owner-1", agentId: null, runId: null });
    expect(ok).toMatchObject({ check: { mode: "enforce", caller: { userId: "owner-1" }, decision: { allowed: true, scope: "all" } } });
  });
});

describe("driveSave sends the acting person (actingCaller)", () => {
  it("inside a guarded call: the call's person, in the guard's form", async () => {
    const f = fake();
    await runAsGuardedAction(CO, { type: "agent", agentId: AGENT, runId: RUN, onBehalfOfUserId: "r-1", onBehalfOfRestricted: true }, () => save(f.ctx));
    const [req] = saveRequests(f.emitted);
    // Core sends a person's run as kind `person` with him on the list (runAsGuardedAction does the same).
    expect(req!.payload.actingCaller).toEqual({ type: "agent", userId: null, agentId: AGENT, runId: RUN, onBehalfOf: { userId: "r-1", restricted: true, kind: "person", origin: null, people: ["r-1"] } });
  });

  it("a person with no host acting-person fields: no onBehalfOf", async () => {
    const f = fake();
    await runAsGuardedAction(CO, { type: "user", userId: "owner-1" }, () => save(f.ctx));
    expect(saveRequests(f.emitted)[0]!.payload.actingCaller).toEqual({ type: "user", userId: "owner-1", agentId: null, runId: null });
  });

  it("outside a guarded call (a job, a catch-up): no actingCaller, today's payload", async () => {
    const f = fake();
    expect(actingCallerNow()).toBeNull();
    await save(f.ctx);
    expect(saveRequests(f.emitted)[0]!.payload).not.toHaveProperty("actingCaller");
  });

  it("an agent run carries its kind, origin and people as core sent them (PAR-16697 3c)", async () => {
    const f = fake();
    await runAsGuardedAction(CO, { type: "agent", agentId: AGENT, runId: RUN, ...runFor(null) }, () => save(f.ctx));
    await runAsGuardedAction(CO, { type: "agent", agentId: AGENT, runId: RUN, ...runFor("owner-1", { people: ["owner-1", "r-1"] }) }, () => save(f.ctx));
    const [system, mixed] = saveRequests(f.emitted);
    expect(system!.payload.actingCaller).toEqual({ type: "agent", userId: null, agentId: AGENT, runId: RUN, onBehalfOf: { userId: null, restricted: false, kind: "agent_service", origin: "routine_schedule", people: [] } });
    expect(mixed!.payload.actingCaller).toEqual({ type: "agent", userId: null, agentId: AGENT, runId: RUN, onBehalfOf: { userId: "owner-1", restricted: false, kind: "person", origin: null, people: ["owner-1", "r-1"] } });
  });

  it("a kind with no list (a core before stage 1c): the kind goes, no people are made up", async () => {
    const f = fake();
    await runAsGuardedAction(CO, { type: "user", userId: "owner-1", onBehalfOfUserId: "owner-1", onBehalfOfRestricted: false, onBehalfOfKind: "person" }, () => save(f.ctx));
    expect(saveRequests(f.emitted)[0]!.payload.actingCaller).toEqual({ type: "user", userId: "owner-1", agentId: null, runId: null, onBehalfOf: { userId: "owner-1", restricted: false, kind: "person", origin: null } });
  });

  it("a Drive read sends the same form as a save", async () => {
    const f = fake();
    await runAsGuardedAction(CO, { type: "agent", agentId: AGENT, runId: RUN, ...runFor(null) }, () => driveList(f.ctx, { companyId: CO, timeoutMs: 20 }));
    const [req] = f.emitted.filter((e) => e.name === DRIVE_READ_EVENTS.listRequested);
    expect(req!.payload.actingCaller).toEqual({ type: "agent", userId: null, agentId: AGENT, runId: RUN, onBehalfOf: { userId: null, restricted: false, kind: "agent_service", origin: "routine_schedule", people: [] } });
  });

  it("a host (system) call carries no person", async () => {
    const f = fake();
    f.guard.action("act", async () => (await save(f.ctx), { ok: true }));
    await f.actions.get("act")!({}, { companyId: CO, actor: { type: "system" } });
    expect(saveRequests(f.emitted)[0]!.payload).not.toHaveProperty("actingCaller");
  });
});
