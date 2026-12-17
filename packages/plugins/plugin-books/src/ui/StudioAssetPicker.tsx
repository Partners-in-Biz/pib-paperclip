/**
 * Studio files in Books (PAR-20665 plan (b), T4a): the picker modal, a thumbnail, and the slots that use them
 * (front and wrap cover, bible references, pen-name headshot and logo).
 *
 * Studio is reached over the bridge actions (`studio.assets`, `studio.asset-urls`, `studio.link`). Thumbnails come
 * from `studio-thumbs.ts`: one batched call per flush, cached until 60 s before expiry, and no more calls after a
 * failure until the person presses Retry.
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useHostNavigation } from "@paperclipai/plugin-sdk/ui";
import { Button, ButtonLink, Input, Modal, Select, errorText } from "@partnersinbiz/pib-plugin-ui";
import { useBooksAction } from "./actions.js";
import { useStudioThumbs, type ThumbAnswer, type ThumbFetch } from "./studio-thumbs.js";

export type StudioTarget = { type: "book" | "pen_name"; id: string };
interface PickerAsset { id: string; name: string; kind: string; mime: string; linked: StudioTarget[] }

const muted: CSSProperties = { fontSize: 12, color: "var(--muted-foreground)" };
const row: CSSProperties = { display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", minWidth: 0 };

export const studioAssetHref = (assetId: string) => `/studio?asset=${encodeURIComponent(assetId)}`;
export const targetKey = (t: StudioTarget) => `${t.type}:${t.id}`;

/** What a person reads when Studio is slow or refuses: the worker's sentence, with no code prefix. */
export function studioErrorText(err: unknown): string {
  return errorText(err).replace(/^(no_ack|[a-z_]+):\s*/, "");
}

/** The thumbnail call for one scope. Studio's refusal throws, which is what puts the store in "down". */
export function useStudioUrls(companyId: string, target: StudioTarget): ThumbFetch {
  const call = useBooksAction("studio.asset-urls");
  return async (assetIds) => (await call({ companyId, target, assetIds })) as ThumbAnswer;
}

/** A thumbnail, or a placeholder (the first letter of the name) while there is no link. */
export function Thumb({ url, name, size = 64, round = false }: { url?: string; name: string; size?: number; round?: boolean }) {
  const [broken, setBroken] = useState(false);
  useEffect(() => setBroken(false), [url]);
  const box: CSSProperties = {
    width: size, height: size, flex: "none", borderRadius: round ? "50%" : 8, border: "1px solid var(--border)", background: "var(--secondary)",
    color: "var(--secondary-foreground)", display: "inline-flex", alignItems: "center", justifyContent: "center", fontWeight: 700, fontSize: size / 3, overflow: "hidden",
  };
  if (url && !broken) return <span style={box}><img src={url} alt={name} loading="lazy" onError={() => setBroken(true)} style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} /></span>;
  return <span role="img" aria-label={`${name} (preview not available)`} style={box}>{(name.trim()[0] ?? "?").toUpperCase()}</span>;
}

function LazyCard({ id, onVisible, children }: { id: string; onVisible: (id: string) => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (typeof IntersectionObserver === "undefined") { onVisible(id); return; }
    const io = new IntersectionObserver((entries) => { if (entries.some((e) => e.isIntersecting)) { onVisible(id); io.disconnect(); } }, { rootMargin: "120px" });
    io.observe(el);
    return () => io.disconnect();
  }, [id]);
  return <div ref={ref} style={{ minWidth: 0 }}>{children}</div>;
}

