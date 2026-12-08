/**
 * The video edit actions (PAR-8276 A8a): create (optionally from library assets, probing their length), get, list,
 * apply ops, render, render status and cancel. The worker registers them as page actions; A8b exposes the same
 * functions as agent tools. Every asset a timeline names must be in the edit's company AND client: the store checks
 * that on every save, and a render checks it again, because an asset can move to another client after a save.
 * A render snapshots the saved document into `video_renders`; later saves do not change a queued render.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { formatClientParam, sameClient, scopeOfRow, type ActingRestriction, type ClientScope } from "@partnersinbiz/pib-plugin-kit";
import { StudioConfig } from "../config.js";
import { num, table } from "../db.js";
import { StudioError } from "../errors.js";
import { assertOpenToPerson, scopeForWork, scopeInput } from "../scope.js";
import { objectUrl } from "../storage.js";
import { resolveProvider } from "../providers/registry.js";
import { backgroundRef, cancelMatte, getMatteJob, recomposeMatte, requestMatte, resolveBackground, type MatteActor } from "./matte-jobs.js";
import { applyOps } from "./ops.js";
import { probeMedia, type ProbeResult } from "./probe.js";
import { cancelRender, enqueueRender, getRender, type RenderJob } from "./render-queue.js";
import { assertAssets, createVideoEdit, deleteVideoEdit, editAssetIds, getVideoEdit, listEditVersions, listVideoEdits, restoreEditVersion, saveEditVersion, saveVideoEdit, type EditActor } from "./store.js";
import { editDuration, LIMITS, normalizeEdit } from "./timeline.js";

/** At most this many assets in one "create from assets" call. */
export const MAX_START_ASSETS = 20;
/** A still image placed on the timeline from "create from assets" shows this long. */
export const IMAGE_SECONDS = 3;
/** Queued renders one company may have waiting at once: the VPS renders one at a time. */
export const MAX_QUEUED_RENDERS = 5;
const PROBE_URL_SECONDS = 600;

/** What create-from-assets needs to know about one library asset. */
export interface StartAsset {
  id: string;
  kind: string;
  version: number;
  r2Key: string;
  clientKind: string | null;
  clientRef: string | null;
  /** The library name, used as the edit's title when the caller gives none. */
  name: string;
}

export interface ActionDeps {
  /** Probes one asset's current file. Tests replace it; the default probes a short-lived signed GET URL. */
  probe?: (asset: StartAsset) => Promise<ProbeResult>;
}

function bad(message: string, code = "bad_edit"): never {
  throw new StudioError(message, code);
}

function id(value: unknown): string {
  return String(value ?? "").trim();
}

export function defaultProbe(ctx: PluginContext, companyId: string): (asset: StartAsset) => Promise<ProbeResult> {
  const config = new StudioConfig(ctx, companyId); // one per request: each costs a secret lookup
  return async (asset) => probeMedia(objectUrl(await config.bucket(), companyId, "GET", asset.r2Key, PROBE_URL_SECONDS));
}

function assetIdList(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) bad("assetIds must be a list of Studio asset ids.");
  const ids = [...new Set(value.map(id))];
  if (ids.some((x) => !x)) bad("assetIds has an empty id.");
  if (ids.length > MAX_START_ASSETS) bad(`Start an edit from at most ${MAX_START_ASSETS} assets.`);
  return ids;
}

/** The assets in this company, in the order asked for. A missing one (or one of another company) is refused. */
async function startAssets(ctx: PluginContext, companyId: string, ids: string[]): Promise<StartAsset[]> {
  const marks = ids.map((_, i) => `$${i + 2}`).join(", ");
  const rows = await ctx.db.query<{ id: string; kind: string; name: string | null; current_version: unknown; r2_key: string; client_kind: string | null; client_ref: string | null }>(
    `SELECT a.id, a.kind, a.name, a.current_version, a.client_kind, a.client_ref, v.r2_key
     FROM ${table(ctx, "assets")} a JOIN ${table(ctx, "asset_versions")} v ON v.asset_id = a.id AND v.version = a.current_version
     WHERE a.company_id = $1 AND a.id IN (${marks})`,
    [companyId, ...ids],
  );
  const found = new Map(rows.map((r) => [r.id, r]));
  return ids.map((assetId) => {
    const r = found.get(assetId);
    if (!r) bad(`Asset ${assetId} is not in this company's Studio library.`);
    return { id: r.id, kind: r.kind, version: num(r.current_version), r2Key: r.r2_key, clientKind: r.client_kind, clientRef: r.client_ref, name: r.name ?? "" };
  });
}

