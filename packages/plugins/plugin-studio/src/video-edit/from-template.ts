/**
 * Template list and "new from template" (PAR-10188, plan PAR-8279 slice 6, D6d2). A template filed under own work is
 * offered to every scope; one filed under a client only to that client (`sameClient`). Another company's rows, which
 * the host lists too, and archived rows are never offered.
 *
 * "New from template" fills each slot with a library asset (at its current version) and each text placeholder with a
 * string, drops the empty caption clips (their words were never kept; caption the new edit again), and creates the
 * edit through `createVideoEdit`, so the doc goes through `normalizeEdit` and `assertAssets` with the new edit's scope.
 * Every filled asset is checked for company, client and kind before that. A template this build can't read (a newer
 * stored shape or a doc version not in SCHEMA_VERSIONS) is refused with `unsupported_version` before any asset is read.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { clientScopeFromInput, formatClientParam, sameClient, scopeOfRow, type ClientScope } from "@partnersinbiz/pib-plugin-kit";
import { REMOVED_STATUSES } from "../board-scope.js";
import { num, table } from "../db.js";
import { StudioError } from "../errors.js";
import { assertOpenToPerson, scopeForWork, scopeInput } from "../scope.js";
import { EDIT_TEMPLATE_ENTITY, type StoredTemplate, type TemplateSlot } from "./edit-templates.js";
import { createVideoEdit, type EditActor } from "./store.js";
import { LIMITS, SCHEMA_VERSIONS } from "./timeline.js";

const PAGE = 100;
/** Which library kinds can fill a slot: a picture or a video for a visual slot, a sound file or a video's sound for audio. */
const SLOT_KINDS: Readonly<Record<TemplateSlot["accepts"], readonly string[]>> = { visual: ["video", "image"], audio: ["audio", "video"] };

function bad(message: string, code = "bad_template"): never {
  throw new StudioError(message, code);
}

/** A stored template's scope: null for own work, the client otherwise; undefined for a value we did not write. */
function templateScope(scope: unknown): ClientScope | undefined {
  if (scope === "own") return null;
  return typeof scope === "string" ? (clientScopeFromInput({ client: scope }) ?? undefined) : undefined;
}

/** Own-work templates are offered to every scope; a client's only to that client. */
function offeredTo(t: StoredTemplate, scope: ClientScope): boolean {
  const filed = templateScope(t.scope);
  return filed === null || (filed !== undefined && sameClient(filed, scope));
}

/** This company's active template rows, every page (the host lists every company's rows of this type). */
async function companyTemplates(ctx: PluginContext, companyId: string, externalId?: string): Promise<StoredTemplate[]> {
  const out: StoredTemplate[] = [];
  for (let offset = 0; ; offset += PAGE) {
    const rows = await ctx.entities.list({ entityType: EDIT_TEMPLATE_ENTITY, scopeKind: "company", scopeId: companyId, ...(externalId ? { externalId } : {}), limit: PAGE, offset });
    for (const r of rows) {
      const data = r.data as unknown as StoredTemplate | undefined;
      if (r.status !== "active" || r.scopeKind !== "company" || r.scopeId !== companyId || data?.companyId !== companyId) continue;
      if (r.externalId !== `${companyId}/${data.id}` || (externalId && r.externalId !== externalId)) continue;
      out.push(data);
    }
    if (rows.length < PAGE) break;
  }
  return out;
}

const summary = (t: StoredTemplate) => ({
  id: t.id,
  name: t.name,
  scope: t.scope,
  size: t.doc?.project?.size ?? null,
  slots: t.slots,
  placeholders: t.placeholders,
  captions: t.captions,
  createdAt: t.createdAt,
});

/** `video-edit-template-list`: the templates a new edit in `scope` may use, newest first. */
export async function listEditTemplatesAction(ctx: PluginContext, companyId: string, scope: ClientScope) {
  const offered = (await companyTemplates(ctx, companyId)).filter((t) => offeredTo(t, scope));
  offered.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return { scope: scope ? formatClientParam(scope) : "own", templates: offered.map(summary) };
}

/** Refuses a template this build does not read, before anything else is done with it. */
function assertReadable(t: StoredTemplate): void {
  const version = (t.doc as { schemaVersion?: unknown } | undefined)?.schemaVersion;
  if (t.v !== 1 || !(SCHEMA_VERSIONS as readonly unknown[]).includes(version)) {
    bad(`This template was saved by a newer Studio (template ${String(t.v)}, edit version ${String(version)}); this build reads edit versions ${SCHEMA_VERSIONS.join(", ")}.`, "unsupported_version");
  }
}

/** The asset id for each slot: `slots` maps the slot number to an asset id, and every slot must be filled. */
function slotFills(value: unknown, slots: TemplateSlot[]): Map<number, string> {
  const given = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const fills = new Map<number, string>();
  for (const [key, id] of Object.entries(given)) {
    const slot = slots.find((s) => String(s.slot) === key);
    if (!slot) bad(`This template has no slot ${key}; it has slots 1 to ${slots.length}.`);
    if (typeof id !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(id)) bad(`Slot ${key} needs a library asset id.`);
    fills.set(slot.slot, id);
  }
  const missing = slots.filter((s) => !fills.has(s.slot)).map((s) => s.slot);
  if (missing.length) bad(`Fill every slot of the template with a library asset; missing: ${missing.join(", ")}.`, "slot_unfilled");
  return fills;
}

