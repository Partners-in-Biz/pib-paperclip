/**
 * Apply a video brand kit to an edit (PAR-10186, plan PAR-8279 slice 6, D6b). The kit becomes ordinary ops saved
 * through `video-edit-apply-ops`, so the result validates like a hand-made edit and `editAssetIds` covers its assets:
 * - logo: an image clip on its own overlay track (`brand-logo`, top layer), over the content (after the intro, until
 *   the outro starts), fitted in a square of `LOGO_SIZE` of the frame's short side at the kit's corner;
 * - intro: a video clip at 0 on the main track (`brand-intro`); every clip of every track moves later by its length;
 * - outro: a video clip after the main track's last clip (`brand-outro`), cross-faded in over `OUTRO_FADE` s;
 * - text: the kit's font and primary colour on every text clip; captions: the kit's caption style (the doc has no
 *   caption colour or font field and slice 6 adds none, so captions keep their style's colours);
 * - look: the kit's look on every main-track clip except the intro and outro.
 * Idempotent: the brand clips have fixed ids and are taken out before they go back in, so applying the same kit again
 * changes nothing (no ops). Every op comes with its inverse: `undo` applied to the saved result gives the edit back.
 * A kit only goes on an edit of its own scope: `kitScope` naming another client is refused before anything is read.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { formatClientParam, sameClient, scopeOfRow, type ClientScope } from "@partnersinbiz/pib-plugin-kit";
import type { BrandKitReader } from "../brand-kit.js";
import { REMOVED_STATUSES } from "../board-scope.js";
import { num, table } from "../db.js";
import { StudioError } from "../errors.js";
import { applyOpsAction, defaultProbe, type StartAsset } from "./actions.js";
import { getVideoBrandKit, type KitAsset, type LogoCorner, type VideoBrandKit } from "./brand-kits.js";
import { applyOps, MAX_OPS, type EditOp } from "./ops.js";
import type { ProbeResult } from "./probe.js";
import { getVideoEdit, type EditActor } from "./store.js";
import { clipDuration, editDuration, normalizeEdit, type CaptionStyle, type Clip, type EditDoc, type EditProject, type Track } from "./timeline.js";

export const BRAND_IDS = { logoTrack: "brand-logo", logo: "brand-logo", intro: "brand-intro", outro: "brand-outro" } as const;
export const BRAND_PARTS = ["logo", "intro", "outro", "text", "captions", "look"] as const;
export type BrandPart = (typeof BRAND_PARTS)[number];
/** The logo fits a square this big, as a share of the frame's short side, this far from its corner. */
export const LOGO_SIZE = 0.18;
export const LOGO_MARGIN = 0.04;
export const OUTRO_FADE = 0.5;

/** What to apply, with the facts the ops need (probed sizes and lengths). A part left out is not touched. */
export interface BrandPlan {
  logo?: KitAsset & { width: number; height: number; corner: LogoCorner };
  intro?: KitAsset & { duration: number };
  outro?: KitAsset & { duration: number };
  text?: { font: string | null; color: string | null };
  captionStyle?: CaptionStyle;
  look?: string;
}

const ms = (n: number) => Math.round(n * 1000) / 1000;
const end = (c: Clip) => ms(c.start + clipDuration(c));
const clone = <T>(v: T): T => structuredClone(v);

function bad(message: string, code = "bad_edit"): never {
  throw new StudioError(message, code);
}

/** The transform that puts a `width` x `height` picture at `corner`: overlay scale fits inside W*s x H*s, centred + x/y. */
export function logoTransform(project: Pick<EditProject, "width" | "height">, width: number, height: number, corner: LogoCorner) {
  const { width: W, height: H } = project;
  const side = Math.min(W, H);
  const box = side * LOGO_SIZE;
  const aspect = width / height;
  const w = aspect >= 1 ? box : box * aspect;
  const h = aspect >= 1 ? box / aspect : box;
  const margin = side * LOGO_MARGIN;
  const x = ms((W - w) / 2 - margin);
  const y = ms((H - h) / 2 - margin);
  return { x: corner.endsWith("left") ? -x : x, y: corner.startsWith("top") ? -y : y, scale: ms(Math.max(w / W, h / H)) };
}

