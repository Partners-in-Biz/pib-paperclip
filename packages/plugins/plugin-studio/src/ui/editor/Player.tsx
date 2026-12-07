/**
 * Preview player (PAR-8314, multi-clip PAR-8319): plays the edit live from the clips' signed preview URLs (the same
 * links the Library uses; media never goes through RPC). `preview-plan.ts` says what shows at the playhead. Two
 * `<video>` slots take turns: one shows the current clip (playbackRate = speed, volume and fades applied) while the
 * other preloads the next clip at its in point, so a hand-over is a swap, not a load. A gap shows black. While playing,
 * a clock drives the playhead (so gaps play too); the showing video is re-seeked only when it drifts.
 * Transitions and keyframes (PAR-8449): inside a transition window both slots play, each in a layer styled by the plan
 * (`PreviewLayers`); the clip inside each layer is placed by its keyframes.
 * Overlay tracks (PAR-10166): each overlay clip under the playhead gets its own `<video>` (`OverlayClip`) above the base,
 * with CSS `mix-blend-mode` for its blend mode and a rounded, bordered picture for its frame. A keyed clip (PAR-10167)
 * draws through `ChromaLayer` (WebGL); without WebGL it plays unkeyed under a "preview without key" label.
 */
import { useEffect, useId, useMemo, useReducer, useRef, useState, useSyncExternalStore } from "react";
import { useHostContext } from "@paperclipai/plugin-sdk/ui";
import { Button } from "@partnersinbiz/pib-plugin-ui";
import type { EditorStore } from "./editor-store.js";
import { useStickerBase } from "./sticker-base.js";
import { overlayAssetIds, overlaySourceUrl } from "./sticker-url.js";
import { assignSlots, blendCss, buildPreviewPlan, clipTransform, containBox, frameAt, layerFrame, overlaysAt, previewGrade, type PreviewFrame, type PreviewGrade, type PreviewLayer, type PreviewSlots } from "./preview-plan.js";
import { usePreviewUrls } from "../previews.js";
import { Overlay } from "./Overlay.js";
import { EffectFilter } from "./EffectFilter.js";
import { effectPixels } from "./effect-filter.js";
import { ChromaLayer, NoKeyLabel, type ChromaStatus } from "./ChromaLayer.js";
import { eyedropper, sampleVideo } from "./eyedropper.js";
import { audioClips, audioFrameAt, audioMute, audioWindow } from "./audio-track.js";

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
/** Seconds the playing video may drift from the clock before it is re-seeked. */
const DRIFT = 0.3;
/** Seconds a paused video may be off its frame before it is re-seeked. */
const STILL = 0.04;
/** A playhead jump this big while playing is a scrub: the clock restarts from it. */
const SCRUB = 0.05;

