/**
 * Saved edit templates (PAR-10187, plan PAR-8279 slice 6, D6d1): the shape of a video edit with all its content taken
 * out, kept as one plugin entity per template so two saves never touch the same row. Saving strips every library asset
 * (each asset becomes a numbered slot, whatever its client), every text string (a numbered placeholder) and every
 * caption word (the caption keeps its start, length and style). Timing, transforms, keyframes, transitions, looks,
 * effects, layers and bundled stickers stay. Clip and track ids are renumbered (an id can carry words), except the
 * brand kit's fixed ids, which keep a later "apply brand kit" idempotent. `assertNoContent` then refuses any string
 * left in the doc that is not ours (an id we wrote, a colour, a closed enum value), so a new doc field that carries
 * text fails loudly here instead of leaking into a template.
 *
 * A template is filed under a scope: own work (any client may use it) or the edit's own client. Listing and "new
 * from template" are in from-template.ts (D6d2). Tenant key as in brand-kits.ts: the external id is `<companyId>/<uuid>` and every read
 * checks the row's company again.
 */
import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { formatClientParam } from "@partnersinbiz/pib-plugin-kit";
import { StudioError } from "../errors.js";
import { BRAND_IDS } from "./apply-brand-kit.js";
import { FONT_IDS } from "./fonts.js";
import { PIB_BASIC_IDS } from "./looks.js";
import { isSticker, STICKER_PACKS } from "./sticker-packs.js";
import { getVideoEdit, type EditActor } from "./store.js";
import { CAPTION_STYLES, clipDuration, EASES, FEATURE_VERSION, featurePaths, LOOK_PACKS, SIZES, TRACK_KINDS, type EditDoc } from "./timeline.js";

export const EDIT_TEMPLATE_ENTITY = "studio-video-edit-template";
export const MAX_TEMPLATE_BYTES = 256 * 1024;
export const MAX_ACTIVE_TEMPLATES = 50;
export const MAX_TEMPLATE_NAME = 80;
const PAGE = 100;

/** One library asset of the edit, as a slot to fill: every clip that used it now names the slot. */
export interface TemplateSlot { slot: number; accepts: "visual" | "audio"; uses: number; sourceSeconds: number }
export type TemplateClip = Record<string, unknown> & { id: string };
export interface TemplateDoc { schemaVersion: EditDoc["schemaVersion"]; project: EditDoc["project"]; tracks: Array<{ id: string; kind: string; clips: TemplateClip[] }> }
export interface StrippedEdit { doc: TemplateDoc; slots: TemplateSlot[]; placeholders: number; captions: number }
export interface StoredTemplate extends StrippedEdit { v: 1; companyId: string; id: string; scope: string; name: string; createdAt: string; createdBy: string | null }

function bad(message: string, code = "bad_template"): never {
  throw new StudioError(message, code);
}

const KEPT_IDS: ReadonlySet<string> = new Set(Object.values(BRAND_IDS));
const ourId = (v: string) => /^[tc][1-9][0-9]*$/.test(v) || KEPT_IDS.has(v);
const hex = (v: string) => /^#[0-9A-Fa-f]{6}$/.test(v);
const among = (list: readonly string[]) => (v: string) => list.includes(v);
/** Every string a template doc may hold, by `featurePaths` path. Enum fields with a FEATURE_VERSION record are checked against it. */
const STRING_LEAVES: Readonly<Record<string, (v: string) => boolean>> = {
  "project.size": (v) => Object.hasOwn(SIZES, v),
  "tracks[].id": ourId,
  "tracks[].kind": among(TRACK_KINDS),
  "clip.id": ourId,
  "clip.style": among(CAPTION_STYLES),
  "clip.font": among(FONT_IDS),
  "clip.color": hex,
  "clip.chromaKey.color": hex,
  "clip.frame.borderColor": hex,
  "clip.look.pack": among(LOOK_PACKS),
  "clip.look.id": among(PIB_BASIC_IDS),
  "clip.sticker.id": (v) => STICKER_PACKS.some((pack) => isSticker(pack, v)),
};

/** Throws (a bug, not a bad edit) on any string in `doc` that is not one we wrote or a closed enum value. */
export function assertNoContent(doc: TemplateDoc): void {
  // featurePaths walks any object tree; its EditDoc type only names the shape it expects (tracks with clips).
  for (const [path, value] of featurePaths(doc as unknown as Pick<EditDoc, "project" | "tracks">)) {
    if (typeof value !== "string") continue;
    const since = Object.hasOwn(FEATURE_VERSION, path) ? FEATURE_VERSION[path] : undefined;
    const ok = /^clip\.keyframes\.[a-z]+\[\]\.ease$/.test(path)
      ? among(EASES)(value)
      : Object.hasOwn(STRING_LEAVES, path) ? STRING_LEAVES[path](value) : typeof since === "object" && Object.hasOwn(since, value);
    if (!ok) throw new Error(`edit-templates: ${path} would keep free text in a template`);
  }
}

