/**
 * Interactive Style Lab & Motion Graphics Generator modal (`StyleLabButton`).
 * Lets a person click through 9 palettes, 4 backgrounds (including film grain), 5 card treatments,
 * 6 SIL OFL fonts, facecam slot placement, and all 12 parametric 1080p SVG motion templates with live
 * scrubbing — then either save the chosen house style to the scope's Video Brand Kit or render & place
 * the clip directly at the playhead at 0 API credits.
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useHostContext } from "@paperclipai/plugin-sdk/ui";
import { Button, errorText, Modal, PageMessage } from "@partnersinbiz/pib-plugin-ui";
import type { LayoutFont } from "../../layout.js";
import { useStudioAction } from "../action.js";
import { MOTION_TEMPLATES, renderMotionSvg, type MotionTemplateId } from "../../video-edit/motion-cards.js";
import { DEFAULT_MOTION_STYLE, FACECAM_SLOT_IDS, MOTION_BACKGROUND_IDS, MOTION_CARD_IDS, MOTION_PALETTE_IDS, MOTION_PALETTES, type MotionStyle } from "../../video-edit/motion-style.js";
import { FONT_NAMES, TEXT_FONTS } from "./text-track.js";
import type { EditorStore } from "./editor-store.js";

const pill = (active: boolean) => ({
  padding: "4px 10px",
  borderRadius: 999,
  fontSize: 12,
  cursor: "pointer",
  color: "inherit",
  background: active ? "var(--accent, #e8491d22)" : "transparent",
  border: active ? "1.5px solid var(--primary, #e8491d)" : "1px solid #8885",
  fontWeight: active ? 600 : 400,
}) as const;

export function StyleLabButton({ store }: { store: EditorStore }) {
  const host = useHostContext();
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const companyId = host.companyId ?? null;
  const [open, setOpen] = useState(false);
  const [template, setTemplate] = useState<MotionTemplateId>("hook-stat");
  const [style, setStyle] = useState<MotionStyle>(DEFAULT_MOTION_STYLE);
  const [progress, setProgress] = useState(0.85);
  const [playing, setPlaying] = useState(false);
  const [dataJson, setDataJson] = useState(() => JSON.stringify(MOTION_TEMPLATES[0]!.sampleData, null, 2));
  const [duration, setDuration] = useState(MOTION_TEMPLATES[0]!.defaultDuration);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const getKit = useStudioAction("video-edit-brand-kit-get");
  const saveKit = useStudioAction("video-edit-brand-kit-save");
  const renderCard = useStudioAction("video-edit-motion-card");

  const editClient = (state.edit as { client?: { kind?: string | null; id?: string | null } | null } | null)?.client ?? null;
  const clientParam = editClient?.kind && editClient?.id ? `${editClient.kind}:${editClient.id}` : null;
  const size = state.doc?.project.size ?? "16:9";

  // Load saved motionStyle from the scope's Brand Kit when opening the modal.
  useEffect(() => {
    if (!open || !companyId) return;
    let active = true;
    void getKit({ companyId, client: clientParam })
      .then((res) => {
        const kit = (res as { kit?: { motionStyle?: MotionStyle | null } })?.kit;
        if (active && kit?.motionStyle) setStyle({ ...DEFAULT_MOTION_STYLE, ...kit.motionStyle });
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, [open, companyId, clientParam]); // eslint-disable-line react-hooks/exhaustive-deps

  // Smooth preview animation loop when Play is active.
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = (now - last) / 1000;
      last = now;
      setProgress((p) => (p + dt / Math.max(1, duration)) % 1);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing, duration]);

  const parsedData = useMemo(() => {
    try {
      const v = JSON.parse(dataJson);
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  }, [dataJson]);

  const svgMarkup = useMemo(() => {
    const meta = MOTION_TEMPLATES.find((t) => t.id === template) ?? MOTION_TEMPLATES[0]!;
    return renderMotionSvg({
      template,
      style,
      data: parsedData ?? meta.sampleData,
      size,
      progress,
      showFacecamGuide: style.facecamSlot !== "off",
    });
  }, [template, style, parsedData, size, progress]);

  const pickTemplate = (id: MotionTemplateId) => {
    const meta = MOTION_TEMPLATES.find((t) => t.id === id);
    if (!meta) return;
    setTemplate(id);
    setDataJson(JSON.stringify(meta.sampleData, null, 2));
    setDuration(meta.defaultDuration);
    setProgress(0.85);
  };

  const saveToBrandKit = async () => {
    if (!companyId || busy) return;
    setBusy(true);
    setProblem(null);
    setNotice(null);
    try {
      const cur = (await getKit({ companyId, client: clientParam })) as { stored?: Record<string, unknown> | null; kit?: Record<string, unknown> };
      const baseKit = { ...(cur.stored ?? cur.kit ?? {}) };
      await saveKit({ companyId, client: clientParam, kit: { ...baseKit, motionStyle: style } });
      setNotice("Saved motion style to this scope's Video Brand Kit. Agents will inherit it automatically.");
    } catch (e) {
      setProblem(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const addToTimeline = async () => {
    if (!companyId || !state.edit || busy || !parsedData) return;
    setBusy(true);
    setProblem(null);
    setNotice(null);
    try {
      await renderCard({
        companyId,
        client: clientParam,
        editId: state.edit.id,
        baseRevision: state.edit.revision,
        template,
        style,
        data: parsedData,
        duration,
        at: Math.round(state.playhead * 1000) / 1000,
        trackKind: "overlay",
      });
      await store.load(state.edit.id);
      setNotice("Rendered 1080p motion card (0 credits) and placed it at the playhead.");
      setOpen(false);
    } catch (e) {
      setProblem(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Button type="button" variant="secondary" onClick={() => setOpen(true)}>Style Lab &amp; Motion GFX</Button>
      {open ? (
        <Modal
          open
          width={920}
          title="Motion Graphics Style Lab"
          description="Selection is cheap: click through palettes, backgrounds, cards, fonts and facecam slots, save to your Brand Kit, or render a 1080p clip at 0 credits."
          onClose={() => { setPlaying(false); setOpen(false); }}
          footer={
            <>
              <Button type="button" variant="secondary" disabled={busy} onClick={() => { setPlaying(false); setOpen(false); }}>Close</Button>
              <Button type="button" variant="secondary" disabled={busy} onClick={() => void saveToBrandKit()}>Save style to Brand Kit</Button>
              <Button type="button" disabled={busy || !parsedData || !state.edit} onClick={() => void addToTimeline()}>{busy ? "Rendering…" : "Render & Add at Playhead (0 cr)"}</Button>
            </>
          }
        >
          {problem ? <PageMessage tone="danger" message={problem} /> : null}
          {notice ? <PageMessage tone="info" message={notice} /> : null}
          <div style={{ display: "grid", gap: 12 }}>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {MOTION_TEMPLATES.map((t) => (
                <button key={t.id} type="button" style={pill(template === t.id)} onClick={() => pickTemplate(t.id)}>{t.label}</button>
              ))}
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.35fr) minmax(0, 1fr)", gap: 14, alignItems: "start" }}>
              <div style={{ display: "grid", gap: 8 }}>
                <div
                  style={{ width: "100%", borderRadius: 10, overflow: "hidden", border: "1px solid #8884", background: "#111" }}
                  dangerouslySetInnerHTML={{ __html: svgMarkup }}
                />
                <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                  <Button type="button" variant="secondary" onClick={() => setPlaying((p) => !p)}>{playing ? "Pause" : "Play"}</Button>
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.01}
                    value={progress}
                    onChange={(e) => { setPlaying(false); setProgress(Number(e.target.value)); }}
                    style={{ flex: 1 }}
                  />
                  <span style={{ fontSize: 12, opacity: 0.75, minWidth: 48, textAlign: "right" }}>{(progress * duration).toFixed(1)}s</span>
                </div>
              </div>
              <div style={{ display: "grid", gap: 10, fontSize: 12 }}>
                <div>
                  <div style={{ fontWeight: 600, marginBottom: 4 }}>Palette</div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                    {MOTION_PALETTE_IDS.map((id) => {
                      const pal = MOTION_PALETTES[id];
                      return (
                        <button key={id} type="button" style={pill(style.palette === id)} onClick={() => setStyle((s) => ({ ...s, palette: id }))}>
                          <span style={{ display: "inline-block", width: 8, height: 8, borderRadius: 99, background: pal.accent, marginRight: 5 }} />
                          {pal.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div>
                  <div style={{ fontWeight: 600, marginBottom: 4 }}>Background</div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                    {MOTION_BACKGROUND_IDS.map((bg) => (
                      <button key={bg} type="button" style={pill(style.background === bg)} onClick={() => setStyle((s) => ({ ...s, background: bg }))}>{bg}</button>
                    ))}
                  </div>
                </div>
                <div>
                  <div style={{ fontWeight: 600, marginBottom: 4 }}>Card style</div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                    {MOTION_CARD_IDS.map((card) => (
                      <button key={card} type="button" style={pill(style.card === card)} onClick={() => setStyle((s) => ({ ...s, card }))}>{card}</button>
                    ))}
                  </div>
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
                  <label style={{ display: "grid", gap: 3 }}>
                    <span style={{ fontWeight: 600 }}>Heading font</span>
                    <select value={style.headingFont} onChange={(e) => setStyle((s) => ({ ...s, headingFont: e.target.value as LayoutFont }))} style={{ padding: "4px 6px", borderRadius: 6, border: "1px solid #8886", background: "transparent", color: "inherit" }}>
                      {TEXT_FONTS.map((f) => <option key={f} value={f}>{FONT_NAMES[f]}</option>)}
                    </select>
                  </label>
                  <label style={{ display: "grid", gap: 3 }}>
                    <span style={{ fontWeight: 600 }}>Body font</span>
                    <select value={style.bodyFont} onChange={(e) => setStyle((s) => ({ ...s, bodyFont: e.target.value as LayoutFont }))} style={{ padding: "4px 6px", borderRadius: 6, border: "1px solid #8886", background: "transparent", color: "inherit" }}>
                      {TEXT_FONTS.map((f) => <option key={f} value={f}>{FONT_NAMES[f]}</option>)}
                    </select>
                  </label>
                </div>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <div>
                    <div style={{ fontWeight: 600, marginBottom: 4 }}>Facecam slot</div>
                    <div style={{ display: "flex", gap: 5 }}>
                      {FACECAM_SLOT_IDS.map((slot) => (
                        <button key={slot} type="button" style={pill(style.facecamSlot === slot)} onClick={() => setStyle((s) => ({ ...s, facecamSlot: slot }))}>{slot}</button>
                      ))}
                    </div>
                  </div>
                  <label style={{ display: "grid", gap: 3, width: 88 }}>
                    <span style={{ fontWeight: 600 }}>Duration (s)</span>
                    <input type="number" min={1} max={15} step={0.5} value={duration} onChange={(e) => setDuration(Math.max(1, Math.min(15, Number(e.target.value) || 4)))} style={{ padding: "4px 6px", borderRadius: 6, border: "1px solid #8886", background: "transparent", color: "inherit" }} />
                  </label>
                </div>
                <label style={{ display: "grid", gap: 3 }}>
                  <span style={{ fontWeight: 600 }}>Card content (JSON)</span>
                  <textarea rows={5} value={dataJson} onChange={(e) => setDataJson(e.target.value)} style={{ padding: 6, borderRadius: 6, border: `1px solid ${parsedData ? "#8886" : "#e5484d"}`, background: "transparent", color: "inherit", fontFamily: "ui-monospace, monospace", fontSize: 11 }} />
                </label>
              </div>
            </div>
          </div>
        </Modal>
      ) : null}
    </>
  );
}