export function StudioAssetPicker({ open, companyId, target, title, kind = "image", onClose, onPicked }: {
  open: boolean; companyId: string; target: StudioTarget; title: string; kind?: "image" | "video" | "audio" | ""; onClose: () => void; onPicked: (assetId: string) => void;
}) {
  const nav = useHostNavigation();
  const loadAssets = useBooksAction("studio.assets");
  const link = useBooksAction("studio.link");
  const fetchUrls = useStudioUrls(companyId, target);
  const [scope, setScope] = useState<"linked" | "library">("linked");
  const [kindFilter, setKindFilter] = useState(kind);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [assets, setAssets] = useState<PickerAsset[] | null>(null);
  const [error, setError] = useState("");
  const [rev, setRev] = useState(0);
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [visible, setVisible] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => { const t = setTimeout(() => setQuery(search.trim()), 300); return () => clearTimeout(t); }, [search]);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setError("");
    setAssets(null);
    setVisible(new Set());
    void loadAssets({ companyId, target, linkedOnly: scope === "linked", kind: kindFilter || null, search: query || null })
      .then((out) => { if (alive) setAssets(((out as { assets?: PickerAsset[] }).assets ?? [])); })
      .catch((e) => { if (alive) setError(studioErrorText(e)); });
    return () => { alive = false; };
  }, [open, companyId, target.type, target.id, scope, kindFilter, query, rev]);

  const ids = useMemo(() => (assets ?? []).map((a) => a.id), [assets]);
  const thumbs = useStudioThumbs(targetKey(target), fetchUrls, ids, visible);
  const onVisible = (id: string) => setVisible((v) => (v.has(id) ? v : new Set(v).add(id)));
  const chosen = (assets ?? []).find((a) => a.id === selected);

  async function confirm() {
    if (!chosen) return;
    setBusy(true);
    setError("");
    try {
      await link({ companyId, target, assetId: chosen.id });
      onPicked(chosen.id);
      onClose();
    } catch (e) {
      setError(studioErrorText(e));
    } finally {
      setBusy(false);
    }
  }
  const retry = () => { thumbs.retry(); setRev((n) => n + 1); };

  return (
    <Modal open={open} title={title} description="Files from your Studio library. The one you pick is linked to this record in Studio." onClose={onClose} width={720}
      footer={
        <div style={{ ...row, justifyContent: "space-between" }}>
          <div style={row}>
            {chosen ? <ButtonLink {...nav.linkProps(studioAssetHref(chosen.id))}>Open in Studio</ButtonLink> : null}
          </div>
          <div style={row}>
            <Button variant="secondary" onClick={onClose}>Cancel</Button>
            <Button disabled={!chosen || busy} onClick={() => void confirm()}>{busy ? "Linking…" : "Use this file"}</Button>
          </div>
        </div>
      }>
      <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
        <div style={row}>
          <div style={{ ...row, gap: 4 }} role="group" aria-label="Which files">
            <Button variant={scope === "linked" ? "primary" : "secondary"} aria-pressed={scope === "linked"} onClick={() => setScope("linked")}>Linked here</Button>
            <Button variant={scope === "library" ? "primary" : "secondary"} aria-pressed={scope === "library"} onClick={() => setScope("library")}>Library</Button>
          </div>
          <Input aria-label="Search Studio files" placeholder="Search files" value={search} onChange={(e) => setSearch(e.target.value)} style={{ flex: "1 1 160px" }} />
          <Select aria-label="Kind" value={kindFilter} onChange={(e) => setKindFilter(e.target.value as typeof kindFilter)}>
            <option value="">All kinds</option><option value="image">Images</option><option value="video">Video</option><option value="audio">Audio</option>
          </Select>
        </div>
        {error ? (
          <div role="alert" style={{ ...row, justifyContent: "space-between" }}>
            <span style={{ color: "var(--destructive, #dc2626)", fontSize: 13 }}>{error}</span>
            <Button variant="secondary" onClick={retry}>Retry</Button>
          </div>
        ) : null}
        {!error && thumbs.down ? (
          <div role="status" style={{ ...row, justifyContent: "space-between" }}>
            <span style={muted}>Previews are not available right now. You can still pick by name.</span>
            <Button variant="secondary" onClick={retry}>Retry</Button>
          </div>
        ) : null}
        {assets === null && !error ? <div style={muted}>Loading Studio files…</div> : null}
        {assets && assets.length === 0 && !error ? (
          <div style={{ ...muted, display: "grid", gap: 8 }}>
            {scope === "linked" ? "Nothing is linked here yet." : "No files match."}
            {scope === "linked" ? <div><Button variant="secondary" onClick={() => setScope("library")}>Browse the library</Button></div> : null}
          </div>
        ) : null}
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 120px), 1fr))", gap: 10 }}>
          {(assets ?? []).map((a) => (
            <LazyCard key={a.id} id={a.id} onVisible={onVisible}>
              <button type="button" aria-pressed={selected === a.id} onClick={() => setSelected(a.id)} title={a.name}
                style={{ all: "unset", boxSizing: "border-box", cursor: "pointer", display: "grid", gap: 6, justifyItems: "center", width: "100%", padding: 8, borderRadius: 10, minWidth: 0,
                  border: selected === a.id ? "2px solid var(--primary)" : "1px solid var(--border)" }}>
                <Thumb url={thumbs.urls[a.id]} name={a.name} size={96} />
                <span style={{ ...muted, maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{a.name}</span>
              </button>
            </LazyCard>
          ))}
        </div>
      </div>
    </Modal>
  );
}

