/**
 * Modern docked Left Studio Rail for the Video Editor:
 * - Stock: live Pixabay & Pexels search with thumbnails + 1-click import & add to timeline (0 credits)
 * - AI Gen: inline Google Gemini (Gemini Omni 1.2 Flash, Nano Banana 2.1) + Higgsfield generator
 * - Motion: 9 Style Lab palettes + 12 parametric 1080p SVG motion cards with live SVG thumbnails
 * - Media: instant Library asset browser (videos & images) with 1-click add to timeline
 * - SFX: 16 bundled CC0 48kHz sound effects soundboard (0 credits)
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useHostContext, usePluginData } from "@paperclipai/plugin-sdk/ui";
import { Button, errorText, PageMessage } from "@partnersinbiz/pib-plugin-ui";
import { useStudioAction } from "../action.js";
import { usePreviewUrls } from "../previews.js";
import { clientParam } from "./AddClipDialog.js";
import type { EditorStore } from "./editor-store.js";
import { addClipOps, formatTime } from "./timeline-view.js";
import { MOTION_TEMPLATES, renderMotionSvg, type MotionTemplateId } from "../../video-edit/motion-cards.js";
import { DEFAULT_MOTION_STYLE, MOTION_PALETTE_IDS, MOTION_PALETTES, type MotionStyle } from "../../video-edit/motion-style.js";
import { SFX_CATALOG } from "../../video-edit/sfx-packs.js";

type SfxCategory = (typeof SFX_CATALOG)[number]["category"];

export type RailTab = "stock" | "ai" | "motion" | "media" | "sfx";

export interface RailModel {
  id: string;
  label: string;
  kind: "image" | "video";
  ratios: string[];
  resolutions: string[];
  minRefs: number;
  maxRefs: number;
  durations: number[];
  durationField: string | null;
  defaultDuration: number | null;
}

interface StockResult {
  provider: "pexels" | "pixabay";
  stockId: string;
  kind: "video" | "image";
  title: string;
  width: number;
  height: number;
  durationSec: number | null;
  previewUrl: string;
  downloadUrl: string;
  author: string;
}

interface LibraryAsset {
  id: string;
  name: string;
  kind: string;
  status?: string;
  version?: number;
}

interface GenRow {
  id: string;
  groupId: string;
  status: string;
  assetId: string | null;
  error: string | null;
  kind?: string;
  model?: string;
}

const isGeminiModel = (id: string) => id.startsWith("gemini-");

const S = {
  rail: {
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
  },
  tabs: {
    display: "grid",
    gridTemplateColumns: "repeat(5, minmax(0, 1fr))",
    gap: 4,
    background: "rgba(0,0,0,0.28)",
    padding: 4,
    borderRadius: 9,
  },
  tab: (on: boolean) =>
    ({
      padding: "6px 4px",
      borderRadius: 7,
      border: "none",
      fontSize: 11,
      fontWeight: on ? 600 : 500,
      cursor: "pointer",
      color: on ? "#fff" : "rgba(255,255,255,0.68)",
      background: on ? "rgba(139, 92, 246, 0.38)" : "transparent",
      whiteSpace: "nowrap" as const,
      overflow: "hidden",
      textOverflow: "ellipsis",
    }) as const,
  pill: (on: boolean) =>
    ({
      padding: "4px 8px",
      borderRadius: 999,
      fontSize: 11,
      cursor: "pointer",
      color: on ? "#fff" : "inherit",
      background: on ? "rgba(139, 92, 246, 0.32)" : "rgba(255,255,255,0.04)",
      border: on ? "1px solid rgba(167, 139, 250, 0.75)" : "1px solid rgba(255,255,255,0.12)",
      fontWeight: on ? 600 : 400,
      whiteSpace: "nowrap" as const,
    }) as const,
  input: {
    width: "100%",
    boxSizing: "border-box" as const,
    padding: "6px 9px",
    borderRadius: 7,
    border: "1px solid rgba(255,255,255,0.16)",
    background: "rgba(0,0,0,0.28)",
    color: "inherit",
    fontSize: 12,
    minWidth: 0,
  },
  body: {
    flex: "1 1 auto",
    overflowY: "auto" as const,
    display: "grid",
    gap: 8,
    alignContent: "start",
    paddingRight: 2,
    minHeight: 0,
  },
  card: {
    background: "rgba(255,255,255,0.03)",
    border: "1px solid rgba(255,255,255,0.1)",
    borderRadius: 8,
    overflow: "hidden",
    display: "grid",
    gap: 5,
    padding: 6,
  },
  smallBtn: (accent = false, disabled = false) =>
    ({
      padding: "4px 8px",
      borderRadius: 6,
      fontSize: 11,
      fontWeight: 600,
      cursor: disabled ? "default" : "pointer",
      opacity: disabled ? 0.5 : 1,
      border: accent ? "1px solid rgba(167,139,250,0.75)" : "1px solid rgba(255,255,255,0.16)",
      background: accent ? "rgba(139,92,246,0.34)" : "rgba(255,255,255,0.06)",
      color: "inherit",
      whiteSpace: "nowrap" as const,
    }) as const,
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

  return (
    <aside aria-label="Studio tools" data-editor-panel="tools-rail" style={S.rail}>
      <div role="tablist" aria-label="Studio asset tools" style={S.tabs}>
        {(
          [
            ["stock", "Stock"],
            ["ai", "AI Gen"],
            ["motion", "Motion"],
            ["media", "Media"],
            ["sfx", "SFX"],
          ] as const
        ).map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={tab === id} data-rail-tab={id} onClick={() => setTab(id)} style={S.tab(tab === id)}>
            {label}
          </button>
        ))}
      </div>

      {tab === "stock" ? <StockTab store={store} companyId={companyId} client={scopeStr} canvasSize={canvasSize} stockProviders={stockProviders} /> : null}
      {tab === "ai" ? <AiGenTab store={store} companyId={companyId} client={scopeStr} canvasSize={canvasSize} models={models} unavailableModels={unavailableModels} geminiWrite={geminiWrite} /> : null}
      {tab === "motion" ? <MotionTab store={store} companyId={companyId} client={scopeStr} canvasSize={canvasSize} /> : null}
      {tab === "media" ? <MediaTab store={store} companyId={companyId} client={scopeStr} /> : null}
      {tab === "sfx" ? <SfxTab store={store} companyId={companyId} /> : null}
    </aside>
  );
}

function StockTab({
  store,
  companyId,
  client,
  canvasSize,
  stockProviders,
}: {
  store: EditorStore;
  companyId: string;
  client: string;
  canvasSize: string;
  stockProviders?: { pexels: boolean; pixabay: boolean };
}) {
  const state = useSyncExternalStore(store.subscribe, store.getState, store.getState);
  const searchStock = useStudioAction("studio-search-stock");
  const importStock = useStudioAction("studio-import-stock");
  const [query, setQuery] = useState("");
  const [kind, setKind] = useState<"video" | "image">("video");
  const [provider, setProvider] = useState<"auto" | "pixabay" | "pexels">("auto");
  const [orientation, setOrientation] = useState<"canvas" | "any" | "portrait" | "landscape" | "square">("canvas");
  const [results, setResults] = useState<StockResult[]>([]);
  const [searching, setSearching] = useState(false);
  const [importingId, setImportingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const resolvedOrientation =
    orientation === "any"
      ? undefined
      : orientation === "canvas"
        ? canvasSize === "16:9"
          ? "landscape"
          : canvasSize === "1:1"
            ? "square"
            : "portrait"
        : orientation;

  const runSearch = async (overrideQuery?: string) => {
    const q = (overrideQuery ?? query).trim();
    if (!q || !companyId || searching) return;
    setSearching(true);
    setError(null);
    setNotice(null);
    try {
      const out = (await searchStock({
        companyId,
        query: q,
        kind,
        ...(provider === "auto" ? {} : { provider }),
        ...(resolvedOrientation ? { orientation: resolvedOrientation } : {}),
        limit: 10,
      })) as { results?: StockResult[]; provider?: string };
      setResults(out.results ?? []);
      if (!out.results?.length) setNotice(`No ${kind} results for "${q}". Try broader keywords.`);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSearching(false);
    }
  };

  const addStockClip = async (item: StockResult) => {
    if (!companyId || !state.doc || importingId) return;
    setImportingId(`${item.provider}:${item.stockId}`);
    setError(null);
    setNotice(null);
    try {
      const imported = (await importStock({
        companyId,
        client,
        provider: item.provider,
        stockId: item.stockId,
        kind: item.kind,
        downloadUrl: item.downloadUrl,
        name: item.title.slice(0, 120),
      })) as { assetId: string; version?: number; kind: "video" | "image" };
      const sec = item.kind === "image" ? 3 : Math.max(1, Math.min(60, item.durationSec ?? 5));
      const made = addClipOps(store.getState().doc, { id: imported.assetId, kind: imported.kind, version: imported.version ?? 1, seconds: sec });
      if ("error" in made) throw new Error(made.error);
      const ok = await store.applyOps(made.ops);
      if (!ok) throw new Error(store.getState().toast ?? "Could not add stock clip to timeline.");
      store.selectClip(made.clipId);
      store.setPlayhead(made.start);
      setNotice(`Added "${item.title.slice(0, 36)}" to timeline (0 credits).`);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setImportingId(null);
    }
  };

  const readyBadges = [
    stockProviders?.pixabay ? "Pixabay ✓" : null,
    stockProviders?.pexels ? "Pexels ✓" : null,
  ].filter(Boolean);

  return (
    <div data-rail-content="stock" style={S.body}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6, fontSize: 11, opacity: 0.8 }}>
        <span>Free Commercial B-Roll</span>
        <span style={{ color: readyBadges.length ? "#4ade80" : "#fbbf24" }}>{readyBadges.length ? readyBadges.join(" · ") : "Add Pixabay/Pexels key"}</span>
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void runSearch();
        }}
        style={{ display: "flex", gap: 6 }}
      >
        <input
          aria-label="Search stock B-roll"
          placeholder="Search Pixabay / Pexels (e.g. waterfall, laptop)…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          style={{ ...S.input, flex: 1 }}
        />
        <button type="submit" disabled={!query.trim() || searching} style={S.smallBtn(true, !query.trim() || searching)}>
          {searching ? "…" : "Search"}
        </button>
      </form>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
        <button type="button" style={S.pill(kind === "video")} onClick={() => setKind("video")}>Videos</button>
        <button type="button" style={S.pill(kind === "image")} onClick={() => setKind("image")}>Photos</button>
        <select aria-label="Stock provider" value={provider} onChange={(e) => setProvider(e.target.value as "auto" | "pixabay" | "pexels")} style={{ ...S.input, width: "auto", padding: "3px 6px", fontSize: 11 }}>
          <option value="auto">Auto</option>
          <option value="pixabay">Pixabay</option>
          <option value="pexels">Pexels</option>
        </select>
        <select aria-label="Stock orientation" value={orientation} onChange={(e) => setOrientation(e.target.value as typeof orientation)} style={{ ...S.input, width: "auto", padding: "3px 6px", fontSize: 11 }}>
          <option value="canvas">Match {canvasSize}</option>
          <option value="any">Any</option>
          <option value="portrait">Portrait</option>
          <option value="landscape">Landscape</option>
          <option value="square">Square</option>
        </select>
      </div>
      {results.length === 0 && !searching && !error ? (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
          {["nature waterfall", "modern office", "tech workspace", "city night"].map((ex) => (
            <button
              key={ex}
              type="button"
              style={S.pill(false)}
              onClick={() => {
                setQuery(ex);
                void runSearch(ex);
              }}
            >
              {ex}
            </button>
          ))}
        </div>
      ) : null}
      {error ? <PageMessage tone="danger" message={error} /> : null}
      {notice ? <div style={{ fontSize: 11, color: "#93c5fd" }}>{notice}</div> : null}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 6 }}>
        {results.map((item) => {
          const key = `${item.provider}:${item.stockId}`;
          const busy = importingId === key;
          return (
            <div key={key} style={S.card}>
              <div style={{ position: "relative", aspectRatio: "16 / 9", borderRadius: 5, overflow: "hidden", background: "#000" }}>
                {item.previewUrl ? (
                  <img src={item.previewUrl} alt={item.title} loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                ) : null}
                {item.durationSec ? (
                  <span style={{ position: "absolute", right: 4, bottom: 4, background: "rgba(0,0,0,0.72)", color: "#fff", fontSize: 10, padding: "1px 5px", borderRadius: 4 }}>
                    {formatTime(item.durationSec)}
                  </span>
                ) : null}
                <span style={{ position: "absolute", left: 4, top: 4, background: "rgba(0,0,0,0.65)", color: "#e2e8f0", fontSize: 9, padding: "1px 4px", borderRadius: 4, textTransform: "uppercase" }}>
                  {item.provider}
                </span>
              </div>
              <div style={{ fontSize: 11, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={item.title}>
                {item.title}
              </div>
              <button type="button" disabled={Boolean(importingId)} onClick={() => void addStockClip(item)} style={S.smallBtn(true, Boolean(importingId))}>
                {busy ? "Importing…" : "+ Timeline (0 cr)"}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function AiGenTab({
  store,
  companyId,
  client,
  canvasSize,
  models,
  unavailableModels,
  geminiWrite,
}: {
  store: EditorStore;
  companyId: string;
  client: string;
  canvasSize: string;
  models: readonly RailModel[];
  unavailableModels: ReadonlyArray<{ id: string; label: string; kind: "image" | "video"; note: string }>;
  geminiWrite: boolean;
}) {
  const [engine, setEngine] = useState<"all" | "gemini" | "higgsfield">("all");
  const [kind, setKind] = useState<"video" | "image">("video");
  const filtered = useMemo(
    () =>
      models.filter((m) => {
        if (m.kind !== kind) return false;
        if (engine === "gemini") return isGeminiModel(m.id);
        if (engine === "higgsfield") return !isGeminiModel(m.id);
        return true;
      }),
    [models, engine, kind],
  );
  const [modelId, setModelId] = useState<string>(() => filtered[0]?.id ?? "");
  const model = useMemo(() => filtered.find((m) => m.id === modelId) ?? filtered[0] ?? null, [filtered, modelId]);

  const [prompt, setPrompt] = useState("");
  const [ratio, setRatio] = useState<string>(canvasSize);
  const [duration, setDuration] = useState<string>("");
  const [estimateText, setEstimateText] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [writing, setWriting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [groupIds, setGroupIds] = useState<string[]>([]);
  const [addedAssets, setAddedAssets] = useState<Record<string, boolean>>({});

  const estimateAction = useStudioAction("estimate");
  const generateAction = useStudioAction("generate");
  const writeAction = useStudioAction("gemini-write");

  // Keep ratio and duration valid when model or canvas changes.
  useEffect(() => {
    if (!model) return;
    if (model.id !== modelId) setModelId(model.id);
    if (model.ratios.length) {
      if (model.ratios.includes(canvasSize)) setRatio(canvasSize);
      else if (!model.ratios.includes(ratio)) setRatio(model.ratios[0]!);
    }
    if (model.durations.length) {
      setDuration(String(model.defaultDuration ?? model.durations[0]));
    } else {
      setDuration("");
    }
  }, [model?.id, canvasSize]); // eslint-disable-line react-hooks/exhaustive-deps

  const genParams = useMemo(() => (groupIds.length ? { companyId, groupIds } : undefined), [companyId, groupIds]);
  const gens = usePluginData<{ generations?: GenRow[] }>("generations", genParams);
  const activeJobs = (gens.data?.generations ?? []).filter((g) => g.status === "queued" || g.status === "submitted" || g.status === "storing");

  useEffect(() => {
    if (!activeJobs.length) return;
    const t = setInterval(() => void gens.refresh?.(), 4000);
    return () => clearInterval(t);
  }, [activeJobs.length, gens]);

  const checkEstimate = async () => {
    if (!model || !prompt.trim() || !companyId) return;
    setError(null);
    try {
      const out = (await estimateAction({
        companyId,
        client,
        model: model.id,
        prompt: prompt.trim(),
        ...(model.ratios.length ? { ratio } : {}),
        ...(model.resolutions.length ? { resolution: model.resolutions[0] } : {}),
        ...(model.durations.length && duration ? { duration: Number(duration) } : {}),
      })) as { estimatedCredits?: number; remaining?: number | null };
      if (typeof out.estimatedCredits === "number") {
        setEstimateText(`~${out.estimatedCredits} credits${typeof out.remaining === "number" ? ` · ${out.remaining} left` : ""}`);
      }
    } catch (e) {
      setError(errorText(e));
    }
  };

  const runGenerate = async () => {
    if (!model || !prompt.trim() || !companyId || working) return;
    setWorking(true);
    setError(null);
    try {
      const out = (await generateAction({
        companyId,
        client,
        model: model.id,
        prompt: prompt.trim(),
        name: `AI ${kind}: ${prompt.trim().slice(0, 60)}`,
        ...(model.ratios.length ? { ratio } : {}),
        ...(model.resolutions.length ? { resolution: model.resolutions[0] } : {}),
        ...(model.durations.length && duration ? { duration: Number(duration) } : {}),
      })) as { groupId?: string };
      if (out.groupId) setGroupIds((prev) => [out.groupId!, ...prev.slice(0, 5)]);
      setEstimateText("Queued — rendering in Studio…");
    } catch (e) {
      setError(errorText(e));
    } finally {
      setWorking(false);
    }
  };

  const draftWithGemini = async () => {
    if (!prompt.trim() || !companyId || writing) return;
    setWriting(true);
    setError(null);
    try {
      const out = (await writeAction({ companyId, client, task: "paired_prompts", brief: prompt.trim() })) as { imagePrompt?: string; videoPrompt?: string; text?: string };
      const picked = kind === "video" ? (out.videoPrompt ?? out.text) : (out.imagePrompt ?? out.text);
      if (typeof picked === "string" && picked.trim()) setPrompt(picked.trim());
    } catch (e) {
      setError(errorText(e));
    } finally {
      setWriting(false);
    }
  };

  const addGenerated = async (g: GenRow) => {
    if (!g.assetId || !store.getState().doc) return;
    const dur = g.kind === "image" || kind === "image" ? 3 : Math.max(2, Number(duration) || 5);
    const made = addClipOps(store.getState().doc, { id: g.assetId, kind: g.kind === "image" ? "image" : "video", version: 1, seconds: dur });
    if ("error" in made) return setError(made.error);
    if (await store.applyOps(made.ops)) {
      store.selectClip(made.clipId);
      store.setPlayhead(made.start);
      setAddedAssets((m) => ({ ...m, [g.assetId!]: true }));
    }
  };

  const geminiUnavailable = unavailableModels.filter((m) => isGeminiModel(m.id));
  const hasGemini = models.some((m) => isGeminiModel(m.id));

  return (
    <div data-rail-content="ai" style={S.body}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
        <button type="button" data-ai-engine="all" style={S.pill(engine === "all")} onClick={() => setEngine("all")}>All AI</button>
        <button type="button" data-ai-engine="gemini" style={S.pill(engine === "gemini")} onClick={() => setEngine("gemini")}>
          Google Gemini {hasGemini ? "✓" : ""}
        </button>
        <button type="button" data-ai-engine="higgsfield" style={S.pill(engine === "higgsfield")} onClick={() => setEngine("higgsfield")}>
          Higgsfield
        </button>
      </div>
      <div style={{ display: "flex", gap: 4 }}>
        <button type="button" style={S.pill(kind === "video")} onClick={() => setKind("video")}>Video Clip</button>
        <button type="button" style={S.pill(kind === "image")} onClick={() => setKind("image")}>Still Image</button>
      </div>

      {engine === "gemini" && !hasGemini ? (
        <PageMessage tone="info" message={geminiUnavailable[0]?.note ?? "Add your Google Gemini API key in Studio Settings to unlock Gemini Omni 1.2 Flash (video with sound) and Nano Banana 2.1."} />
      ) : null}

      {model ? (
        <>
          <label style={{ display: "grid", gap: 3, fontSize: 11 }}>
            <span style={{ opacity: 0.78 }}>Model</span>
            <select aria-label="AI generation model" data-ai-model value={model.id} onChange={(e) => setModelId(e.target.value)} style={S.input}>
              {filtered.map((m) => (
                <option key={m.id} value={m.id}>
                  {isGeminiModel(m.id) ? "✦ " : ""}{m.label}
                </option>
              ))}
            </select>
          </label>
          <label style={{ display: "grid", gap: 3, fontSize: 11 }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <span style={{ opacity: 0.78 }}>Prompt</span>
              {geminiWrite ? (
                <button type="button" disabled={!prompt.trim() || writing} onClick={() => void draftWithGemini()} style={S.smallBtn(false, !prompt.trim() || writing)}>
                  {writing ? "Enhancing…" : "✦ Enhance w/ Gemini 4"}
                </button>
              ) : null}
            </div>
            <textarea
              aria-label="AI clip prompt"
              rows={3}
              placeholder={kind === "video" ? "Cinematic drone shot over emerald waterfall at sunrise, misty spray, gentle ambient sound…" : "Ultra-clean SaaS dashboard floating on obsidian glass, dramatic studio rim lighting…"}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              style={{ ...S.input, font: "inherit", resize: "vertical" }}
            />
          </label>
          <div style={{ display: "grid", gridTemplateColumns: model.durations.length ? "1fr 1fr" : "1fr", gap: 6 }}>
            {model.ratios.length ? (
              <label style={{ display: "grid", gap: 3, fontSize: 11 }}>
                <span style={{ opacity: 0.78 }}>Ratio</span>
                <select aria-label="AI aspect ratio" value={ratio} onChange={(e) => setRatio(e.target.value)} style={S.input}>
                  {model.ratios.map((r) => <option key={r} value={r}>{r}</option>)}
                </select>
              </label>
            ) : null}
            {model.durations.length ? (
              <label style={{ display: "grid", gap: 3, fontSize: 11 }}>
                <span style={{ opacity: 0.78 }}>Duration (s)</span>
                <select aria-label="AI video duration" value={duration} onChange={(e) => setDuration(e.target.value)} style={S.input}>
                  {model.durations.map((d) => <option key={d} value={String(d)}>{d}s</option>)}
                </select>
              </label>
            ) : null}
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <button type="button" disabled={!prompt.trim() || working} onClick={() => void checkEstimate()} style={S.smallBtn(false, !prompt.trim() || working)}>
              Estimate
            </button>
            <button type="button" disabled={!prompt.trim() || working} onClick={() => void runGenerate()} style={{ ...S.smallBtn(true, !prompt.trim() || working), flex: 1 }}>
              {working ? "Starting…" : `Generate (${isGeminiModel(model.id) ? "Gemini" : "Higgsfield"})`}
            </button>
          </div>
          {estimateText ? <div style={{ fontSize: 11, opacity: 0.8 }}>{estimateText}</div> : null}
        </>
      ) : (
        <div style={{ fontSize: 12, opacity: 0.7 }}>No {kind} models available for this provider filter.</div>
      )}

      {error ? <PageMessage tone="danger" message={error} /> : null}

      {(gens.data?.generations ?? []).length > 0 ? (
        <div style={{ display: "grid", gap: 6, marginTop: 4 }}>
          <div style={{ fontSize: 11, fontWeight: 600, opacity: 0.8 }}>Recent editor generations</div>
          {(gens.data?.generations ?? []).map((g) => (
            <div key={g.id} style={S.card}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11 }}>
                <span>{g.model ?? "AI clip"}</span>
                <span style={{ opacity: 0.8 }}>{g.status}</span>
              </div>
              {g.error ? <div style={{ fontSize: 11, color: "#f87171" }}>{g.error}</div> : null}
              {g.status === "succeeded" && g.assetId ? (
                <button type="button" onClick={() => void addGenerated(g)} style={S.smallBtn(true)}>
                  {addedAssets[g.assetId] ? "Added ✓ (+ Add again)" : "+ Add to Timeline"}
                </button>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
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
    <div data-rail-content="motion" style={S.body}>
      <div style={{ fontSize: 11, opacity: 0.8 }}>1080p Chromium Motion Cards (0 credits)</div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
        {MOTION_PALETTE_IDS.map((id) => {
          const pal = MOTION_PALETTES[id];
          return (
            <button key={id} type="button" title={pal.label} style={S.pill(style.palette === id)} onClick={() => setStyle((prev) => ({ ...prev, palette: id }))}>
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
        style={S.input}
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
            <div key={t.id} style={S.card}>
              <div
                style={{ width: "100%", aspectRatio: "16 / 9", borderRadius: 5, overflow: "hidden", background: "#111" }}
                dangerouslySetInnerHTML={{ __html: thumb }}
              />
              <div style={{ fontSize: 11, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t.label}</div>
              <button type="button" disabled={Boolean(busyId) || !state.edit} onClick={() => void insertCard(t.id)} style={S.smallBtn(true, Boolean(busyId))}>
                {busyId === t.id ? "Rendering…" : "+ At Playhead"}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function MediaTab({ store, companyId, client }: { store: EditorStore; companyId: string; client: string }) {
  const [kind, setKind] = useState<"all" | "video" | "image">("all");
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState<LibraryAsset | null>(null);
  const [error, setError] = useState<string | null>(null);
  const params = useMemo(() => ({ companyId, client, limit: 60, ...(kind === "all" ? {} : { kind }) }), [companyId, client, kind]);
  const list = usePluginData<{ assets: LibraryAsset[] }>("assets", params);
  const q = query.trim().toLowerCase();
  const assets = (list.data?.assets ?? []).filter((a) => (a.kind === "video" || a.kind === "image") && a.status !== "archived" && (!q || a.name.toLowerCase().includes(q)));
  const previews = usePreviewUrls(companyId, pending?.kind === "video" ? [pending.id] : []);
  const pendingUrl = pending?.kind === "video" ? previews.urls[pending.id] : undefined;

  const commit = async (asset: LibraryAsset, seconds: number) => {
    setError(null);
    const made = addClipOps(store.getState().doc, { id: asset.id, kind: asset.kind, version: asset.version ?? 1, seconds });
    if ("error" in made) return setError(made.error);
    if (await store.applyOps(made.ops)) {
      store.selectClip(made.clipId);
      store.setPlayhead(made.start);
    } else {
      setError(store.getState().toast ?? "Could not add clip.");
    }
  };

  return (
    <div data-rail-content="media" style={S.body}>
      <input aria-label="Filter library media" placeholder="Search Studio Library…" value={query} onChange={(e) => setQuery(e.target.value)} style={S.input} />
      <div style={{ display: "flex", gap: 4 }}>
        {(["all", "video", "image"] as const).map((k) => (
          <button key={k} type="button" style={S.pill(kind === k)} onClick={() => setKind(k)}>
            {k === "all" ? "All" : k === "video" ? "Videos" : "Images"}
          </button>
        ))}
      </div>
      {error ? <PageMessage tone="danger" message={error} /> : null}
      {pending && pendingUrl ? (
        <video
          key={pendingUrl}
          src={pendingUrl}
          preload="metadata"
          muted
          style={{ display: "none" }}
          onLoadedMetadata={(e) => {
            const d = e.currentTarget.duration;
            const asset = pending;
            setPending(null);
            if (Number.isFinite(d) && d > 0) void commit(asset, d);
            else setError("Could not read video duration.");
          }}
          onError={() => {
            setPending(null);
            setError("Could not open video preview to read length.");
          }}
        />
      ) : null}
      {list.loading && !list.data ? <div style={{ fontSize: 12, opacity: 0.7 }}>Loading library…</div> : null}
      {!list.loading && assets.length === 0 ? <div style={{ fontSize: 12, opacity: 0.7 }}>No clips in this scope yet. Use Stock or AI Gen!</div> : null}
      <div style={{ display: "grid", gap: 5 }}>
        {assets.map((a) => {
          const isBusy = pending?.id === a.id;
          return (
            <div key={a.id} style={{ ...S.card, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ fontSize: 11, fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={a.name}>
                  {a.name || a.id}
                </div>
                <div style={{ fontSize: 10, opacity: 0.65 }}>{a.kind}</div>
              </div>
              <button
                type="button"
                disabled={Boolean(pending)}
                onClick={() => (a.kind === "image" ? void commit(a, 3) : setPending(a))}
                style={S.smallBtn(true, Boolean(pending))}
              >
                {isBusy ? "…" : "+ Add"}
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
    <div data-rail-content="sfx" style={S.body}>
      <div style={{ fontSize: 11, opacity: 0.8 }}>16 Bundled CC0 48kHz SFX (0 credits)</div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
        {(["all", "transition", "emphasis", "ui"] as const).map((c) => (
          <button key={c} type="button" style={S.pill(cat === c)} onClick={() => setCat(c)}>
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
            style={{ ...S.card, textAlign: "left", cursor: busyId ? "default" : "pointer", color: "inherit" }}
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