/** The edit's shape with its content taken out (see the file comment). Pure; `doc` must be normalised. */
export function stripEdit(doc: EditDoc): StrippedEdit {
  const slots = new Map<string, TemplateSlot>();
  let clipNo = 0;
  let placeholders = 0;
  let captions = 0;
  const tracks = doc.tracks.map((track, t) => ({
    id: KEPT_IDS.has(track.id) ? track.id : `t${t + 1}`,
    kind: track.kind,
    clips: track.clips.map((clip): TemplateClip => {
      const id = KEPT_IDS.has(clip.id) ? clip.id : `c${++clipNo}`;
      if ("words" in clip) {
        captions++;
        return { id, start: clip.start, style: clip.style, duration: clipDuration(clip) };
      }
      if ("text" in clip) {
        const { text: _text, font, ...rest } = clip;
        return { ...rest, id, font: font !== null && (FONT_IDS as readonly string[]).includes(font) ? font : null, placeholder: ++placeholders };
      }
      if ("sticker" in clip) return { ...clip, id };
      const { assetId, version: _version, ...rest } = clip;
      let slot = slots.get(assetId);
      if (!slot) slots.set(assetId, (slot = { slot: slots.size + 1, accepts: "audio", uses: 0, sourceSeconds: 0 }));
      slot.uses++;
      if (track.kind !== "audio") slot.accepts = "visual";
      slot.sourceSeconds = Math.max(slot.sourceSeconds, clip.out);
      return { ...rest, id, slot: slot.slot };
    }),
  }));
  const out: TemplateDoc = { schemaVersion: doc.schemaVersion, project: doc.project, tracks };
  assertNoContent(out);
  return { doc: out, slots: [...slots.values()], placeholders, captions };
}

function templateName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name) bad("Give the template a name.");
  if (/[\u0000-\u001f\u007f]/.test(name)) bad("A template name can't hold line breaks or control characters.");
  if (name.length > MAX_TEMPLATE_NAME) bad(`A template name is at most ${MAX_TEMPLATE_NAME} characters.`);
  return name;
}

/**
 * Active templates of this company, counted page by page to the last page (the host lists every company's rows of
 * this type, so a fixed page cap could undercount); rows of another company are not counted.
 */
async function countActive(ctx: PluginContext, companyId: string): Promise<number> {
  let count = 0;
  for (let offset = 0; ; offset += PAGE) {
    const rows = await ctx.entities.list({ entityType: EDIT_TEMPLATE_ENTITY, scopeKind: "company", scopeId: companyId, limit: PAGE, offset });
    count += rows.filter((r) => r.status === "active" && r.scopeKind === "company" && r.scopeId === companyId && r.data?.companyId === companyId).length;
    if (rows.length < PAGE) break;
  }
  return count;
}

const view = (t: StoredTemplate) => ({ id: t.id, name: t.name, scope: t.scope, slots: t.slots, placeholders: t.placeholders, captions: t.captions, doc: t.doc, createdAt: t.createdAt });

/**
 * `video-edit-template-save`: saves `editId`'s shape as a new template named `name`, filed under `scope` ("own" or the
 * edit's own scope; default the edit's). The 50-template cap is counted on save, so saves racing at 49 can each pass.
 */
export async function saveEditTemplateAction(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: EditActor) {
  const name = templateName(params.name);
  const edit = await getVideoEdit(ctx, companyId, String(params.editId ?? "").trim());
  const editScope = edit.client ? formatClientParam({ kind: edit.client.kind, id: edit.client.id } as never) : "own";
  const scope = params.scope === undefined || params.scope === null ? editScope : String(params.scope).trim();
  if (scope !== "own" && scope !== editScope) bad(`A template of this edit can be filed under own work or ${editScope === "own" ? "nothing else" : editScope}, not ${scope}.`, "wrong_client");
  const stripped = stripEdit(edit.doc);
  if (!stripped.doc.tracks.some((t) => t.clips.length)) bad("This edit has no clips to save as a template.");
  const id = randomUUID();
  const data: StoredTemplate = { v: 1, companyId, id, scope, name, ...stripped, createdAt: new Date().toISOString(), createdBy: actor.agentId ? `agent:${actor.agentId}` : actor.userId ? `user:${actor.userId}` : null };
  if (Buffer.byteLength(JSON.stringify(data), "utf8") > MAX_TEMPLATE_BYTES) bad(`A template holds at most ${MAX_TEMPLATE_BYTES / 1024} KB; this edit is too big for one.`, "template_too_large");
  if ((await countActive(ctx, companyId)) >= MAX_ACTIVE_TEMPLATES) bad(`This company already has ${MAX_ACTIVE_TEMPLATES} templates; delete one first.`, "template_limit");
  await ctx.entities.upsert({ entityType: EDIT_TEMPLATE_ENTITY, scopeKind: "company", scopeId: companyId, externalId: `${companyId}/${id}`, title: name, status: "active", data: data as unknown as Record<string, unknown> });
  ctx.logger.info("Studio edit template saved", { companyId, templateId: id, scope, slots: stripped.slots.length, by: data.createdBy });
  return { template: view(data) };
}
