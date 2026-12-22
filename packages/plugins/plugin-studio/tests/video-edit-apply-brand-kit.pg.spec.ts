/** Apply brand kit through the store (PAR-10186): two scopes, idempotent save, undo, asset re-check before any probe. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginEntityRecord } from "@paperclipai/plugin-sdk";
import type { BrandKitResult } from "@partnersinbiz/pib-plugin-kit";
import { STUDIO_TOOLS } from "../src/tools.js";
import { applyOpsAction } from "../src/video-edit/actions.js";
import { applyBrandKitAction } from "../src/video-edit/apply-brand-kit.js";
import { saveVideoBrandKit } from "../src/video-edit/brand-kits.js";
import type { ProbeResult } from "../src/video-edit/probe.js";
import { createVideoEdit, getVideoEdit } from "../src/video-edit/store.js";
import { runVideoEditTool } from "../src/video-edit/tools.js";
import type { ResolvedScope } from "../src/scope.js";
import { embeddedAvailable, startPg, type Pg } from "./helpers/pg.js";

const CO = "11111111-1111-4111-8111-111111111111";
const A: ResolvedScope = { scope: { kind: "company", id: "client-a" }, client: null };
const B: ResolvedScope = { scope: { kind: "contact", id: "client-b" }, client: null };
const who = { userId: "u1" };
const crmDown = async (): Promise<BrandKitResult> => ({ status: "no_ack", requestId: "r" });

/** The host's worker-side entities (as in video-edit-brand-kits.pg.spec.ts): matched on type and external id only. */
function entities() {
  const rows: PluginEntityRecord[] = [];
  return {
    async list(q: { entityType?: string; externalId?: string }) {
      return rows.filter((r) => r.entityType === q.entityType && r.externalId === q.externalId).map((r) => structuredClone(r));
    },
    async upsert(input: Record<string, unknown>) {
      const existing = rows.find((r) => r.entityType === input.entityType && r.externalId === input.externalId);
      if (existing) return Object.assign(existing, input);
      const row = { id: `e${rows.length + 1}`, title: null, status: null, createdAt: "", updatedAt: "", ...input } as unknown as PluginEntityRecord;
      rows.push(row);
      return row;
    },
  };
}

const available = await embeddedAvailable();
let pg: Pg;
let ctx: PluginContext;
let probe: ReturnType<typeof vi.fn<(asset: { id: string }) => Promise<ProbeResult>>>;
const PROBED: ProbeResult = { durationSec: 2, width: 400, height: 200, fps: 30, videoCodec: "h264", audioCodec: null, hasVideo: true, hasAudio: false, formatName: "mp4", sizeBytes: 10 };

beforeAll(async () => {
  if (available) pg = await startPg();
}, 120_000);
afterAll(async () => {
  if (available) await pg?.stop();
});
beforeEach(async () => {
  if (!available) return;
  await pg.reset();
  probe = vi.fn(async () => PROBED);
  ctx = {
    db: pg.db,
    entities: entities(),
    events: { on: vi.fn(), emit: vi.fn() },
    state: { get: async () => null, set: async () => undefined, delete: async () => undefined },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
    projects: { get: async () => null },
  } as unknown as PluginContext;
  const ns = pg.db.namespace;
  await pg.db.execute(`INSERT INTO ${ns}.crm_companies (id, company_id, name, updated_at) VALUES ('client-a', $1, 'Acme', now())`, [CO]);
  await pg.db.execute(`INSERT INTO ${ns}.crm_contacts (id, company_id, name, updated_at) VALUES ('client-b', $1, 'Bea', now())`, [CO]);
  for (const [id, where, kind] of [["logo-a", A, "image"], ["outro-a", A, "video"], ["clip-a", A, "video"], ["logo-b", B, "image"], ["clip-b", B, "video"]] as const) {
    await pg.db.execute(`INSERT INTO ${ns}.assets (id, company_id, client_kind, client_ref, name, kind, source, current_version) VALUES ($1, $2, $3, $4, $1, $5, 'upload', 1)`, [id, CO, where.scope!.kind, where.scope!.id, kind]);
    await pg.db.execute(`INSERT INTO ${ns}.asset_versions (asset_id, version, company_id, r2_key, mime, bytes, sha256) VALUES ($1, 1, $2, $3, 'video/mp4', 10, 'x')`, [id, CO, `studio/${CO}/${id}/v1`]);
  }
  await saveVideoBrandKit(ctx, CO, A, { logo: { assetId: "logo-a" }, outro: { assetId: "outro-a" }, captionStyle: "bold", logoCorner: "bottom-left" }, who);
  await saveVideoBrandKit(ctx, CO, B, { logo: { assetId: "logo-b" } }, who);
});