/** The ops that apply `plan` to `input`, and the ops that undo them (to run on the result). Pure; throws on a bad result. */
export function brandKitOps(input: unknown, plan: BrandPlan): { ops: EditOp[]; undo: EditOp[]; doc: EditDoc } {
  const before = normalizeEdit(input);
  let doc = before;
  const ops: EditOp[] = [];
  const undo: EditOp[] = [];
  const step = (op: EditOp, inverse: EditOp) => {
    doc = applyOps(doc, [op]);
    ops.push(op);
    undo.unshift(inverse);
  };
  const main = () => doc.tracks.find((t) => t.kind === "video") as Extract<Track, { kind: "video" }> | undefined;
  const clipOf = (id: string) => main()?.clips.find((c) => c.id === id);
  if ((plan.intro || plan.outro) && !main()) bad("This edit has no video track to put the intro or outro on.", "no_video_track");

  // 1. Take out what an earlier apply put in, for each part applied again.
  const logoIndex = doc.tracks.findIndex((t) => t.id === BRAND_IDS.logoTrack);
  const oldLogo = logoIndex >= 0 ? clone(doc.tracks[logoIndex]) : null;
  if (plan.logo && oldLogo) step({ op: "removeTrack", trackId: BRAND_IDS.logoTrack }, { op: "addTrack", track: oldLogo as never, index: logoIndex });
  const oldIntro = clipOf(BRAND_IDS.intro);
  for (const id of [plan.intro ? BRAND_IDS.intro : null, plan.outro ? BRAND_IDS.outro : null]) {
    const old = id && clipOf(id);
    if (old) step({ op: "delete", clipId: old.id }, { op: "addClip", trackId: main()!.id, clip: clone(old) as never });
  }

  // 2. Intro at 0: everything moves by the change in intro length (latest first when moving later, so nothing overlaps).
  if (plan.intro) {
    const shift = ms(plan.intro.duration - (oldIntro ? clipDuration(oldIntro) : 0));
    if (shift) {
      const clips = doc.tracks.flatMap((t) => t.clips as Clip[]).sort((a, b) => (shift > 0 ? b.start - a.start : a.start - b.start));
      for (const c of clips) step({ op: "move", clipId: c.id, start: ms(c.start + shift) }, { op: "move", clipId: c.id, start: c.start });
    }
    const { assetId, version, duration } = plan.intro;
    step({ op: "addClip", trackId: main()!.id, clip: { id: BRAND_IDS.intro, assetId, version, in: 0, out: duration, start: 0 } }, { op: "delete", clipId: BRAND_IDS.intro });
  }

  // 3. Outro after the main track's last clip, cross-faded in (never longer than either clip).
  if (plan.outro) {
    const last = [...main()!.clips].sort((a, b) => end(a) - end(b)).pop();
    const { assetId, version, duration } = plan.outro;
    const fade = last ? ms(Math.min(OUTRO_FADE, duration, clipDuration(last))) : 0;
    const start = last ? ms(end(last) - fade) : 0;
    const clip = { id: BRAND_IDS.outro, assetId, version, in: 0, out: duration, start, ...(fade > 0 ? { transitionIn: { type: "fade", duration: fade } } : {}) };
    step({ op: "addClip", trackId: main()!.id, clip }, { op: "delete", clipId: BRAND_IDS.outro });
  }

  // 4. Logo over the content: from the intro's end to the outro's start (else the edit's end), on the top track.
  if (plan.logo) {
    const intro = clipOf(BRAND_IDS.intro);
    const outro = clipOf(BRAND_IDS.outro);
    const from = intro ? end(intro) : 0;
    const to = outro ? outro.start : editDuration(doc);
    if (to - from < 0.1) bad("There is nothing on the timeline to put the logo over yet.", "empty_edit");
    const { assetId, version, width, height, corner } = plan.logo;
    const clip = { id: BRAND_IDS.logo, assetId, version, in: 0, out: ms(to - from), start: from, transform: logoTransform(doc.project, width, height, corner) };
    const index = logoIndex >= 0 ? logoIndex : doc.tracks.length;
    step({ op: "addTrack", track: { id: BRAND_IDS.logoTrack, kind: "overlay", clips: [clip] }, index }, { op: "removeTrack", trackId: BRAND_IDS.logoTrack });
  }

  // 5. Text, captions and look: only clips that differ get a setProps, its inverse puts the old values back.
  for (const track of doc.tracks) {
    for (const c of track.clips as Clip[]) {
      const props: Record<string, unknown> = {};
      const old: Record<string, unknown> = {};
      const set = (key: string, now: unknown, want: unknown) => {
        if (JSON.stringify(now ?? null) !== JSON.stringify(want)) { props[key] = want; old[key] = now ?? null; }
      };
      if (track.kind === "text" && "text" in c && plan.text) {
        if (plan.text.font) set("font", c.font, plan.text.font);
        if (plan.text.color) set("color", c.color, plan.text.color.toUpperCase());
      }
      if (track.kind === "caption" && "words" in c && plan.captionStyle) set("style", c.style, plan.captionStyle);
      if (track.kind === "video" && "in" in c && "transform" in c && plan.look && c.id !== BRAND_IDS.intro && c.id !== BRAND_IDS.outro) {
        set("look", c.look, { pack: "pib-basic", id: plan.look, intensity: 1 });
      }
      if (Object.keys(props).length) step({ op: "setProps", clipId: c.id, props }, { op: "setProps", clipId: c.id, props: old });
    }
  }

  // Applying the same kit again: the brand clips went out and back in unchanged, so there is nothing to save.
  if (JSON.stringify(doc) === JSON.stringify(before)) return { ops: [], undo: [], doc: before };
  if (ops.length > MAX_OPS) bad(`Applying this brand kit takes ${ops.length} changes; one save takes ${MAX_OPS}.`, "too_many");
  return { ops, undo, doc };
}

