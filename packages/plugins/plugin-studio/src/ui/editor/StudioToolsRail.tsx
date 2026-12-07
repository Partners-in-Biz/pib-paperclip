/**
 * Modern docked Left Studio Rail for the Video Editor.
 * Reuses the shared `<StudioAssetBrowser />` for Stock (Pixabay/Pexels), AI Gen (Google Gemini + Higgsfield),
 * and Library Media, alongside video-editor-specific Motion GFX (12 SVG templates) and SFX (16 CC0 sound effects).
 */
import { useState, useSyncExternalStore } from "react";
import { useHostContext } from "@paperclipai/plugin-sdk/ui";
import { errorText, PageMessage } from "@partnersinbiz/pib-plugin-ui";
import { useStudioAction } from "../action.js";
import { RAIL_STYLES, StudioAssetBrowser, type BrowserModel, type PickedStudioAsset } from "../StudioAssetBrowser.js";
import { clientParam } from "./AddClipDialog.js";
import type { EditorStore } from "./editor-store.js";
import { addClipOps, formatTime } from "./timeline-view.js";
import { MOTION_TEMPLATES, renderMotionSvg, type MotionTemplateId } from "../../video-edit/motion-cards.js";
import { DEFAULT_MOTION_STYLE, MOTION_PALETTE_IDS, MOTION_PALETTES, type MotionStyle } from "../../video-edit/motion-style.js";
import { SFX_CATALOG } from "../../video-edit/sfx-packs.js";

type SfxCategory = (typeof SFX_CATALOG)[number]["category"];
export type RailTab = "stock" | "ai" | "motion" | "media" | "sfx";
export type RailModel = BrowserModel;

const railShell = {
  display: "flex",
  flexDirection: "column" as const,
  gap: 10,
  background: "rgba(255,255,255,0.025)",
  border: "1px solid rgba(255,255,255,0.1)",
  borderRadius: 12,
  padding: 10,
  minWidth: 0,
  minHeight: 0,
  maxHeight: 560,
  overflow: "hidden",
};

export function StudioToolsRail({
  store,
  models = [],
  unavailableModels = [],
  geminiWrite = false,
  stockProviders,
  initialTab = "stock",
}: {
  store: EditorStore;
  models?: readonly RailModel[];
  unavailableModels?: ReadonlyArray<{ id: string; label: string; kind: "image" | "video"; note: string }>;
  geminiWrite?: boolean;
  stockProviders?: { pexels: boolean; pixabay: boolean };
  initialTab?: RailTab;
}) {
  const companyId = useHostContext().companyId ?? "";
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const [tab, setTab] = useState<RailTab>(initialTab);
  const client = (state.edit as { client?: { kind?: string | null; id?: string | null } | null } | null)?.client ?? null;
  const scopeStr = clientParam(client);
  const canvasSize = state.doc?.project.size ?? "9:16";

  const appendToTimeline = async (asset: PickedStudioAsset): Promise<string | null> => {
    const made = addClipOps(store.getState().doc, {
      id: asset.id,
      kind: asset.kind,
      version: asset.version ?? 1,
      seconds: asset.seconds ?? (asset.kind === "image" ? 3 : 5),
    });
    if ("error" in made) return made.error;
    if (!(await store.applyOps(made.ops))) return store.getState().toast ?? "Could not add clip to timeline.";
    store.selectClip(made.clipId);
    store.setPlayhead(made.start);
    return null;
  };

  return (
    <aside aria-label="Studio tools" data-editor-panel="tools-rail" style={railShell}>
      <div role="tablist" aria-label="Studio asset tools" style={RAIL_STYLES.tabs(5)}>
        {(
          [
            ["stock", "Stock"],
            ["ai", "AI Gen"],
            ["motion", "Motion"],
            ["media", "Media"],
            ["sfx", "SFX"],
          ] as const
        ).map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} data-rail-tab={id} onClick={() => setTab(id)} style={RAIL_STYLES.tab(tab === id)}>
            {label}
          </button>
        ))}
      </div>

      {tab === "stock" || tab === "ai" || tab === "media" ? (
        <StudioAssetBrowser
          companyId={companyId}
          client={scopeStr}
          canvasSize={canvasSize}
          models={models}
          unavailableModels={unavailableModels}
          geminiWrite={geminiWrite}
          stockProviders={stockProviders}
          actionLabel="+ Timeline"
          activeTab={tab}
          hideTabs
          needVideoDuration
          onPickAsset={appendToTimeline}
        />
      ) : null}
      {tab === "motion" ? <MotionTab store={store} companyId={companyId} client={scopeStr} canvasSize={canvasSize} /> : null}
      {tab === "sfx" ? <SfxTab store={store} companyId={companyId} /> : null}
    </aside>
  );
}

