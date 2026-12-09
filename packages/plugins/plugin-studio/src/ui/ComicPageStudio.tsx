/**
 * Nano Banana 3 Comic & Illustrated Book Page Studio.
 * Generates multi-panel educational/graphic novel pages (inspired by Gemini Notebook Comics)
 * with consistent character reference images, dynamic gutters, 4K print resolution, and
 * optional editable SVG speech bubbles (`task: "svg_layering"` -> open directly in SVG Editor).
 */
import { useMemo, useState, type ChangeEvent, type CSSProperties } from "react";
import { usePluginData } from "@paperclipai/plugin-sdk/ui";
import { Button, Field, Input, PageMessage, Select, errorText } from "@partnersinbiz/pib-plugin-ui";
import { useStudioAction } from "./action.js";

interface PanelDraft {
  shot: string;
  visual: string;
  caption: string;
  speaker: string;
  dialogue: string;
}

const STYLES = [
  { id: "watercolor-comic", label: "Watercolor editorial comic (Athens style)", prompt: "lush hand-painted watercolor and fine ink editorial comic illustration, warm sunlit atmosphere, expressive character acting, crisp speech bubbles and clean white narrative boxes" },
  { id: "ligne-claire", label: "Ligne Claire graphic novel", prompt: "clean ligne claire European graphic novel art, crisp uniform ink outlines, rich flat gouache colors" },
  { id: "manga-color", label: "Full-color manga / webtoon", prompt: "modern full-color anime graphic novel art, crisp cel shading, dramatic angles" },
  { id: "storybook", label: "Children's picture-book gouache", prompt: "warm textured children's picture-book gouache and colored pencil illustration, soft painterly light" },
] as const;

const GUTTERS = [
  { id: "dynamic-bolt", label: "Dynamic split / lightning gutter", prompt: "dramatic angled panel borders with a stylized lightning-bolt divider between contrasting scenes" },
  { id: "clean", label: "Classic white comic borders", prompt: "clean uniform white comic panel borders and balanced print margins" },
  { id: "watercolor-bleed", label: "Watercolor vignette bleed", prompt: "soft organic watercolor vignette bleed between panels with crisp narrative text boxes" },
] as const;

const ATHENS_PRESET: { title: string; character: string; panels: PanelDraft[] } = {
  title: "The Golden Age of Athens",
  character: "Athena, Goddess of War and Wisdom: white pleated Greek chiton with gold geometric trim, bronze Corinthian helmet, wooden spear and round bronze shield, long dark wavy hair",
  panels: [
    { shot: "wide establishing top panel", visual: "Athena standing proudly on a rocky overlook above sunlit Ancient Athens and the Acropolis temples", caption: "480 B.C.E. Ancient Greece. Every city-state honored a guardian god.", speaker: "Athena", dialogue: "Athens was named for me, Athena: Goddess of War and Wisdom." },
    { shot: "dramatic lower-left panel", visual: "Persian armies marching with torches as Athens burns in fiery orange smoke", caption: "After breaking Greek lines at Thermopylae, Persian armies burned Athens to the ground.", speaker: "Athena", dialogue: "No... my city!" },
    { shot: "emotive lower-right close-up", visual: "Athena shielding her eyes amid drifting gray ash and embers", caption: "", speaker: "Athena", dialogue: "Greece survived the war. How could Athens ever rise from this ruin?" },
  ],
};