/** One timeline from the assets, back to back: pictures and videos on a video track, sound-only files on an audio track. */
async function timelineFrom(assets: StartAsset[], probe: (asset: StartAsset) => Promise<ProbeResult>, project: unknown) {
  const video: Record<string, unknown>[] = [];
  const audio: Record<string, unknown>[] = [];
  let videoAt = 0;
  let audioAt = 0;
  for (const [i, asset] of assets.entries()) {
    let length: number;
    let onAudio = false;
    if (asset.kind === "image") length = IMAGE_SECONDS;
    else if (asset.kind === "video" || asset.kind === "audio") {
      const p = await probe(asset);
      if (asset.kind === "audio" ? !p.hasAudio : !p.hasVideo && !p.hasAudio) bad(`Asset ${asset.id} has no picture or sound Studio can use.`);
      // A sound file (MP3, WAV) always goes on the audio track, even if ffprobe reports cover art as a video stream.
      onAudio = asset.kind === "audio" || !p.hasVideo;
      length = Math.floor(p.durationSec * 1000) / 1000;
      if (!(length > 0)) bad(`Asset ${asset.id} has no length.`);
    } else bad(`Asset ${asset.id} is a ${asset.kind}; a video edit takes pictures, videos and sound.`);
    const at = onAudio ? audioAt : videoAt;
    const room = Math.round((LIMITS.maxDuration - at) * 1000) / 1000;
    if (room <= 0) bad(`These assets are longer than ${LIMITS.maxDuration} s together, the most one edit can be. Start from fewer.`, "too_long");
    const out = Math.min(length, room);
    const clip = { id: `clip-${i + 1}`, assetId: asset.id, version: asset.version, in: 0, out, start: at };
    if (onAudio) {
      audio.push(clip);
      audioAt = Math.round((at + out) * 1000) / 1000;
    } else {
      video.push(clip);
      videoAt = Math.round((at + out) * 1000) / 1000;
    }
  }
  const tracks = [{ id: "video", kind: "video", clips: video }];
  if (audio.length) tracks.push({ id: "audio", kind: "audio", clips: audio });
  return normalizeEdit({ project: project ?? undefined, tracks });
}

/** The title for an edit started from library assets without one: the first asset's name, else a dated fallback. */
function defaultTitle(assets: StartAsset[]): string {
  const name = assets.find((a) => a.name.trim())?.name.trim();
  return (name || `Video edit ${new Date().toISOString().slice(0, 10)}`).slice(0, 200);
}

/** `video-edit-create`: an empty edit, a given `doc`, or one built from `assetIds` (their lengths are probed). */
export async function createEditAction(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: EditActor, deps: ActionDeps = {}) {
  const ids = assetIdList(params.assetIds);
  if (!ids.length) return createVideoEdit(ctx, companyId, params, actor);
  if (params.doc !== undefined) bad("Give either assetIds or doc, not both.");
  // Check company and client before probing anything: a foreign asset is never opened.
  const assets = await startAssets(ctx, companyId, ids);
  const projectId = typeof params.projectId === "string" && params.projectId.trim() ? params.projectId.trim() : null;
  // The library's "Edit video" sends only the asset ids (PAR-8368): the edit takes the first asset's name, and, outside
  // a project and with no client given, the first asset's client, so a client's video opens in that client's edit.
  const firstScope = scopeOfRow({ client_kind: assets[0].clientKind, client_ref: assets[0].clientRef });
  const given = scopeInput(params);
  const requested = given !== undefined || projectId ? given : firstScope;
  const where = await scopeForWork(ctx, companyId, requested, projectId);
  // Before any file is probed: a restricted member's edit of a client's videos is refused here (PAR-14298).
  if (actor.restriction) assertOpenToPerson(where.scope, actor.restriction);
  for (const a of assets) {
    if (!sameClient(scopeOfRow({ client_kind: a.clientKind, client_ref: a.clientRef }), where.scope)) bad(`Asset ${a.id} belongs to another client than this video edit.`);
  }
  const doc = await timelineFrom(assets, deps.probe ?? defaultProbe(ctx, companyId), params.project);
  const title = typeof params.title === "string" && params.title.trim() ? params.title : defaultTitle(assets);
  const client = where.scope ? formatClientParam(where.scope) : null;
  const edit = await createVideoEdit(ctx, companyId, { ...params, title, client, doc, sourceAssetId: params.sourceAssetId ?? ids[0] }, actor);
  ctx.logger.info("Studio video edit created from assets", { companyId, editId: edit.id, assets: ids.length, by: actor.agentId ?? actor.userId ?? null });
  return edit;
}

export const getEditAction = (ctx: PluginContext, companyId: string, params: Record<string, unknown>) => getVideoEdit(ctx, companyId, id(params.editId));

