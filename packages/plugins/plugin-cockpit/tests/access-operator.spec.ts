/**
 * PAR-17855 stage 1 (plan revision 2, "Target design" 3): the deciding seat applies an access request under the
 * operator named in `access.operatorUserId`. Under the exception `access-grant` needs an open access request, and it
 * reads the people of the request and of its task: anyone who is not an active owner or admin, an unproven write, or
 * a read that fails refuses. The record names the operator, the deciding seat and the run. With no operator, today's
 * behaviour (shipped dark).
 */
import type { AccessCheck } from "@partnersinbiz/pib-plugin-kit";
import { accessCompanyScope } from "@partnersinbiz/pib-plugin-kit";
import { describe, expect, it } from "vitest";
import { accessOperatorFor, runAccessTool } from "../src/access.js";
import { parseAccessSettings } from "../src/access-model.js";
import { ORIGIN } from "../src/constants.js";
import manifest from "../src/manifest.js";
import { createEnv, registerCockpit } from "../src/register.js";
import { fakeCtx, fixedClock } from "./helpers/fake-ctx.js";

const A = "cccccccc-0000-4000-8000-000000000001";
const B = "cccccccc-0000-4000-8000-000000000002";
const DEV = "aaaaaaaa-0000-4000-8000-0000000000d1";
const PIB = "aaaaaaaa-0000-4000-8000-0000000000b2";
const PIB_TWIN = "aaaaaaaa-0000-4000-8000-0000000000b9";
const OWNER = "owner-1";
const OP = "qa-agent-1";
const LIMITED = "limited-1";
const STUDIO = "partnersinbiz.studio:studio-usage";
const MEMORY = "partnersinbiz.cockpit:memory-recall";
const CHECK = "partnersinbiz.cockpit:access-check";
const REQUEST = "partnersinbiz.cockpit:access-request";
const GRANT = "partnersinbiz.cockpit:access-grant";
const INVENTORY = { generatedAt: "2026-11-11T17:00:00.000Z", secrets: [], tools: [STUDIO, MEMORY, CHECK, REQUEST, GRANT], profiles: [] };
const RECORD = /Operator on record: user qa-agent-1; applied by PiB, run run-1\./;

type Result = { content?: string; error?: string; data: Record<string, unknown> };
type People = { issueId: string; userIds: string[]; unprovenWrite: boolean } | null | Error;

async function setup(options: { operator?: unknown; members?: Array<{ principalId: string; membershipRole: string; status?: string }> | "fail"; mode?: "enforce" | "report" } = {}) {
  const config = { decisionRights: { seats: { access: PIB } }, access: { boardQueueIssue: "PAR-9356", ...(options.operator === undefined ? {} : { operatorUserId: options.operator }) } };
  const members = options.members === "fail" ? undefined : (options.members ?? [{ principalId: OWNER, membershipRole: "owner" }, { principalId: OP, membershipRole: "admin" }, { principalId: LIMITED, membershipRole: "member" }]);
  const fake = fakeCtx({
    savedConfigs: { [A]: config },
    prefixes: { [A]: "PAR" },
    agents: [
      { id: DEV, companyId: A, name: "Dev", status: "active" },
      { id: PIB, companyId: A, name: "PiB", status: "active", role: "ceo" },
      { id: PIB_TWIN, companyId: A, name: "PiB", status: "active" },
    ],
    ...(members ? { members: members.map((m) => ({ principalType: "user", principalId: m.principalId, status: m.status ?? "active", membershipRole: m.membershipRole })) } : {}),
  });
  fake.grants.set(DEV, [{ permissionKey: "tools:use", scope: { toolNames: [MEMORY, CHECK, REQUEST] } }]);
  fake.grants.set(PIB, [{ permissionKey: "tools:use", scope: { toolNames: [MEMORY, CHECK, REQUEST, GRANT] } }]);
  const people = new Map<string, People>();
  let peopleCalls = 0;
  (fake.ctx.issues as unknown as { accessPeople: (id: string, co: string) => Promise<unknown> }).accessPeople = async (id, co) => {
    peopleCalls++;
    const issue = fake.issues.get(id);
    if (!issue || issue.companyId !== co) return null;
    const p = people.has(id) ? people.get(id) : { issueId: id, userIds: [OWNER], unprovenWrite: false };
    if (p instanceof Error) throw p;
    return p;
  };
  const clock = fixedClock("2026-11-11T18:00:00.000Z");
  const env = createEnv(fake.ctx, clock.now);
  registerCockpit(fake.ctx, env);
  await fake.ctx.state.set({ scopeKind: "company", scopeId: A, namespace: "access-lookup", stateKey: "inventory" }, { ...INVENTORY, receivedAt: INVENTORY.generatedAt });
  if (options.mode) await fake.ctx.state.set(accessCompanyScope(A), { mode: options.mode, rev: 1, userIds: [], receivedAt: new Date().toISOString() });
  fake.issues.set("task-1", { id: "task-1", companyId: A, identifier: "PAR-100", title: "Deploy the SAGA site", description: "", status: "in_progress", assigneeAgentId: DEV, priority: "high", projectId: "proj-1" });
  fake.issues.set("queue", { id: "queue", companyId: A, identifier: "PAR-9356", title: "Board queue", description: "", status: "in_progress" });
  const run = (agentId: string) => ({ companyId: A, agentId, runId: "run-1", projectId: "" });
  const tool = (name: string, params: Record<string, unknown>, agentId = DEV, check?: Partial<AccessCheck>) => runAccessTool(env, name, params, run(agentId), check as AccessCheck | undefined) as Promise<Result>;
  /** Through the guard Cockpit registered (the real `accessOperator`), as core sends an agent run. */
  const guarded = (params: Record<string, unknown>, agentId: string, sent: Record<string, unknown>) => fake.tools.get("access-grant")!(params, { ...run(agentId), ...sent }) as Promise<Result>;
  const requested = async () => {
    expect((await tool("access-request", { issueId: "PAR-100", kind: "tool", name: STUDIO, error: "deny_default" })).error).toBeUndefined();
    return [...fake.issues.values()].find((i) => i.originKind === ORIGIN.access)!;
  };
  return { ...fake, env, tool, guarded, people, requested, calls: () => peopleCalls, config };
}
const operator: Partial<AccessCheck> = { operatorUserId: OP };
const ownerRun = { onBehalfOfUserId: OWNER, onBehalfOfRestricted: false, onBehalfOfKind: "person", onBehalfOfOrigin: null, onBehalfOfPeople: [OWNER] };
const devHas = (s: { grants: Map<string, Array<{ permissionKey: string; scope: unknown }>> }) =>
  (s.grants.get(DEV) ?? []).some((g) => Array.isArray((g.scope as { toolNames?: string[] } | null)?.toolNames) && (g.scope as { toolNames: string[] }).toolNames.includes(STUDIO));