export interface ApplyBrandKitDeps {
  probe?: (asset: StartAsset) => Promise<ProbeResult>;
  brandKit?: BrandKitReader;
}

/** The kit asset's row at its version: this company's, not removed, the edit's client's and of `kind`, checked before any probe. */
async function kitAsset(ctx: PluginContext, companyId: string, ref: KitAsset, kind: "image" | "video", scope: ClientScope): Promise<StartAsset> {
  const [row] = await ctx.db.query<{ id: string; kind: string; status: string; client_kind: string | null; client_ref: string | null; version: unknown; r2_key: string }>(
    `SELECT a.id, a.kind, a.status, a.client_kind, a.client_ref, v.version, v.r2_key
     FROM ${table(ctx, "assets")} a JOIN ${table(ctx, "asset_versions")} v ON v.asset_id = a.id AND v.company_id = a.company_id AND v.version = $3
     WHERE a.company_id = $1 AND a.id = $2`,
    [companyId, ref.assetId, ref.version],
  );
  if (!row || REMOVED_STATUSES.has(row.status)) bad(`Asset ${ref.assetId} (version ${ref.version}) of the brand kit is not in this company's Studio library.`, "unknown_asset");
  if (!sameClient(scopeOfRow(row), scope)) bad(`Asset ${ref.assetId} of the brand kit belongs to another client than this video edit.`, "wrong_client");
  if (row.kind !== kind) bad(`Asset ${ref.assetId} of the brand kit is a ${row.kind}, not a${kind === "image" ? "n image" : " video"}.`, "wrong_kind");
  return { id: row.id, kind: row.kind, version: num(row.version), r2Key: row.r2_key, clientKind: row.client_kind, clientRef: row.client_ref, name: "" };
}

const HAS: Record<BrandPart, (k: VideoBrandKit) => boolean> = {
  logo: (k) => Boolean(k.logo), intro: (k) => Boolean(k.intro), outro: (k) => Boolean(k.outro),
  text: (k) => Boolean(k.font || k.colors.primary), captions: (k) => Boolean(k.captionStyle), look: (k) => Boolean(k.look),
};

