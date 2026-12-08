/**
 * Server-side 1080p MP4 renderer for Studio's parametric Motion Graphics Engine (`video-edit-motion-card`).
 * Zero external API spend: renders frames from `renderMotionSvg` into crisp H.264 MP4 via headless Chromium
 * (loading Studio's exact bundled SIL OFL TTFs) or `rsvg-convert` / `ffmpeg` SVG fallback, stores the clip
 * in R2 (`source = 'motion'`), and optionally places it straight on the edit timeline.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { scopeOfRow } from "@partnersinbiz/pib-plugin-kit";
import { recordStoredAsset } from "../assets.js";
import { StudioConfig } from "../config.js";
import { StudioError } from "../errors.js";
import type { LayoutFont } from "../layout.js";
import type { ResolvedScope } from "../scope.js";
import { assertOwnKey, assetKey, putObject, sha256Hex, type PrivateBucket } from "../storage.js";
import { applyOpsAction } from "./actions.js";
import { getVideoBrandKit } from "./brand-kits.js";
import { FONT_IDS, FONTS, fontsDir } from "./fonts.js";
import { MOTION_TEMPLATE_IDS, MOTION_TEMPLATES, renderMotionSvg, type MotionTemplateId } from "./motion-cards.js";
import { DEFAULT_MOTION_STYLE, FACECAM_SLOT_IDS, facecamSlotPlacement, MOTION_BACKGROUND_IDS, MOTION_CARD_IDS, MOTION_PALETTE_IDS, type FacecamSlotId, type MotionBackgroundId, type MotionCardId, type MotionPaletteId, type MotionStyle } from "./motion-style.js";
import { getVideoEdit, type EditActor } from "./store.js";
import { clipDuration, SIZES, type SizePreset } from "./timeline.js";
import { withRenderWorkdir } from "./workdir.js";

const execFileAsync = promisify(execFile);
const ms = (n: number) => Math.round(n * 1000) / 1000;

/** Finds an installed Chromium/Chrome binary (env override, system Chrome, `/opt/pib-browser`, Playwright, or Hermes tools). */
export function findChromiumBinary(): string | null {
  const envBin = process.env.PIB_STUDIO_CHROMIUM_BIN;
  if (envBin && existsSync(envBin)) return envBin;
  const fixed = [
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  for (const p of fixed) if (existsSync(p)) return p;
  const roots = ["/opt/pib-browser/ms-playwright", join(homedir(), ".cache/ms-playwright"), join(homedir(), ".hermes/tools")];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const dirs = readdirSync(root).filter((d) => d.startsWith("chromium")).sort().reverse();
    for (const d of dirs) {
      for (const rel of ["chrome-linux64/chrome", "chrome-linux/chrome", "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing", "chrome-mac/Chromium.app/Contents/MacOS/Chromium"]) {
        const full = join(root, d, rel);
        if (existsSync(full)) return full;
      }
    }
  }
  return null;
}

/** Builds `@font-face` rules embedding only the TTFs used by this card as base64 data URIs (works reliably in headless Chromium & SVG). */
export function bundledFontCss(needed: readonly LayoutFont[] = FONT_IDS, dir = fontsDir()): string {
  const unique = [...new Set(needed)];
  return unique.flatMap((id) => {
    const f = FONTS[id];
    const regB64 = readFileSync(join(dir, f.regular)).toString("base64");
    const boldB64 = readFileSync(join(dir, f.bold)).toString("base64");
    return [
      `@font-face{font-family:'${f.family}';font-weight:400;src:url('data:font/ttf;base64,${regB64}') format('truetype');}`,
      `@font-face{font-family:'${f.family}';font-weight:700;src:url('data:font/ttf;base64,${boldB64}') format('truetype');}`,
    ];
  }).join("\n");
}