describe("the operator setting", () => {
  it("is read from access.operatorUserId; local-board and malformed values are no operator", () => {
    expect(parseAccessSettings({ access: { operatorUserId: ` ${OP} ` } }, PIB).operatorUserId).toBe(OP);
    for (const bad of ["local-board", "", "  ", 42, null, "has space", "x".repeat(200), { id: OP }]) {
      expect(parseAccessSettings({ access: { operatorUserId: bad } }, PIB).operatorUserId, String(bad)).toBeNull();
    }
    expect(parseAccessSettings({}, PIB).operatorUserId).toBeNull();
  });

  it("has a field in the settings form, so saving the form unchanged keeps it", () => {
    const access = (manifest.instanceConfigSchema as { properties: Record<string, { properties: Record<string, { type: string; default?: unknown }> }> }).properties.access!;
    expect(access.properties.operatorUserId).toMatchObject({ type: "string" });
    // The form sends the stored object merged over the schema defaults (ui/src/pages/PluginSettings.tsx).
    const defaults = Object.fromEntries(Object.entries(access.properties).filter(([, f]) => "default" in f).map(([k, f]) => [k, f.default]));
    const saved = { ...defaults, ...{ boardQueueIssue: "PAR-9356", operatorUserId: OP } };
    expect(parseAccessSettings({ access: saved }, PIB).operatorUserId).toBe(OP);
  });

  it("names the operator for the deciding seat only, and reads the config on every call", async () => {
    const s = await setup({ operator: OP });
    expect(await accessOperatorFor(s.env, A, PIB)).toBe(OP);
    expect(await accessOperatorFor(s.env, A, DEV)).toBeNull();
    expect(await accessOperatorFor(s.env, A, PIB_TWIN)).toBeNull();
    expect(await accessOperatorFor(s.env, A, null)).toBeNull();
    delete (s.configs[A]!.access as Record<string, unknown>).operatorUserId;
    expect(await accessOperatorFor(s.env, A, PIB)).toBeNull();
    expect(await accessOperatorFor(s.env, B, PIB)).toBeNull();
  });

  it("a config read that throws throws (the guard refuses), never reads as no operator", async () => {
    const s = await setup({ operator: OP });
    (s.ctx.config as { get: unknown }).get = async () => { throw new Error("config read failed"); };
    await expect(accessOperatorFor(s.env, A, PIB)).rejects.toThrow("config read failed");
  });
});