function MotionTab({
  store,
  companyId,
  client,
  canvasSize,
}: {
  store: EditorStore;
  companyId: string;
  client: string;
  canvasSize: string;
}) {
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const renderCard = useStudioAction("video-edit-motion-card");
  const [style, setStyle] = useState<MotionStyle>(DEFAULT_MOTION_STYLE);
  const [busyId, setBusyId] = useState<MotionTemplateId | null>(null);
  const [headline, setHeadline] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const insertCard = async (templateId: MotionTemplateId) => {
    if (!companyId || !state.edit || busyId) return;
    const meta = MOTION_TEMPLATES.find((t) => t.id === templateId);
    if (!meta) return;
    setBusyId(templateId);
    setError(null);
    setNotice(null);
    try {
      const data = { ...meta.sampleData } as Record<string, unknown>;
      if (headline.trim()) {
        if ("headline" in data) data.headline = headline.trim();
        else if ("title" in data) data.title = headline.trim();
        else if ("quote" in data) data.quote = headline.trim();
        else if ("name" in data) data.name = headline.trim();
      }
      await renderCard({
        companyId,
        client,
        editId: state.edit.id,
        baseRevision: state.edit.revision,
        template: templateId,
        style,
        data,
        duration: meta.defaultDuration,
        at: Math.round(state.playhead * 1000) / 1000,
        trackKind: "overlay",
      });
      await store.load(state.edit.id);
      setNotice(`Added "${meta.label}" at ${formatTime(state.playhead)} (0 cr).`);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div data-rail-content="motion" style={RAIL_STYLES.body}>
      <div style={{ fontSize: 11, opacity: 0.8 }}>1080p Chromium Motion Cards (0 credits)</div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
        {MOTION_PALETTE_IDS.map((id) => {
          const pal = MOTION_PALETTES[id];
          return (
            <button key={id} type="button" title={pal.label} style={RAIL_STYLES.pill(style.palette === id)} onClick={() => setStyle((prev) => ({ ...prev, palette: id }))}>
              <span style={{ display: "inline-block", width: 8, height: 8, borderRadius: 99, background: pal.accent, marginRight: 4 }} />
              {pal.label.split(" ")[0]}
            </button>
          );
        })}
      </div>
      <input
        aria-label="Custom motion card headline"
        placeholder="Optional custom headline (uses template sample if blank)…"
        value={headline}
        onChange={(e) => setHeadline(e.target.value)}
        style={RAIL_STYLES.input}
      />
      {error ? <PageMessage tone="danger" message={error} /> : null}
      {notice ? <div style={{ fontSize: 11, color: "#93c5fd" }}>{notice}</div> : null}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 6 }}>
        {MOTION_TEMPLATES.map((t) => {
          const thumb = renderMotionSvg({
            template: t.id,
            style,
            data: t.sampleData,
            size: canvasSize === "16:9" ? "16:9" : "16:9",
            progress: 0.85,
            showFacecamGuide: false,
          });
          return (
            <div key={t.id} style={RAIL_STYLES.card}>
              <div style={{ width: "100%", aspectRatio: "16 / 9", borderRadius: 5, overflow: "hidden", background: "#111" }} dangerouslySetInnerHTML={{ __html: thumb }} />
              <div style={{ fontSize: 11, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t.label}</div>
              <button type="button" disabled={Boolean(busyId) || !state.edit} onClick={() => void insertCard(t.id)} style={RAIL_STYLES.smallBtn(true, Boolean(busyId))}>
                {busyId === t.id ? "Rendering…" : "+ At Playhead"}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function SfxTab({ store, companyId }: { store: EditorStore; companyId: string }) {
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const addSfx = useStudioAction("video-edit-add-sfx");
  const [cat, setCat] = useState<"all" | SfxCategory>("all");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const items = cat === "all" ? SFX_CATALOG : SFX_CATALOG.filter((s) => s.category === cat);

  const place = async (sfxId: string, label: string) => {
    if (!companyId || !state.edit || busyId) return;
    setBusyId(sfxId);
    setError(null);
    setNotice(null);
    try {
      await addSfx({
        companyId,
        editId: state.edit.id,
        baseRevision: state.revision,
        sfxId,
        at: Math.round(state.playhead * 1000) / 1000,
      });
      await store.load(state.edit.id);
      setNotice(`Added "${label}" at ${formatTime(state.playhead)}.`);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div data-rail-content="sfx" style={RAIL_STYLES.body}>
      <div style={{ fontSize: 11, opacity: 0.8 }}>16 Bundled CC0 48kHz SFX (0 credits)</div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
        {(["all", "transition", "emphasis", "ui"] as const).map((c) => (
          <button key={c} type="button" style={RAIL_STYLES.pill(cat === c)} onClick={() => setCat(c)}>
            {c === "all" ? "All" : c}
          </button>
        ))}
      </div>
      {error ? <PageMessage tone="danger" message={error} /> : null}
      {notice ? <div style={{ fontSize: 11, color: "#93c5fd" }}>{notice}</div> : null}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 5 }}>
        {items.map((s) => (
          <button
            key={s.id}
            type="button"
            disabled={Boolean(busyId) || !state.edit}
            onClick={() => void place(s.id, s.label)}
            style={{ ...RAIL_STYLES.card, textAlign: "left", cursor: busyId ? "default" : "pointer", color: "inherit" }}
          >
            <div style={{ fontSize: 11, fontWeight: 600 }}>{busyId === s.id ? "Adding…" : s.label}</div>
            <div style={{ fontSize: 10, opacity: 0.65 }}>{s.category} · {s.durationSec}s</div>
          </button>
        ))}
      </div>
      <div style={{ fontSize: 11, opacity: 0.7, paddingTop: 4 }}>
        Voiceover (Gemini 3.8 Flash TTS / xAI / ElevenLabs + Gemini 4 Script) and Music (Google Lyria / Stability) are in the Audio track controls below.
      </div>
    </div>
  );
}
