/**
 * Nano Banana 3 Sprite Sheet Studio & Interactive Sprite Tester.
 * Uses native 4-channel RGBA transparency (`background: "transparent"`, `image/png`) to generate
 * multi-frame character animations in parallel (or as a single sheet), preview them on a clean
 * interactive canvas, and export a transparent PNG sprite sheet + JSON atlas.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type CSSProperties, type KeyboardEvent } from "react";
import { usePluginData } from "@paperclipai/plugin-sdk/ui";
import { Button, Field, Input, PageMessage, Select, errorText } from "@partnersinbiz/pib-plugin-ui";
import {
  SPRITE_ACTIONS,
  SPRITE_EXAMPLES,
  SPRITE_STYLES,
  SPRITE_VIEWS,
  buildParallelFramePrompts,
  buildSingleSheetPrompt,
  buildSpriteAtlasJson,
  type SpriteExample,
  type SpriteGenMode,
  type SpriteStyle,
  type SpriteView,
} from "../sprite-sheet.js";
import { useStudioAction } from "./action.js";

const FINISHED = new Set(["completed", "stored", "failed", "cancelled"]);
const CHECKER_BG =
  "repeating-conic-gradient(#d4d4d8 0% 25%, #f4f4f5 0% 50%) 50% / 16px 16px";

interface GenRow {
  id: string;
  groupId: string;
  status: string;
  assetId?: string | null;
  error?: string | null;
}

interface FrameItem {
  id: string;
  label: string;
  img: HTMLImageElement;
  previewUrl: string;
  enabled: boolean;
}

interface StudioClient {
  scopeKey: string;
  name: string;
}

interface EstimateOut {
  creditsEach: number;
  creditsTotal: number;
  remaining: number | null;
  monthlyCap: number | null;
}

function loadImg(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not decode image frame."));
    img.src = src;
  });
}

function alphaBox(img: HTMLImageElement): { x: number; y: number; w: number; h: number } {
  const c = document.createElement("canvas");
  c.width = img.naturalWidth || img.width;
  c.height = img.naturalHeight || img.height;
  const ctx = c.getContext("2d");
  if (!ctx || !c.width || !c.height) return { x: 0, y: 0, w: c.width || 1, h: c.height || 1 };
  ctx.drawImage(img, 0, 0);
  const { data } = ctx.getImageData(0, 0, c.width, c.height);
  let minX = c.width;
  let minY = c.height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < c.height; y += 1) {
    const row = y * c.width * 4;
    for (let x = 0; x < c.width; x += 1) {
      if (data[row + x * 4 + 3]! > 16) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX || maxY < minY) return { x: 0, y: 0, w: c.width, h: c.height };
  return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

/** Packs transparent frames into a uniform square-cell RGBA PNG sheet. */
function packFrames(imgs: HTMLImageElement[], alignFeet: boolean, maxCell = 384): {
  canvas: HTMLCanvasElement;
  cellW: number;
  cellH: number;
  cols: number;
  cells: HTMLCanvasElement[];
} {
  const boxes = imgs.map(alphaBox);
  let uMinX = 1;
  let uMinY = 1;
  let uMaxX = 0;
  let uMaxY = 0;
  imgs.forEach((img, i) => {
    const w = img.naturalWidth || 1;
    const h = img.naturalHeight || 1;
    const b = boxes[i]!;
    uMinX = Math.min(uMinX, b.x / w);
    uMinY = Math.min(uMinY, b.y / h);
    uMaxX = Math.max(uMaxX, (b.x + b.w) / w);
    uMaxY = Math.max(uMaxY, (b.y + b.h) / h);
  });
  const maxBoxDim = Math.max(
    64,
    ...boxes.map((b) => Math.max(b.w, b.h)),
  );
  const cell = Math.min(maxCell, Math.max(64, Math.ceil(maxBoxDim * 1.1)));
  const cols = imgs.length <= 6 ? imgs.length : Math.ceil(imgs.length / 2);
  const rows = Math.ceil(imgs.length / cols);

  const cells = imgs.map((img, i) => {
    const c = document.createElement("canvas");
    c.width = cell;
    c.height = cell;
    const g = c.getContext("2d")!;
    const iw = img.naturalWidth || 1;
    const ih = img.naturalHeight || 1;
    if (alignFeet) {
      const b = boxes[i]!;
      const scale = Math.min((cell * 0.88) / b.w, (cell * 0.88) / b.h);
      const dw = b.w * scale;
      const dh = b.h * scale;
      const dx = (cell - dw) / 2;
      const dy = cell * 0.94 - dh;
      g.drawImage(img, b.x, b.y, b.w, b.h, dx, dy, dw, dh);
    } else {
      const sx = uMinX * iw;
      const sy = uMinY * ih;
      const sw = Math.max(1, (uMaxX - uMinX) * iw);
      const sh = Math.max(1, (uMaxY - uMinY) * ih);
      const scale = Math.min((cell * 0.9) / sw, (cell * 0.9) / sh);
      const dw = sw * scale;
      const dh = sh * scale;
      g.drawImage(img, sx, sy, sw, sh, (cell - dw) / 2, (cell - dh) / 2, dw, dh);
    }
    return c;
  });

  const sheet = document.createElement("canvas");
  sheet.width = cols * cell;
  sheet.height = rows * cell;
  const sg = sheet.getContext("2d")!;
  cells.forEach((c, i) => {
    sg.drawImage(c, (i % cols) * cell, Math.floor(i / cols) * cell);
  });
  return { canvas: sheet, cellW: cell, cellH: cell, cols, cells };
}

