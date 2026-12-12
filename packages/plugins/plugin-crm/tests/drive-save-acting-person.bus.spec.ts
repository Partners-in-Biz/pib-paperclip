/**
 * PAR-16004 (G12, plan PAR-15256 3.1 and the T6 grid): the CRM's producer Drive save route checks the person a save
 * works for. Producer and CRM run over the host's REAL plugin event bus; the producer's save starts inside a real kit
 * guarded call (`runAsGuardedAction`), so `actingCaller` travels the way it does in production.
 */
import { describe, it, expect, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { createAccessGuard, driveSave, type AccessCaller } from "@partnersinbiz/pib-plugin-kit";
import { ACCESS_TABLE } from "../src/access-table.js";
import { runAsGuardedAction } from "@partnersinbiz/pib-plugin-kit/access-testing";
import { parseActingCaller, registerDriveSaveRoute, type DriveSaveRouteDeps } from "../src/drive/save-route.js";
import { requireDriveEntity } from "../src/drive/tools.js";

interface BusEvent { eventType: string; companyId: string; payload: Record<string, unknown> }
interface ScopedBus {
  subscribe(pattern: string, fn: (event: BusEvent) => Promise<void> | void): void;
  emit(name: string, companyId: string, payload: unknown): Promise<{ errors: unknown[] }>;
}
const BUS_MODULE = new URL("../../../../server/src/services/plugin-event-bus.ts", import.meta.url).href;
async function hostBus(): Promise<{ forPlugin(pluginId: string): ScopedBus }> {
  const mod = (await import(/* @vite-ignore */ BUS_MODULE)) as { createPluginEventBus: () => { forPlugin(pluginId: string): ScopedBus } };
  return mod.createPluginEventBus();
}
function pluginCtx(bus: { forPlugin(pluginId: string): ScopedBus }, pluginId: string) {
  const scoped = bus.forPlugin(pluginId);
  return {
    events: {
      on: (name: string, ...rest: unknown[]) => (scoped.subscribe(name, rest[rest.length - 1] as (event: BusEvent) => Promise<void>), () => undefined),
      emit: async (name: string, companyId: string, payload: unknown) => void (await scoped.emit(name, companyId, payload)),
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as unknown as PluginContext;
}

const CO = "company-a";
const R = "user-r";
const AGENT = "agent-1";
const RUN = "run-1";
/** R's own CRM company has project p-r; company C (not his) has p-c; our own-work folder is p-own. */
const PROJECT_OF: Record<string, string> = { "co-r": "p-r", "co-c": "p-c" };
const R_PROJECTS = new Set(["p-r"]);

function crmDeps(over: Partial<DriveSaveRouteDeps> = {}) {
  const resolveProject = vi.fn(async (_ctx: unknown, _co: string, client: { clientRef?: string; ownWork?: boolean; projectId?: string }) =>
    client.projectId ?? (client.ownWork ? "p-own" : PROJECT_OF[client.clientRef ?? ""] ?? null));
  const save = vi.fn(async (..._args: unknown[]) => ({ status: "saved", driveFileId: "f1", url: "https://drive.google.com/file/d/f1/view" }));
  // The CRM guard under enforce: R is limited to his company co-r; the owner gets scope all.
  const decide = vi.fn(async (_co: string, caller: AccessCaller) => {
    const person = caller.onBehalfOf?.userId ?? caller.userId;
    if (person === "stranger") return { refused: "No permission" };
    return { check: { mode: "enforce" as const, caller, decision: person === R ? { allowed: true as const, scope: "linked" as const, companyIds: ["co-r"] } : { allowed: true as const, scope: "all" as const } } };
  });
  const requireProject = vi.fn(async (_ctx: unknown, viewer: { linkedCompanyIds?: readonly string[] | null }, projectId: string) => {
    if (viewer.linkedCompanyIds && !R_PROJECTS.has(projectId)) throw new Error("Project was not found or is not visible to you");
  });
  return { resolveProject, save, decide, requireProject, ...over } as DriveSaveRouteDeps & { resolveProject: typeof resolveProject; save: typeof save; decide: typeof decide; requireProject: typeof requireProject };
}

const opts = (extra: Record<string, unknown> = {}) => ({
  companyId: CO,
  kind: "client",
  name: "2026-12-01 Invoice INV-1 v01.pdf",
  mimeType: "application/pdf",
  bytes: Buffer.from("pdf"),
  subfolder: "03 Deliverables" as const,
  client: { kind: "company", ref: "co-r" },
  timeoutMs: 2_000,
  ...extra,
});
const rsRun = { type: "agent" as const, agentId: AGENT, runId: RUN, onBehalfOfUserId: R, onBehalfOfRestricted: true };

async function setup(over: Partial<DriveSaveRouteDeps> = {}) {
  const bus = await hostBus();
  const deps = crmDeps(over);
  registerDriveSaveRoute(pluginCtx(bus, "partnersinbiz.crm"), deps);
  return { deps, billing: pluginCtx(bus, "partnersinbiz.billing") };
}

describe("producer Drive save route checks the acting person (G12)", () => {
  it("R's run saving for his own company: saved, decided as a drive_file_save call for R", async () => {
    const { deps, billing } = await setup();
    const result = await runAsGuardedAction(CO, rsRun, () => driveSave(billing, opts()));
    expect(result).toMatchObject({ status: "saved" });
    // The old relay form is judged as a person's call by R alone (PAR-16697 3a): today's verdict.
    expect(deps.decide).toHaveBeenCalledWith(CO, { type: "agent", userId: null, agentId: AGENT, runId: RUN, onBehalfOf: { userId: R, restricted: true, kind: "person", origin: null, people: [R] } });
    expect(deps.requireProject.mock.calls[0]![1]).toMatchObject({ companyId: CO, userId: R, linkedCompanyIds: ["co-r"] });
    expect(deps.save).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["company C's client", { client: { kind: "company", ref: "co-c" } }],
    ["our own-work folder", { client: undefined, ownWork: true }],
    ["a project not linked to his company", { client: undefined, projectId: "p-c" }],
  ])("R's run saving to %s: refused with the unknown-project answer, nothing written", async (_label, extra) => {
    const { deps, billing } = await setup();
    const asR = await runAsGuardedAction(CO, rsRun, () => driveSave(billing, opts(extra)));
    expect(asR).toMatchObject({ status: "failed", reason: "no_project" });
    expect(deps.save).not.toHaveBeenCalled();
  });

  it("the refusal for company C is the same answer as for a client with no project", async () => {
    const { billing } = await setup();
    const asR = await runAsGuardedAction(CO, rsRun, () => driveSave(billing, opts({ client: { kind: "company", ref: "co-c" } })));
    const unknown = await driveSave(billing, opts({ client: { kind: "company", ref: "co-none" } }));
    expect(asR).toEqual({ ...unknown, requestId: (asR as { requestId: string }).requestId });
  });

  it("a job's save (no guarded call) for company C: today's answer, saved, no person decided", async () => {
    const { deps, billing } = await setup();
    const result = await driveSave(billing, opts({ client: { kind: "company", ref: "co-c" } }));
    expect(result).toMatchObject({ status: "saved" });
    expect(deps.decide).not.toHaveBeenCalled();
    expect(deps.requireProject).not.toHaveBeenCalled();
  });

  it("the owner's call for company C: scope all, saved", async () => {
    const { deps, billing } = await setup();
    const result = await runAsGuardedAction(CO, { type: "user", userId: "owner-1" }, () => driveSave(billing, opts({ client: { kind: "company", ref: "co-c" } })));
    expect(result).toMatchObject({ status: "saved" });
    expect(deps.decide).toHaveBeenCalledTimes(1);
    expect(deps.requireProject).not.toHaveBeenCalled();
  });

  it("a person the CRM guard refuses: access_refused before any project is resolved", async () => {
    const { deps, billing } = await setup();
    const result = await runAsGuardedAction(CO, { type: "user", userId: "stranger" }, () => driveSave(billing, opts()));
    expect(result).toMatchObject({ status: "failed", reason: "access_refused" });
    expect(deps.resolveProject).not.toHaveBeenCalled();
    expect(deps.save).not.toHaveBeenCalled();
  });

  it("a save that names a person but no decide is wired: refused (fail closed)", async () => {
    const { deps, billing } = await setup({ decide: undefined });
    const result = await runAsGuardedAction(CO, rsRun, () => driveSave(billing, opts()));
    expect(result).toMatchObject({ status: "failed", reason: "access_refused" });
    expect(deps.save).not.toHaveBeenCalled();
  });

  it("a malformed actingCaller is refused; an absent one is today's path", async () => {
    const bus = await hostBus();
    const deps = crmDeps();
    registerDriveSaveRoute(pluginCtx(bus, "partnersinbiz.crm"), deps);
    const replies: Array<{ name: string; payload: Record<string, unknown> }> = [];
    bus.forPlugin("partnersinbiz.billing").subscribe("plugin.partnersinbiz.crm.*", (e) => void replies.push({ name: e.eventType, payload: e.payload }));
    const send = (requestId: string, actingCaller: unknown) =>
      bus.forPlugin("partnersinbiz.billing").emit("drive.save-requested", CO, { requestId, kind: "client", name: "a.pdf", mimeType: "application/pdf", contentBase64: "eA==", clientKind: "company", clientRef: "co-r", actingCaller });
    await send("bad-1", { type: "system", userId: null, agentId: null, runId: null });
    await send("bad-2", "user-r");
    await send("bad-3", { type: "agent", userId: null, agentId: AGENT, runId: RUN, onBehalfOf: { userId: R } });
    await vi.waitFor(() => expect(replies.filter((r) => r.payload.reason === "access_refused")).toHaveLength(3));
    expect(deps.decide).not.toHaveBeenCalled();
    expect(deps.save).not.toHaveBeenCalled();
  });
});

/** The CRM's real kit guard over its real access table; only the host reads (switch, members, grants) are faked. */
function crmGuard(mode: "off" | "report" | "enforce") {
  const state = new Map<string, unknown>([
    ["company", { mode, rev: 1, userIds: [], receivedAt: new Date().toISOString() }],
    [`u:${R}`, { allow: ["crm.drive:create"], linkedCompanyIds: ["co-r"] }],
  ]);
  const members = [
    { principalType: "user", principalId: "owner-1", status: "active", membershipRole: "owner" },
    { principalType: "user", principalId: R, status: "active", membershipRole: "operator" },
    { principalType: "user", principalId: "stranger", status: "active", membershipRole: "operator" },
  ];
  const ctx = {
    state: { get: async (s: { stateKey: string }) => state.get(s.stateKey) ?? null },
    access: { members: { list: async () => members } },
    db: { query: async () => [] },
    events: { on: () => undefined, emit: async () => undefined },
    actions: { register: () => undefined },
    tools: { register: () => undefined },
    logger: { info: () => undefined, warn: () => undefined },
  } as unknown as PluginContext;
  return createAccessGuard(ctx, { pluginKey: "partnersinbiz.crm", table: ACCESS_TABLE, linkedCompanies: async () => ["co-r"] });
}

describe("with the CRM's real guard (decided as tool:drive_file_save)", () => {
  /** A project is his when its CRM company is one of the decision's companies. */
  const COMPANY_OF: Record<string, string> = { "p-r": "co-r", "p-c": "co-c", "p-own": "" };
  const requireProject = async (_ctx: unknown, viewer: { linkedCompanyIds?: readonly string[] | null }, projectId: string) => {
    if (viewer.linkedCompanyIds && !viewer.linkedCompanyIds.includes(COMPANY_OF[projectId] ?? "")) throw new Error("not visible");
  };
  const run = async (mode: "off" | "report" | "enforce", actor: Parameters<typeof runAsGuardedAction>[1], ref: string) => {
    const guard = crmGuard(mode);
    const { billing, deps } = await setup({ decide: (companyId, caller) => guard.decide(companyId, "tool:drive_file_save", caller), requireProject });
    const result = await runAsGuardedAction(CO, actor, () => driveSave(billing, opts({ client: { kind: "company", ref } })));
    return { result, saves: deps.save.mock.calls.length };
  };

  it.each(["off", "report"] as const)("%s: R not restricted by core, for company C: today's answer (saved)", async (mode) => {
    expect(await run(mode, { type: "user", userId: R }, "co-c")).toMatchObject({ result: { status: "saved" }, saves: 1 });
  });

  it.each(["off", "report"] as const)("%s: R's run restricted by core is decided as under enforce (PAR-15263): company C refused, his own saves", async (mode) => {
    expect(await run(mode, rsRun, "co-c")).toMatchObject({ result: { status: "failed", reason: "no_project" }, saves: 0 });
    expect(await run(mode, rsRun, "co-r")).toMatchObject({ result: { status: "saved" }, saves: 1 });
  });

  it("enforce: R's run for company C is refused as an unknown project; his own company saves", async () => {
    expect(await run("enforce", rsRun, "co-c")).toMatchObject({ result: { status: "failed", reason: "no_project" }, saves: 0 });
    expect(await run("enforce", { type: "user", userId: R }, "co-c")).toMatchObject({ result: { status: "failed", reason: "no_project" }, saves: 0 });
    expect(await run("enforce", rsRun, "co-r")).toMatchObject({ result: { status: "saved" }, saves: 1 });
  });

  it("enforce: the owner (positive control) saves for company C; a person with no grant is refused outright", async () => {
    expect(await run("enforce", { type: "user", userId: "owner-1" }, "co-c")).toMatchObject({ result: { status: "saved" }, saves: 1 });
    expect(await run("enforce", { type: "user", userId: "stranger" }, "co-r")).toMatchObject({ result: { status: "failed", reason: "access_refused" }, saves: 0 });
  });
});

describe("parseActingCaller", () => {
  it("reads the guard's form and refuses anything else", () => {
    expect(parseActingCaller(undefined)).toBeUndefined();
    expect(parseActingCaller({ type: "user", userId: " u1 ", agentId: null, runId: null })).toEqual({ type: "user", userId: "u1", agentId: null, runId: null });
    // An agent's old relay form keeps today's verdict under the stage 3a guard: no person is unclassed (refused),
    // one person is a person's call by him alone; never system work.
    expect(parseActingCaller({ type: "agent", userId: null, agentId: "a", runId: "r", onBehalfOf: { userId: null, restricted: false } })).toEqual({ type: "agent", userId: null, agentId: "a", runId: "r", onBehalfOf: { userId: null, restricted: false, kind: "none", origin: null, people: [] } });
    expect(parseActingCaller({ type: "agent", userId: null, agentId: "a", runId: "r", onBehalfOf: { userId: "u2", restricted: true } })).toEqual({ type: "agent", userId: null, agentId: "a", runId: "r", onBehalfOf: { userId: "u2", restricted: true, kind: "person", origin: null, people: ["u2"] } });
    expect(parseActingCaller({ type: "user", userId: "u1", agentId: null, runId: null, onBehalfOf: { userId: "u1", restricted: false } })).toEqual({ type: "user", userId: "u1", agentId: null, runId: null, onBehalfOf: { userId: "u1", restricted: false } });
    // The 3c form: kind, origin and people as the kit sent them; a list is trimmed and deduplicated, never made up.
    expect(parseActingCaller({ type: "agent", userId: null, agentId: "a", runId: "r", onBehalfOf: { userId: null, restricted: false, kind: "agent_service", origin: "routine_schedule", people: [] } })).toEqual({ type: "agent", userId: null, agentId: "a", runId: "r", onBehalfOf: { userId: null, restricted: false, kind: "agent_service", origin: "routine_schedule", people: [] } });
    expect(parseActingCaller({ type: "agent", userId: null, agentId: "a", runId: "r", onBehalfOf: { userId: "u1", restricted: false, kind: "person", people: [" u1 ", "u2", "u1"] } })).toEqual({ type: "agent", userId: null, agentId: "a", runId: "r", onBehalfOf: { userId: "u1", restricted: false, kind: "person", origin: null, people: ["u1", "u2"] } });
    expect(parseActingCaller({ type: "agent", userId: null, agentId: "a", runId: "r", onBehalfOf: { userId: "u1", restricted: false, kind: "person" } })).toEqual({ type: "agent", userId: null, agentId: "a", runId: "r", onBehalfOf: { userId: "u1", restricted: false, kind: "person", origin: null } });
    const on = (o: Record<string, unknown>) => ({ type: "agent", userId: null, agentId: "a", runId: "r", onBehalfOf: { userId: null, restricted: false, ...o } });
    for (const bad of [{ kind: "boss" }, { kind: null }, { kind: "none", origin: 5 }, { kind: "person", people: "u1" }, { kind: "person", people: ["u1", 5] }, { kind: "person", people: [" "] }, { people: [] }, { origin: "routine_schedule" }]) {
      expect(parseActingCaller(on(bad)), JSON.stringify(bad)).toBeNull();
    }
    for (const bad of [null, "u1", [], { type: "system", userId: null, agentId: null, runId: null }, { type: "user", userId: 5, agentId: null, runId: null }, { type: "user", userId: "", agentId: null, runId: null }, { type: "agent", userId: null, agentId: "a", runId: "r", onBehalfOf: null }]) {
      expect(parseActingCaller(bad)).toBeNull();
    }
  });
});

describe("the default project check is requireDriveEntity", () => {
  it("a viewer with no linked companies passes without reading anything", async () => {
    await expect(requireDriveEntity({} as never, { companyId: CO, userId: null, agentId: null, role: null }, "project", "p-c")).resolves.toBeUndefined();
  });
});
