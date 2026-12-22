/** Template list and new edit from a template (PAR-10188): two scopes, slot checks, a real render, unreadable versions. */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginEntityRecord } from "@paperclipai/plugin-sdk";
import { STUDIO_TOOLS } from "../src/tools.js";
import { compileVideo, inputKey, type CompileInputs } from "../src/video-edit/compile-video.js";
import { EDIT_TEMPLATE_ENTITY, saveEditTemplateAction } from "../src/video-edit/edit-templates.js";
import { createFromTemplateAction, listEditTemplatesAction } from "../src/video-edit/from-template.js";
import { createVideoEdit } from "../src/video-edit/store.js";
import { normalizeEdit, type EditDoc } from "../src/video-edit/timeline.js";
import { runVideoEditTool } from "../src/video-edit/tools.js";
import { embeddedAvailable, startPg, type Pg } from "./helpers/pg.js";

const CO = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const A = { kind: "company", id: "client-a" } as const;
const B = { kind: "contact", id: "client-b" } as const;
const who = { userId: "u1" };

/** Like the host (server plugin-registry.ts): list matches entity type and external id only (never company). */
function hostLikeEntities() {
  const rows: PluginEntityRecord[] = [];
  return {
    rows,
    async list(q: { entityType?: string; externalId?: string; limit?: number; offset?: number }) {
      const hit = rows.filter((r) => (!q.entityType || r.entityType === q.entityType) && (!q.externalId || r.externalId === q.externalId));
      return hit.slice(q.offset ?? 0, (q.offset ?? 0) + (q.limit ?? 100)).map((r) => structuredClone(r));
    },
    async upsert(input: Record<string, unknown>) {
      const row = { id: `e${rows.length + 1}`, title: null, status: null, createdAt: "", updatedAt: "", ...input } as unknown as PluginEntityRecord;
      rows.push(row);
      return row;
    },
  };
}

const available = await embeddedAvailable();
let pg: Pg;
let ctx: PluginContext;
let entities: ReturnType<typeof hostLikeEntities>;

beforeAll(async () => {
  if (available) pg = await startPg();
}, 120_000);
afterAll(async () => {
  if (available) await pg?.stop();
});
beforeEach(async () => {
  if (!available) return;
  await pg.reset();
  entities = hostLikeEntities();
  ctx = {
    db: pg.db,
    entities,
    events: { on: vi.fn(), emit: vi.fn() },
    state: { get: async () => null, set: async () => undefined, delete: async () => undefined },
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
    projects: { get: async () => null },
  } as unknown as PluginContext;
  const ns = pg.db.namespace;
  await pg.db.execute(`INSERT INTO ${ns}.crm_companies (id, company_id, name, updated_at) VALUES ('client-a', $1, 'Acme', now())`, [CO]);
  await pg.db.execute(`INSERT INTO ${ns}.crm_contacts (id, company_id, name, updated_at) VALUES ('client-b', $1, 'Bea', now())`, [CO]);
  const assets: Array<[string, typeof A | typeof B | null, string, number]> = [
    ["clip-a", A, "video", 1], ["clip-b", B, "video", 2], ["clip-own", null, "video", 1], ["song-b", B, "audio", 1], ["pic-b", B, "image", 1],
    ["song-a", A, "audio", 1], ["song-own", null, "audio", 1],
  ];
  for (const [id, scope, kind, version] of assets) {
    await pg.db.execute(`INSERT INTO ${ns}.assets (id, company_id, client_kind, client_ref, name, kind, source, current_version) VALUES ($1, $2, $3, $4, $1, $5, 'upload', $6)`, [id, CO, scope?.kind ?? null, scope?.id ?? null, kind, version]);
    for (let v = 1; v <= version; v++) await pg.db.execute(`INSERT INTO ${ns}.asset_versions (asset_id, version, company_id, r2_key, mime, bytes, sha256) VALUES ($1, $2, $3, $4, 'video/mp4', 10, 'x')`, [id, v, CO, `studio/${CO}/${id}/v${v}`]);
  }
});

/** A client's edit with a clip, a text, a caption and music, saved as a template under `scope` ("own" or the edit's). */
async function templateOf(client: string | undefined, assetId: string, songId: string, scope?: string) {
  const edit = await createVideoEdit(ctx, CO, { title: "Acme spring sale", ...(client ? { client } : {}), doc: { project: { size: "9:16", fps: 30 }, tracks: [
    { id: "v", kind: "video", clips: [{ id: "c1", assetId, version: 1, in: 0, out: 2, keyframes: { scale: [{ t: 0, value: 1, ease: "linear" }, { t: 2, value: 1.2, ease: "easeOut" }] } }] },
    { id: "x", kind: "text", clips: [{ id: "t1", start: 0, text: "Acme 50% off", duration: 1.5, color: "#FFFFFF" }] },
    { id: "cap", kind: "caption", clips: [{ id: "k1", start: 0, style: "bold", words: [{ text: "Acme", start: 0, end: 0.5 }] }] },
    { id: "a", kind: "audio", clips: [{ id: "m1", assetId: songId, version: 1, in: 0, out: 2 }] },
  ] } }, who);
  return (await saveEditTemplateAction(ctx, CO, { editId: edit.id, name: `${client ?? "own"} promo`, ...(scope ? { scope } : {}) }, who)).template;
}
const listFor = async (scope: typeof A | typeof B | null) => (await listEditTemplatesAction(ctx, CO, scope)).templates.map((t) => t.name).sort();
const fromTemplate = (params: Record<string, unknown>) => createFromTemplateAction(ctx, CO, params, who);
const editCount = async () => Number(((await pg.db.query(`SELECT count(*) AS n FROM ${pg.db.namespace}.video_edits`)) as Array<{ n: string }>)[0]!.n);