async function sliceSheet(img: HTMLImageElement, cols: number, rows: number): Promise<FrameItem[]> {
  const cw = Math.max(1, Math.floor((img.naturalWidth || img.width) / cols));
  const ch = Math.max(1, Math.floor((img.naturalHeight || img.height) / rows));
  const out: FrameItem[] = [];
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const canvas = document.createElement("canvas");
      canvas.width = cw;
      canvas.height = ch;
      canvas.getContext("2d")!.drawImage(img, c * cw, r * ch, cw, ch, 0, 0, cw, ch);
      const url = canvas.toDataURL("image/png");
      const frameImg = await loadImg(url);
      const idx = r * cols + c + 1;
      out.push({ id: `cell-${idx}`, label: `F${idx}`, img: frameImg, previewUrl: url, enabled: true });
    }
  }
  return out;
}

function triggerDownload(filename: string, href: string) {
  const a = document.createElement("a");
  a.href = href;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

const pill = (active: boolean): CSSProperties => ({
  padding: "5px 10px",
  borderRadius: 8,
  border: `1px solid ${active ? "var(--foreground)" : "var(--border)"}`,
  background: active ? "var(--foreground)" : "transparent",
  color: active ? "var(--background)" : "inherit",
  font: "inherit",
  fontSize: 12,
  fontWeight: active ? 600 : 500,
  cursor: "pointer",
});

interface SpritePlayerProps {
  frames: FrameItem[];
  onToggleFrame: (id: string) => void;
  action: string;
  view: SpriteView;
  alignFeet: boolean;
  onAlignFeetChange?: (next: boolean) => void;
  sheetGrid?: { cols: number; rows: number; onChange: (cols: number, rows: number) => void };
  canSave?: boolean;
  saving?: boolean;
  onSaveToLibrary?: (pngDataUrl: string, name: string) => void;
}

function SpritePlayer({
  frames,
  onToggleFrame,
  action,
  view,
  alignFeet,
  onAlignFeetChange,
  sheetGrid,
  canSave,
  saving,
  onSaveToLibrary,
}: SpritePlayerProps) {
  const [playing, setPlaying] = useState(true);
  const [fps, setFps] = useState(10);
  const [zoom, setZoom] = useState(2);
  const [flipX, setFlipX] = useState(false);
  const [pixelated, setPixelated] = useState(true);
  const [onion, setOnion] = useState(false);
  const [bg, setBg] = useState<"checker" | "dark" | "light">("checker");
  const [cursor, setCursor] = useState(0);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const active = useMemo(() => frames.filter((f) => f.enabled), [frames]);
  const packed = useMemo(() => (active.length ? packFrames(active.map((f) => f.img), alignFeet) : null), [active, alignFeet]);

  useEffect(() => {
    setCursor((i) => (active.length ? i % active.length : 0));
  }, [active.length]);

  useEffect(() => {
    if (!playing || active.length <= 1) return;
    const ms = Math.max(35, Math.round(1000 / Math.max(1, fps)));
    const id = window.setInterval(() => setCursor((i) => (i + 1) % active.length), ms);
    return () => window.clearInterval(id);
  }, [playing, fps, active.length]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !packed || !packed.cells.length) return;
    const idx = cursor % packed.cells.length;
    const size = 280;
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d")!;
    ctx.clearRect(0, 0, size, size);
    ctx.imageSmoothingEnabled = !pixelated;

    // Clean baseline hairline (no game graphics or scenery)
    ctx.strokeStyle = bg === "dark" ? "rgba(255,255,255,0.14)" : "rgba(0,0,0,0.12)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(24, size - 28.5);
    ctx.lineTo(size - 24, size - 28.5);
    ctx.stroke();

    const drawCell = (cell: HTMLCanvasElement, alpha: number) => {
      const baseScale = Math.min((size - 56) / cell.width, (size - 56) / cell.height);
      const dw = cell.width * baseScale * (zoom / 2);
      const dh = cell.height * baseScale * (zoom / 2);
      ctx.save();
      ctx.globalAlpha = alpha;
      ctx.translate(size / 2, size - 28 - dh / 2);
      if (flipX) ctx.scale(-1, 1);
      ctx.drawImage(cell, -dw / 2, -dh / 2, dw, dh);
      ctx.restore();
    };

    if (onion && packed.cells.length > 1) {
      drawCell(packed.cells[(idx - 1 + packed.cells.length) % packed.cells.length]!, 0.25);
    }
    drawCell(packed.cells[idx]!, 1);
  }, [packed, cursor, zoom, flipX, pixelated, onion, bg]);

  const safeSlug = (action.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "_") || "sprite");

  function exportPng() {
    if (!packed) return;
    triggerDownload(`${safeSlug}_${view}_sheet.png`, packed.canvas.toDataURL("image/png"));
  }

  function exportAtlas() {
    if (!packed) return;
    const atlas = buildSpriteAtlasJson({
      action: safeSlug,
      view,
      fps,
      cellWidth: packed.cellW,
      cellHeight: packed.cellH,
      cols: packed.cols,
      frameCount: packed.cells.length,
      imageName: `${safeSlug}_${view}_sheet.png`,
    });
    const url = URL.createObjectURL(new Blob([JSON.stringify(atlas, null, 2)], { type: "application/json" }));
    triggerDownload(`${safeSlug}_${view}_atlas.json`, url);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function handleKey(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      setFlipX(true);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      setFlipX(false);
    } else if (e.key === " ") {
      e.preventDefault();
      setCursor(0);
      setPlaying(true);
    } else if (e.key.toLowerCase() === "p") {
      e.preventDefault();
      setPlaying((p) => !p);
    }
  }

  const stageBg: CSSProperties =
    bg === "dark"
      ? { background: "#141418" }
      : bg === "light"
        ? { background: "#fafafa" }
        : { background: CHECKER_BG };

  return (
    <div style={{ display: "grid", gap: 12 }}>
      <div
        tabIndex={0}
        onKeyDown={handleKey}
        aria-label="Interactive sprite canvas (Arrow keys flip direction, Space restarts action)"
        style={{
          ...stageBg,
          borderRadius: 12,
          border: "1px solid var(--border)",
          minHeight: 300,
          display: "grid",
          placeItems: "center",
          position: "relative",
          outline: "none",
        }}
      >
        {packed ? (
          <canvas ref={canvasRef} style={{ width: 280, height: 280, imageRendering: pixelated ? "pixelated" : "auto" }} />
        ) : (
          <div style={{ textAlign: "center", padding: 24, maxWidth: 320, color: bg === "dark" ? "#a1a1aa" : "#52525b", fontSize: 13 }}>
            Generate a sprite sheet to test it here on a clean transparent canvas.
          </div>
        )}
        <div style={{ position: "absolute", top: 8, right: 8, display: "flex", gap: 4 }}>
          {(["checker", "dark", "light"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              onClick={() => setBg(mode)}
              style={{
                padding: "3px 7px",
                borderRadius: 6,
                border: "1px solid var(--border)",
                background: bg === mode ? "var(--foreground)" : "var(--background)",
                color: bg === mode ? "var(--background)" : "var(--foreground)",
                fontSize: 11,
                cursor: "pointer",
              }}
            >
              {mode}
            </button>
          ))}
        </div>
        {packed ? (
          <div style={{ position: "absolute", bottom: 8, left: 10, fontSize: 11, padding: "2px 6px", borderRadius: 5, background: "rgba(0,0,0,0.55)", color: "#fff" }}>
            Frame {(cursor % packed.cells.length) + 1}/{packed.cells.length} · {packed.canvas.width}×{packed.canvas.height} RGBA · ←/→ flip · Space trigger
          </div>
        ) : null}
      </div>

      {/* Playback controls */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
        <Button variant="secondary" style={{ height: 30, fontSize: 12 }} disabled={!packed} onClick={() => setPlaying((p) => !p)}>
          {playing ? "Pause" : "Play"}
        </Button>
        <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12 }}>
          <span>{fps} fps</span>
          <input type="range" min={1} max={24} value={fps} onChange={(e) => setFps(Number(e.target.value))} style={{ width: 90 }} />
        </label>
        <div style={{ display: "inline-flex", gap: 3 }}>
          {[1, 2, 3, 4].map((z) => (
            <button key={z} type="button" style={pill(zoom === z)} onClick={() => setZoom(z)}>
              {z}×
            </button>
          ))}
        </div>
        <button type="button" style={pill(flipX)} onClick={() => setFlipX((v) => !v)}>Flip X</button>
        <button type="button" style={pill(pixelated)} onClick={() => setPixelated((v) => !v)}>Crisp</button>
        <button type="button" style={pill(onion)} onClick={() => setOnion((v) => !v)}>Onion</button>
        {onAlignFeetChange ? (
          <button type="button" style={pill(alignFeet)} onClick={() => onAlignFeetChange(!alignFeet)} title="Pin every frame's feet to the baseline (best for run/walk; turn off for jump arcs)">
            Foot-align
          </button>
        ) : null}
      </div>

      {sheetGrid ? (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", fontSize: 12 }}>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
            Cols
            <Select aria-label="Sheet columns" value={String(sheetGrid.cols)} onChange={(e) => sheetGrid.onChange(Number(e.target.value), sheetGrid.rows)} style={{ width: 64 }}>
              {[1, 2, 3, 4, 5, 6, 8].map((n) => <option key={n} value={n}>{n}</option>)}
            </Select>
          </label>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
            Rows
            <Select aria-label="Sheet rows" value={String(sheetGrid.rows)} onChange={(e) => sheetGrid.onChange(sheetGrid.cols, Number(e.target.value))} style={{ width: 64 }}>
              {[1, 2, 3, 4].map((n) => <option key={n} value={n}>{n}</option>)}
            </Select>
          </label>
          <span style={{ color: "var(--muted-foreground)" }}>Slice single-image grid into frames</span>
        </div>
      ) : null}

      {/* Frame strip */}
      {frames.length > 0 ? (
        <div style={{ display: "flex", gap: 6, overflowX: "auto", paddingBottom: 4 }}>
          {frames.map((f, idx) => {
            const activeIdx = active.findIndex((a) => a.id === f.id);
            const current = activeIdx >= 0 && activeIdx === cursor % Math.max(1, active.length);
            return (
              <div
                key={f.id}
                style={{
                  flex: "0 0 68px",
                  borderRadius: 8,
                  border: `1.5px solid ${current ? "var(--foreground)" : "var(--border)"}`,
                  opacity: f.enabled ? 1 : 0.4,
                  overflow: "hidden",
                  background: CHECKER_BG,
                }}
              >
                <button
                  type="button"
                  onClick={() => {
                    if (activeIdx >= 0) {
                      setPlaying(false);
                      setCursor(activeIdx);
                    }
                  }}
                  style={{ display: "block", width: "100%", height: 58, padding: 2, border: 0, background: "transparent", cursor: "pointer" }}
                >
                  <img src={f.previewUrl} alt={`Frame ${idx + 1}`} style={{ width: "100%", height: "100%", objectFit: "contain", imageRendering: pixelated ? "pixelated" : "auto" }} />
                </button>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "2px 5px", background: "var(--card)", fontSize: 10 }}>
                  <span>{f.label}</span>
                  <button
                    type="button"
                    aria-label={f.enabled ? `Exclude ${f.label}` : `Include ${f.label}`}
                    onClick={() => onToggleFrame(f.id)}
                    style={{ border: 0, background: "transparent", color: "inherit", cursor: "pointer", padding: 0, fontSize: 11 }}
                  >
                    {f.enabled ? "✓" : "○"}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {/* Export bar */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
        <Button disabled={!packed} onClick={exportPng}>
          Download PNG sheet
        </Button>
        <Button variant="secondary" disabled={!packed} onClick={exportAtlas}>
          Download JSON atlas
        </Button>
        {canSave && onSaveToLibrary ? (
          <Button
            variant="secondary"
            disabled={!packed || saving}
            onClick={() => packed && onSaveToLibrary(packed.canvas.toDataURL("image/png"), `${safeSlug}-${view}-sheet`)}
          >
            {saving ? "Saving…" : "Save sheet to Library"}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

export interface SpriteSheetStudioProps {
  companyId: string;
  clients: StudioClient[];
  canGenerate: boolean;
  onBack: () => void;
  onStored: () => void;
}

export function SpriteSheetStudio({ companyId, clients, canGenerate, onBack, onStored }: SpriteSheetStudioProps) {
  const [examplesOpen, setExamplesOpen] = useState(false);
  const [refAssetId, setRefAssetId] = useState("");
  const [refName, setRefName] = useState("");
  const [refPreview, setRefPreview] = useState<string | null>(null);
  const [characterPrompt, setCharacterPrompt] = useState("");
  const [view, setView] = useState<SpriteView>("platformer");
  const [action, setAction] = useState<string>("jump");
  const [style, setStyle] = useState<SpriteStyle>("pixel");
  const [genMode, setGenMode] = useState<SpriteGenMode>("parallel");
  const [frameCount, setFrameCount] = useState(6);
  const [client, setClient] = useState("own");
  const [alignFeet, setAlignFeet] = useState(false);

  const [estimate, setEstimate] = useState<{ each: number; total: number; remaining: number | null; monthlyCap: number | null; count: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [savingSheet, setSavingSheet] = useState(false);
  const [msg, setMsg] = useState<{ text: string; tone: "danger" | "success" } | null>(null);

  const [orderedGroups, setOrderedGroups] = useState<string[]>([]);
  const [runMode, setRunMode] = useState<SpriteGenMode>("parallel");
  const [frames, setFrames] = useState<FrameItem[]>([]);
  const [sheetSourceImg, setSheetSourceImg] = useState<HTMLImageElement | null>(null);
  const [sheetGrid, setSheetGrid] = useState({ cols: 3, rows: 2 });
  const loadedKeyRef = useRef("");

  const estimateAction = useStudioAction("estimate");
  const generateAction = useStudioAction("generate");
  const uploadAction = useStudioAction("upload-image");
  const assetDataAction = useStudioAction("asset-data");

  const library = usePluginData<{ assets: Array<{ id: string; name: string; mime: string }> }>(
    "assets",
    useMemo(() => ({ companyId, kind: "image", limit: 40 }), [companyId]),
  );
  const imageAssets = useMemo(
    () => (library.data?.assets ?? []).filter((a) => a.mime === "image/png" || a.mime === "image/jpeg" || a.mime === "image/webp"),
    [library.data?.assets],
  );

  const gens = usePluginData<{ generations: GenRow[] }>(
    "generations",
    useMemo(() => (orderedGroups.length ? { companyId, groupIds: orderedGroups } : { companyId, groupIds: [] }), [companyId, orderedGroups]),
  );
  const genRows = orderedGroups.length ? (gens.data?.generations ?? []) : [];
  const pending = orderedGroups.length > 0 && (genRows.length < orderedGroups.length || genRows.some((g) => !FINISHED.has(g.status)));

  useEffect(() => {
    if (!pending) return;
    const t = window.setInterval(() => gens.refresh(), 3000);
    return () => window.clearInterval(t);
  }, [pending, gens.refresh]);

  // Invalidate estimate on input change
  useEffect(() => {
    setEstimate(null);
  }, [refAssetId, characterPrompt, view, action, style, genMode, frameCount, client]);

  // Auto-load completed frames into the canvas tester
  const readyIds = useMemo(() => {
    if (!orderedGroups.length) return [];
    const byGroup = new Map<string, GenRow>();
    for (const r of genRows) byGroup.set(r.groupId, r);
    return orderedGroups.map((gid) => byGroup.get(gid)?.assetId ?? "").filter(Boolean);
  }, [orderedGroups, genRows]);
  const readyKey = `${runMode}:${readyIds.join(",")}`;

  useEffect(() => {
    if (!readyIds.length || pending || loadedKeyRef.current === readyKey) return;
    loadedKeyRef.current = readyKey;
    onStored();
    let live = true;
    (async () => {
      try {
        if (runMode === "sheet") {
          const out = (await assetDataAction({ companyId, assetId: readyIds[0]! })) as { mime: string; base64: string };
          const img = await loadImg(`data:${out.mime};base64,${out.base64}`);
          if (!live) return;
          setSheetSourceImg(img);
          const sliced = await sliceSheet(img, sheetGrid.cols, sheetGrid.rows);
          if (live) setFrames(sliced);
        } else {
          const loaded = await Promise.all(
            readyIds.map(async (id, i) => {
              const out = (await assetDataAction({ companyId, assetId: id })) as { mime: string; base64: string };
              const url = `data:${out.mime};base64,${out.base64}`;
              const img = await loadImg(url);
              return { id, label: `F${i + 1}`, img, previewUrl: url, enabled: true } as FrameItem;
            }),
          );
          if (!live) return;
          setSheetSourceImg(null);
          setFrames(loaded);
        }
      } catch (err) {
        if (live) setMsg({ text: errorText(err), tone: "danger" });
      }
    })();
    return () => {
      live = false;
    };
  }, [readyKey, pending, runMode, companyId]);

  const applyExample = (ex: SpriteExample) => {
    setRefAssetId("");
    setRefName("");
    setRefPreview(null);
    setCharacterPrompt(ex.characterPrompt);
    setView(ex.view);
    setAction(ex.action);
    setStyle(ex.style);
    setFrameCount(ex.frames);
    setAlignFeet(ex.action !== "jump");
    setExamplesOpen(false);
    setMsg(null);
  };

  async function onUploadFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setUploading(true);
    setMsg(null);
    try {
      const dataUrl = await new Promise<string>((res, rej) => {
        const reader = new FileReader();
        reader.onload = () => res(String(reader.result ?? ""));
        reader.onerror = () => rej(new Error("Could not read file."));
        reader.readAsDataURL(file);
      });
      const out = (await uploadAction({
        companyId,
        base64: dataUrl,
        name: file.name,
        kind: "reference",
        ...(client !== "own" ? { client } : {}),
      })) as { asset: { id: string; name: string } };
      setRefAssetId(out.asset.id);
      setRefName(out.asset.name);
      setRefPreview(dataUrl);
      onStored();
    } catch (err) {
      setMsg({ text: errorText(err), tone: "danger" });
    } finally {
      setUploading(false);
    }
  }

  async function onPickLibraryRef(id: string) {
    setRefAssetId(id);
    if (!id) {
      setRefName("");
      setRefPreview(null);
      return;
    }
    const found = imageAssets.find((a) => a.id === id);
    setRefName(found?.name ?? "Library image");
    try {
      const out = (await assetDataAction({ companyId, assetId: id })) as { mime: string; base64: string };
      setRefPreview(`data:${out.mime};base64,${out.base64}`);
    } catch {
      setRefPreview(null);
    }
  }

  const sheetColsRows = frameCount === 4 ? { cols: 4, rows: 1 } : frameCount === 8 ? { cols: 4, rows: 2 } : { cols: 3, rows: 2 };

  const basePayload = (prompt: string, name: string) => ({
    companyId,
    model: "gemini-nano-banana-3",
    prompt,
    ratio: genMode === "parallel" ? "1:1" : "16:9",
    resolution: genMode === "parallel" ? "1K" : "2K",
    background: "transparent",
    batchSize: 1,
    name,
    ...(client !== "own" ? { client } : {}),
    ...(refAssetId ? { referenceAssetIds: [refAssetId] } : {}),
  });

  const canRun = canGenerate && !busy && !uploading && (Boolean(refAssetId) || characterPrompt.trim().length > 0);

  async function runEstimate() {
    setBusy(true);
    setMsg(null);
    try {
      const opts = { characterDescription: characterPrompt, hasReferenceImage: Boolean(refAssetId), view, action, style, frameCount };
      const samplePrompt =
        genMode === "parallel"
          ? buildParallelFramePrompts(opts)[0]!
          : buildSingleSheetPrompt(opts, sheetColsRows.cols, sheetColsRows.rows);
      const out = (await estimateAction(basePayload(samplePrompt, `${action} sprite`))) as EstimateOut;
      const count = genMode === "parallel" ? frameCount : 1;
      setEstimate({
        each: out.creditsEach,
        total: Math.round(out.creditsEach * count * 100) / 100,
        remaining: out.remaining,
        monthlyCap: out.monthlyCap,
        count,
      });
    } catch (err) {
      setMsg({ text: errorText(err), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  async function runGenerate() {
    setBusy(true);
    setMsg(null);
    try {
      const opts = { characterDescription: characterPrompt, hasReferenceImage: Boolean(refAssetId), view, action, style, frameCount };
      loadedKeyRef.current = "";
      setRunMode(genMode);
      setAlignFeet(action.trim().toLowerCase() !== "jump");
      if (genMode === "parallel") {
        const prompts = buildParallelFramePrompts(opts);
        const results = await Promise.all(
          prompts.map((p, i) => generateAction(basePayload(p, `${action} sprite frame ${i + 1}/${prompts.length}`)) as Promise<{ groupId?: string }>),
        );
        const gids = results.map((r) => r.groupId).filter((g): g is string => Boolean(g));
        setOrderedGroups(gids);
        setMsg({ text: `Queued ${gids.length} transparent Nano Banana 3 frames in parallel. Preview updates automatically when ready.`, tone: "success" });
      } else {
        setSheetGrid(sheetColsRows);
        const prompt = buildSingleSheetPrompt(opts, sheetColsRows.cols, sheetColsRows.rows);
        const out = (await generateAction(basePayload(prompt, `${action} sprite sheet ${sheetColsRows.cols}x${sheetColsRows.rows}`))) as { groupId?: string };
        setOrderedGroups(out.groupId ? [out.groupId] : []);
        setMsg({ text: "Queued transparent 2K sprite sheet. Preview updates automatically when ready.", tone: "success" });
      }
      setEstimate(null);
    } catch (err) {
      setMsg({ text: errorText(err), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  const resliceSheet = useCallback(
    async (cols: number, rows: number) => {
      setSheetGrid({ cols, rows });
      if (!sheetSourceImg) return;
      setFrames(await sliceSheet(sheetSourceImg, cols, rows));
    },
    [sheetSourceImg],
  );

  async function savePackedSheet(pngDataUrl: string, name: string) {
    setSavingSheet(true);
    setMsg(null);
    try {
      await uploadAction({
        companyId,
        base64: pngDataUrl,
        name,
        kind: "sheet",
        ...(client !== "own" ? { client } : {}),
      });
      onStored();
      setMsg({ text: `Saved "${name}.png" to Studio Library.`, tone: "success" });
    } catch (err) {
      setMsg({ text: errorText(err), tone: "danger" });
    } finally {
      setSavingSheet(false);
    }
  }

  const doneCount = genRows.filter((g) => g.assetId).length;
  const failedCount = genRows.filter((g) => g.status === "failed").length;

  return (
    <section aria-label="Sprite Sheet Studio" style={{ display: "grid", gap: 14 }}>
      <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
        <div>
          <strong style={{ fontSize: 16 }}>Sprite Sheet Studio</strong>
          <div style={{ fontSize: 12, color: "var(--muted-foreground)" }}>
            Nano Banana 3 native RGBA transparency · multi-frame consistency · interactive test canvas · PNG + JSON atlas
          </div>
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <Button variant="secondary" style={{ height: 30, fontSize: 12 }} onClick={() => setExamplesOpen((o) => !o)}>
            {examplesOpen ? "Hide examples" : "Examples"}
          </Button>
          <Button variant="secondary" style={{ height: 30, fontSize: 12 }} onClick={onBack}>
            Back to Generate
          </Button>
        </div>
      </div>

      {/* Tucked-away Examples drawer (never in main nav) */}
      {examplesOpen ? (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))", gap: 10, padding: 12, borderRadius: 12, border: "1px solid var(--border)", background: "var(--card)" }}>
          {SPRITE_EXAMPLES.map((ex) => (
            <button
              key={ex.id}
              type="button"
              onClick={() => applyExample(ex)}
              style={{
                textAlign: "left",
                padding: 10,
                borderRadius: 10,
                border: "1px solid var(--border)",
                background: "var(--background)",
                color: "inherit",
                cursor: "pointer",
                display: "grid",
                gap: 4,
              }}
            >
              <strong style={{ fontSize: 13 }}>{ex.title}</strong>
              <span style={{ fontSize: 11.5, color: "var(--muted-foreground)", lineHeight: 1.35 }}>{ex.tagline}</span>
              <span style={{ fontSize: 11, color: "var(--muted-foreground)" }}>
                {ex.view} · {ex.action} · {ex.style} · {ex.frames} frames
              </span>
            </button>
          ))}
        </div>
      ) : null}

      <div style={{ display: "flex", flexWrap: "wrap", gap: 16, alignItems: "flex-start" }}>
        {/* Left: photo upload + sprite configuration */}
        <div style={{ flex: "1 1 360px", minWidth: 0, display: "grid", gap: 12, padding: 14, borderRadius: 12, border: "1px solid var(--border)", background: "var(--card)" }}>
          <Field label="Reference photo (optional — upload any photo or pick from Library)">
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
              <label style={{ ...pill(false), display: "inline-flex", alignItems: "center", gap: 6 }}>
                <span>{uploading ? "Uploading…" : "Upload photo"}</span>
                <input type="file" accept="image/png,image/jpeg,image/webp" disabled={uploading || !canGenerate} onChange={(e) => void onUploadFile(e)} style={{ display: "none" }} />
              </label>
              <Select aria-label="Library reference image" value={refAssetId} onChange={(e) => void onPickLibraryRef(e.target.value)} style={{ flex: "1 1 160px" }}>
                <option value="">Or pick from Library…</option>
                {imageAssets.map((a) => (
                  <option key={a.id} value={a.id}>{a.name}</option>
                ))}
              </Select>
              {refAssetId ? (
                <Button variant="secondary" style={{ height: 28, fontSize: 11.5 }} onClick={() => { setRefAssetId(""); setRefName(""); setRefPreview(null); }}>
                  Clear
                </Button>
              ) : null}
            </div>
            {refPreview ? (
              <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 6, padding: 6, borderRadius: 8, border: "1px solid var(--border)" }}>
                <img src={refPreview} alt={refName} style={{ width: 48, height: 48, objectFit: "cover", borderRadius: 6 }} />
                <span style={{ fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{refName}</span>
              </div>
            ) : null}
          </Field>

          <Field label={refAssetId ? "Character notes (optional)" : "Character description"}>
            <textarea
              aria-label="Character description"
              rows={3}
              value={characterPrompt}
              onChange={(e) => setCharacterPrompt(e.target.value)}
              placeholder={refAssetId ? "Optional tweaks (e.g. add red cape, keep round glasses)" : "Describe the sprite character, or open Examples above"}
              style={{ width: "100%", boxSizing: "border-box", font: "inherit", fontSize: 12.5, padding: 8, borderRadius: 8, border: "1px solid var(--border)", background: "transparent", color: "inherit", resize: "vertical" }}
            />
          </Field>

          <Field label="View">
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {SPRITE_VIEWS.map((v) => (
                <button key={v.id} type="button" style={pill(view === v.id)} onClick={() => setView(v.id)}>
                  {v.label}
                </button>
              ))}
            </div>
          </Field>

          <Field label="Action">
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 6 }}>
              {SPRITE_ACTIONS.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  style={pill(action.toLowerCase() === a.id)}
                  onClick={() => {
                    setAction(a.id);
                    setAlignFeet(a.id !== "jump");
                  }}
                >
                  {a.label}
                </button>
              ))}
            </div>
            <Input aria-label="Custom action" value={action} maxLength={40} placeholder="Or type any action (e.g. double jump, cast spell)" onChange={(e) => setAction(e.target.value)} />
          </Field>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(135px, 1fr))", gap: 10 }}>
            <Field label="Style">
              <Select aria-label="Sprite style" value={style} onChange={(e) => setStyle(e.target.value as SpriteStyle)}>
                {SPRITE_STYLES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
              </Select>
            </Field>
            <Field label="Frames">
              <Select aria-label="Frame count" value={String(frameCount)} onChange={(e) => setFrameCount(Number(e.target.value))}>
                {[4, 6, 8].map((n) => <option key={n} value={n}>{n} frames</option>)}
              </Select>
            </Field>
            <Field label="Generation">
              <Select aria-label="Generation mode" value={genMode} onChange={(e) => setGenMode(e.target.value as SpriteGenMode)}>
                <option value="parallel">Parallel 1K frames</option>
                <option value="sheet">Single 2K sheet</option>
              </Select>
            </Field>
            <Field label="For">
              <Select aria-label="For client" value={client} onChange={(e) => setClient(e.target.value)}>
                <option value="own">Own work</option>
                {clients.map((c) => <option key={c.scopeKey} value={c.scopeKey}>{c.name}</option>)}
              </Select>
            </Field>
          </div>

          {msg ? <PageMessage tone={msg.tone} message={msg.text} /> : null}
          {estimate ? (
            <div style={{ fontSize: 12.5, display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
              <strong>{estimate.total} credits ({estimate.count} × {estimate.each})</strong>
              <span style={{ color: "var(--muted-foreground)" }}>
                {estimate.monthlyCap === null ? "Generation is off (no cap)." : `${estimate.remaining} of ${estimate.monthlyCap} left this month.`}
              </span>
            </div>
          ) : null}

          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <Button variant="secondary" disabled={!canRun} onClick={() => void runEstimate()}>
              Estimate
            </Button>
            <Button disabled={!canRun || !estimate} onClick={() => void runGenerate()}>
              {busy ? "Queueing…" : estimate ? `Generate (${estimate.total} cr)` : "Generate"}
            </Button>
          </div>

          {orderedGroups.length > 0 ? (
            <div style={{ fontSize: 12, color: "var(--muted-foreground)" }}>
              {pending
                ? `Generating… ${doneCount}/${orderedGroups.length} ready${failedCount ? ` · ${failedCount} failed` : ""}`
                : `Completed: ${doneCount}/${orderedGroups.length} frame${orderedGroups.length === 1 ? "" : "s"} loaded${failedCount ? ` (${failedCount} failed)` : ""}.`}
            </div>
          ) : null}
        </div>

        {/* Right: clean interactive test canvas & export */}
        <div style={{ flex: "1 1 420px", minWidth: 0, padding: 14, borderRadius: 12, border: "1px solid var(--border)", background: "var(--card)" }}>
          <SpritePlayer
            frames={frames}
            onToggleFrame={(id) => setFrames((prev) => prev.map((f) => (f.id === id ? { ...f, enabled: !f.enabled } : f)))}
            action={action}
            view={view}
            alignFeet={alignFeet}
            onAlignFeetChange={runMode === "parallel" ? setAlignFeet : undefined}
            sheetGrid={runMode === "sheet" && sheetSourceImg ? { ...sheetGrid, onChange: (c, r) => void resliceSheet(c, r) } : undefined}
            canSave={canGenerate}
            saving={savingSheet}
            onSaveToLibrary={(url, name) => void savePackedSheet(url, name)}
          />
        </div>
      </div>
    </section>
  );
}

export interface SpriteTesterModalProps {
  companyId: string;
  assetId: string;
  assetName: string;
  onClose: () => void;
}

export function SpriteTesterModal({ companyId, assetId, assetName, onClose }: SpriteTesterModalProps) {
  const assetData = useStudioAction("asset-data");
  const [sourceImg, setSourceImg] = useState<HTMLImageElement | null>(null);
  const [frames, setFrames] = useState<FrameItem[]>([]);
  const [grid, setGrid] = useState({ cols: 4, rows: 1 });
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const out = (await assetData({ companyId, assetId })) as { mime: string; base64: string };
        const img = await loadImg(`data:${out.mime};base64,${out.base64}`);
        if (!live) return;
        setSourceImg(img);
        const initCols = img.naturalWidth > img.naturalHeight * 2 ? 4 : img.naturalWidth > img.naturalHeight ? 3 : 2;
        const initRows = img.naturalWidth > img.naturalHeight * 2 ? 1 : 2;
        setGrid({ cols: initCols, rows: initRows });
        setFrames(await sliceSheet(img, initCols, initRows));
      } catch (e) {
        if (live) setErr(errorText(e));
      }
    })();
    return () => {
      live = false;
    };
  }, [companyId, assetId]);

  const onGridChange = async (cols: number, rows: number) => {
    setGrid({ cols, rows });
    if (sourceImg) setFrames(await sliceSheet(sourceImg, cols, rows));
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Sprite sheet tester: ${assetName}`}
      style={{ position: "fixed", inset: 0, zIndex: 80, background: "rgba(0,0,0,0.6)", display: "grid", placeItems: "center", padding: 16 }}
    >
      <div style={{ width: "min(680px, 100%)", maxHeight: "92vh", overflowY: "auto", borderRadius: 12, border: "1px solid var(--border)", background: "var(--background)", padding: 16, display: "grid", gap: 12 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <strong style={{ fontSize: 15 }}>Sprite sheet tester · {assetName}</strong>
          <Button variant="secondary" style={{ height: 28, fontSize: 12 }} onClick={onClose}>Close</Button>
        </div>
        {err ? <PageMessage tone="danger" message={err} /> : null}
        <SpritePlayer
          frames={frames}
          onToggleFrame={(id) => setFrames((prev) => prev.map((f) => (f.id === id ? { ...f, enabled: !f.enabled } : f)))}
          action={assetName.replace(/\.[^.]+$/, "")}
          view="platformer"
          alignFeet={false}
          sheetGrid={{ ...grid, onChange: (c, r) => void onGridChange(c, r) }}
        />
      </div>
    </div>
  );
}