async function rasterizeSvgFrame(svgPath: string, pngPath: string, width: number, height: number, chromium: string | null): Promise<void> {
  // Prefer Chromium when present so embedded @font-face TTFs, feTurbulence grain & drop shadows render pixel-exact.
  if (chromium) {
    await execFileAsync(
      chromium,
      ["--headless=new", "--disable-gpu", "--no-sandbox", `--window-size=${width},${height}`, `--screenshot=${pngPath}`, `file://${svgPath}`],
      { timeout: 20_000 },
    );
    return;
  }
  try {
    await execFileAsync("rsvg-convert", ["-w", String(width), "-h", String(height), "-o", pngPath, svgPath], { timeout: 15_000 });
    return;
  } catch { /* fall through */ }
  await execFileAsync("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", "-i", svgPath, "-vf", `scale=${width}:${height}`, "-frames:v", "1", pngPath], { timeout: 20_000 });
}

export interface MotionRenderDeps {
  bucket?: (ctx: PluginContext, companyId: string) => Promise<PrivateBucket>;
  /** Tests can supply a fast fake MP4 renderer instead of invoking Chromium/FFmpeg. */
  renderMp4?: (opts: { template: MotionTemplateId; style: MotionStyle; data: Record<string, unknown>; size: SizePreset; duration: number; fps: number }) => Promise<Uint8Array<ArrayBuffer>>;
}

/**
 * Renders a parametric motion card to a real H.264 MP4.
 * Renders the animated entrance (first ~65% at 15 fps stepped smoothly to 30 fps) and holds the settled end frame
 * cleanly so a 4-second 1080p card renders in ~3-6 seconds on CPU with crisp vector edges.
 */
export async function renderMotionCardMp4(opts: {
  template: MotionTemplateId;
  style: MotionStyle;
  data: Record<string, unknown>;
  size: SizePreset;
  duration: number;
  fps: number;
  fontsDir?: string;
}): Promise<Uint8Array<ArrayBuffer>> {
  const { width, height } = SIZES[opts.size];
  const animFps = 15;
  const animDuration = Math.min(opts.duration, Math.max(1.4, opts.duration * 0.65));
  const animFrames = Math.max(12, Math.round(animDuration * animFps));
  const holdDuration = Math.max(0, ms(opts.duration - animFrames / animFps));
  const chromium = findChromiumBinary();
  let fontCss = "";
  try {
    const needed: LayoutFont[] = [opts.style.headingFont, opts.style.bodyFont, ...(opts.template === "ui-callout" ? (["mono"] as const) : [])];
    fontCss = bundledFontCss(needed, opts.fontsDir);
  } catch { fontCss = ""; }

  return withRenderWorkdir(`motion-${randomUUID().slice(0, 8)}`, 10 * 1024 * 1024, async (dir) => {
    const framesDir = join(dir, "frames");
    await mkdir(framesDir, { recursive: true });
    // Render keyframes concurrently in small batches of 4 to stay well within host memory/CPU limits.
    const batchSize = 4;
    for (let start = 0; start < animFrames; start += batchSize) {
      const slice = Array.from({ length: Math.min(batchSize, animFrames - start) }, (_, j) => start + j);
      await Promise.all(
        slice.map(async (i) => {
          const progress = animFrames <= 1 ? 1 : i / (animFrames - 1);
          const svg = renderMotionSvg({ template: opts.template, style: opts.style, data: opts.data, size: opts.size, progress, fontCss });
          const numStr = String(i).padStart(4, "0");
          const svgPath = join(framesDir, `f_${numStr}.svg`);
          const pngPath = join(framesDir, `f_${numStr}.png`);
          await writeFile(svgPath, svg, "utf8");
          await rasterizeSvgFrame(svgPath, pngPath, width, height, chromium);
          await rm(svgPath, { force: true });
        }),
      );
    }
    const outPath = join(dir, "motion.mp4");
    const vf = holdDuration > 0
      ? `tpad=stop_mode=clone:stop_duration=${holdDuration},fps=${opts.fps},format=yuv420p`
      : `fps=${opts.fps},format=yuv420p`;
    await execFileAsync(
      "ffmpeg",
      [
        "-y", "-hide_banner", "-loglevel", "error",
        "-framerate", String(animFps),
        "-i", join(framesDir, "f_%04d.png"),
        "-vf", vf,
        "-t", String(opts.duration),
        "-c:v", "libx264", "-profile:v", "high", "-preset", "fast", "-crf", "18",
        "-movflags", "+faststart",
        outPath,
      ],
      { timeout: 60_000 },
    );
    return new Uint8Array(await readFile(outPath)) as Uint8Array<ArrayBuffer>;
  });
}

