/**
 * PAR-16004 (G12) through the CRM worker's own `setup`: the save route the worker registers decides the save's acting
 * person with the CRM guard as a `tool:drive_file_save` call. The other specs pass `decide` to `registerDriveSaveRoute`
 * themselves, so only this one fails when the worker's wiring (or its key) is wrong. Also the default project check
 * (`requireDriveEntity`) over the CRM's `client_projects` rows for a `linked` viewer.
 */
import { afterEach, describe, expect, it } from "vitest";
import { accessCompanyScope, accessGrantScope, actingCallerNow, DRIVE_EVENTS, DRIVE_READ_EVENTS, guardProbes } from "@partnersinbiz/pib-plugin-kit";
import { runAsGuardedAction, runFor } from "@partnersinbiz/pib-plugin-kit/access-testing";
import { requireDriveEntity } from "../src/drive/tools.js";
import { boot, CO, company, seed } from "./helpers/crm.js";
import type { Route, Store } from "./helpers/fake-db.js";

const OWNER = "user-owner";
const JAN = "user-jan";
const at = "2026-11-01T00:00:00Z";
const member = (userId: string, role: string) => ({
  id: `m-${userId}`, companyId: CO, principalType: "user" as const, principalId: userId, status: "active" as const, membershipRole: role, grants: [], createdAt: at, updatedAt: at,
});
/** `managedAccountIds` (the CRM's own-companies resolver) on the fake store. */
const MANAGED: Route = [/manager_user_ids @> jsonb_build_array/, (p, s) =>
  (s.companies ?? []).filter((row) => row.company_id === p[0] && (row.owner_user_id === p[1] || ((row.manager_user_ids as string[] | undefined) ?? []).includes(String(p[1])))).map((row) => ({ id: row.id }))];

const link = (projectId: string, clientRef: string) => ({ id: `cp-${projectId}`, company_id: CO, project_id: projectId, client_kind: "company", client_ref: clientRef, kind: null, created_at: at });

/** Acme is Jan's (p-acme); Globex is not (p-globex); Initech is the owner's own record (p-initech). p-own is our own-work project: no client link. */
function store(): Store {
  const base = seed();
  return {
    ...base,
    companies: [company("acme", "Acme Plumbing", { owner_user_id: JAN }), company("globex", "Globex"), company("initech", "Initech", { owner_user_id: OWNER })],
    client_projects: [link("p-acme", "acme"), link("p-globex", "globex"), link("p-initech", "initech")],
  };
}

async function world(mode: "off" | "enforce") {
  const booted = await boot({ store: store(), routes: [MANAGED], config: { timezone: "Africa/Johannesburg", drive: { ownProjectId: "p-own" } } });
  const { harness } = booted;
  harness.seed({ accessMembers: [member(OWNER, "owner"), member(JAN, "member")] as never });
  await harness.ctx.state.set(accessCompanyScope(CO), { mode, rev: 1, userIds: [], receivedAt: new Date().toISOString() });
  await harness.ctx.state.set(accessGrantScope(CO, JAN), { preset: "clientManager" });
  let n = 0;
  /** A producer's save, as the host delivers Billing's `drive.save-requested`; returns the CRM's reply. */
  const save = async (target: Record<string, unknown>, actingCaller?: Record<string, unknown>) => {
    const requestId = `req-${++n}`;
    await harness.emit("plugin.partnersinbiz.billing.drive.save-requested", {
      requestId, kind: "client", name: "2026-12-01 Invoice INV-1 v01.pdf", mimeType: "application/pdf", contentBase64: "JVBERg==", subfolder: "03 Deliverables",
      ...target, ...(actingCaller ? { actingCaller } : {}),
    }, { companyId: CO });
    const reply = booted.emit.mock.calls.find((call) => (call[2] as { requestId?: string })?.requestId === requestId);
    expect(reply, `no reply to ${requestId}`).toBeDefined();
    return { name: reply![0] as string, ...(reply![2] as { reason?: string }) };
  };
  return { ...booted, save };
}

const forCompany = (ref: string) => ({ clientKind: "company", clientRef: ref });
const jansRun = { type: "agent", userId: null, agentId: "agent-1", runId: "run-1", onBehalfOf: { userId: JAN, restricted: false } };
/** Past the access check and the project: the save reached the Drive step (no Drive is bound in tests). */
const pastAccess = (r: { name: string; reason?: string }) => r.reason === "drive_not_bound";

afterEach(() => void guardProbes().delete("partnersinbiz.crm"));

