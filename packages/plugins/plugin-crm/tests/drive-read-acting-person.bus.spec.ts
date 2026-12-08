/**
 * PAR-8114: the Drive list and read routes (From Drive, PAR-8107) over the host's REAL plugin event bus
 * (server/src/services/plugin-event-bus.ts), with Studio's kit `driveList` / `driveRead` and the CRM both subscribed.
 * Project and folder lookups are stubbed (they need Postgres and Google); the event names, producer allowlist,
 * company and client scoping run for real.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const tools = vi.hoisted(() => ({
  // company-a owns client co-a (folder fA) and co-b (folder fB); company-b owns nothing.
  resolveProducerSaveProject: vi.fn(async (_ctx: unknown, companyId: string, client: { clientRef?: string }) => {
    if (companyId === "company-a" && client.clientRef === "co-a") return "pA";
    if (companyId === "company-a" && client.clientRef === "co-b") return "pB";
    return null;
  }),
  driveFolderEnsure: vi.fn(async (_ctx: unknown, _viewer: unknown, input: { entity_id: string }) => {
    const id = input.entity_id === "pA" ? "A" : "B";
    return { status: "exists", folder_id: `root${id}`, path: `Clients/${id}`, tree: [{ path: `Clients/${id}/Assets/02 Assets`, folderId: `f${id}` }] };
  }),
  createBrokerForCompany: vi.fn(async () => null),
  requireDriveEntity: vi.fn(),
}));
vi.mock("../src/drive/tools.js", () => tools);

import { runAsGuardedAction } from "@partnersinbiz/pib-plugin-kit/access-testing";
import type { AccessCaller } from "@partnersinbiz/pib-plugin-kit";
import { driveList, driveRead, driveThumbs } from "@partnersinbiz/pib-plugin-kit";
import { clearAssetFolderCache, registerDriveReadRoutes } from "../src/drive/read.js";

interface ScopedBus {
  subscribe(pattern: string, fn: (event: any) => Promise<void> | void): void;
  emit(name: string, companyId: string, payload: unknown): Promise<{ errors: unknown[] }>;
}
interface HostBus {
  forPlugin(pluginId: string): ScopedBus;
}

const BUS_MODULE = new URL("../../../../server/src/services/plugin-event-bus.ts", import.meta.url).href;
async function hostBus(): Promise<HostBus> {
  const mod = (await import(/* @vite-ignore */ BUS_MODULE)) as { createPluginEventBus: () => HostBus };
  return mod.createPluginEventBus();
}

function pluginCtx(bus: HostBus, pluginId: string) {
  const scoped = bus.forPlugin(pluginId);
  return {
    events: {
      on: (name: string, ...rest: unknown[]) => {
        scoped.subscribe(name, rest[rest.length - 1] as (event: any) => Promise<void>);
        return () => undefined;
      },
      emit: async (name: string, companyId: string, payload: unknown) => {
        await scoped.emit(name, companyId, payload);
      },
    },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  } as any;
}

const FILE_A = "fileAAAAAAAAAAAA";
const FILE_B = "fileBBBBBBBBBBBB";
const R = "user-r";
const files: Record<string, { id: string; name: string; mimeType: string; size: number; parents: string[] }> = {
  [FILE_A]: { id: FILE_A, name: "a.png", mimeType: "image/png", size: 3, parents: ["fA"] },
  [FILE_B]: { id: FILE_B, name: "b.png", mimeType: "image/png", size: 3, parents: ["fB"] },
};
const rsRun = { type: "agent" as const, agentId: "agent-1", runId: "run-1", onBehalfOfUserId: R, onBehalfOfRestricted: true };

/** R is limited to client co-a (project pA); the owner has scope all. */
async function setup() {
  const bus = await hostBus();
  const b = {
    listFiles: vi.fn(async (id: string) => Object.values(files).filter((f) => f.parents.includes(id))),
    fileMeta: vi.fn(async (id: string) => files[id] ?? null),
    downloadFile: vi.fn(async () => new Uint8Array([1, 2, 3])),
    thumbnail: vi.fn(async () => ({ status: "ok" as const, mimeType: "image/jpeg", bytes: new Uint8Array([7]) })),
  };
  const decide = vi.fn(async (_co: string, caller: AccessCaller) => {
    const person = caller.onBehalfOf?.userId ?? caller.userId;
    return { check: { mode: "enforce" as const, caller, decision: person === R ? { allowed: true as const, scope: "linked" as const, companyIds: ["co-a"] } : { allowed: true as const, scope: "all" as const } } };
  });
  const requireProject = vi.fn(async (_c: unknown, viewer: { linkedCompanyIds?: readonly string[] | null }, projectId: string) => {
    if (viewer.linkedCompanyIds && projectId !== "pA") throw new Error("not visible");
  });
  registerDriveReadRoutes(pluginCtx(bus, "partnersinbiz.crm"), vi.fn(async () => b as any), undefined, undefined, { decide, requireProject });
  return { b, decide, requireProject, studio: pluginCtx(bus, "partnersinbiz.studio") };
}
const own = { kind: "company", ref: "co-a" };
const other = { kind: "company", ref: "co-b" };
const t = { companyId: "company-a", timeoutMs: 2_000 };

describe("producer Drive read routes check the acting person (PAR-16363)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearAssetFolderCache();
  });

  it("R reads, lists and previews his own client's folder", async () => {
    const { studio, decide } = await setup();
    expect(await runAsGuardedAction("company-a", rsRun, () => driveList(studio, { ...t, client: own }))).toMatchObject({ status: "listed", files: [{ id: FILE_A }] });
    expect(await runAsGuardedAction("company-a", rsRun, () => driveRead(studio, { ...t, client: own, fileId: FILE_A }))).toMatchObject({ status: "read" });
    expect(await runAsGuardedAction("company-a", rsRun, () => driveThumbs(studio, { ...t, client: own, fileIds: [FILE_A] }))).toMatchObject({ status: "thumbs" });
    expect(decide).toHaveBeenCalledWith("company-a", { type: "agent", userId: null, agentId: "agent-1", runId: "run-1", onBehalfOf: { userId: R, restricted: true, kind: "person", origin: null, people: [R] } });
  });

  it("R is refused on another client's folder: no_project, nothing listed or read", async () => {
    const { studio, b } = await setup();
    const r = (fn: () => Promise<unknown>) => runAsGuardedAction("company-a", rsRun, fn);
    expect(await r(() => driveList(studio, { ...t, client: other }))).toMatchObject({ status: "failed", reason: "no_project" });
    expect(await r(() => driveRead(studio, { ...t, client: other, fileId: FILE_B }))).toMatchObject({ status: "failed", reason: "no_project" });
    expect(await r(() => driveThumbs(studio, { ...t, client: other, fileIds: [FILE_B] }))).toMatchObject({ status: "failed", reason: "no_project" });
    expect(b.listFiles).not.toHaveBeenCalled();
    expect(b.downloadFile).not.toHaveBeenCalled();
    expect(b.thumbnail).not.toHaveBeenCalled();
  });

  it("the owner reads another client's folder; a job (no guarded call) is unchanged", async () => {
    const { studio, decide } = await setup();
    expect(await runAsGuardedAction("company-a", { type: "user", userId: "owner-1" }, () => driveRead(studio, { ...t, client: other, fileId: FILE_B }))).toMatchObject({ status: "read" });
    decide.mockClear();
    expect(await driveRead(studio, { ...t, client: other, fileId: FILE_B })).toMatchObject({ status: "read" });
    expect(decide).not.toHaveBeenCalled();
  });
});
