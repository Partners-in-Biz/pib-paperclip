/**
 * Video brand kit editor (PAR-10189, D6e1): the Studio page's section for one scope's video brand kit (logo, intro and
 * outro from the Library, font, colours, handle, call to action, caption style, look, logo corner). `get` returns the
 * kit with empty fields pre-filled from the CRM (shown as such, saved only when someone saves). Logic: video-brand-kit.ts.
 */
import { useEffect, useMemo, useState } from "react";
import { usePluginData } from "@paperclipai/plugin-sdk/ui";
import { Button, errorText, Field, Input, PageMessage, SectionHeading, Select } from "@partnersinbiz/pib-plugin-ui";
import { useStudioAction } from "./action.js";
import { PIB_BASIC_IDS } from "../video-edit/looks.js";
import { CAPTION_CHOICES, CORNER_CHOICES, COLOR_FIELDS, emptyForm, fieldLabel, FONT_CHOICES, formProblem, formToKit, kitToForm, kitView, MEDIA_FIELDS, type KitForm, type MediaField } from "./video-brand-kit.js";

interface LibraryAsset { id: string; name: string; status?: string; version?: number }
const grid = { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12, minWidth: 0 } as const;
const row = { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, minWidth: 0 } as const;

function AssetPick({ companyId, scope, label, kind, value, disabled, onChange }: { disabled: boolean; companyId: string; scope: string; label: string; kind: "image" | "video"; value: KitForm["logo"]; onChange: (v: KitForm["logo"]) => void }) {
  const list = usePluginData<{ assets: LibraryAsset[] }>("assets", { companyId, client: scope, kind, limit: 100 });
  const assets = (list.data?.assets ?? []).filter((a) => a.status !== "archived");
  const known = value ? assets.some((a) => a.id === value.assetId) : true;
  return (
    <Field label={label}>
      <Select aria-label={label} value={value?.assetId ?? ""} disabled={disabled} onChange={(e) => { const a = assets.find((x) => x.id === e.target.value); onChange(a ? { assetId: a.id, version: a.version ?? 0 } : e.target.value ? value : null); }}>
        <option value="">None</option>
        {!known && value ? <option value={value.assetId}>{value.assetId} (not in the list)</option> : null}
        {assets.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
      </Select>
    </Field>
  );
}

export function VideoBrandKit({ companyId, clients, canEdit }: { companyId: string; clients: Array<{ scopeKey: string; name: string }>; canEdit: boolean }) {
  const getKit = useStudioAction("video-edit-brand-kit-get");
  const saveKit = useStudioAction("video-edit-brand-kit-save");
  const [scope, setScope] = useState("own");
  const [form, setForm] = useState<KitForm>(emptyForm);
  const [prefilled, setPrefilled] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "danger" | "success"; text: string } | null>(null);
  useEffect(() => {
    let live = true;
    setLoading(true);
    setMessage(null);
    getKit({ companyId, client: scope })
      .then((raw) => {
        const view = kitView(raw);
        if (!live) return;
        if (!view) throw new Error("Studio sent a brand kit this page can't read. Reload and try again.");
        setForm(kitToForm(view.kit));
        setPrefilled(view.prefilled);
      })
      .catch((err) => live && setMessage({ tone: "danger", text: errorText(err) }))
      .finally(() => live && setLoading(false));
    return () => { live = false; };
  }, [companyId, scope]);

  const problem = useMemo(() => formProblem(form), [form]);
  const text = (field: "name" | "handle" | "cta", label: string, max: number) => (
    <Field label={label}><Input aria-label={label} maxLength={max} value={form[field]} disabled={!canEdit} onChange={(e) => setForm({ ...form, [field]: e.target.value })} /></Field>
  );
  const pick = (field: "font" | "captionStyle" | "look" | "logoCorner", label: string, ids: readonly string[]) => (
    <Field label={label}>
      <Select aria-label={label} value={form[field]} disabled={!canEdit} onChange={(e) => setForm({ ...form, [field]: e.target.value })}>
        <option value="">None</option>
        {ids.map((id) => <option key={id} value={id}>{id}</option>)}
      </Select>
    </Field>
  );
  const save = async () => {
    if (problem || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const view = kitView(await saveKit({ companyId, client: scope, kit: formToKit(form) }));
      if (!view) throw new Error("Studio sent a brand kit this page can't read. Reload and try again.");
      setForm(kitToForm(view.kit));
      setPrefilled(view.prefilled);
      setMessage({ tone: "success", text: "Brand kit saved." });
    } catch (err) {
      setMessage({ tone: "danger", text: errorText(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-label="Video brand kit" style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <SectionHeading title="Video brand kit" />
      <div style={row}>
        <Select aria-label="Brand kit for" value={scope} style={{ width: "auto", maxWidth: "100%" }} onChange={(e) => setScope(e.target.value)}>
          <option value="own">Own work</option>
          {clients.map((c) => <option key={c.scopeKey} value={c.scopeKey}>{c.name}</option>)}
        </Select>
        <span style={{ color: "var(--muted-foreground)" }}>One kit per client. "Apply brand kit" in the video editor puts it on a video.</span>
      </div>
      {loading ? <PageMessage message="Loading the brand kit…" /> : (
        <>
          <div style={grid}>
            {text("name", "Kit name", 80)}
            {text("handle", "Handle", 60)}
            {text("cta", "Call to action", 120)}
            {MEDIA_FIELDS.map((m) => <AssetPick key={m.field} companyId={companyId} scope={scope} label={m.label} kind={m.kind} value={form[m.field as MediaField]} disabled={!canEdit} onChange={(v) => setForm({ ...form, [m.field]: v })} />)}
            {pick("logoCorner", "Logo corner", CORNER_CHOICES)}
            {pick("font", "Font", FONT_CHOICES)}
            {pick("captionStyle", "Caption style", CAPTION_CHOICES)}
            {pick("look", "Default look", PIB_BASIC_IDS)}
            {COLOR_FIELDS.map(([key, label]) => (
              <Field key={key} label={label}><Input aria-label={label} placeholder="#1a2b3c" maxLength={7} value={form[key]} disabled={!canEdit} onChange={(e) => setForm({ ...form, [key]: e.target.value })} /></Field>
            ))}
          </div>
          {prefilled.length ? <PageMessage tone="warning" message={`Filled from the CRM, not saved yet: ${prefilled.map(fieldLabel).join(", ")}.`} /> : null}
          {problem ? <PageMessage tone="danger" message={problem} /> : null}
          {message ? <PageMessage tone={message.tone} message={message.text} /> : null}
          {canEdit ? <div style={row}><Button disabled={busy || Boolean(problem)} onClick={() => void save()}>{busy ? "Saving…" : "Save brand kit"}</Button></div> : <PageMessage tone="warning" message="You can look at the brand kit but not change it." />}
        </>
      )}
    </section>
  );
}