describe("access-grant under the operator: passing", () => {
  it("PAR-22024: a task too deep for core to keep as parent still resolves from the request's own record", async () => {
    const s = await setup({ operator: OP });
    const request = await s.requested();
    s.issues.get(request.id)!.parentId = null; // what the flatten policy does to a task at max depth
    const result = await s.tool("access-grant", { requestIssueId: request.id, decision: "yes", reason: "PAR-100 needs it." }, PIB, operator);
    expect(result.error).toBeUndefined();
    expect(devHas(s)).toBe(true);
    expect(s.calls()).toBe(2);
  });

  it("a yes on an open request with only owners behind it grants, and the record names operator, seat and run", async () => {
    const s = await setup({ operator: OP });
    const request = await s.requested();
    const result = await s.tool("access-grant", { requestIssueId: request.id, decision: "yes", reason: "PAR-100 needs it." }, PIB, operator);
    expect(result.error).toBeUndefined();
    expect(devHas(s)).toBe(true);
    expect(s.calls()).toBe(2);
    expect(s.comments.filter((c) => c.issueId === request.id).at(-1)!.body).toMatch(RECORD);
    expect(s.comments.filter((c) => c.issueId === "task-1").at(-1)!.body).toMatch(RECORD);
  });

  it("a no works and is recorded the same way", async () => {
    const s = await setup({ operator: OP });
    const request = await s.requested();
    const result = await s.tool("access-grant", { requestIssueId: request.id, decision: "no", reason: "Ren owns Studio work." }, PIB, operator);
    expect(result.error).toBeUndefined();
    expect(devHas(s)).toBe(false);
    expect(s.comments.filter((c) => c.issueId === request.id).at(-1)!.body).toMatch(RECORD);
  });
});

describe("access-grant under the operator: refused", () => {
  const refusedFor = async (s: Awaited<ReturnType<typeof setup>>, params: Record<string, unknown>, agentId = PIB) => {
    const result = await s.tool("access-grant", { decision: "yes", reason: "Needed.", ...params }, agentId, operator);
    expect(result.error).toBeDefined();
    expect(devHas(s)).toBe(false);
    return result.error!;
  };

  it("with no requestIssueId (the form with seat, kind, name and issueId)", async () => {
    const s = await setup({ operator: OP });
    expect(await refusedFor(s, { seat: "Dev", kind: "tool", name: STUDIO, issueId: "PAR-100" })).toMatch(/give access on the access request/i);
  });

  it("a closed request, and an issue that is not an access request", async () => {
    const s = await setup({ operator: OP });
    const request = await s.requested();
    expect(await refusedFor(s, { requestIssueId: "PAR-100" })).toContain("is not an access request");
    s.issues.get(request.id)!.status = "done";
    expect(await refusedFor(s, { requestIssueId: request.id })).toContain("already decided and closed");
  });

  it("a request of another company named from this company's run", async () => {
    const s = await setup({ operator: OP });
    s.issues.set("req-b", { id: "req-b", companyId: B, identifier: "OTH-1", title: "Access request", description: "", status: "todo", originKind: ORIGIN.access, originId: `cockpit:access:tool:${DEV}:${STUDIO}`, parentId: "task-1" });
    expect(await refusedFor(s, { requestIssueId: "req-b" })).toContain("is not an access request");
  });

  it("Quinn F1: a limited member made the task, the asking agent filed the request, PiB applies it", async () => {
    const s = await setup({ operator: OP });
    s.people.set("task-1", { issueId: "task-1", userIds: [LIMITED], unprovenWrite: false });
    const request = await s.requested();
    s.people.set(request.id, { issueId: request.id, userIds: [LIMITED], unprovenWrite: false });
    expect(await refusedFor(s, { requestIssueId: request.id })).toMatch(/not an owner or admin.*pass .* to an owner/is);
  });

  it("a limited member only on the task, added after the request was made", async () => {
    const s = await setup({ operator: OP });
    const request = await s.requested();
    s.people.set("task-1", { issueId: "task-1", userIds: [OWNER, LIMITED], unprovenWrite: false });
    expect(await refusedFor(s, { requestIssueId: request.id })).toMatch(/limited-1/);
  });

  it("a limited member only on the request (PiB on a run for another, owner-only task)", async () => {
    const s = await setup({ operator: OP });
    const request = await s.requested();
    s.people.set(request.id, { issueId: request.id, userIds: [OWNER, LIMITED], unprovenWrite: false });
    expect(await refusedFor(s, { requestIssueId: request.id })).toMatch(/limited-1/);
  });

  it("a person behind it who is not a member, or an archived admin", async () => {
    const s = await setup({ operator: OP, members: [{ principalId: OWNER, membershipRole: "owner" }, { principalId: "old-admin", membershipRole: "admin", status: "archived" }] });
    const request = await s.requested();
    s.people.set(request.id, { issueId: request.id, userIds: [OWNER, "stranger"], unprovenWrite: false });
    expect(await refusedFor(s, { requestIssueId: request.id })).toMatch(/stranger/);
    s.people.set(request.id, { issueId: request.id, userIds: [OWNER, "old-admin"], unprovenWrite: false });
    expect(await refusedFor(s, { requestIssueId: request.id })).toMatch(/old-admin/);
  });

  it.each(["request", "task"] as const)("an unproven write on the %s", async (which) => {
    const s = await setup({ operator: OP });
    const request = await s.requested();
    const id = which === "request" ? request.id : "task-1";
    s.people.set(id, { issueId: id, userIds: [OWNER], unprovenWrite: true });
    expect(await refusedFor(s, { requestIssueId: request.id })).toMatch(/unproven/i);
  });

  it("the people read throws, or answers nothing", async () => {
    const s = await setup({ operator: OP });
    const request = await s.requested();
    s.people.set("task-1", new Error("host down"));
    expect(await refusedFor(s, { requestIssueId: request.id })).toMatch(/could not be read/);
    s.people.set("task-1", null);
    expect(await refusedFor(s, { requestIssueId: request.id })).toMatch(/could not be read/);
  });

  it("the members read throws", async () => {
    const s = await setup({ operator: OP, members: "fail" });
    const request = await s.requested();
    expect(await refusedFor(s, { requestIssueId: request.id })).toMatch(/could not be read/);
  });

  it("a request with no task", async () => {
    const s = await setup({ operator: OP });
    const request = await s.requested();
    s.issues.get(request.id)!.parentId = null;
    await s.ctx.state.delete({ scopeKind: "issue", scopeId: request.id, namespace: "cockpit", stateKey: "access-request-task" });
    expect(await refusedFor(s, { requestIssueId: request.id })).toMatch(/no task/i);
  });

  it("another seat, even with the check (the handler checks again)", async () => {
    const s = await setup({ operator: OP });
    const request = await s.requested();
    expect(await refusedFor(s, { requestIssueId: request.id }, DEV)).toContain("Only PiB decides access");
    expect(await refusedFor(s, { requestIssueId: request.id }, PIB_TWIN)).toContain("Only PiB decides access");
  });
});