/**
 * `video-edit-apply-brand-kit`: applies the kit of the edit's own scope at `baseRevision`. Each part (`logo`, `intro`,
 * `outro`, `text`, `captions`, `look`) is applied when the kit has it, unless set to false; true for a part the kit
 * lacks is refused. `dryRun` returns the ops and their undo without saving.
 */
export async function applyBrandKitAction(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: EditActor, deps: ApplyBrandKitDeps = {}) {
  const base = Number(params.baseRevision);
  if (!Number.isInteger(base) || base < 1) bad("baseRevision is required: the revision these changes start from.");
  const edit = await getVideoEdit(ctx, companyId, String(params.editId ?? "").trim());
  if (edit.revision !== base) throw new StudioError(`Someone saved this video edit since you opened it (now revision ${edit.revision}). Reload to see their changes.`, "edit_conflict");
  const scope = (edit.client ? { kind: String(edit.client.kind), id: edit.client.id } : null) as ClientScope;
  const key = scope ? formatClientParam(scope) : "own";
  const kitScope = params.kitScope === undefined || params.kitScope === null ? key : String(params.kitScope).trim();
  if (kitScope !== key) bad(`The brand kit of ${kitScope} can't go on this edit, which is ${key === "own" ? "own work" : `for ${key}`}: a kit only goes on its own scope's edits.`, "wrong_client");

  const { kit } = await getVideoBrandKit(ctx, companyId, { scope, client: null }, deps.brandKit);
  const parts: BrandPart[] = [];
  const skipped: BrandPart[] = [];
  for (const part of BRAND_PARTS) {
    const flag = params[part];
    if (flag !== undefined && flag !== null && typeof flag !== "boolean") bad(`${part} must be true or false.`);
    if (flag === true && !HAS[part](kit)) bad(`The brand kit of ${key} has no ${part}; add it to the kit first.`, "brand_kit_incomplete");
    if (flag ?? HAS[part](kit)) parts.push(part);
    else skipped.push(part);
  }
  if (!parts.length) bad(`The brand kit of ${key} has nothing to apply; fill it in with video-edit-brand-kit first.`, "brand_kit_empty");

  const probe = deps.probe ?? defaultProbe(ctx, companyId);
  const plan: BrandPlan = {};
  if (parts.includes("logo")) {
    const p = await probe(await kitAsset(ctx, companyId, kit.logo!, "image", scope));
    if (!p.width || !p.height) bad(`Studio couldn't read the size of the logo ${kit.logo!.assetId}.`, "unknown_asset");
    plan.logo = { ...kit.logo!, width: p.width, height: p.height, corner: kit.logoCorner ?? "top-right" };
  }
  for (const part of ["intro", "outro"] as const) {
    if (!parts.includes(part)) continue;
    const p = await probe(await kitAsset(ctx, companyId, kit[part]!, "video", scope));
    const duration = Math.floor(p.durationSec * 1000) / 1000;
    if (!p.hasVideo || !(duration > 0)) bad(`The ${part} ${kit[part]!.assetId} has no picture Studio can use.`, "unknown_asset");
    plan[part] = { ...kit[part]!, duration };
  }
  if (parts.includes("text")) plan.text = { font: kit.font, color: kit.colors.primary };
  if (parts.includes("captions")) plan.captionStyle = kit.captionStyle!;
  if (parts.includes("look")) plan.look = kit.look!;

  const { ops, undo, doc } = brandKitOps(edit.doc, plan);
  const summary = { kitScope: key, applied: parts, skipped };
  if (params.dryRun === true || !ops.length) return { editId: edit.id, revision: edit.revision, ops, undo, duration: editDuration(doc), brandKit: summary };
  const saved = await applyOpsAction(ctx, companyId, { editId: edit.id, baseRevision: base, ops }, actor);
  ctx.logger.info("Studio brand kit applied", { companyId, editId: edit.id, ...summary, ops: ops.length, by: actor.agentId ?? actor.userId ?? null });
  return { ...saved, ops, undo, brandKit: summary };
}