export function Player({ store }: { store: EditorStore }) {
  const host = useHostContext();
  const companyId = host.companyId ?? "";
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const { doc, playhead } = state;
  const plan = useMemo(() => buildPreviewPlan(doc), [doc]);
  const byId = useMemo(() => new Map(plan.segments.map((s) => [s.clipId, s])), [plan]);
  const end = plan.end;
  const frame = frameAt(plan, playhead);
  const overlays = overlaysAt(plan, playhead);
  // Audio clips near the playhead get an <audio> element (PAR-8322); their assets' links load with the video's.
  const audioNear = audioWindow(doc, playhead);
  const allAudio = useMemo(() => audioClips(doc), [doc]);
  const previews = usePreviewUrls(companyId, [...new Set([...plan.segments.map((s) => s.assetId), ...overlayAssetIds(plan.overlays), ...allAudio.map((a) => a.clip.assetId)])]);
  useSyncExternalStore(audioMute.subscribe, audioMute.getSnapshot, audioMute.getSnapshot);
  const picking = useSyncExternalStore(eyedropper.subscribe, eyedropper.getState, eyedropper.getState).clipId;
  const [playing, setPlaying] = useState(false);
  const aspect = doc ? `${doc.project.width} / ${doc.project.height}` : "16 / 9";

  const videos = useRef<[HTMLVideoElement | null, HTMLVideoElement | null]>([null, null]);
  const slotRef = useRef<PreviewSlots>({ slots: [null, null], active: 0 });
  // assignSlots is idempotent, so a repeated render (StrictMode) lands on the same slots.
  // Inside a transition the outgoing clip still shows, so it keeps the other slot instead of the next clip.
  const outgoing = frame.layers.find((l) => l.segment !== frame.segment)?.segment ?? null;
  slotRef.current = assignSlots(slotRef.current, frame.segment, outgoing ?? frame.next);
  const { slots, active } = slotRef.current;
  const live = useRef({ plan, error: previews.error });
  live.current = { plan, error: previews.error };

  // A slot's new src resets its position when the load starts, so seeks wait for metadata; this re-syncs then.
  const [, resync] = useReducer((n: number) => n + 1, 0);

  // After every render: each showing slot plays (or holds) its frame; an idle slot is paused and muted on its in point.
  useEffect(() => {
    for (const i of [0, 1] as const) {
      const v = videos.current[i];
      const seg = slots[i] ? byId.get(slots[i]!) : undefined;
      if (!v || !seg) continue;
      if (v.playbackRate !== seg.speed) v.playbackRate = seg.speed;
      const ready = v.readyState >= 1 && !v.seeking;
      const layer = frame.layers.find((l) => l.segment.clipId === seg.clipId);
      if (layer) {
        v.muted = false;
        v.volume = layer.volume;
        if (ready && Math.abs(v.currentTime - layer.sourceTime) > (playing ? DRIFT : STILL)) v.currentTime = layer.sourceTime;
        if (playing && v.paused) void v.play().catch(() => undefined);
        if (!playing && !v.paused) v.pause();
      } else {
        v.muted = true;
        if (!v.paused) v.pause();
        if (ready && Math.abs(v.currentTime - seg.in) > STILL) v.currentTime = seg.in;
      }
    }
  });

  // Audio clips: the one(s) under the playhead play (volume and fades applied, track mute honoured); the rest wait.
  const audios = useRef(new Map<string, HTMLAudioElement>());
  useEffect(() => {
    for (const { trackId, clip } of audioNear) {
      const a = audios.current.get(clip.id);
      if (!a) continue;
      const f = audioFrameAt(clip, playhead);
      if (a.playbackRate !== clip.speed) a.playbackRate = clip.speed;
      a.muted = !f || audioMute.isMuted(trackId);
      if (!f) {
        if (!a.paused) a.pause();
        continue;
      }
      a.volume = f.volume;
      const ready = a.readyState >= 1 && !a.seeking;
      if (ready && Math.abs(a.currentTime - f.sourceTime) > (playing ? DRIFT : STILL)) a.currentTime = f.sourceTime;
      if (playing && a.paused) void a.play().catch(() => undefined);
      if (!playing && !a.paused) a.pause();
    }
  });

  // Playing: a clock moves the playhead. It holds while the showing video buffers and follows a scrub made mid-play.
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let base = store.getState().playhead;
    let at = performance.now();
    let last = base;
    const tick = (now: number) => {
      const { plan: p, error } = live.current;
      const current = store.getState().playhead;
      const f = frameAt(p, current);
      const v = f.segment ? videos.current[slotRef.current.active] : null;
      const buffering = !!f.segment && !error && (!v || (!v.error && (v.seeking || v.readyState < 3)));
      if (buffering || Math.abs(current - last) > SCRUB) {
        base = current;
        at = now;
      }
      const t = base + (now - at) / 1000;
      if (t >= p.end) {
        store.setPlayhead(Math.max(0, p.end - 0.001));
        setPlaying(false);
        return;
      }
      last = t;
      store.setPlayhead(t);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, store]);

  const toggle = () => {
    if (playing) {
      setPlaying(false);
      return;
    }
    const restart = end > 0 && playhead >= end - 0.01;
    if (restart) store.setPlayhead(0);
    // Start the showing video inside the click, so the browser lets it play with sound.
    const v = videos.current[active];
    if (!restart && frame.segment && v) void v.play().catch(() => undefined);
    setPlaying(true);
  };

  const urlOf = (i: 0 | 1) => {
    const seg = slots[i] ? byId.get(slots[i]!) : undefined;
    return seg ? previews.urls[seg.assetId] : undefined;
  };
  const hasClips = plan.segments.length > 0;
  const message = !hasClips ? "Nothing to play yet." : frame.segment && !previews.urls[frame.segment.assetId] ? (previews.error ?? "Loading the video…") : null;

  const activeClip = useMemo(() => {
    if (!doc) return null;
    const id = state.selectedClipId ?? frame.segment?.clipId ?? null;
    if (!id) return null;
    for (const tr of doc.tracks) {
      if (tr.kind !== "video" && tr.kind !== "overlay") continue;
      for (const c of tr.clips) if (c.id === id) return c;
    }
    return null;
  }, [doc, state.selectedClipId, frame.segment?.clipId]);

  const fillOrFit = (mode: "fill" | "fit") => {
    if (!doc || !activeClip || state.busy) return;
    if (mode === "fit") {
      void store.applyOps([{ op: "setProps", clipId: activeClip.id, props: { transform: { ...activeClip.transform, scale: 1, x: 0, y: 0 } } }]);
      return;
    }
    const v = videos.current[active];
    const vw = v?.videoWidth || 1920;
    const vh = v?.videoHeight || 1080;
    const pw = doc.project.width || 1080;
    const ph = doc.project.height || 1920;
    const srcRatio = vw / Math.max(1, vh);
    const projRatio = pw / Math.max(1, ph);
    const coverScale = Math.min(10, Math.max(1, Math.round(Math.max(projRatio / srcRatio, srcRatio / projRatio) * 100) / 100));
    void store.applyOps([{ op: "setProps", clipId: activeClip.id, props: { transform: { ...activeClip.transform, scale: coverScale, x: 0, y: 0 } } }]);
  };

  const quickBtn = (on: boolean) =>
    ({
      padding: "4px 9px",
      borderRadius: 999,
      fontSize: 11,
      fontWeight: 500,
      cursor: on ? "pointer" : "default",
      opacity: on ? 1 : 0.45,
      border: "1px solid rgba(255,255,255,0.16)",
      background: "rgba(255,255,255,0.05)",
      color: "inherit",
      whiteSpace: "nowrap" as const,
    }) as const;

  return (
    <section aria-label="Player" data-editor-panel="player" data-preview-clip={frame.segment?.clipId ?? frame.kind} style={{ display: "grid", gap: 10, minWidth: 0, background: "radial-gradient(circle at 50% 30%, rgba(139,92,246,0.08), rgba(0,0,0,0.45) 70%)", border: "1px solid rgba(255,255,255,0.1)", borderRadius: 12, padding: 14 }}>
      {doc ? (
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
            {(["9:16", "16:9", "1:1", "4:5"] as const).map((sz) => (
              <button
                key={sz}
                type="button"
                data-canvas-aspect={sz}
                aria-pressed={doc.project.size === sz}
                disabled={state.busy || doc.project.size === sz}
                onClick={() => void store.applyOps([{ op: "setProject", size: sz }])}
                style={{
                  ...quickBtn(!state.busy),
                  background: doc.project.size === sz ? "rgba(139,92,246,0.36)" : "rgba(255,255,255,0.04)",
                  border: doc.project.size === sz ? "1px solid rgba(167,139,250,0.8)" : "1px solid rgba(255,255,255,0.12)",
                  fontWeight: doc.project.size === sz ? 600 : 400,
                }}
              >
                {sz}
              </button>
            ))}
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
            <button type="button" data-canvas-fill disabled={!activeClip || state.busy} onClick={() => fillOrFit("fill")} title="Scale clip to fill the canvas with no black bars" style={quickBtn(Boolean(activeClip) && !state.busy)}>
              Fill frame
            </button>
            <button type="button" data-canvas-fit disabled={!activeClip || state.busy} onClick={() => fillOrFit("fit")} title="Reset clip scale to fit inside the canvas" style={quickBtn(Boolean(activeClip) && !state.busy)}>
              Fit frame
            </button>
            <button type="button" data-canvas-reframe disabled={!activeClip || state.busy} onClick={() => activeClip && void store.reframe({ clipId: activeClip.id })} title="Smart AI reframe to keep the subject centered" style={quickBtn(Boolean(activeClip) && !state.busy)}>
              Auto-reframe
            </button>
          </div>
        </div>
      ) : null}
      <div style={{ position: "relative", width: "100%", maxWidth: doc?.project.size === "16:9" ? 680 : 340, maxHeight: "52vh", aspectRatio: aspect, margin: "0 auto", borderRadius: 10, overflow: "hidden", background: hasClips ? "black" : "rgba(127,127,127,0.12)", border: "1px solid rgba(255,255,255,0.12)", boxShadow: "0 14px 40px rgba(0,0,0,0.5)", display: "grid", placeItems: "center", minWidth: 0 }}>
        <PreviewLayers frame={frame} overlays={overlays} overlayUrls={previews.urls} playing={playing} slots={slots} urls={[urlOf(0), urlOf(1)]} project={doc?.project ?? { width: 16, height: 9 }} setVideo={(i, el) => { videos.current[i] = el; }} onLoaded={resync} />
        {audioNear.map(({ clip }) => {
          const src = previews.urls[clip.assetId];
          return src ? (
            <audio key={clip.id} ref={(el) => { if (el) audios.current.set(clip.id, el); else audios.current.delete(clip.id); }} src={src} data-audio-clip={clip.id} preload="auto" onLoadedMetadata={resync} />
          ) : null;
        })}
        <Overlay store={store} />
        {picking ? (
          <div data-eyedropper-catcher role="button" aria-label="Pick the key colour from the preview" style={{ position: "absolute", inset: 0, zIndex: 60, cursor: "crosshair", outline: "2px solid currentColor", outlineOffset: -2 }}
            onClick={(e) => {
              const v = e.currentTarget.parentElement?.querySelector<HTMLVideoElement>(`video[data-clip-id="${CSS.escape(picking)}"]`);
              eyedropper.finish(v ? sampleVideo(v, e.clientX, e.clientY) : { error: "That clip is not showing at the playhead. Move the playhead onto it." });
            }} />
        ) : null}
        {message ? <div style={{ position: "relative", zIndex: 6, padding: 12, textAlign: "center", opacity: 0.7, color: hasClips ? "white" : undefined }}>{message}</div> : null}
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0, background: "rgba(0,0,0,0.3)", padding: "8px 10px", borderRadius: 9, border: "1px solid rgba(255,255,255,0.08)" }}>
        <Button onClick={toggle} disabled={end <= 0}>{playing ? "Pause" : "Play"}</Button>
        <input
          type="range"
          aria-label="Playhead"
          min={0}
          max={end || 0}
          step={0.01}
          value={Math.min(playhead, end || 0)}
          disabled={end <= 0}
          onChange={(e) => store.setPlayhead(Number(e.target.value))}
          style={{ flex: "1 1 auto", minWidth: 0, accentColor: "#8b5cf6" }}
        />
        <span style={{ fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", fontSize: 12, opacity: 0.85 }}>{fmt(playhead)} / {fmt(end)}</span>
      </div>
    </section>
  );
}