describe("through the guard Cockpit registers (enforce)", () => {
  it("the deciding seat's run with only the owner behind it grants, with the operator on record", async () => {
    const s = await setup({ operator: OP, mode: "enforce" });
    const request = await s.requested();
    const result = await s.guarded({ requestIssueId: request.id, decision: "yes", reason: "Needed." }, PIB, ownerRun);
    expect(result.error).toBeUndefined();
    expect(devHas(s)).toBe(true);
    expect(s.comments.filter((c) => c.issueId === "task-1").at(-1)!.body).toMatch(RECORD);
  });

  it("clearing the setting refuses the very next call", async () => {
    const s = await setup({ operator: OP, mode: "enforce" });
    const request = await s.requested();
    delete (s.configs[A]!.access as Record<string, unknown>).operatorUserId;
    const result = await s.guarded({ requestIssueId: request.id, reason: "Needed." }, PIB, ownerRun);
    expect(result.error).toMatch(/No operator is set/);
    expect(devHas(s)).toBe(false);
  });

  it.each([
    ["another seat", DEV, ownerRun],
    ["a second agent with the deciding seat's name", PIB_TWIN, ownerRun],
    ["the deciding seat in an unclassed run (a long-lived key, a finished run)", PIB, { ...ownerRun, onBehalfOfKind: "none" }],
    ["the deciding seat with a limited member on its run", PIB, { ...ownerRun, onBehalfOfPeople: [OWNER, LIMITED] }],
  ])("refuses %s", async (_label, agentId, sent) => {
    const s = await setup({ operator: OP, mode: "enforce" });
    const request = await s.requested();
    const result = await s.guarded({ requestIssueId: request.id, reason: "Needed." }, agentId as string, sent as Record<string, unknown>);
    expect(result.error).toMatch(/^Access refused/);
    expect(devHas(s)).toBe(false);
  });

  it("with no operator set, refuses the deciding seat as today (shipped dark)", async () => {
    const s = await setup({ mode: "enforce" });
    const request = await s.requested();
    const result = await s.guarded({ requestIssueId: request.id, reason: "Needed." }, PIB, ownerRun);
    // Refused as before; the plan names the reason (step 3: "null refuses with a named reason").
    expect(result.error).toMatch(/^Access refused.*No operator is set/);
    expect(devHas(s)).toBe(false);
    expect(s.calls()).toBe(0);
  });

  it("under report the call passes as before: no operator named, no people read", async () => {
    const s = await setup({ operator: OP, mode: "report" });
    const request = await s.requested();
    const result = await s.guarded({ requestIssueId: request.id, reason: "Needed." }, PIB, ownerRun);
    expect(result.error).toBeUndefined();
    expect(s.calls()).toBe(0);
    expect(s.comments.filter((c) => c.issueId === "task-1").at(-1)!.body).not.toMatch(/Operator on record/);
  });
});