export const listEditsAction = (ctx: PluginContext, companyId: string, params: Record<string, unknown>, restriction?: ActingRestriction) =>
  listVideoEdits(ctx, companyId, params, restriction).then((edits) => ({ edits }));

function conflict(revision: number): never {
  throw new StudioError(`Someone saved this video edit since you opened it (now revision ${revision}). Reload to see their changes.`, "edit_conflict");
}

function baseRevision(value: unknown): number {
  const base = Number(value);
  if (!Number.isInteger(base) || base < 1) bad("baseRevision is required: the revision these changes start from.");
  return base;
}

/** `video-edit-apply-ops`: applies `ops` (ops.ts) to the saved edit at `baseRevision`, all or nothing, and saves. */
export async function applyOpsAction(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: EditActor) {
  const base = baseRevision(params.baseRevision);
  const edit = await getVideoEdit(ctx, companyId, id(params.editId));
  if (edit.revision !== base) conflict(edit.revision);
  const doc = applyOps(edit.doc, Array.isArray(params.ops) ? params.ops : (params.ops as unknown[]));
  // saveVideoEdit checks every asset against the edit's company and client, and refuses a save that lost a race.
  const saved = await saveVideoEdit(ctx, companyId, { editId: edit.id, baseRevision: base, doc }, actor);
  return { ...saved, duration: editDuration(doc), doc };
}

/** The render as people and agents see it: without the document copy and the process details. */
function renderOut(r: RenderJob) {
  return {
    id: r.id,
    editId: r.editId,
    editRevision: r.editRevision,
    preset: r.preset,
    status: r.status,
    attempts: r.attempts,
    assetId: r.assetId,
    hasPreview: Boolean(r.previewR2Key),
    error: r.error,
    errorKind: r.errorKind,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    createdAt: r.createdAt,
  };
}

/** `video-edit-render`: queues a render of the edit as saved now. With `baseRevision`, only if nobody saved since. */
export async function renderAction(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: EditActor) {
  const edit = await getVideoEdit(ctx, companyId, id(params.editId));
  if (params.baseRevision !== undefined && baseRevision(params.baseRevision) !== edit.revision) conflict(edit.revision);
  if (editDuration(edit.doc) <= 0) bad("This video edit has nothing on its timeline yet.");
  const client = edit.client ? { kind: String(edit.client.kind), id: edit.client.id } : null;
  await assertAssets(ctx, companyId, client as ClientScope, editAssetIds(edit.doc));
  const [waiting] = await ctx.db.query<{ n: number | string }>(`SELECT count(*) AS n FROM ${table(ctx, "video_renders")} WHERE company_id = $1 AND status = 'queued'`, [companyId]);
  if (num(waiting?.n) >= MAX_QUEUED_RENDERS) bad(`${MAX_QUEUED_RENDERS} renders are already waiting. Wait for them, or cancel one.`, "render_busy");
  const render = await enqueueRender(ctx, { companyId, client, editId: edit.id, editRevision: edit.revision, doc: edit.doc, preset: edit.doc.project.size });
  ctx.logger.info("Studio video render queued", { companyId, editId: edit.id, renderId: render.id, revision: edit.revision, by: actor.agentId ?? actor.userId ?? null });
  return renderOut(render);
}

/** `video-edit-render-status`. */
export async function renderStatusAction(ctx: PluginContext, companyId: string, params: Record<string, unknown>) {
  return renderOut(await getRender(ctx, companyId, id(params.renderId)));
}

/** `video-edit-cancel-render`: a queued render is dropped; a running one is stopped by the runner on its next heartbeat. */
export async function cancelRenderAction(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: EditActor) {
  const result = await cancelRender(ctx, companyId, id(params.renderId));
  if (result.cancelled) ctx.logger.info("Studio video render cancelled", { companyId, renderId: result.render.id, wasRunning: Boolean(result.running), by: actor.agentId ?? actor.userId ?? null });
  return { render: renderOut(result.render), cancelled: result.cancelled };
}

/** `video-edit-delete`: removes the edit and its saved versions; refused while a render of it is queued or running. Rendered assets stay. */
export async function deleteEditAction(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: EditActor) {
  const result = await deleteVideoEdit(ctx, companyId, id(params.editId), params.client);
  ctx.logger.info("Studio video edit deleted", { companyId, editId: result.id, by: actor.agentId ?? actor.userId ?? null });
  return result;
}

/** `video-edit-versions-list`: saved versions of the edit, newest first. */
export async function listVersionsAction(ctx: PluginContext, companyId: string, params: Record<string, unknown>) {
  return { versions: await listEditVersions(ctx, companyId, id(params.editId)) };
}