function mergeStyle(base: MotionStyle, raw: unknown): MotionStyle {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  const s = raw as Record<string, unknown>;
  const pick = <T extends string>(val: unknown, allowed: readonly T[], fb: T): T => (typeof val === "string" && (allowed as readonly string[]).includes(val) ? (val as T) : fb);
  const accentOverride = typeof s.accentOverride === "string" && /^#[0-9a-f]{6}$/i.test(s.accentOverride) ? s.accentOverride.toUpperCase() : base.accentOverride ?? null;
  return {
    palette: pick(s.palette, MOTION_PALETTE_IDS, base.palette),
    background: pick(s.background, MOTION_BACKGROUND_IDS, base.background),
    card: pick(s.card, MOTION_CARD_IDS, base.card),
    headingFont: pick(s.headingFont, FONT_IDS, base.headingFont) as LayoutFont,
    bodyFont: pick(s.bodyFont, FONT_IDS, base.bodyFont) as LayoutFont,
    facecamSlot: pick(s.facecamSlot, FACECAM_SLOT_IDS, base.facecamSlot),
    accentOverride,
  };
}

/**
 * `video-edit-motion-card`: renders a parametric 1080p SVG motion-graphic clip into Studio Library at $0 credits.
 * Uses the scope's saved Brand Kit Style Lab defaults when not overridden, optionally places it onto an edit's
 * timeline, and returns the exact `facecamPlacement` transform to seat a talking-head PiP clip.
 */
