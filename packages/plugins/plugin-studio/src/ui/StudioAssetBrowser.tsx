/**
 * Reusable Studio Asset Browser shared across Video Editor and Studio Canvas:
 * - Stock: live Pixabay & Pexels search with thumbnails + 0-credit import
 * - AI Gen: inline Google Gemini (Gemini Omni 1.2 Flash, Nano Banana 2.1) + Higgsfield generation
 * - Library: searchable client-scoped Studio Library videos & images
 */
import { useEffect, useMemo, useState } from "react";
import { usePluginData } from "@paperclipai/plugin-sdk/ui";
import { errorText, PageMessage } from "@partnersinbiz/pib-plugin-ui";
import { useStudioAction } from "./action.js";
import { usePreviewUrls } from "./previews.js";

export type AssetBrowserTab = "stock" | "ai" | "media";

export interface BrowserModel {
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

export interface PickedStudioAsset {
  id: string;
  name: string;
  kind: "video" | "image";
  version?: number;
  seconds?: number;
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
const fmtSec = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

export const RAIL_STYLES = {
  tabs: (cols: number) =>
    ({
      display: "grid",
      gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
      gap: 4,
      background: "rgba(0,0,0,0.28)",
      padding: 4,
      borderRadius: 9,
    }) as const,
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

export function StudioAssetBrowser({
  companyId,
  client,
  canvasSize = "16:9",
  models = [],
  unavailableModels = [],
  geminiWrite = false,
  stockProviders,
  actionLabel = "+ Add",
  activeTab,
  hideTabs = false,
  needVideoDuration = false,
  onPickAsset,
  onLibraryChanged,
}: {
  companyId: string;
  client: string;
  canvasSize?: string;
  models?: readonly BrowserModel[];
  unavailableModels?: ReadonlyArray<{ id: string; label: string; kind: "image" | "video"; note: string }>;
  geminiWrite?: boolean;
  stockProviders?: { pexels: boolean; pixabay: boolean };
  actionLabel?: string;
  activeTab?: AssetBrowserTab;
  hideTabs?: boolean;
  /** True for Video Editor (reads `<video>` metadata duration before committing a Library video). */
  needVideoDuration?: boolean;
  onPickAsset: (asset: PickedStudioAsset) => Promise<string | null> | string | null | void;
  onLibraryChanged?: () => void;
}) {
  const [innerTab, setInnerTab] = useState<AssetBrowserTab>(activeTab ?? "stock");
  const tab = activeTab ?? innerTab;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, flex: "1 1 auto", minHeight: 0, minWidth: 0 }}>
      {!hideTabs ? (
        <div role="tablist" aria-label="Asset browser tabs" style={RAIL_STYLES.tabs(3)}>
          {(
            [
              ["stock", "Stock"],
              ["ai", "AI Gen"],
              ["media", "Library"],
            ] as const
          ).map(([id, label]) => (
            <button key={id} type="button" role="tab" aria-selected={tab === id} data-asset-browser-tab={id} onClick={() => setInnerTab(id)} style={RAIL_STYLES.tab(tab === id)}>
              {label}
            </button>
          ))}
        </div>
      ) : null}

      {tab === "stock" ? (
        <StockBrowserTab
          companyId={companyId}
          client={client}
          canvasSize={canvasSize}
          stockProviders={stockProviders}
          actionLabel={actionLabel}
          onPickAsset={onPickAsset}
          onLibraryChanged={onLibraryChanged}
        />
      ) : null}
      {tab === "ai" ? (
        <AiBrowserTab
          companyId={companyId}
          client={client}
          canvasSize={canvasSize}
          models={models}
          unavailableModels={unavailableModels}
          geminiWrite={geminiWrite}
          actionLabel={actionLabel}
          onPickAsset={onPickAsset}
          onLibraryChanged={onLibraryChanged}
        />
      ) : null}
      {tab === "media" ? (
        <LibraryBrowserTab
          companyId={companyId}
          client={client}
          actionLabel={actionLabel}
          needVideoDuration={needVideoDuration}
          onPickAsset={onPickAsset}
        />
      ) : null}
    </div>
  );
}