const editFor = (client: string, assetId: string) =>
  createVideoEdit(ctx, CO, { title: client, client, doc: { tracks: [{ id: "v", kind: "video", clips: [{ id: "c1", assetId, version: 1, in: 0, out: 3 }] }] } }, who);
const apply = (params: Record<string, unknown>) => applyBrandKitAction(ctx, CO, params, who, { probe, brandKit: crmDown });

describe.skipIf(!available)("video-edit-apply-brand-kit", () => {
  it("two scopes: client A's kit is refused on client B's edit before anything is read, and B's edit gets only B's kit", async () => {
    const editB = await editFor("contact:client-b", "clip-b");
    await expect(apply({ editId: editB.id, baseRevision: 1, kitScope: "company:client-a" })).rejects.toMatchObject({ code: "wrong_client" });
    await expect(apply({ editId: editB.id, baseRevision: 1, kitScope: "own" })).rejects.toMatchObject({ code: "wrong_client" });
    expect(probe).not.toHaveBeenCalled();
    expect((await getVideoEdit(ctx, CO, editB.id)).revision).toBe(1);

    const applied = await apply({ editId: editB.id, baseRevision: 1 });
    expect(applied).toMatchObject({ revision: 2, brandKit: { kitScope: "contact:client-b", applied: ["logo"] } });
    const saved = await getVideoEdit(ctx, CO, editB.id);
    expect(saved.doc.tracks.at(-1)!.clips[0]).toMatchObject({ id: "brand-logo", assetId: "logo-b" });
    expect(JSON.stringify(saved.doc)).not.toMatch(/logo-a|outro-a/);
    expect(probe.mock.calls.map(([a]) => a.id)).toEqual(["logo-b"]);
  });

  it("applies A's kit to A's edit once: again changes nothing, and undo through apply-ops puts the edit back", async () => {
    const editA = await editFor("company:client-a", "clip-a");
    const first = await apply({ editId: editA.id, baseRevision: 1 });
    expect(first).toMatchObject({ revision: 2, brandKit: { applied: ["logo", "outro", "captions"], skipped: ["intro", "text", "look"] } });
    const again = await apply({ editId: editA.id, baseRevision: 2 });
    expect(again).toMatchObject({ revision: 2, ops: [], undo: [] });
    expect((await getVideoEdit(ctx, CO, editA.id)).revision).toBe(2);
    await applyOpsAction(ctx, CO, { editId: editA.id, baseRevision: 2, ops: first.undo }, who);
    expect((await getVideoEdit(ctx, CO, editA.id)).doc).toEqual(editA.doc);
  });

  it("re-checks each kit asset before probing it: one moved to another client is refused", async () => {
    const editA = await editFor("company:client-a", "clip-a");
    await pg.db.execute(`UPDATE ${pg.db.namespace}.assets SET client_kind = 'contact', client_ref = 'client-b' WHERE id = 'logo-a'`);
    await expect(apply({ editId: editA.id, baseRevision: 1 })).rejects.toMatchObject({ code: "wrong_client" });
    expect(probe).not.toHaveBeenCalled();
  });

  it("refuses a part the kit lacks, a stale revision, and leaves out parts set to false; dryRun saves nothing", async () => {
    const editA = await editFor("company:client-a", "clip-a");
    await expect(apply({ editId: editA.id, baseRevision: 1, intro: true })).rejects.toMatchObject({ code: "brand_kit_incomplete" });
    await expect(apply({ editId: editA.id, baseRevision: 2 })).rejects.toMatchObject({ code: "edit_conflict" });
    const dry = await apply({ editId: editA.id, baseRevision: 1, logo: false, outro: false, dryRun: true });
    expect(dry).toMatchObject({ revision: 1, ops: [], brandKit: { applied: ["captions"] } }); // no caption clip: nothing to change
    expect((await getVideoEdit(ctx, CO, editA.id)).revision).toBe(1);
  });

  it("the tool applies the edit's own kit", async () => {
    const editA = await editFor("company:client-a", "clip-a");
    const out = await runVideoEditTool(ctx, "video-edit-apply-brand-kit", { editId: editA.id, baseRevision: 1, outro: false }, { companyId: CO, agentId: "agent-1" }, { projectId: null }, { probe, brandKit: crmDown });
    expect(out).toMatchObject({ revision: 2, brandKit: { kitScope: "company:client-a", applied: ["logo", "captions"] } });
    const tool = STUDIO_TOOLS.find((t) => t.name === "video-edit-apply-brand-kit")!;
    const s = tool.parametersSchema as { additionalProperties: boolean; required: string[]; properties: Record<string, unknown> };
    expect(s.additionalProperties).toBe(false);
    expect(s.required).toEqual(["editId", "baseRevision"]);
    expect(Object.keys(s.properties).sort()).toEqual(["baseRevision", "captions", "dryRun", "editId", "intro", "kitScope", "logo", "look", "outro", "text"]);
  });
});