/** One file slot: thumbnail, name of the id, Choose / Clear, Open in Studio. `onPick` receives the picked id. */
export function StudioAssetSlot({ companyId, target, label, value, round = false, onPick, onClear, disabled, extra }: {
  companyId: string; target: StudioTarget; label: string; value: string | null; round?: boolean; onPick: (assetId: string) => void; onClear?: () => void; disabled?: boolean; extra?: React.ReactNode;
}) {
  const nav = useHostNavigation();
  const fetchUrls = useStudioUrls(companyId, target);
  const [open, setOpen] = useState(false);
  const ids = useMemo(() => (value && !value.startsWith("media:") ? [value] : []), [value]);
  const thumbs = useStudioThumbs(targetKey(target), fetchUrls, ids);
  return (
    <div style={{ display: "grid", gap: 6, minWidth: 0 }}>
      <span style={muted}>{label}</span>
      <div style={{ ...row, flexWrap: "nowrap", alignItems: "flex-start" }}>
        <Thumb url={value ? thumbs.urls[value] : undefined} name={value ? label : "–"} size={72} round={round} />
        <div style={{ display: "grid", gap: 6, minWidth: 0 }}>
          <div style={row}>
            <Button variant="secondary" disabled={disabled} onClick={() => setOpen(true)}>{value ? "Change" : "Choose from Studio"}</Button>
            {value && onClear ? <Button variant="secondary" disabled={disabled} onClick={onClear}>Clear</Button> : null}
            {value ? <ButtonLink {...nav.linkProps(studioAssetHref(value))}>Open in Studio</ButtonLink> : null}
            {extra}
          </div>
          {value && thumbs.down ? <div role="status" style={muted}>Preview not available. <button type="button" onClick={thumbs.retry} style={{ all: "unset", cursor: "pointer", textDecoration: "underline" }}>Retry</button></div> : null}
          {value ? <div style={{ ...muted, overflowWrap: "anywhere" }}>{value}</div> : <div style={muted}>Nothing chosen.</div>}
        </div>
      </div>
      <StudioAssetPicker open={open} companyId={companyId} target={target} title={label} onClose={() => setOpen(false)} onPicked={onPick} />
    </div>
  );
}

/** A list of reference files (bible entries): thumbnails with remove, and an "Add from Studio" button. */
export function StudioRefsField({ companyId, target, label, ids, onChange }: {
  companyId: string; target: StudioTarget; label: string; ids: string[]; onChange: (ids: string[]) => void;
}) {
  const nav = useHostNavigation();
  const fetchUrls = useStudioUrls(companyId, target);
  const [open, setOpen] = useState(false);
  const thumbs = useStudioThumbs(targetKey(target), fetchUrls, ids);
  return (
    <div style={{ display: "grid", gap: 6, minWidth: 0 }}>
      <span style={muted}>{label}</span>
      <div style={row}>
        {ids.map((id) => (
          <span key={id} style={{ display: "inline-grid", gap: 4, justifyItems: "center" }}>
            <a {...nav.linkProps(studioAssetHref(id))} title="Open in Studio"><Thumb url={thumbs.urls[id]} name={id} size={56} /></a>
            <button type="button" aria-label={`Remove reference ${id}`} onClick={() => onChange(ids.filter((x) => x !== id))} style={{ all: "unset", cursor: "pointer", fontSize: 11, textDecoration: "underline" }}>Remove</button>
          </span>
        ))}
        <Button variant="secondary" onClick={() => setOpen(true)}>Add from Studio</Button>
      </div>
      {thumbs.down ? <div role="status" style={muted}>Previews are not available. <button type="button" onClick={thumbs.retry} style={{ all: "unset", cursor: "pointer", textDecoration: "underline" }}>Retry</button></div> : null}
      <StudioAssetPicker open={open} companyId={companyId} target={target} title={label} onClose={() => setOpen(false)} onPicked={(id) => { if (!ids.includes(id)) onChange([...ids, id]); }} />
    </div>
  );
}