/** Each filled asset: this company's, not removed, the new edit's client's, of a kind the slot takes. Returns its version. */
async function slotAssets(ctx: PluginContext, companyId: string, scope: ClientScope, slots: TemplateSlot[], fills: Map<number, string>): Promise<Map<string, number>> {
  const ids = [...new Set(fills.values())];
  if (!ids.length) return new Map();
  const marks = ids.map((_, i) => `$${i + 2}`).join(", ");
  const rows = await ctx.db.query<{ id: string; kind: string; status: string; current_version: unknown; client_kind: string | null; client_ref: string | null }>(
    `SELECT id, kind, status, current_version, client_kind, client_ref FROM ${table(ctx, "assets")} WHERE company_id = $1 AND id IN (${marks})`,
    [companyId, ...ids],
  );
  const found = new Map(rows.map((r) => [r.id, r]));
  for (const slot of slots) {
    const id = fills.get(slot.slot)!;
    const row = found.get(id);
    if (!row || REMOVED_STATUSES.has(row.status)) bad(`Asset ${id} (slot ${slot.slot}) is not in this company's Studio library.`, "unknown_asset");
    if (!sameClient(scopeOfRow(row), scope)) bad(`Asset ${id} (slot ${slot.slot}) belongs to another client than this video edit.`, "wrong_client");
    if (!SLOT_KINDS[slot.accepts].includes(row.kind)) bad(`Slot ${slot.slot} takes ${slot.accepts === "visual" ? "a video or a picture" : "a sound file or a video"}, not a ${row.kind}.`, "wrong_kind");
  }
  return new Map(rows.map((r) => [r.id, num(r.current_version)]));
}

/** `texts[n - 1]` fills placeholder n; a placeholder left out reads "Text n" (never the client text, which was not kept). */
function placeholderText(texts: unknown, n: number): string {
  const given = Array.isArray(texts) ? texts[n - 1] : undefined;
  if (given === undefined || given === null || given === "") return `Text ${n}`;
  if (typeof given !== "string" || given.length > LIMITS.maxText) bad(`Text ${n} must be at most ${LIMITS.maxText} characters.`);
  return given;
}

/** The new edit's doc: slots and placeholders filled, the empty caption clips (and caption tracks left empty) dropped. */
function filledDoc(t: StoredTemplate, fills: Map<number, string>, versions: Map<string, number>, texts: unknown) {
  let captionsDropped = 0;
  const tracks = t.doc.tracks.flatMap((track) => {
    const clips = track.clips.flatMap((clip): Array<Record<string, unknown>> => {
      if (track.kind === "caption") {
        captionsDropped++;
        return [];
      }
      if (typeof clip.slot === "number") {
        const { slot, ...rest } = clip;
        const assetId = fills.get(slot)!;
        return [{ ...rest, assetId, version: versions.get(assetId)! }];
      }
      if (typeof clip.placeholder === "number") {
        const { placeholder, ...rest } = clip;
        return [{ ...rest, text: placeholderText(texts, placeholder) }];
      }
      return [clip];
    });
    return track.kind === "caption" && !clips.length ? [] : [{ ...track, clips }];
  });
  return { doc: { schemaVersion: t.doc.schemaVersion, project: t.doc.project, tracks }, captionsDropped };
}

/**
 * `video-edit-from-template`: a new video edit from `templateId`, filed under `client`/`projectId` like
 * `video-edit-create`. The template must be offered to that scope (own work or the same client).
 */
export async function createFromTemplateAction(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: EditActor) {
  const projectId = typeof params.projectId === "string" && params.projectId.trim() ? params.projectId.trim() : null;
  const where = await scopeForWork(ctx, companyId, scopeInput(params), projectId);
  if (actor.restriction) assertOpenToPerson(where.scope, actor.restriction);
  const templateId = String(params.templateId ?? "").trim();
  const [template] = templateId ? await companyTemplates(ctx, companyId, `${companyId}/${templateId}`) : [];
  if (!template) bad("That edit template was not found in this company.", "unknown_template");
  if (!offeredTo(template, where.scope)) bad(`That template is filed under another client; it can't be used for ${where.scope ? formatClientParam(where.scope) : "own work"}.`, "wrong_client");
  assertReadable(template);
  const fills = slotFills(params.slots, template.slots);
  const versions = await slotAssets(ctx, companyId, where.scope, template.slots, fills);
  const { doc, captionsDropped } = filledDoc(template, fills, versions, params.texts);
  const title = typeof params.title === "string" && params.title.trim() ? params.title : template.name;
  // createVideoEdit runs normalizeEdit and assertAssets on the filled ids with this scope.
  const edit = await createVideoEdit(ctx, companyId, { title, client: where.scope ? formatClientParam(where.scope) : null, projectId, doc }, actor);
  ctx.logger.info("Studio video edit created from template", { companyId, editId: edit.id, templateId: template.id, slots: fills.size, by: actor.agentId ?? actor.userId ?? null });
  return { edit, templateId: template.id, captionsDropped };
}