/**
 * The picture (PAR-8449): per slot a frame-sized layer carrying the transition look (opacity, clip-path, transform), the
 * clip inside it placed by its keyframes (offset, scale, rotation, opacity x fade); the fadeblack/fadewhite matte sits
 * between the two layers. Stacked with z-index in the plan's paint order, below the text overlay.
 */
export function PreviewLayers({ frame, overlays = [], overlayUrls = {}, playing = false, slots, urls, project, setVideo, onLoaded }: {
  frame: PreviewFrame;
  /** Overlay-track layers showing now (`overlaysAt`) and the preview links by asset id. */
  overlays?: readonly PreviewLayer[];
  overlayUrls?: Readonly<Record<string, string | undefined>>;
  playing?: boolean;
  slots: readonly (string | null)[];
  urls: readonly (string | undefined)[];
  project: { width: number; height: number };
  setVideo?: (i: 0 | 1, el: HTMLVideoElement | null) => void;
  onLoaded?: () => void;
}) {
  const stickerBase = useStickerBase();
  // Looks and adjust (PAR-10159): the filter works in the element's CSS px, so it needs the box and each source's size.
  const box = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });
  const [sources, setSources] = useState<[Size | null, Size | null]>([null, null]);
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setSize((s) => (s.width === el.clientWidth && s.height === el.clientHeight ? s : { width: el.clientWidth, height: el.clientHeight })));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const filterId = `pg${useId().replace(/[^\w-]/g, "")}`;
  const loaded = (i: 0 | 1, v: HTMLVideoElement) => {
    const s = { width: v.videoWidth, height: v.videoHeight };
    setSources((prev) => (prev[i]?.width === s.width && prev[i]?.height === s.height ? prev : (i ? [prev[0], s] : [s, prev[1]])));
    onLoaded?.();
  };
  return (
    <div ref={box} data-preview-layers style={{ position: "absolute", inset: 0, isolation: "isolate", background: overlays.length ? "black" : undefined }}>
      {([0, 1] as const).map((i) => {
        const at = frame.layers.findIndex((l) => l.segment.clipId === slots[i]);
        const layer = at >= 0 ? frame.layers[at] : null;
        const grade = layer && size.width > 0 ? previewGrade(layer.segment, size, sources[i]) : null;
        // Effects (PAR-10177): zoom and shake ride the clip's transform; rgbSplit, blurIn and flash filter the whole frame
        // (the render applies them after the clip is placed on it), so the filter sits on the frame-sized layer.
        const frameBox = containBox(size, project);
        const display = project.width > 0 ? frameBox.width / project.width : 0;
        const fx = layer && size.width > 0 ? effectPixels(layer.fx, display) : null;
        return urls[i] ? (
          <div key={i} data-preview-layer={i} data-effects={fx ? "true" : undefined} style={{ position: "absolute", inset: 0, overflow: "hidden", zIndex: layer ? 1 + 2 * at : 0, opacity: layer ? layer.opacity : 0, clipPath: layer?.clipPath ?? undefined, transform: layer?.transform ?? undefined, filter: fx ? `url(#${filterId}-${i}fx)` : undefined }}>
            {fx ? <EffectFilter id={`${filterId}-${i}fx`} region={frameBox} fx={fx} opaque /> : null}
            {grade ? <GradeFilter id={`${filterId}-${i}`} grade={grade} /> : null}
            <video
              ref={(el) => setVideo?.(i, el)}
              src={urls[i]}
              data-preview-slot={i}
              data-clip-id={slots[i] ?? ""}
              data-showing={layer ? "true" : "false"}
              data-graded={grade ? "true" : undefined}
              playsInline
              muted={!layer}
              preload="auto"
              onLoadedMetadata={(e) => loaded(i, e.currentTarget)}
              onSeeked={onLoaded}
              style={{ position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "contain", display: "block", opacity: layer ? layer.alpha : 0, transform: layer ? clipTransform(layer, project, display) : undefined, filter: grade ? `url(#${filterId}-${i})` : undefined }}
            />
          </div>
        ) : null;
      })}
      {overlays.map((layer, k) => (
        <OverlayClip key={layer.segment.clipId} layer={layer} url={overlaySourceUrl(layer.segment, stickerBase, overlayUrls)} z={10 + k} size={size} project={project} playing={playing} onLoaded={onLoaded} />
      ))}
      {frame.matte ? <div data-preview-matte={frame.matte.color} style={{ position: "absolute", inset: 0, zIndex: 2, background: frame.matte.color, opacity: frame.matte.opacity }} /> : null}
    </div>
  );
}

