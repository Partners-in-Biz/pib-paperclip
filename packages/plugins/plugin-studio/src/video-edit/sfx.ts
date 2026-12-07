/**
 * Bundled SFX placement (`video-edit-add-sfx`): loads a closed-manifest WAV from `dist/sfx/pib-sfx/`, caches it once
 * per scope in the Studio Library (`source = 'sfx'`, `source_ref = 'pib-sfx/<id>'`) so repeated SFX cost 0 credits and
 * never duplicate objects, and inserts an AudioClip on an SFX audio track at `at` seconds.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { sameClient, scopeOfRow, type ClientScope } from "@partnersinbiz/pib-plugin-kit";
import { recordStoredAsset } from "../assets.js";
import { StudioConfig } from "../config.js";
import { num as dbNum, table } from "../db.js";
import { StudioError } from "../errors.js";
import { assertOwnKey, assetKey, putObject, sha256Hex, type PrivateBucket } from "../storage.js";
import { applyOpsAction } from "./actions.js";
import { findSfx, SFX_IDS, SFX_PACK, sfxRelPath } from "./sfx-packs.js";
import { getVideoEdit, type EditActor } from "./store.js";
import { LIMITS } from "./timeline.js";

const ms = (n: number) => Math.round(n * 1000) / 1000;

export function sfxDir(override?: string): string {
  if (override) return override;
  const candidates = [new URL("./sfx/", import.meta.url), new URL("../../sfx/", import.meta.url)];
  for (const url of candidates) {
    const dir = fileURLToPath(url);
    if (existsSync(join(dir, SFX_PACK, "whoosh-fast.wav"))) return dir.replace(/\/$/, "");
  }
  throw new StudioError("Studio SFX files are missing: expected sfx/pib-sfx/*.wav beside the worker.", "missing_sfx");
}

export interface SfxDeps {
  sfxDir?: string;
  bucket?: (ctx: PluginContext, companyId: string) => Promise<PrivateBucket>;
}

async function ensureSfxAsset(
  ctx: PluginContext,
  companyId: string,
  scope: ClientScope,
  clientName: string | null,
  sfxId: string,
  label: string,
  deps: SfxDeps,
): Promise<{ assetId: string; version: number }> {
  const scopeTag = scope ? `${scope.kind}:${scope.id}` : "own";
  const sourceRef = `${SFX_PACK}:${scopeTag}:${sfxId}`;
  const existing = await ctx.db.query<{ id: string; current_version: unknown; client_kind: string | null; client_ref: string | null }>(
    `SELECT id, current_version, client_kind, client_ref FROM ${table(ctx, "assets")}
     WHERE company_id = $1 AND source = 'sfx' AND source_ref = $2 AND status != 'archived'`,
    [companyId, sourceRef],
  );
  const hit = existing.find((r) => sameClient(scopeOfRow(r), scope));
  if (hit) return { assetId: hit.id, version: dbNum(hit.current_version) };

  const bytes = new Uint8Array(await readFile(join(sfxDir(deps.sfxDir), sfxRelPath(sfxId)))) as Uint8Array<ArrayBuffer>;
  const assetId = randomUUID();
  const key = assetKey(companyId, scope, assetId, 1, "wav");
  assertOwnKey(companyId, key);
  const cfg = await (deps.bucket ? deps.bucket(ctx, companyId) : new StudioConfig(ctx, companyId).bucket());
  await putObject(cfg, companyId, key, bytes, "audio/wav");
  await recordStoredAsset(ctx, {
    id: assetId,
    companyId,
    scope,
    clientName,
    projectId: null,
    issueId: null,
    name: `SFX: ${label}`,
    source: "sfx",
    sourceRef,
    mime: "audio/wav",
    key,
    size: bytes.byteLength,
    sha256: sha256Hex(bytes),
  });
  return { assetId, version: 1 };
}

/** `video-edit-add-sfx`: adds one bundled CC0 SFX clip onto an audio track at `at` seconds. Free. */
export async function addSfxAction(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: EditActor, deps: SfxDeps = {}) {
  const base = Number(params.baseRevision);
  if (!Number.isInteger(base) || base < 1) throw new StudioError("baseRevision is required.", "bad_edit");
  const entry = findSfx(params.sfxId);
  if (!entry) throw new StudioError(`sfxId must be one of ${SFX_IDS.join(", ")}.`, "bad_edit");
  const at = params.at === undefined || params.at === null ? 0 : Number(params.at);
  if (!Number.isFinite(at) || at < 0 || at >= LIMITS.maxDuration) throw new StudioError(`at must be between 0 and ${LIMITS.maxDuration} seconds.`, "bad_edit");
  const volume = params.volume === undefined || params.volume === null ? 0.85 : Number(params.volume);
  if (!Number.isFinite(volume) || volume < LIMITS.volume[0] || volume > LIMITS.volume[1]) throw new StudioError(`volume must be between ${LIMITS.volume[0]} and ${LIMITS.volume[1]}.`, "bad_edit");

  const edit = await getVideoEdit(ctx, companyId, String(params.editId ?? "").trim());
  if (edit.revision !== base) throw new StudioError(`Someone saved this video edit since you opened it (now revision ${edit.revision}). Reload to see their changes.`, "edit_conflict");
  const scope = scopeOfRow({ client_kind: edit.client ? String(edit.client.kind) : null, client_ref: edit.client?.id ?? null });
  const { assetId, version } = await ensureSfxAsset(ctx, companyId, scope, edit.client?.name ?? null, entry.id, entry.label, deps);

  const clipOut = ms(Math.min(entry.durationSec, LIMITS.maxDuration - at));
  if (clipOut <= 0.01) throw new StudioError("Not enough room left in the timeline for this SFX.", "too_long");

  // Pick a dedicated SFX audio track (or create one) that has no overlap at [at, at + clipOut].
  const audioTracks = edit.doc.tracks.filter((t) => t.kind === "audio");
  const freeTrack = audioTracks.find((t) => t.id.startsWith("sfx") && t.clips.every((c) => c.start >= at + clipOut || c.start + (c.out - c.in) / c.speed <= at))
    ?? audioTracks.find((t) => t.clips.every((c) => c.start >= at + clipOut || c.start + (c.out - c.in) / c.speed <= at));
  const usedTrackIds = new Set(edit.doc.tracks.map((t) => t.id));
  const usedClipIds = new Set(edit.doc.tracks.flatMap((t) => t.clips.map((c) => c.id)));
  const ops: Array<Record<string, unknown>> = [];
  let trackId = freeTrack?.id ?? "sfx";
  if (!freeTrack) {
    let n = 1;
    while (usedTrackIds.has(trackId)) trackId = `sfx-${++n}`;
    ops.push({ op: "addTrack", track: { id: trackId, kind: "audio", clips: [] } });
  }
  let clipId = `sfx-${entry.id}`;
  let k = 1;
  while (usedClipIds.has(clipId)) clipId = `sfx-${entry.id}-${++k}`;
  ops.push({
    op: "addClip",
    trackId,
    clip: { id: clipId, assetId, version, in: 0, out: clipOut, start: ms(at), volume: ms(volume) },
  });
  const saved = await applyOpsAction(ctx, companyId, { editId: edit.id, baseRevision: base, ops }, actor);
  return { ...saved, sfx: { id: entry.id, label: entry.label, assetId, clipId, trackId, at: ms(at), durationSec: clipOut } };
}