/** `video-edit-version-save`: keeps the timeline as saved now under a name. */
export async function saveVersionAction(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: EditActor) {
  return saveEditVersion(ctx, companyId, params, actor);
}

/**
 * Background removal (PAR-10126 D5b T13). `reach` is the caller's scope rule, run on the job's client before anything
 * else: an agent's run project (`assertReachable`), or a person's member restriction (`assertOpenToPerson`). The edit is
 * a second scope: a cut-out is used only in an edit of its own client.
 */
export type MatteReach = (scope: ClientScope) => void | Promise<void>;

const editScope = (edit: { client: { kind: unknown; id: string } | null }): ClientScope => scopeOfRow({ client_kind: edit.client ? String(edit.client.kind) : null, client_ref: edit.client?.id ?? null });

/** `video-edit-remove-background`: queues the cut-out of one video clip; the caller polls `studio-generation-status`. */
export async function removeBackgroundAction(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: MatteActor, reach?: MatteReach) {
  if (typeof params.provider === "string" && params.provider.trim()) resolveProvider("matting", params.provider);
  const edit = await getVideoEdit(ctx, companyId, id(params.editId));
  await reach?.(editScope(edit));
  const out = await requestMatte(ctx, companyId, { ...params, editId: edit.id }, actor);
  ctx.logger.info("Studio background removal queued", { companyId, editId: edit.id, generationId: out.generationId, by: actor.agentId ?? actor.userId ?? null });
  return { ...out, next: "Poll studio-generation-status with this generationId; when it says succeeded, its assetId is the cut-out." };
}

/** `video-edit-use-cut-out`: one `setProps` puts the job's cut-out on clip `clipId` at `baseRevision`. */
export async function useCutOutAction(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: EditActor, reach?: MatteReach) {
  const base = baseRevision(params.baseRevision);
  const clipId = id(params.clipId);
  if (!clipId) bad("clipId is required: the clip to put the cut-out on.");
  const job = await getMatteJob(ctx, companyId, params.generationId);
  await reach?.(job.scope);
  const edit = await getVideoEdit(ctx, companyId, id(params.editId));
  if (!sameClient(job.scope, editScope(edit))) bad("This cut-out belongs to another client than this video edit.", "wrong_client");
  if (!job.assetId) bad("This background removal has no cut-out yet. Wait until studio-generation-status says succeeded.", "not_ready");
  const [asset] = await ctx.db.query<{ current_version: unknown }>(`SELECT current_version FROM ${table(ctx, "assets")} WHERE id = $1 AND company_id = $2`, [job.assetId, companyId]);
  if (!asset) bad(`The cut-out ${job.assetId} is no longer in the library.`, "unknown_asset");
  const out = Math.round((job.params.out - job.params.in) * 1000) / 1000;
  const props = { assetId: job.assetId, version: num(asset!.current_version), in: 0, out };
  // applyOpsAction refuses a stale revision (edit_conflict); the save checks the cut-out's client against the edit's again.
  return applyOpsAction(ctx, companyId, { editId: edit.id, baseRevision: base, ops: [{ op: "setProps", clipId, props }] }, actor);
}

/** `video-edit-change-background`: composes the stored matte over another colour or picture; the runner does not run again. */
export async function changeBackgroundAction(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: MatteActor, reach?: MatteReach) {
  const job = await getMatteJob(ctx, companyId, params.generationId);
  await reach?.(job.scope);
  if (params.background === undefined) bad("background is required: a colour like #1A2B3C or a picture's asset id.", "bad_request");
  const background = backgroundRef(await resolveBackground(ctx, companyId, job.scope, params.background));
  return recomposeMatte(ctx, companyId, job.id, background, actor);
}

/** `video-edit-cancel-matte`: a queued job stops at once, a running one within one heartbeat (15 s). */
export async function cancelMatteAction(ctx: PluginContext, companyId: string, params: Record<string, unknown>, reach?: MatteReach) {
  const job = await getMatteJob(ctx, companyId, params.generationId);
  await reach?.(job.scope);
  const out = await cancelMatte(ctx, companyId, job.id);
  return { generationId: job.id, ...out };
}

/** `video-edit-restore`: saves an earlier version as a new revision (optimistic `edit_conflict` check) and returns the edit. */
export async function restoreVersionAction(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: EditActor) {
  const result = await restoreEditVersion(ctx, companyId, params, actor);
  ctx.logger.info("Studio video edit version restored", { companyId, editId: result.id, versionId: result.restoredVersionId, revision: result.revision, by: actor.agentId ?? actor.userId ?? null });
  const edit = await getVideoEdit(ctx, companyId, result.id);
  return { ...result, doc: edit.doc, duration: edit.duration };
}