type Size = { width: number; height: number };

/**
 * One overlay clip (PAR-10166): a frame-sized group (keyframed placement, opacity x fade, `mix-blend-mode`) holding the
 * graded `<video>`; with a frame the video is cut to rounded corners (`clip-path`) and the border is a box on the picture,
 * both inside the group so they scale, move and fade with the clip. Plays in step with the playhead like the base slots.
 */
function OverlayClip({ layer, url, z, size, project, playing, onLoaded }: { layer: PreviewLayer; url: string | undefined; z: number; size: Size; project: Size; playing: boolean; onLoaded?: () => void }) {
  const video = useRef<HTMLVideoElement | null>(null);
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);
  const bindVideo = useRef((el: HTMLVideoElement | null) => { video.current = el; setVideoEl(el); }).current;
  const [keyStatus, setKeyStatus] = useState<ChromaStatus | null>(null);
  // A keyed clip loads with CORS: the R2 link is cross-origin and WebGL refuses a cross-origin frame without it. If that
  // load fails (no CORS answer), the video remounts without it and the key reports "none" on its first draw.
  const [cors, setCors] = useState(true);
  const [source, setSource] = useState<Size | null>(null);
  const filterId = `po${useId().replace(/[^\w-]/g, "")}`;
  const seg = layer.segment;
  useEffect(() => {
    const v = video.current;
    if (!v) return;
    if (v.playbackRate !== seg.speed) v.playbackRate = seg.speed;
    v.volume = layer.volume;
    if (v.readyState >= 1 && !v.seeking && Math.abs(v.currentTime - layer.sourceTime) > (playing ? DRIFT : STILL)) v.currentTime = layer.sourceTime;
    if (playing && v.paused) void v.play().catch(() => undefined);
    if (!playing && !v.paused) v.pause();
  });
  const grade = size.width > 0 ? previewGrade(seg, size, source) : null;
  const region = containBox(size, source);
  const fr = size.width > 0 ? layerFrame(seg, layer.scale, region, size, project) : null;
  const blend = blendCss(seg);
  const rounded = fr && fr.radius > 0 ? `inset(${n4(region.y)}px ${n4(size.width - region.x - region.width)}px ${n4(size.height - region.y - region.height)}px ${n4(region.x)}px round ${n4(fr.radius)}px)` : undefined;
  // Effects (PAR-10177): the pixel effects filter the picture before the group's transform, like the render's order.
  const display = project.width > 0 ? containBox(size, project).width / project.width : 0;
  const fx = size.width > 0 ? effectPixels(layer.fx, display, layer.scale) : null;
  const fxId = `${filterId}fx`;
  const filters = [grade ? `url(#${filterId})` : "", fx ? `url(#${fxId})` : ""].filter(Boolean).join(" ");
  const picture = { position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "contain", display: "block", clipPath: rounded, filter: filters || undefined } as const;
  // Keyed: the canvas shows the picture and the video only plays (hidden, still decoding). Until WebGL answers, neither.
  const keyed = seg.chromaKey ? keyStatus : null;
  const withCors = !!seg.chromaKey && cors;
  return url ? (
    <>
      <div data-overlay-layer={seg.clipId} data-blend={seg.blendMode ?? undefined} data-effects={layer.fx ? "true" : undefined} style={{ position: "absolute", inset: 0, zIndex: z, opacity: layer.alpha, mixBlendMode: (blend ?? undefined) as never, transform: clipTransform(layer, project, display), pointerEvents: "none" }}>
        {grade ? <GradeFilter id={filterId} grade={grade} /> : null}
        {fx ? <EffectFilter id={fxId} region={region} fx={fx} opaque={!seg.sticker} /> : null}
        {seg.sticker ? (
          <img
            src={url}
            alt=""
            data-clip-id={seg.clipId}
            data-sticker={`${seg.sticker.pack}/${seg.sticker.id}`}
            onLoad={(e) => { setSource({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight }); onLoaded?.(); }}
            style={picture}
          />
        ) : (
          <video
            key={withCors ? "cors" : "plain"}
            ref={bindVideo}
            src={url}
            crossOrigin={withCors ? "anonymous" : undefined}
            onError={() => { if (withCors) setCors(false); }}
            data-clip-id={seg.clipId}
            data-keyed={seg.chromaKey ? (keyed ?? "pending") : undefined}
            playsInline
            preload="auto"
            onLoadedMetadata={(e) => { setSource({ width: e.currentTarget.videoWidth, height: e.currentTarget.videoHeight }); onLoaded?.(); }}
            onSeeked={onLoaded}
            style={{ ...picture, opacity: seg.chromaKey && keyed !== "none" ? 0 : undefined }}
          />
        )}
        {seg.chromaKey && !seg.sticker ? <ChromaLayer chromaKey={seg.chromaKey} video={videoEl} style={{ ...picture, display: keyed === "none" ? "none" : "block" }} onStatus={setKeyStatus} /> : null}
        {fr && fr.borderWidth > 0 ? (
          <div data-overlay-border style={{ position: "absolute", left: fr.region.x, top: fr.region.y, width: fr.region.width, height: fr.region.height, boxSizing: "border-box", border: `${n4(fr.borderWidth)}px solid ${fr.borderColor}`, borderRadius: fr.radius }} />
        ) : null}
      </div>
      {keyed === "none" ? <NoKeyLabel clipId={seg.clipId} /> : null}
    </>
  ) : null;
}
const n4 = (n: number) => String(Math.round(n * 10000) / 10000 || 0);
const list = (a: readonly number[]) => a.map(n4).join(" ");