const card: CSSProperties = { display: "grid", gap: 12, padding: 14, borderRadius: 12, border: "1px solid var(--border)", background: "var(--card)" };
const row: CSSProperties = { display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" };
const ta: CSSProperties = { width: "100%", boxSizing: "border-box", font: "inherit", fontSize: 12.5, padding: 7, borderRadius: 8, border: "1px solid var(--border)", background: "transparent", color: "inherit", resize: "vertical" };

export function ComicPageStudio({
  companyId,
  clients,
  canGenerate,
  onBack,
  onQueued,
  onStored,
}: {
  companyId: string;
  clients: Array<{ scopeKey: string; name: string }>;
  canGenerate: boolean;
  onBack: () => void;
  onQueued: (groupId: string) => void;
  onStored: () => void;
}) {
  const [title, setTitle] = useState("");
  const [character, setCharacter] = useState("");
  const [styleId, setStyleId] = useState("watercolor-comic");
  const [gutterId, setGutterId] = useState("dynamic-bolt");
  const [ratio, setRatio] = useState("2:3");
  const [resolution, setResolution] = useState("2K");
  const [editableSvg, setEditableSvg] = useState(true);
  const [language, setLanguage] = useState("English");
  const [client, setClient] = useState("own");
  const [refAssetIds, setRefAssetIds] = useState<string[]>([]);
  const [panels, setPanels] = useState<PanelDraft[]>([
    { shot: "wide establishing top panel", visual: "", caption: "", speaker: "", dialogue: "" },
    { shot: "lower-left action panel", visual: "", caption: "", speaker: "", dialogue: "" },
    { shot: "lower-right close-up panel", visual: "", caption: "", speaker: "", dialogue: "" },
  ]);
  const [estimate, setEstimate] = useState<{ creditsTotal: number; remaining: number | null; monthlyCap: number | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [msg, setMsg] = useState<{ text: string; tone: "success" | "danger" } | null>(null);

  const estimateAction = useStudioAction("estimate");
  const generateAction = useStudioAction("generate");
  const uploadAction = useStudioAction("upload-image");
  const lib = usePluginData<{ assets: Array<{ id: string; name: string; mime: string }> }>(
    "assets",
    useMemo(() => ({ companyId, kind: "image", limit: 40 }), [companyId]),
  );
  const images = useMemo(
    () => (lib.data?.assets ?? []).filter((a) => a.mime === "image/png" || a.mime === "image/jpeg" || a.mime === "image/webp"),
    [lib.data?.assets],
  );

  const compiledPrompt = useMemo(() => {
    const st = STYLES.find((s) => s.id === styleId) ?? STYLES[0]!;
    const gt = GUTTERS.find((g) => g.id === gutterId) ?? GUTTERS[0]!;
    const beats = panels
      .filter((p) => p.visual.trim())
      .map((p, i) => {
        const parts = [`Panel ${i + 1} (${p.shot}): ${p.visual.trim()}`];
        if (p.caption.trim()) parts.push(`Narrative box: "${p.caption.trim()}"`);
        if (p.dialogue.trim()) parts.push(`${p.speaker.trim() || "Character"} speech bubble: "${p.dialogue.trim()}"`);
        return parts.join(". ");
      });
    return [
      `Print-ready ${panels.length}-panel comic book page${title.trim() ? ` for "${title.trim()}"` : ""}.`,
      `Style: ${st.prompt}. Panel borders: ${gt.prompt}.`,
      character.trim() ? `Character continuity: ${character.trim()}.` : "",
      beats.length ? `Sequential panels: ${beats.join(" || ")}` : "",
      `Render all speech bubbles and captions cleanly in ${language} with print-safe margins and zero watermarks.`,
      editableSvg ? "Organize speech bubbles, narrative boxes, and panel art as separate editable SVG layers so text can be edited or translated cleanly." : "",
    ]
      .filter(Boolean)
      .join(" ");
  }, [title, character, styleId, gutterId, panels, language, editableSvg]);

  const payload = () => ({
    companyId,
    model: "gemini-nano-banana-3",
    prompt: compiledPrompt,
    ratio,
    resolution,
    ...(editableSvg ? { task: "svg_layering" } : {}),
    batchSize: 1,
    name: `${title.trim() || "Comic"} page`,
    ...(client !== "own" ? { client } : {}),
    ...(refAssetIds.length ? { referenceAssetIds: refAssetIds } : {}),
  });

  async function onUploadRef(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setUploading(true);
    setMsg(null);
    try {
      const dataUrl = await new Promise<string>((res, rej) => {
        const r = new FileReader();
        r.onload = () => res(String(r.result ?? ""));
        r.onerror = () => rej(new Error("Could not read file."));
        r.readAsDataURL(file);
      });
      const out = (await uploadAction({ companyId, base64: dataUrl, name: file.name, ...(client !== "own" ? { client } : {}) })) as { asset: { id: string } };
      setRefAssetIds((ids) => [...ids, out.asset.id].slice(0, 14));
      onStored();
    } catch (err) {
      setMsg({ text: errorText(err), tone: "danger" });
    } finally {
      setUploading(false);
    }
  }

  const ready = canGenerate && !busy && !uploading && panels.some((p) => p.visual.trim().length > 0);

  async function runEstimate() {
    setBusy(true);
    setMsg(null);
    try {
      setEstimate((await estimateAction(payload())) as { creditsTotal: number; remaining: number | null; monthlyCap: number | null });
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
      const out = (await generateAction(payload())) as { groupId?: string };
      if (out.groupId) onQueued(out.groupId);
      setEstimate(null);
      setMsg({
        text: editableSvg
          ? "Queued! When finished, open the SVG in Library -> Edit SVG layers to tweak dialogue or translate."
          : "Queued! Your 4K/2K comic page will land in the Studio Library below.",
        tone: "success",
      });
    } catch (err) {
      setMsg({ text: errorText(err), tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  const updatePanel = (idx: number, patch: Partial<PanelDraft>) => {
    setEstimate(null);
    setPanels((cur) => cur.map((p, i) => (i === idx ? { ...p, ...patch } : p)));
  };

  return (
    <section aria-label="Comic Page Studio" style={{ display: "grid", gap: 12, maxWidth: 880 }}>
      <div style={{ ...row, justifyContent: "space-between" }}>
        <div>
          <strong style={{ fontSize: 16 }}>Comic &amp; Book Page Studio</strong>
          <div style={{ fontSize: 12, color: "var(--muted-foreground)" }}>
            Nano Banana 3 sequential panels · up to 14 character refs · optional editable SVG speech bubbles for KDP books &amp; translations
          </div>
        </div>
        <div style={row}>
          <Button
            variant="secondary"
            style={{ height: 30, fontSize: 12 }}
            onClick={() => {
              setTitle(ATHENS_PRESET.title);
              setCharacter(ATHENS_PRESET.character);
              setPanels(ATHENS_PRESET.panels);
              setEstimate(null);
            }}
          >
            Load Athens example
          </Button>
          <Button variant="secondary" style={{ height: 30, fontSize: 12 }} onClick={onBack}>Back to Generate</Button>
        </div>
      </div>

      <div style={card}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(170px, 1fr))", gap: 10 }}>
          <Field label="Book / Episode title"><Input value={title} placeholder="The Golden Age of Athens" onChange={(e) => { setTitle(e.target.value); setEstimate(null); }} /></Field>
          <Field label="Art style">
            <Select value={styleId} onChange={(e) => { setStyleId(e.target.value); setEstimate(null); }}>
              {STYLES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
            </Select>
          </Field>
          <Field label="Panel gutter">
            <Select value={gutterId} onChange={(e) => { setGutterId(e.target.value); setEstimate(null); }}>
              {GUTTERS.map((g) => <option key={g.id} value={g.id}>{g.label}</option>)}
            </Select>
          </Field>
          <Field label="Trim / Aspect ratio">
            <Select value={ratio} onChange={(e) => { setRatio(e.target.value); setEstimate(null); }}>
              <option value="2:3">2:3 (Comic 6.625×10.25&Prime;)</option>
              <option value="3:4">3:4 (Workbook 8.5×11&Prime;)</option>
              <option value="1:1">1:1 (Kids Square 8.5×8.5&Prime;)</option>
              <option value="9:16">9:16 (Vertical Webtoon)</option>
            </Select>
          </Field>
          <Field label="Resolution">
            <Select value={resolution} onChange={(e) => { setResolution(e.target.value); setEstimate(null); }}>
              <option value="2K">2K (Draft / Web)</option>
              <option value="4K">4K (300 DPI KDP Print)</option>
            </Select>
          </Field>
          <Field label="Dialogue language"><Input value={language} onChange={(e) => { setLanguage(e.target.value); setEstimate(null); }} /></Field>
          <Field label="For">
            <Select value={client} onChange={(e) => { setClient(e.target.value); setEstimate(null); }}>
              <option value="own">Own work</option>
              {clients.map((c) => <option key={c.scopeKey} value={c.scopeKey}>{c.name}</option>)}
            </Select>
          </Field>
        </div>

        <Field label="Character & style continuity description">
          <textarea rows={2} style={ta} value={character} placeholder="Describe recurring hero outfit, colors, and props to keep consistent across pages" onChange={(e) => { setCharacter(e.target.value); setEstimate(null); }} />
        </Field>

        <Field label={`Character / Style Reference Images (${refAssetIds.length}/14)`}>
          <div style={row}>
            <label style={{ padding: "5px 10px", borderRadius: 8, border: "1px solid var(--border)", fontSize: 12, cursor: "pointer" }}>
              <span>{uploading ? "Uploading…" : "Upload character ref"}</span>
              <input type="file" accept="image/png,image/jpeg,image/webp" disabled={uploading || !canGenerate} onChange={(e) => void onUploadRef(e)} style={{ display: "none" }} />
            </label>
            <Select
              value=""
              onChange={(e) => {
                if (e.target.value) setRefAssetIds((ids) => (ids.includes(e.target.value) ? ids : [...ids, e.target.value].slice(0, 14)));
                setEstimate(null);
              }}
              style={{ width: 220 }}
            >
              <option value="">Add from Studio Library…</option>
              {images.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </Select>
            {refAssetIds.length > 0 ? (
              <Button variant="secondary" style={{ height: 28, fontSize: 11.5 }} onClick={() => setRefAssetIds([])}>Clear refs ({refAssetIds.length})</Button>
            ) : null}
          </div>
        </Field>

        <div style={{ display: "grid", gap: 8 }}>
          {panels.map((p, i) => (
            <div key={i} style={{ padding: 10, borderRadius: 8, border: "1px solid var(--border)", display: "grid", gap: 6 }}>
              <div style={{ ...row, justifyContent: "space-between" }}>
                <strong style={{ fontSize: 12.5 }}>Panel {i + 1}</strong>
                {panels.length > 1 ? (
                  <Button variant="secondary" style={{ height: 24, fontSize: 11 }} onClick={() => setPanels((cur) => cur.filter((_, j) => j !== i))}>Remove</Button>
                ) : null}
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 2fr", gap: 8 }}>
                <Input value={p.shot} placeholder="Shot framing" onChange={(e) => updatePanel(i, { shot: e.target.value })} />
                <Input value={p.visual} placeholder="Visual action & scene description" onChange={(e) => updatePanel(i, { visual: e.target.value })} />
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 120px 1fr", gap: 8 }}>
                <Input value={p.caption} placeholder="Narrative caption box (optional)" onChange={(e) => updatePanel(i, { caption: e.target.value })} />
                <Input value={p.speaker} placeholder="Speaker" onChange={(e) => updatePanel(i, { speaker: e.target.value })} />
                <Input value={p.dialogue} placeholder="Speech bubble text (optional)" onChange={(e) => updatePanel(i, { dialogue: e.target.value })} />
              </div>
            </div>
          ))}
          {panels.length < 6 ? (
            <div>
              <Button variant="secondary" style={{ height: 28, fontSize: 12 }} onClick={() => setPanels((cur) => [...cur, { shot: "medium panel", visual: "", caption: "", speaker: "", dialogue: "" }])}>
                + Add panel ({panels.length}/6)
              </Button>
            </div>
          ) : null}
        </div>

        <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5 }}>
          <input type="checkbox" checked={editableSvg} onChange={(e) => { setEditableSvg(e.target.checked); setEstimate(null); }} />
          Output editable SVG speech bubbles (<code>svg_layering</code> — edit text &amp; translate in Studio SVG Editor without re-rendering art)
        </label>

        {msg ? <PageMessage tone={msg.tone} message={msg.text} /> : null}
        {estimate ? (
          <div style={{ fontSize: 12.5 }}>
            <strong>{estimate.creditsTotal} credits</strong> · {estimate.monthlyCap === null ? "Generation is off." : `${estimate.remaining} of ${estimate.monthlyCap} left this month.`}
          </div>
        ) : null}
        <div style={row}>
          <Button variant="secondary" disabled={!ready} onClick={() => void runEstimate()}>Estimate</Button>
          <Button disabled={!ready || !estimate} onClick={() => void runGenerate()}>
            {busy ? "Queueing…" : estimate ? `Generate Comic Page (${estimate.creditsTotal} cr)` : "Generate Comic Page"}
          </Button>
        </div>
      </div>
    </section>
  );
}