describe.skipIf(!available)("video-edit-template-list and video-edit-from-template", () => {
  it("two scopes: A's template is neither listed nor usable for B; an own template is usable for both", async () => {
    const forA = await templateOf("company:client-a", "clip-a", "song-a");
    const own = await templateOf("company:client-a", "clip-a", "song-a", "own");
    // Another company's own-work row (the host lists it too) is never offered.
    entities.rows.push({ ...structuredClone(entities.rows[1]!), id: "x", externalId: `${OTHER}/${own.id}`, scopeId: OTHER, data: { ...entities.rows[1]!.data, companyId: OTHER, name: "Other co" } } as PluginEntityRecord);
    expect(await listFor(A)).toEqual(["company:client-a promo", "company:client-a promo"].sort());
    expect(await listFor(B)).toEqual(["company:client-a promo"]);
    expect((await listEditTemplatesAction(ctx, CO, B)).templates.map((t) => t.id)).toEqual([own.id]);
    expect((await listEditTemplatesAction(ctx, CO, null)).templates.map((t) => t.id)).toEqual([own.id]);

    const before = await editCount();
    await expect(fromTemplate({ templateId: forA.id, client: "contact:client-b", slots: { 1: "clip-b", 2: "song-b" } })).rejects.toMatchObject({ code: "wrong_client" });
    await expect(fromTemplate({ templateId: forA.id, slots: { 1: "clip-own", 2: "song-own" } })).rejects.toMatchObject({ code: "wrong_client" });
    // Another company can't open this company's template.
    await expect(createFromTemplateAction(ctx, OTHER, { templateId: forA.id, slots: {} }, who)).rejects.toMatchObject({ code: "unknown_template" });
    expect(await editCount()).toBe(before);

    const forB = await fromTemplate({ templateId: own.id, client: "contact:client-b", slots: { 1: "clip-b", 2: "song-b" } });
    expect(forB.edit.client).toMatchObject({ kind: "contact", id: "client-b" });
    const forOwnA = await fromTemplate({ templateId: forA.id, client: "company:client-a", slots: { 1: "clip-a", 2: "song-a" } });
    expect(forOwnA.edit.client).toMatchObject({ kind: "company", id: "client-a" });
    const ownWork = await fromTemplate({ templateId: own.id, slots: { 1: "clip-own", 2: "song-own" } });
    expect(ownWork.edit.client).toBeNull();
  });

  it("slot fill refuses another client's, unknown, wrong-kind and missing assets, before any edit is written", async () => {
    const own = await templateOf(undefined, "clip-own", "song-own");
    expect(own.slots.map((s) => s.accepts)).toEqual(["visual", "audio"]);
    const before = await editCount();
    const forB = (slots: Record<string, unknown>) => fromTemplate({ templateId: own.id, client: "contact:client-b", slots });
    await expect(forB({ 1: "clip-a", 2: "song-b" })).rejects.toMatchObject({ code: "wrong_client" });
    await expect(forB({ 1: "clip-own", 2: "song-b" })).rejects.toMatchObject({ code: "wrong_client" });
    await expect(forB({ 1: "nope", 2: "song-b" })).rejects.toMatchObject({ code: "unknown_asset" });
    await expect(forB({ 1: "song-b", 2: "song-b" })).rejects.toMatchObject({ code: "wrong_kind" });
    await expect(forB({ 1: "clip-b", 2: "pic-b" })).rejects.toMatchObject({ code: "wrong_kind" });
    await expect(forB({ 1: "clip-b" })).rejects.toMatchObject({ code: "slot_unfilled" });
    await expect(forB({ 1: "clip-b", 2: "song-b", 3: "clip-b" })).rejects.toMatchObject({ code: "bad_template" });
    await expect(forB({ 1: "clip-b", 2: "x'; --" })).rejects.toMatchObject({ code: "bad_template" });
    expect(await editCount()).toBe(before);
    // A picture fills a visual slot and a video's sound an audio slot; the asset's current version is used.
    const ok = await forB({ 1: "pic-b", 2: "clip-b" });
    expect(ok.edit.doc.tracks.find((t) => t.kind === "audio")!.clips[0]).toMatchObject({ assetId: "clip-b", version: 2 });
  });

  it("the created edit passes normalizeEdit, keeps the shape, holds the new texts and renders", async () => {
    const own = await templateOf(undefined, "clip-own", "song-own");
    const out = await fromTemplate({ templateId: own.id, client: "contact:client-b", title: "Bea promo", slots: { 1: "clip-b", 2: "song-b" }, texts: ["Bea's sale"] });
    const doc = out.edit.doc as EditDoc;
    expect(normalizeEdit(doc)).toEqual(doc);
    expect(out.captionsDropped).toBe(1);
    expect(doc.tracks.map((t) => t.kind)).toEqual(["video", "text", "audio"]);
    expect(doc.tracks[0]!.clips[0]).toMatchObject({ assetId: "clip-b", version: 2, out: 2, keyframes: { scale: [{ t: 0, value: 1 }, { t: 2, value: 1.2, ease: "easeOut" }] } });
    expect(doc.tracks[1]!.clips[0]).toMatchObject({ text: "Bea's sale", duration: 1.5 });
    expect(JSON.stringify(doc)).not.toContain("Acme");
    // A placeholder left out reads "Text n", never the saved edit's text.
    const blank = await fromTemplate({ templateId: own.id, slots: { 1: "clip-own", 2: "song-own" } });
    expect(blank.edit.doc.tracks[1]!.clips[0]).toMatchObject({ text: "Text 1" });
    expect(blank.edit.title).toBe("own promo");

    if (spawnSync("ffmpeg", ["-version"]).status !== 0) return; // real ffmpeg runs on pib-vps
    const dir = mkdtempSync(join(tmpdir(), "studio-from-template-"));
    try {
      const run = (args: string[]) => expect(spawnSync("ffmpeg", ["-v", "error", "-y", ...args], { cwd: dir }).status).toBe(0);
      run(["-f", "lavfi", "-i", "color=c=blue:s=108x192:r=30:d=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "clip.mp4"]);
      run(["-f", "lavfi", "-i", "sine=frequency=440:duration=3", "song.m4a"]);
      const inputs: CompileInputs = { [inputKey("clip-b", 2)]: { path: "clip.mp4", kind: "video" }, [inputKey("song-b", 1)]: { path: "song.m4a", kind: "audio", hasAudio: true } };
      const compiled = compileVideo(doc, inputs, "out.mp4");
      for (const f of compiled.files) writeFileSync(join(dir, f.name), f.content);
      run(compiled.args.filter((a) => a !== "-hide_banner" && a !== "-nostdin" && a !== "-y"));
      const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type", "-of", "json", "out.mp4"], { cwd: dir, encoding: "utf8" });
      const info = JSON.parse(probe.stdout) as { format: { duration: string }; streams: Array<{ codec_type: string }> };
      expect(Number(info.format.duration)).toBeCloseTo(2, 0);
      expect(info.streams.map((s) => s.codec_type).sort()).toEqual(["audio", "video"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("refuses a template whose doc version or stored shape this build does not read, with unsupported_version", async () => {
    const own = await templateOf(undefined, "clip-own", "song-own");
    const row = entities.rows[0]!;
    const before = await editCount();
    const spy = vi.spyOn(pg.db, "query");
    row.data = { ...row.data, doc: { ...(row.data.doc as object), schemaVersion: 99 } };
    await expect(fromTemplate({ templateId: own.id, slots: { 1: "clip-own", 2: "song-own" } })).rejects.toMatchObject({ code: "unsupported_version" });
    row.data = { ...row.data, v: 2, doc: { ...(row.data.doc as object), schemaVersion: 1 } };
    await expect(fromTemplate({ templateId: own.id, slots: { 1: "clip-own", 2: "song-own" } })).rejects.toMatchObject({ code: "unsupported_version" });
    // Refused before any asset is read.
    expect(spy.mock.calls.some(([sql]) => String(sql).includes(".assets"))).toBe(false);
    spy.mockRestore();
    expect(await editCount()).toBe(before);
  });

  it("are declared agent tools that route by the run's scope", async () => {
    const tools = new Map(STUDIO_TOOLS.map((t) => [t.name, t]));
    expect(tools.get("video-edit-template-list")?.parametersSchema).toBeDefined();
    expect(tools.get("video-edit-from-template")?.parametersSchema).toMatchObject({ required: ["templateId", "slots"] });
    const own = await templateOf(undefined, "clip-own", "song-own");
    const run = { companyId: CO, agentId: "agent-1" };
    const listed = (await runVideoEditTool(ctx, "video-edit-template-list", { client: "contact:client-b" }, run, { projectId: null })) as { scope: string; templates: Array<{ id: string; slots: unknown[] }> };
    expect(listed).toMatchObject({ scope: "contact:client-b", templates: [{ id: own.id }] });
    expect(listed.templates[0]).not.toHaveProperty("doc");
    const made = (await runVideoEditTool(ctx, "video-edit-from-template", { templateId: own.id, client: "contact:client-b", slots: { 1: "clip-b", 2: "song-b" } }, run, { projectId: null })) as { edit: { client: unknown } };
    expect(made.edit.client).toMatchObject({ kind: "contact", id: "client-b" });
    expect(entities.rows.every((r) => r.entityType === EDIT_TEMPLATE_ENTITY)).toBe(true);
  });
});