export async function motionCardAction(
  ctx: PluginContext,
  companyId: string,
  where: ResolvedScope,
  params: Record<string, unknown>,
  actor: EditActor,
  meta: { projectId: string | null; issueId: string | null },
  deps: MotionRenderDeps = {},
) {
  const template = params.template as MotionTemplateId;
  if (typeof template !== "string" || !(MOTION_TEMPLATE_IDS as readonly string[]).includes(template)) {
    throw new StudioError(`template must be one of ${MOTION_TEMPLATE_IDS.join(", ")}.`, "bad_edit");
  }
  const tplMeta = MOTION_TEMPLATES.find((t) => t.id === template)!;
  const duration = params.duration === undefined || params.duration === null ? tplMeta.defaultDuration : Number(params.duration);
  if (!Number.isFinite(duration) || duration < 1 || duration > 15) throw new StudioError("duration must be between 1 and 15 seconds.", "bad_edit");
  const size = (typeof params.size === "string" && Object.hasOwn(SIZES, params.size) ? params.size : "16:9") as SizePreset;
  const data = params.data && typeof params.data === "object" && !Array.isArray(params.data)
    ? (params.data as Record<string, unknown>)
    : tplMeta.sampleData;

  // Inherit the scope's Video Brand Kit motionStyle (plus primary/accent colour if set) as default.
  const kitView = await getVideoBrandKit(ctx, companyId, where).catch(() => null);
  const kitStyle: MotionStyle = {
    ...DEFAULT_MOTION_STYLE,
    ...(kitView?.kit.font ? { headingFont: kitView.kit.font } : {}),
    ...(kitView?.kit.colors.accent ? { accentOverride: kitView.kit.colors.accent } : {}),
    ...(kitView?.kit.motionStyle ?? {}),
  };
  const style = mergeStyle(kitStyle, {
    ...(params.style && typeof params.style === "object" ? (params.style as Record<string, unknown>) : {}),
    ...(params.facecamSlot !== undefined ? { facecamSlot: params.facecamSlot } : {}),
  });

  const editId = typeof params.editId === "string" && params.editId.trim() ? params.editId.trim() : null;
  const edit = editId ? await getVideoEdit(ctx, companyId, editId) : null;
  const effectiveSize = edit ? edit.doc.project.size : size;
  const effectiveFps = edit ? edit.doc.project.fps : 30;
  const effectiveScope = edit ? scopeOfRow({ client_kind: edit.client ? String(edit.client.kind) : null, client_ref: edit.client?.id ?? null }) : where.scope;

  const bytes = await (deps.renderMp4 ?? renderMotionCardMp4)({
    template,
    style,
    data,
    size: effectiveSize,
    duration: ms(duration),
    fps: effectiveFps,
  });

  const assetId = randomUUID();
  const key = assetKey(companyId, effectiveScope, assetId, 1, "mp4");
  assertOwnKey(companyId, key);
  const bucket = await (deps.bucket ? deps.bucket(ctx, companyId) : new StudioConfig(ctx, companyId).bucket());
  await putObject(bucket, companyId, key, bytes, "video/mp4");
  const name = (typeof params.name === "string" && params.name.trim() ? params.name.trim() : `Motion: ${tplMeta.label}`).slice(0, 200);
  await recordStoredAsset(ctx, {
    id: assetId,
    companyId,
    scope: effectiveScope,
    clientName: edit?.client?.name ?? where.client?.name ?? null,
    projectId: edit?.projectId ?? meta.projectId,
    issueId: meta.issueId,
    name,
    source: "motion",
    sourceRef: `motion:${assetId}`,
    mime: "video/mp4",
    key,
    size: bytes.byteLength,
    sha256: sha256Hex(bytes),
  });

  const facecamPlacement = facecamSlotPlacement(effectiveSize, style.facecamSlot);
  let placed: { editId: string; revision: number; trackId: string; clipId: string; at: number } | null = null;
  if (edit && params.baseRevision !== undefined && params.baseRevision !== null) {
    const base = Number(params.baseRevision);
    const at = params.at === undefined || params.at === null ? 0 : Number(params.at);
    const trackKind = params.trackKind === "video" ? "video" : "overlay";
    const existingTrack = edit.doc.tracks.find((t) => t.kind === trackKind && t.clips.every((c) => c.start >= at + duration || c.start + clipDuration(c) <= at));
    const ops: Array<Record<string, unknown>> = [];
    const usedTrackIds = new Set(edit.doc.tracks.map((t) => t.id));
    let trackId = existingTrack?.id ?? (trackKind === "video" ? "video" : "motion");
    if (!existingTrack) {
      let n = 1;
      while (usedTrackIds.has(trackId)) trackId = `motion-${++n}`;
      ops.push({ op: "addTrack", track: { id: trackId, kind: trackKind, clips: [] } });
    }
    const usedClipIds = new Set(edit.doc.tracks.flatMap((t) => t.clips.map((c) => c.id)));
    let clipId = `mg-${template}`;
    let k = 1;
    while (usedClipIds.has(clipId)) clipId = `mg-${template}-${++k}`;
    ops.push({
      op: "addClip",
      trackId,
      clip: {
        id: clipId,
        assetId,
        version: 1,
        in: 0,
        out: ms(duration),
        start: ms(at),
        ...(data.chromaBg === true && trackKind === "overlay" ? { chromaKey: { color: "#00FF00", similarity: 0.25, blend: 0.08, spill: 0.2 } } : {}),
      },
    });
    const saved = await applyOpsAction(ctx, companyId, { editId: edit.id, baseRevision: base, ops }, actor);
    placed = { editId: edit.id, revision: saved.revision, trackId, clipId, at: ms(at) };
  }

  return {
    assetId,
    version: 1,
    name,
    template,
    style,
    size: effectiveSize,
    durationSec: ms(duration),
    bytes: bytes.byteLength,
    creditsUsed: 0,
    facecamPlacement,
    placed,
  };
}