function StockBrowserTab({
  companyId,
  client,
  canvasSize,
  stockProviders,
  actionLabel,
  onPickAsset,
  onLibraryChanged,
}: {
  companyId: string;
  client: string;
  canvasSize: string;
  stockProviders?: { pexels: boolean; pixabay: boolean };
  actionLabel: string;
  onPickAsset: (asset: PickedStudioAsset) => Promise<string | null> | string | null | void;
  onLibraryChanged?: () => void;
}) {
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
      })) as { results?: StockResult[] };
      setResults(out.results ?? []);
      if (!out.results?.length) setNotice(`No ${kind} results for "${q}". Try broader keywords.`);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSearching(false);
    }
  };

  const importAndPick = async (item: StockResult) => {
    if (!companyId || importingId) return;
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
      })) as { assetId: string; version?: number; kind: "video" | "image"; name?: string };
      onLibraryChanged?.();
      const sec = item.kind === "image" ? 3 : Math.max(1, Math.min(60, item.durationSec ?? 5));
      const failed = await onPickAsset({
        id: imported.assetId,
        name: imported.name ?? item.title.slice(0, 80),
        kind: imported.kind,
        version: imported.version ?? 1,
        seconds: sec,
      });
      if (typeof failed === "string" && failed) setError(failed);
      else setNotice(`Imported "${item.title.slice(0, 36)}" (0 credits).`);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setImportingId(null);
    }
  };

  const readyBadges = [stockProviders?.pixabay ? "Pixabay ✓" : null, stockProviders?.pexels ? "Pexels ✓" : null].filter(Boolean);

  return (
    <div data-rail-content="stock" style={RAIL_STYLES.body}>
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
          style={{ ...RAIL_STYLES.input, flex: 1 }}
        />
        <button type="submit" disabled={!query.trim() || searching} style={RAIL_STYLES.smallBtn(true, !query.trim() || searching)}>
          {searching ? "…" : "Search"}
        </button>
      </form>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
        <button type="button" style={RAIL_STYLES.pill(kind === "video")} onClick={() => setKind("video")}>Videos</button>
        <button type="button" style={RAIL_STYLES.pill(kind === "image")} onClick={() => setKind("image")}>Photos</button>
        <select aria-label="Stock provider" value={provider} onChange={(e) => setProvider(e.target.value as "auto" | "pixabay" | "pexels")} style={{ ...RAIL_STYLES.input, width: "auto", padding: "3px 6px", fontSize: 11 }}>
          <option value="auto">Auto</option>
          <option value="pixabay">Pixabay</option>
          <option value="pexels">Pexels</option>
        </select>
        <select aria-label="Stock orientation" value={orientation} onChange={(e) => setOrientation(e.target.value as typeof orientation)} style={{ ...RAIL_STYLES.input, width: "auto", padding: "3px 6px", fontSize: 11 }}>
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
              style={RAIL_STYLES.pill(false)}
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
            <div key={key} style={RAIL_STYLES.card}>
              <div style={{ position: "relative", aspectRatio: "16 / 9", borderRadius: 5, overflow: "hidden", background: "#000" }}>
                {item.previewUrl ? (
                  <img src={item.previewUrl} alt={item.title} loading="lazy" style={{ width: "100%", height: "100%", objectFit: "cover" }} />
                ) : null}
                {item.durationSec ? (
                  <span style={{ position: "absolute", right: 4, bottom: 4, background: "rgba(0,0,0,0.72)", color: "#fff", fontSize: 10, padding: "1px 5px", borderRadius: 4 }}>
                    {fmtSec(item.durationSec)}
                  </span>
                ) : null}
                <span style={{ position: "absolute", left: 4, top: 4, background: "rgba(0,0,0,0.65)", color: "#e2e8f0", fontSize: 9, padding: "1px 4px", borderRadius: 4, textTransform: "uppercase" }}>
                  {item.provider}
                </span>
              </div>
              <div style={{ fontSize: 11, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={item.title}>
                {item.title}
              </div>
              <button type="button" disabled={Boolean(importingId)} onClick={() => void importAndPick(item)} style={RAIL_STYLES.smallBtn(true, Boolean(importingId))}>
                {busy ? "Importing…" : `${actionLabel} (0 cr)`}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function AiBrowserTab({
  companyId,
  client,
  canvasSize,
  models,
  unavailableModels,
  geminiWrite,
  actionLabel,
  onPickAsset,
  onLibraryChanged,
}: {
  companyId: string;
  client: string;
  canvasSize: string;
  models: readonly BrowserModel[];
  unavailableModels: ReadonlyArray<{ id: string; label: string; kind: "image" | "video"; note: string }>;
  geminiWrite: boolean;
  actionLabel: string;
  onPickAsset: (asset: PickedStudioAsset) => Promise<string | null> | string | null | void;
  onLibraryChanged?: () => void;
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

  useEffect(() => {
    if (!model) return;
    if (model.id !== modelId) setModelId(model.id);
    if (model.ratios.length) {
      if (model.ratios.includes(canvasSize)) setRatio(canvasSize);
      else if (!model.ratios.includes(ratio)) setRatio(model.ratios[0]!);
    }
    if (model.durations.length) setDuration(String(model.defaultDuration ?? model.durations[0]));
    else setDuration("");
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

  const pickGenerated = async (g: GenRow) => {
    if (!g.assetId) return;
    const assetKind: "video" | "image" = g.kind === "image" || kind === "image" ? "image" : "video";
    const dur = assetKind === "image" ? 3 : Math.max(2, Number(duration) || 5);
    onLibraryChanged?.();
    const failed = await onPickAsset({
      id: g.assetId,
      name: `${g.model ?? "AI"} ${assetKind}`,
      kind: assetKind,
      version: 1,
      seconds: dur,
    });
    if (typeof failed === "string" && failed) setError(failed);
    else setAddedAssets((m) => ({ ...m, [g.assetId!]: true }));
  };

  const geminiUnavailable = unavailableModels.filter((m) => isGeminiModel(m.id));
  const hasGemini = models.some((m) => isGeminiModel(m.id));

  return (
    <div data-rail-content="ai" style={RAIL_STYLES.body}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
        <button type="button" data-ai-engine="all" style={RAIL_STYLES.pill(engine === "all")} onClick={() => setEngine("all")}>All AI</button>
        <button type="button" data-ai-engine="gemini" style={RAIL_STYLES.pill(engine === "gemini")} onClick={() => setEngine("gemini")}>
          Google Gemini {hasGemini ? "✓" : ""}
        </button>
        <button type="button" data-ai-engine="higgsfield" style={RAIL_STYLES.pill(engine === "higgsfield")} onClick={() => setEngine("higgsfield")}>
          Higgsfield
        </button>
      </div>
      <div style={{ display: "flex", gap: 4 }}>
        <button type="button" style={RAIL_STYLES.pill(kind === "video")} onClick={() => setKind("video")}>Video Clip</button>
        <button type="button" style={RAIL_STYLES.pill(kind === "image")} onClick={() => setKind("image")}>Still Image</button>
      </div>

      {engine === "gemini" && !hasGemini ? (
        <PageMessage tone="info" message={geminiUnavailable[0]?.note ?? "Add your Google Gemini API key in Studio Settings to unlock Gemini Omni 1.2 Flash (video with sound) and Nano Banana 2.1."} />
      ) : null}

      {model ? (
        <>
          <label style={{ display: "grid", gap: 3, fontSize: 11 }}>
            <span style={{ opacity: 0.78 }}>Model</span>
            <select aria-label="AI generation model" data-ai-model value={model.id} onChange={(e) => setModelId(e.target.value)} style={RAIL_STYLES.input}>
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
                <button type="button" disabled={!prompt.trim() || writing} onClick={() => void draftWithGemini()} style={RAIL_STYLES.smallBtn(false, !prompt.trim() || writing)}>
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
              style={{ ...RAIL_STYLES.input, font: "inherit", resize: "vertical" }}
            />
          </label>
          <div style={{ display: "grid", gridTemplateColumns: model.durations.length ? "1fr 1fr" : "1fr", gap: 6 }}>
            {model.ratios.length ? (
              <label style={{ display: "grid", gap: 3, fontSize: 11 }}>
                <span style={{ opacity: 0.78 }}>Ratio</span>
                <select aria-label="AI aspect ratio" value={ratio} onChange={(e) => setRatio(e.target.value)} style={RAIL_STYLES.input}>
                  {model.ratios.map((r) => <option key={r} value={r}>{r}</option>)}
                </select>
              </label>
            ) : null}
            {model.durations.length ? (
              <label style={{ display: "grid", gap: 3, fontSize: 11 }}>
                <span style={{ opacity: 0.78 }}>Duration (s)</span>
                <select aria-label="AI video duration" value={duration} onChange={(e) => setDuration(e.target.value)} style={RAIL_STYLES.input}>
                  {model.durations.map((d) => <option key={d} value={String(d)}>{d}s</option>)}
                </select>
              </label>
            ) : null}
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <button type="button" disabled={!prompt.trim() || working} onClick={() => void checkEstimate()} style={RAIL_STYLES.smallBtn(false, !prompt.trim() || working)}>
              Estimate
            </button>
            <button type="button" disabled={!prompt.trim() || working} onClick={() => void runGenerate()} style={{ ...RAIL_STYLES.smallBtn(true, !prompt.trim() || working), flex: 1 }}>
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
          <div style={{ fontSize: 11, fontWeight: 600, opacity: 0.8 }}>Recent generations</div>
          {(gens.data?.generations ?? []).map((g) => (
            <div key={g.id} style={RAIL_STYLES.card}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 11 }}>
                <span>{g.model ?? "AI clip"}</span>
                <span style={{ opacity: 0.8 }}>{g.status}</span>
              </div>
              {g.error ? <div style={{ fontSize: 11, color: "#f87171" }}>{g.error}</div> : null}
              {g.status === "succeeded" && g.assetId ? (
                <button type="button" onClick={() => void pickGenerated(g)} style={RAIL_STYLES.smallBtn(true)}>
                  {addedAssets[g.assetId] ? `Added ✓ (${actionLabel} again)` : actionLabel}
                </button>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function LibraryBrowserTab({
  companyId,
  client,
  actionLabel,
  needVideoDuration,
  onPickAsset,
}: {
  companyId: string;
  client: string;
  actionLabel: string;
  needVideoDuration: boolean;
  onPickAsset: (asset: PickedStudioAsset) => Promise<string | null> | string | null | void;
}) {
  const [kind, setKind] = useState<"all" | "video" | "image">("all");
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState<LibraryAsset | null>(null);
  const [error, setError] = useState<string | null>(null);
  const params = useMemo(() => ({ companyId, client, limit: 60, ...(kind === "all" ? {} : { kind }) }), [companyId, client, kind]);
  const list = usePluginData<{ assets: LibraryAsset[] }>("assets", params);
  const q = query.trim().toLowerCase();
  const assets = (list.data?.assets ?? []).filter((a) => (a.kind === "video" || a.kind === "image") && a.status !== "archived" && (!q || a.name.toLowerCase().includes(q)));
  const previews = usePreviewUrls(companyId, needVideoDuration && pending?.kind === "video" ? [pending.id] : []);
  const pendingUrl = pending?.kind === "video" ? previews.urls[pending.id] : undefined;

  const commit = async (asset: LibraryAsset, seconds?: number) => {
    setError(null);
    const failed = await onPickAsset({
      id: asset.id,
      name: asset.name || asset.id,
      kind: asset.kind === "video" ? "video" : "image",
      version: asset.version ?? 1,
      seconds,
    });
    if (typeof failed === "string" && failed) setError(failed);
  };

  return (
    <div data-rail-content="media" style={RAIL_STYLES.body}>
      <input aria-label="Filter library media" placeholder="Search Studio Library…" value={query} onChange={(e) => setQuery(e.target.value)} style={RAIL_STYLES.input} />
      <div style={{ display: "flex", gap: 4 }}>
        {(["all", "video", "image"] as const).map((k) => (
          <button key={k} type="button" style={RAIL_STYLES.pill(kind === k)} onClick={() => setKind(k)}>
            {k === "all" ? "All" : k === "video" ? "Videos" : "Images"}
          </button>
        ))}
      </div>
      {error ? <PageMessage tone="danger" message={error} /> : null}
      {needVideoDuration && pending && pendingUrl ? (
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
            <div key={a.id} style={{ ...RAIL_STYLES.card, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
              <div style={{ minWidth: 0, flex: 1 }}>
                <div style={{ fontSize: 11, fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={a.name}>
                  {a.name || a.id}
                </div>
                <div style={{ fontSize: 10, opacity: 0.65 }}>{a.kind}</div>
              </div>
              <button
                type="button"
                disabled={Boolean(pending)}
                onClick={() => (needVideoDuration && a.kind === "video" ? setPending(a) : void commit(a, a.kind === "image" ? 3 : undefined))}
                style={RAIL_STYLES.smallBtn(true, Boolean(pending))}
              >
                {isBusy ? "…" : actionLabel}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