describe("the worker's save route decides the acting person (PAR-16004, G12)", () => {
  it("enforce: Jan's run for Globex is refused as an unknown project; his own company goes on to the Drive", async () => {
    const { save } = await world("enforce");
    expect(await save(forCompany("globex"), jansRun)).toMatchObject({ name: DRIVE_EVENTS.failed, reason: "no_project" });
    expect(await save({ ownWork: true }, jansRun)).toMatchObject({ name: DRIVE_EVENTS.failed, reason: "no_project" });
    expect(await save({ projectId: "p-globex" }, jansRun)).toMatchObject({ name: DRIVE_EVENTS.failed, reason: "no_project" });
    const own = await save(forCompany("acme"), jansRun);
    expect(pastAccess(own), JSON.stringify(own)).toBe(true);
  });

  it("enforce: the same refusal as a client with no project; the owner and a job keep today's answer", async () => {
    const { save } = await world("enforce");
    const { reason, hint } = (await save(forCompany("globex"), jansRun)) as { reason?: string; hint?: string };
    expect(await save(forCompany("nobody"), jansRun)).toMatchObject({ reason, hint });
    const owner = await save(forCompany("globex"), { type: "user", userId: OWNER, agentId: null, runId: null });
    expect(pastAccess(owner), JSON.stringify(owner)).toBe(true);
    const job = await save(forCompany("globex"));
    expect(pastAccess(job), JSON.stringify(job)).toBe(true);
  });

  it("the person is decided on tool:drive_file_save: with that row hidden, his own company's save is refused", async () => {
    const { save } = await world("enforce");
    guardProbes().set("partnersinbiz.crm", { reached: () => ({}), hidden: new Set(["tool:drive_file_save"]) });
    expect(await save(forCompany("acme"), jansRun)).toMatchObject({ name: DRIVE_EVENTS.failed, reason: "access_refused" });
    guardProbes().set("partnersinbiz.crm", { reached: () => ({}), hidden: new Set(["tool:drive_folder_ensure"]) });
    expect(pastAccess(await save(forCompany("acme"), jansRun))).toBe(true);
  });

  it("off: Jan's run for Globex keeps today's answer", async () => {
    const { save } = await world("off");
    const r = await save(forCompany("globex"), jansRun);
    expect(pastAccess(r), JSON.stringify(r)).toBe(true);
  });
});

/**
 * PAR-16697 stage 3c: the relay carries the run's kind and people, so the CRM judges a producer's save or read the way
 * it judges the same agent calling `drive_file_save` itself. The relay form is the real sender's (`actingCallerNow`
 * inside a real kit guarded call, with the fields core sends for the run), delivered as Social's event to the CRM
 * worker's own route and guard under `enforce`.
 */
