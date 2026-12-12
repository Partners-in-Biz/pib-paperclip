/**
 * Interactive SVG Layer & Text Editor for Nano Banana 3 layered SVGs (`task: "svg_layering"`).
 * Edits live `<text>` copy/hex/font/size, toggles/reorders/fades/drags `<g>` layers (preserving shadows,
 * reflections, masks and `<filter>` effects), saves new SVG versions, and exports PNGs to Studio Library.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { Button, errorText, PageMessage } from "@partnersinbiz/pib-plugin-ui";
import { useStudioAction } from "./action.js";

export interface SvgEditorModalProps {
  companyId: string;
  assetId: string;
  assetName: string;
  canSave: boolean;
  onClose: () => void;
  onSaved?: (nextVersion?: number, exportedAssetId?: string) => void;
}

interface LayerInfo { idx: number; label: string; hidden: boolean; opacity: number; dx: number; dy: number; scale: number }
interface TextInfo { idx: number; label: string; text: string; fill: string; fontSize: string; fontWeight: string; fontFamily: string; letterSpacing: string; dx: number; dy: number }

const NON_VISUAL = new Set(["defs", "style", "title", "desc", "metadata"]);
const EDIT_ATTR = "data-pib-edit";
const BASE_TF_ATTR = "data-pib-base-tf";
const FONTS = ["", "Inter, sans-serif", "Georgia, serif", '"Space Grotesk", sans-serif', '"Playfair Display", serif', '"JetBrains Mono", monospace', "Helvetica, Arial, sans-serif"];

export function cleanClientSvg(raw: string): string {
  return raw
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, "")
    .replace(/<script\b[^>]*\/\s*>/gi, "")
    .replace(/<foreignObject\b[\s\S]*?<\/foreignObject\s*>/gi, "")
    .replace(/<foreignObject\b[^>]*\/\s*>/gi, "")
    .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/(href|xlink:href)\s*=\s*(["'])\s*(?:javascript|vbscript|data:text\/html)[^"']*\2/gi, '$1=""');
}

function parseOffset(el: Element) {
  const [dx = 0, dy = 0, scale = 1] = (el.getAttribute(EDIT_ATTR) ?? "").split(",").map(Number);
  return { dx: Number.isFinite(dx) ? dx : 0, dy: Number.isFinite(dy) ? dy : 0, scale: Number.isFinite(scale) && scale > 0 ? scale : 1 };
}

function applyOffset(el: Element, dx: number, dy: number, scale: number) {
  if (!el.hasAttribute(BASE_TF_ATTR)) el.setAttribute(BASE_TF_ATTR, el.getAttribute("transform") ?? "");
  const base = (el.getAttribute(BASE_TF_ATTR) ?? "").trim();
  const rdx = Math.round(dx * 10) / 10;
  const rdy = Math.round(dy * 10) / 10;
  const rs = Math.round(scale * 100) / 100;
  el.setAttribute(EDIT_ATTR, `${rdx},${rdy},${rs}`);
  const parts = [...(rdx || rdy ? [`translate(${rdx} ${rdy})`] : []), ...(rs !== 1 ? [`scale(${rs})`] : []), ...(base ? [base] : [])];
  if (parts.length) el.setAttribute("transform", parts.join(" "));
  else el.removeAttribute("transform");
}

const topVisuals = (svg: SVGSVGElement) => Array.from(svg.children).filter((el) => !NON_VISUAL.has(el.tagName.toLowerCase()));
const readAttr = (el: Element, prop: string) => (el as SVGElement).style?.getPropertyValue?.(prop)?.trim() || el.getAttribute(prop) || "";
const hexColor = (c: string) => (/^#[0-9a-f]{6}$/i.test(c.trim()) ? c.trim() : /^#[0-9a-f]{3}$/i.test(c.trim()) ? `#${c[1]}${c[1]}${c[2]}${c[2]}${c[3]}${c[3]}` : "#ffffff");
const setAttrOrClear = (el: Element, attr: string, val: string) => {
  if (val) el.setAttribute(attr, val);
  else el.removeAttribute(attr);
  (el as SVGElement).style?.removeProperty?.(attr);
};

function readText(el: Element): string {
  const ts = Array.from(el.children).filter((c) => c.tagName.toLowerCase() === "tspan");
  return ts.length ? ts.map((t) => t.textContent ?? "").join("\n") : (el.textContent ?? "");
}

function writeText(el: Element, val: string) {
  const ts = Array.from(el.children).filter((c) => c.tagName.toLowerCase() === "tspan");
  if (!ts.length) {
    el.textContent = val;
    return;
  }
  const lines = val.split("\n");
  ts.forEach((t, i) => {
    t.textContent = i < ts.length - 1 ? (lines[i] ?? "") : lines.slice(i).join(" ");
  });
}

function svgDims(svg: SVGSVGElement) {
  const vb = svg.getAttribute("viewBox")?.trim().split(/[\s,]+/).map(Number);
  if (vb && vb.length === 4 && vb[2]! > 0 && vb[3]! > 0) return { width: vb[2]!, height: vb[3]! };
  const w = Number.parseFloat(svg.getAttribute("width") ?? "");
  const h = Number.parseFloat(svg.getAttribute("height") ?? "");
  return { width: Number.isFinite(w) && w > 0 ? w : 1024, height: Number.isFinite(h) && h > 0 ? h : 1024 };
}

async function svgToPng(svgMarkup: string, width: number, height: number): Promise<string> {
  const s = Math.min(1, 4096 / Math.max(width, height, 1));
  const w = Math.max(1, Math.round(width * s));
  const h = Math.max(1, Math.round(height * s));
  const url = URL.createObjectURL(new Blob([svgMarkup], { type: "image/svg+xml;charset=utf-8" }));
  try {
    const img = await new Promise<HTMLImageElement>((res, rej) => {
      const el = new Image();
      el.onload = () => res(el);
      el.onerror = () => rej(new Error("Could not rasterize SVG to PNG."));
      el.src = url;
    });
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    c.getContext("2d")!.drawImage(img, 0, 0, w, h);
    return c.toDataURL("image/png");
  } finally {
    URL.revokeObjectURL(url);
  }
}

const dl = (name: string, href: string) => {
  const a = document.createElement("a");
  a.href = href;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
};

const inp: CSSProperties = { width: "100%", boxSizing: "border-box", padding: "5px 7px", borderRadius: 6, border: "1px solid var(--border)", background: "var(--background)", color: "var(--foreground)", font: "inherit", fontSize: 12 };
const lbl: CSSProperties = { fontSize: 11, color: "var(--muted-foreground)", display: "grid", gap: 3 };
const row2: CSSProperties = { display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 };
const bareBtn: CSSProperties = { border: 0, background: "none", color: "inherit", cursor: "pointer", fontSize: 12 };
const itemBtn = (on: boolean): CSSProperties => ({ textAlign: "left", padding: "5px 7px", borderRadius: 6, border: `1px solid ${on ? "var(--primary,#3b82f6)" : "var(--border)"}`, background: on ? "var(--accent)" : "transparent", color: "inherit", cursor: "pointer", fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" });

export function SvgEditorModal({ companyId, assetId, assetName, canSave, onClose, onSaved }: SvgEditorModalProps) {
  const assetData = useStudioAction("asset-data");
  const saveSvgAction = useStudioAction("svg-save-version");
  const exportPngAction = useStudioAction("svg-export-png");
  const [orig, setOrig] = useState<string | null>(null);
  const [markup, setMarkup] = useState<string | null>(null);
  const [hist, setHist] = useState<string[]>([]);
  const [tab, setTab] = useState<"text" | "layers">("text");
  const [selLayer, setSelLayer] = useState<number | null>(null);
  const [selText, setSelText] = useState<number | null>(null);
  const [bg, setBg] = useState<"checker" | "dark" | "light">("checker");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const drag = useRef<{ kind: "layer" | "text"; idx: number; sx: number; sy: number; ox: number; oy: number; scale: number; rx: number; ry: number } | null>(null);

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    assetData({ companyId, assetId })
      .then((out) => {
        if (!live) return;
        const bytes = Uint8Array.from(atob((out as { base64: string }).base64), (c) => c.charCodeAt(0));
        const clean = cleanClientSvg(new TextDecoder().decode(bytes));
        setOrig(clean);
        setMarkup(clean);
        setHist([]);
      })
      .catch((err) => live && setError(errorText(err)))
      .finally(() => live && setLoading(false));
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyId, assetId]);

  const parsed = useMemo(() => {
    if (!markup) return null;
    const svg = new DOMParser().parseFromString(markup, "image/svg+xml").querySelector("svg") as SVGSVGElement | null;
    if (!svg) return null;
    const layers: LayerInfo[] = topVisuals(svg).map((el, idx) => {
      const op = Number.parseFloat(readAttr(el, "opacity") || "1");
      const { dx, dy, scale } = parseOffset(el);
      return { idx, label: el.getAttribute("id") || el.getAttribute("data-name") || `${el.tagName} ${idx + 1}`, hidden: readAttr(el, "display") === "none" || readAttr(el, "visibility") === "hidden", opacity: Number.isFinite(op) ? op : 1, dx, dy, scale };
    });
    const texts: TextInfo[] = Array.from(svg.querySelectorAll("text")).map((el, idx) => {
      const text = readText(el);
      const { dx, dy } = parseOffset(el);
      return { idx, label: el.getAttribute("id") || text.trim().slice(0, 28) || `Text ${idx + 1}`, text, fill: readAttr(el, "fill") || "#ffffff", fontSize: readAttr(el, "font-size"), fontWeight: readAttr(el, "font-weight"), fontFamily: readAttr(el, "font-family"), letterSpacing: readAttr(el, "letter-spacing"), dx, dy };
    });
    return { dims: svgDims(svg), layers, texts };
  }, [markup]);

  useEffect(() => {
    if (!parsed) return;
    if (selText === null && parsed.texts.length) setSelText(0);
    if (selLayer === null && parsed.layers.length) setSelLayer(parsed.layers.length - 1);
    if (!parsed.texts.length && tab === "text") setTab("layers");
  }, [parsed, selText, selLayer, tab]);

  const mutate = useCallback((fn: (svg: SVGSVGElement) => void, record = true) => {
    setMarkup((cur) => {
      if (!cur) return cur;
      const svg = new DOMParser().parseFromString(cur, "image/svg+xml").querySelector("svg") as SVGSVGElement | null;
      if (!svg) return cur;
      fn(svg);
      const next = cleanClientSvg(new XMLSerializer().serializeToString(svg));
      if (record && next !== cur) setHist((h) => [...h.slice(-24), cur]);
      return next;
    });
    setNotice(null);
  }, []);

  const editLayer = (idx: number, p: Partial<Pick<LayerInfo, "hidden" | "opacity" | "dx" | "dy" | "scale">>, record = true) =>
    mutate((svg) => {
      const el = topVisuals(svg)[idx];
      if (!el) return;
      if (p.hidden !== undefined) {
        if (p.hidden) el.setAttribute("display", "none");
        else { el.removeAttribute("display"); (el as SVGElement).style?.removeProperty?.("display"); if (el.getAttribute("visibility") === "hidden") el.removeAttribute("visibility"); }
      }
      if (p.opacity !== undefined) el.setAttribute("opacity", String(Math.max(0, Math.min(1, p.opacity))));
      if (p.dx !== undefined || p.dy !== undefined || p.scale !== undefined) {
        const c = parseOffset(el);
        applyOffset(el, p.dx ?? c.dx, p.dy ?? c.dy, p.scale ?? c.scale);
      }
    }, record);

  const moveLayer = (idx: number, delta: -1 | 1) =>
    mutate((svg) => {
      const list = topVisuals(svg);
      const t = idx + delta;
      if (t < 0 || t >= list.length) return;
      svg.insertBefore(list[idx]!, delta < 0 ? list[t]! : list[t]!.nextSibling);
      setSelLayer(t);
    });

  const editText = (idx: number, p: Partial<Omit<TextInfo, "idx" | "label">>, record = true) =>
    mutate((svg) => {
      const el = svg.querySelectorAll("text")[idx];
      if (!el) return;
      if (p.text !== undefined) writeText(el, p.text);
      if (p.fill !== undefined) { el.setAttribute("fill", p.fill); (el as SVGElement).style?.setProperty?.("fill", p.fill); }
      if (p.fontSize !== undefined) setAttrOrClear(el, "font-size", p.fontSize);
      if (p.fontWeight !== undefined) setAttrOrClear(el, "font-weight", p.fontWeight);
      if (p.fontFamily !== undefined) setAttrOrClear(el, "font-family", p.fontFamily);
      if (p.letterSpacing !== undefined) setAttrOrClear(el, "letter-spacing", p.letterSpacing);
      if (p.dx !== undefined || p.dy !== undefined) { const c = parseOffset(el); applyOffset(el, p.dx ?? c.dx, p.dy ?? c.dy, c.scale); }
    }, record);

  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    const svgEl = stageRef.current?.querySelector("svg");
    if (!parsed || !svgEl) return;
    const rect = svgEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const rx = parsed.dims.width / rect.width;
    const ry = parsed.dims.height / rect.height;
    const t = e.target as Element | null;
    const hitText = t?.closest?.("text");
    if (hitText && svgEl.contains(hitText)) {
      const idx = Array.from(svgEl.querySelectorAll("text")).indexOf(hitText as SVGTextElement);
      if (idx >= 0) {
        setTab("text"); setSelText(idx);
        const info = parsed.texts[idx]!;
        if (markup) setHist((h) => [...h.slice(-24), markup]);
        drag.current = { kind: "text", idx, sx: e.clientX, sy: e.clientY, ox: info.dx, oy: info.dy, scale: 1, rx, ry };
        e.currentTarget.setPointerCapture(e.pointerId);
        return;
      }
    }
    let node: Element | null = t;
    while (node && node.parentNode && node.parentNode !== svgEl) node = node.parentNode instanceof Element ? node.parentNode : null;
    const li = node ? topVisuals(svgEl).indexOf(node) : -1;
    if (li >= 0) {
      setTab("layers"); setSelLayer(li);
      const info = parsed.layers[li]!;
      if (markup) setHist((h) => [...h.slice(-24), markup]);
      drag.current = { kind: "layer", idx: li, sx: e.clientX, sy: e.clientY, ox: info.dx, oy: info.dy, scale: info.scale, rx, ry };
      e.currentTarget.setPointerCapture(e.pointerId);
    }
  };

  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const dx = d.ox + (e.clientX - d.sx) * d.rx;
    const dy = d.oy + (e.clientY - d.sy) * d.ry;
    if (d.kind === "text") editText(d.idx, { dx, dy }, false);
    else editLayer(d.idx, { dx, dy, scale: d.scale }, false);
  };

  const cleanExport = () => {
    if (!markup) return "";
    const svg = new DOMParser().parseFromString(markup, "image/svg+xml").querySelector("svg") as SVGSVGElement | null;
    if (!svg) return markup;
    svg.querySelectorAll(`[${EDIT_ATTR}],[${BASE_TF_ATTR}]`).forEach((el) => { el.removeAttribute(EDIT_ATTR); el.removeAttribute(BASE_TF_ATTR); });
    return new XMLSerializer().serializeToString(svg);
  };

  const runBusy = async (fn: () => Promise<void>) => {
    setBusy(true); setError(null); setNotice(null);
    try { await fn(); } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  };

  const slug = assetName.replace(/[^a-z0-9_-]+/gi, "-").toLowerCase() || "layered";
  const activeText = selText !== null ? parsed?.texts[selText] ?? null : null;
  const activeLayer = selLayer !== null ? parsed?.layers[selLayer] ?? null : null;
  const stageBg: CSSProperties = bg === "dark" ? { background: "#0f172a" } : bg === "light" ? { background: "#f8fafc" } : { backgroundImage: "conic-gradient(#27272a 90deg,#18181b 90deg 180deg,#27272a 180deg 270deg,#18181b 270deg)", backgroundSize: "16px 16px" };

  return (
    <div role="dialog" aria-modal="true" aria-label={`Edit SVG layers: ${assetName}`} style={{ position: "fixed", inset: 0, zIndex: 80, background: "rgba(0,0,0,0.72)", display: "grid", placeItems: "center", padding: 16 }}>
      <div style={{ width: "min(1180px,96vw)", height: "min(860px,92vh)", background: "var(--card,#111)", color: "var(--foreground,#fff)", border: "1px solid var(--border)", borderRadius: 12, display: "grid", gridTemplateRows: "auto 1fr", overflow: "hidden" }}>
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "10px 14px", borderBottom: "1px solid var(--border)" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
            <strong style={{ fontSize: 14, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>SVG Layer Editor · {assetName}</strong>
            {parsed ? <span style={{ fontSize: 11, color: "var(--muted-foreground)" }}>{parsed.dims.width}×{parsed.dims.height} · {parsed.layers.length} layers · {parsed.texts.length} text</span> : null}
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            <Button variant="secondary" disabled={!hist.length || busy} onClick={() => { setMarkup(hist[hist.length - 1]!); setHist((h) => h.slice(0, -1)); }}>Undo</Button>
            <Button variant="secondary" disabled={!orig || markup === orig || busy} onClick={() => { if (orig) { setMarkup(orig); setHist([]); } }}>Reset</Button>
            <Button variant="secondary" disabled={!markup || busy} onClick={() => { const u = URL.createObjectURL(new Blob([cleanExport()], { type: "image/svg+xml;charset=utf-8" })); dl(`${slug}.svg`, u); setTimeout(() => URL.revokeObjectURL(u), 1000); }}>Download SVG</Button>
            <Button variant="secondary" disabled={!markup || busy} onClick={() => void runBusy(async () => { dl(`${slug}.png`, await svgToPng(cleanExport(), parsed!.dims.width, parsed!.dims.height)); })}>Download PNG</Button>
            {canSave ? <Button variant="secondary" disabled={!markup || busy} onClick={() => void runBusy(async () => { const out = (await exportPngAction({ companyId, assetId, pngBase64: await svgToPng(cleanExport(), parsed!.dims.width, parsed!.dims.height) })) as { asset?: { id?: string; name?: string } }; setNotice(`Saved PNG to Library (${out.asset?.name ?? "exported"}).`); onSaved?.(undefined, out.asset?.id); })}>Save PNG to Library</Button> : null}
            {canSave ? <Button disabled={!markup || busy} onClick={() => void runBusy(async () => { const out = (await saveSvgAction({ companyId, assetId, svg: cleanExport() })) as { version?: number }; setOrig(markup); setNotice(`Saved as v${out.version ?? "new"}.`); onSaved?.(out.version); })}>{busy ? "Saving…" : "Save SVG version"}</Button> : null}
            <Button variant="secondary" onClick={onClose}>Close</Button>
          </div>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) 320px", minHeight: 0, overflow: "hidden" }}>
          <div style={{ display: "grid", gridTemplateRows: "auto 1fr", minWidth: 0, minHeight: 0, borderRight: "1px solid var(--border)" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "6px 12px", borderBottom: "1px solid var(--border)", fontSize: 11, color: "var(--muted-foreground)" }}>
              <span>Click & drag any text or layer on the canvas. Shadows, reflections & filters stay live.</span>
              <div style={{ display: "flex", gap: 4 }}>
                {(["checker", "dark", "light"] as const).map((b) => <button key={b} type="button" onClick={() => setBg(b)} style={{ padding: "2px 7px", borderRadius: 6, border: "1px solid var(--border)", background: bg === b ? "var(--accent)" : "transparent", color: "inherit", cursor: "pointer", fontSize: 11 }}>{b}</button>)}
              </div>
            </div>
            <div ref={stageRef} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={() => { drag.current = null; }} style={{ ...stageBg, overflow: "auto", display: "grid", placeItems: "center", padding: 20, cursor: "grab", userSelect: "none" }}>
              {loading ? <span style={{ color: "var(--muted-foreground)" }}>Loading layered SVG…</span> : markup ? <div style={{ maxWidth: "100%", maxHeight: "100%", boxShadow: "0 8px 32px rgba(0,0,0,0.35)" }} dangerouslySetInnerHTML={{ __html: markup }} /> : null}
            </div>
          </div>
          <div style={{ display: "grid", gridTemplateRows: "auto auto 1fr", minHeight: 0, overflow: "hidden" }}>
            <div style={{ display: "flex", borderBottom: "1px solid var(--border)" }}>
              {(["text", "layers"] as const).map((t) => <button key={t} type="button" onClick={() => setTab(t)} style={{ flex: 1, padding: "8px 10px", border: 0, borderBottom: `2px solid ${tab === t ? "var(--primary,#3b82f6)" : "transparent"}`, background: "transparent", color: "inherit", fontWeight: tab === t ? 600 : 400, cursor: "pointer", fontSize: 12 }}>{t === "text" ? `Text (${parsed?.texts.length ?? 0})` : `Layers (${parsed?.layers.length ?? 0})`}</button>)}
            </div>
            <div style={{ padding: "8px 12px 0" }}>
              {error ? <PageMessage tone="danger" message={error} /> : null}
              {notice ? <PageMessage tone="success" message={notice} /> : null}
            </div>
            <div style={{ overflowY: "auto", padding: 12, display: "grid", gap: 10, alignContent: "start" }}>
              {tab === "text" ? (
                <>
                  {parsed && !parsed.texts.length ? <span style={{ fontSize: 12, color: "var(--muted-foreground)" }}>No editable &lt;text&gt; nodes found; switch to Layers.</span> : null}
                  <div style={{ display: "grid", gap: 4 }}>
                    {(parsed?.texts ?? []).map((t) => <button key={t.idx} type="button" onClick={() => setSelText(t.idx)} style={itemBtn(selText === t.idx)}><strong>T</strong> {t.text.replace(/\s+/g, " ").trim() || t.label}</button>)}
                  </div>
                  {activeText ? (
                    <div style={{ display: "grid", gap: 8, paddingTop: 8, borderTop: "1px solid var(--border)" }}>
                      <label style={lbl}><span>Text copy</span><textarea rows={3} value={activeText.text} onChange={(e) => editText(activeText.idx, { text: e.target.value })} style={{ ...inp, resize: "vertical" }} /></label>
                      <div style={row2}>
                        <label style={lbl}><span>Fill (hex)</span><div style={{ display: "flex", gap: 4 }}><input type="color" value={hexColor(activeText.fill)} onChange={(e) => editText(activeText.idx, { fill: e.target.value })} style={{ width: 26, height: 26, padding: 0, border: 0, background: "none" }} /><input value={activeText.fill} onChange={(e) => editText(activeText.idx, { fill: e.target.value })} style={inp} /></div></label>
                        <label style={lbl}><span>Font size</span><input value={activeText.fontSize} placeholder="64" onChange={(e) => editText(activeText.idx, { fontSize: e.target.value })} style={inp} /></label>
                      </div>
                      <div style={row2}>
                        <label style={lbl}><span>Weight</span><select value={activeText.fontWeight} onChange={(e) => editText(activeText.idx, { fontWeight: e.target.value })} style={inp}><option value="">Default</option><option value="400">Regular</option><option value="600">SemiBold</option><option value="700">Bold</option><option value="900">Black</option></select></label>
                        <label style={lbl}><span>Spacing</span><input value={activeText.letterSpacing} placeholder="2px" onChange={(e) => editText(activeText.idx, { letterSpacing: e.target.value })} style={inp} /></label>
                      </div>
                      <label style={lbl}><span>Font family</span><select value={FONTS.includes(activeText.fontFamily) ? activeText.fontFamily : ""} onChange={(e) => editText(activeText.idx, { fontFamily: e.target.value })} style={inp}><option value="">Original ({activeText.fontFamily || "inherited"})</option>{FONTS.filter(Boolean).map((f) => <option key={f} value={f}>{f}</option>)}</select></label>
                      <div style={row2}>
                        <label style={lbl}><span>Offset X</span><input type="number" value={activeText.dx} onChange={(e) => editText(activeText.idx, { dx: Number(e.target.value) || 0 })} style={inp} /></label>
                        <label style={lbl}><span>Offset Y</span><input type="number" value={activeText.dy} onChange={(e) => editText(activeText.idx, { dy: Number(e.target.value) || 0 })} style={inp} /></label>
                      </div>
                    </div>
                  ) : null}
                </>
              ) : (
                <>
                  <div style={{ display: "grid", gap: 4 }}>
                    {[...(parsed?.layers ?? [])].reverse().map((l) => (
                      <div key={l.idx} style={{ display: "flex", alignItems: "center", gap: 4, padding: "4px 6px", borderRadius: 6, border: `1px solid ${selLayer === l.idx ? "var(--primary,#3b82f6)" : "var(--border)"}`, background: selLayer === l.idx ? "var(--accent)" : "transparent" }}>
                        <button type="button" title={l.hidden ? "Show" : "Hide"} onClick={() => editLayer(l.idx, { hidden: !l.hidden })} style={{ ...bareBtn, opacity: l.hidden ? 0.35 : 1 }}>{l.hidden ? "○" : "●"}</button>
                        <button type="button" onClick={() => setSelLayer(l.idx)} style={{ ...bareBtn, flex: 1, minWidth: 0, textAlign: "left", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", opacity: l.hidden ? 0.5 : 1 }}>{l.label}</button>
                        <button type="button" title="Bring forward" disabled={l.idx >= (parsed?.layers.length ?? 1) - 1} onClick={() => moveLayer(l.idx, 1)} style={bareBtn}>↑</button>
                        <button type="button" title="Send backward" disabled={l.idx <= 0} onClick={() => moveLayer(l.idx, -1)} style={bareBtn}>↓</button>
                      </div>
                    ))}
                  </div>
                  {activeLayer ? (
                    <div style={{ display: "grid", gap: 8, paddingTop: 8, borderTop: "1px solid var(--border)" }}>
                      <label style={lbl}><span>Opacity ({Math.round(activeLayer.opacity * 100)}%)</span><input type="range" min={0} max={1} step={0.05} value={activeLayer.opacity} onChange={(e) => editLayer(activeLayer.idx, { opacity: Number(e.target.value) })} /></label>
                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 6 }}>
                        <label style={lbl}><span>X</span><input type="number" value={activeLayer.dx} onChange={(e) => editLayer(activeLayer.idx, { dx: Number(e.target.value) || 0 })} style={inp} /></label>
                        <label style={lbl}><span>Y</span><input type="number" value={activeLayer.dy} onChange={(e) => editLayer(activeLayer.idx, { dy: Number(e.target.value) || 0 })} style={inp} /></label>
                        <label style={lbl}><span>Scale</span><input type="number" min={0.1} max={5} step={0.05} value={activeLayer.scale} onChange={(e) => editLayer(activeLayer.idx, { scale: Math.max(0.1, Number(e.target.value) || 1) })} style={inp} /></label>
                      </div>
                      <Button variant="secondary" onClick={() => editLayer(activeLayer.idx, { dx: 0, dy: 0, scale: 1, opacity: 1, hidden: false })}>Reset layer</Button>
                    </div>
                  ) : null}
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