/**
 * The grade as an SVG filter (PAR-10159), primitives from `looks.ts` in render order, sRGB maths as ffmpeg's. The
 * region is the picture, so blur reads no letterbox: its edge alpha is reset to 1, which divides by the weights that
 * fell inside (an edge-normalised blur). The vignette lays the gain image on the picture and composites
 * `k1*in*gain + k3*gain + k4` = `gain*in - k*(1 - gain)`, the line ffmpeg's TV-range vignette draws.
 */
function GradeFilter({ id, grade }: { id: string; grade: PreviewGrade }) {
  const { region: r, primitives, vignette } = grade;
  const last = primitives.length ? "graded" : "SourceGraphic";
  return (
    <svg aria-hidden width={0} height={0} style={{ position: "absolute" }}>
      <filter id={id} filterUnits="userSpaceOnUse" x={n4(r.x)} y={n4(r.y)} width={n4(r.width)} height={n4(r.height)} colorInterpolationFilters="sRGB">
        {primitives.map((p, k) => {
          const result = k === primitives.length - 1 ? last : undefined;
          switch (p.kind) {
            case "matrix": return <feColorMatrix key={k} type="matrix" values={list(p.values)} result={result} />;
            case "linear": return <feComponentTransfer key={k} result={result}>{p.slope.map((s, c) => <Func key={c} c={c} type="linear" slope={n4(s)} intercept={n4(p.intercept[c]!)} />)}</feComponentTransfer>;
            case "table": return <feComponentTransfer key={k} result={result}>{p.tables.map((t, c) => <Func key={c} c={c} type="table" tableValues={list(t)} />)}</feComponentTransfer>;
            case "blur": return [
              <feGaussianBlur key={k} stdDeviation={n4(p.std)} />,
              <feComponentTransfer key={`${k}a`} result={result}><feFuncA type="table" tableValues="1 1" /></feComponentTransfer>,
            ];
          }
        })}
        {vignette ? [
          <feImage key="vi" href={vignette.href} x={n4(r.x)} y={n4(r.y)} width={n4(r.width)} height={n4(r.height)} preserveAspectRatio="none" result="vignette" />,
          <feComposite key="vc" in={last} in2="vignette" operator="arithmetic" k1="1" k2="0" k3={n4(vignette.k)} k4={n4(-vignette.k)} />,
        ] : null}
      </filter>
    </svg>
  );
}

function Func({ c, ...props }: { c: number; type: string; slope?: string; intercept?: string; tableValues?: string }) {
  return c === 0 ? <feFuncR {...props} /> : c === 1 ? <feFuncG {...props} /> : <feFuncB {...props} />;
}