describe("the relay carries the run's kind and people (PAR-16697 3c)", () => {
  const KIM = "user-kim";
  /** Kim is an active member with no CRM grant: a call made for him is refused. */
  async function relayWorld() {
    const w = await world("enforce");
    w.harness.seed({ accessMembers: [member(OWNER, "owner"), member(JAN, "member"), member(KIM, "member")] as never });
    return w;
  }
  /** The relay form the kit sends from inside a guarded call of a run core classed with `fields`. */
  const relayOf = (fields: Record<string, unknown>) =>
    runAsGuardedAction(CO, { type: "agent", agentId: "agent-1", runId: "run-1", ...fields }, () => actingCallerNow() as unknown as Record<string, unknown>);
  const fromSocial = async (w: Awaited<ReturnType<typeof world>>, event: string, payload: Record<string, unknown>) => {
    const requestId = `rel${Math.random().toString(36).slice(2)}`;
    await w.harness.emit(`plugin.partnersinbiz.social.${event}`, { requestId, ...payload }, { companyId: CO });
    const reply = w.emit.mock.calls.find((call) => (call[2] as { requestId?: string })?.requestId === requestId);
    expect(reply, `no reply to ${requestId}`).toBeDefined();
    return { name: reply![0] as string, ...(reply![2] as { reason?: string }) };
  };
  const saveFromSocial = (w: Awaited<ReturnType<typeof world>>, actingCaller: Record<string, unknown>, client = "globex") =>
    fromSocial(w, DRIVE_EVENTS.saveRequested, { kind: "client", name: "2026-12-01 Post v01.png", mimeType: "image/png", contentBase64: "iVBORw==", subfolder: "02 Assets", ...forCompany(client), actingCaller });

  it("a Drive save from Social for a system run passes", async () => {
    const w = await relayWorld();
    const r = await saveFromSocial(w, await relayOf(runFor(null)));
    expect(pastAccess(r), JSON.stringify(r)).toBe(true);
  });

  it("a member's run without the CRM key is refused, also when core's one person is the owner", async () => {
    const w = await relayWorld();
    expect(await saveFromSocial(w, await relayOf(runFor(KIM, { restricted: true })))).toMatchObject({ name: DRIVE_EVENTS.failed, reason: "access_refused" });
    // The owner made the task and Kim commented on it: both are on the list, so the save is judged for Kim too.
    expect(await saveFromSocial(w, await relayOf(runFor(OWNER, { people: [OWNER, KIM] })))).toMatchObject({ name: DRIVE_EVENTS.failed, reason: "access_refused" });
    // Positive control: the owner alone passes.
    expect(pastAccess(await saveFromSocial(w, await relayOf(runFor(OWNER))))).toBe(true);
  });

  it("a member with the key is limited to his companies, as for his own call", async () => {
    const w = await relayWorld();
    expect(await saveFromSocial(w, await relayOf(runFor(OWNER, { people: [OWNER, JAN] })))).toMatchObject({ name: DRIVE_EVENTS.failed, reason: "no_project" });
  });

  it("stage 5: a run with the owner and Jan is held to Jan's companies, not widened by the owner's own records", async () => {
    const w = await relayWorld();
    // Core still sends the owner as the run's one person (`onBehalfOf.userId`); the limit is Jan's.
    const both = await relayOf(runFor(OWNER, { people: [OWNER, JAN] }));
    expect(await saveFromSocial(w, both, "initech")).toMatchObject({ name: DRIVE_EVENTS.failed, reason: "no_project" });
    expect(pastAccess(await saveFromSocial(w, both, "acme"))).toBe(true);
    // Positive control: the owner alone has scope all.
    expect(pastAccess(await saveFromSocial(w, await relayOf(runFor(OWNER)), "initech"))).toBe(true);
  });

  it("stage 5: a run core classed none or agent_service is judged by its class, whoever core still sends as its person", async () => {
    const w = await relayWorld();
    const sentForOwner = (kind: "none" | "agent_service", people: string[]) =>
      relayOf({ onBehalfOfUserId: OWNER, onBehalfOfRestricted: false, onBehalfOfKind: kind, onBehalfOfOrigin: kind === "none" ? null : "routine_schedule", onBehalfOfPeople: people });
    expect(await saveFromSocial(w, await sentForOwner("none", [OWNER]), "initech")).toMatchObject({ name: DRIVE_EVENTS.failed, reason: "access_refused" });
    expect(pastAccess(await saveFromSocial(w, await sentForOwner("agent_service", []), "initech"))).toBe(true);
  });

  it("the old form (no kind): today's verdict; with no person it is refused, never system work", async () => {
    const w = await relayWorld();
    const old = (userId: string | null) => ({ type: "agent", userId: null, agentId: "agent-1", runId: "run-1", onBehalfOf: { userId, restricted: false } });
    expect(await saveFromSocial(w, old(null))).toMatchObject({ name: DRIVE_EVENTS.failed, reason: "access_refused" });
    expect(await saveFromSocial(w, old(KIM))).toMatchObject({ name: DRIVE_EVENTS.failed, reason: "access_refused" });
    expect(await saveFromSocial(w, old(JAN))).toMatchObject({ name: DRIVE_EVENTS.failed, reason: "no_project" });
    expect(pastAccess(await saveFromSocial(w, old(OWNER)))).toBe(true);
  });

  it("a malformed kind or list is refused", async () => {
    const w = await relayWorld();
    const system = await relayOf(runFor(null));
    const bent = (onBehalfOf: Record<string, unknown>) => ({ ...system, onBehalfOf: { ...(system.onBehalfOf as object), ...onBehalfOf } });
    for (const bad of [{ kind: "boss" }, { people: "user-kim" }, { people: [KIM, 5] }, { people: [""] }, { origin: 5 }]) {
      expect(await saveFromSocial(w, bent(bad)), JSON.stringify(bad)).toMatchObject({ name: DRIVE_EVENTS.failed, reason: "access_refused" });
    }
  });

  it("a Drive read is judged the same way: a system run passes, a member's run without the key is refused", async () => {
    const w = await relayWorld();
    const list = async (actingCaller: Record<string, unknown>) => fromSocial(w, DRIVE_READ_EVENTS.listRequested, { ...forCompany("globex"), actingCaller });
    const system = await list(await relayOf(runFor(null)));
    expect(system.reason, JSON.stringify(system)).not.toBe("access_refused");
    expect(await list(await relayOf(runFor(KIM, { restricted: true })))).toMatchObject({ name: DRIVE_READ_EVENTS.listFailed, reason: "access_refused" });
    expect(await list({ type: "agent", userId: null, agentId: "agent-1", runId: "run-1", onBehalfOf: { userId: null, restricted: false } })).toMatchObject({ name: DRIVE_READ_EVENTS.listFailed, reason: "access_refused" });
  });
});

describe("the default project check (requireDriveEntity) for a linked viewer", () => {
  it("his company's project passes; another company's, our own-work and an unknown project are refused", async () => {
    const { harness } = await world("enforce");
    const jan = { companyId: CO, userId: JAN, agentId: null, role: null, linkedCompanyIds: ["acme"] };
    await expect(requireDriveEntity(harness.ctx, jan, "project", "p-acme")).resolves.toBeUndefined();
    for (const id of ["p-globex", "p-own", "p-unknown"]) {
      await expect(requireDriveEntity(harness.ctx, jan, "project", id)).rejects.toThrow(/not found or is not visible/);
    }
  });
});
