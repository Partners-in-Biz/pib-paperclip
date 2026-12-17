/**
 * Pen-name UI for Books & KDP: the cards tab, the profile page (/books?penName=<id>), and the
 * pieces BookWorkbench and the new-book form share (select with inline create, legacy-author chip).
 */
import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { useHostNavigation } from "@paperclipai/plugin-sdk/ui";
import { Button, Field, Input, Pill, ScrollX, Select, TextArea, errorText, formatMoney } from "@partnersinbiz/pib-plugin-ui";
import { useBooksAction } from "./actions.js";
import { StudioGenerateButton } from "./StudioGeneratePanel.js";
import { StudioAssetSlot, Thumb, useStudioUrls } from "./StudioAssetPicker.js";
import { useStudioThumbs } from "./studio-thumbs.js";
import { KDP_MARKETPLACES, type BookRecord, type ImprintRecord, type PenNameRecord } from "../domain.js";
import type { PenNameListItem, PenNameProfile } from "../db.js";

const card: CSSProperties = { padding: 14, borderRadius: 12, border: "1px solid var(--border)", background: "var(--card)", display: "grid", gap: 10, minWidth: 0 };
const row: CSSProperties = { display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", minWidth: 0 };
const muted: CSSProperties = { fontSize: 12, color: "var(--muted-foreground)" };
const wrapText: CSSProperties = { overflowWrap: "anywhere", minWidth: 0 };
const grid = (min: number): CSSProperties => ({ display: "grid", gridTemplateColumns: `repeat(auto-fill, minmax(min(100%, ${min}px), 1fr))`, gap: 10 });
const NEW_OPTION = "__new__";

export const penNameHref = (id: string) => `/books?penName=${encodeURIComponent(id)}`;

/** A pen-name error with its stable code (`name_taken: ...`) turned into a sentence a person can act on. */
export function penNameErrorText(err: unknown): string {
  const text = errorText(err);
  if (/name_taken/.test(text)) return "Another active pen name already uses this name. Choose a different name, or archive the other one first.";
  return text.replace(/^(pen_name_[a-z_]+|invalid_value|unknown_field):\s*/, "");
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "?") + (parts.length > 1 ? parts[parts.length - 1]![0]! : "")).toUpperCase();
}

export function Avatar({ name, size = 44 }: { name: string; size?: number }) {
  return (
    <span
      aria-hidden="true"
      style={{
        width: size, height: size, borderRadius: "50%", flex: "none", display: "inline-flex", alignItems: "center", justifyContent: "center",
        background: "var(--secondary)", color: "var(--secondary-foreground)", border: "1px solid var(--border)", fontWeight: 700, fontSize: size / 2.8,
      }}
    >
      {initials(name)}
    </span>
  );
}

/** The profile's round picture: the Studio headshot when there is one and Studio answers, else initials. */
function HeadshotAvatar({ companyId, penNameId, name, assetId }: { companyId: string; penNameId: string; name: string; assetId: string | null }) {
  const fetchUrls = useStudioUrls(companyId, { type: "pen_name", id: penNameId });
  const ids = useMemo(() => (assetId ? [assetId] : []), [assetId]);
  const thumbs = useStudioThumbs(`pen_name:${penNameId}`, fetchUrls, ids);
  const url = assetId ? thumbs.urls[assetId] : undefined;
  return url ? <Thumb url={url} name={name} size={64} round /> : <Avatar name={name} size={64} />;
}

/** Pen-name picker with an inline "New pen name" option. `value` is a pen-name id or "" for none. */
export function PenNameSelect({ companyId, penNames, value, onChange, onCreated, disabled }: {
  companyId: string;
  penNames: Array<Pick<PenNameRecord, "id" | "name">>;
  value: string;
  onChange: (id: string) => void;
  onCreated: () => void;
  disabled?: boolean;
}) {
  const createPenName = useBooksAction("create-pen-name");
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  async function create() {
    if (!name.trim()) return;
    setBusy(true);
    setErr("");
    try {
      const pen = (await createPenName({ companyId, name: name.trim() })) as PenNameRecord;
      setName("");
      setCreating(false);
      onCreated();
      onChange(pen.id);
    } catch (e) {
      setErr(penNameErrorText(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div style={{ display: "grid", gap: 6, minWidth: 0 }}>
      <Select
        value={creating ? NEW_OPTION : value}
        disabled={disabled}
        onChange={(e) => (e.target.value === NEW_OPTION ? setCreating(true) : (setCreating(false), onChange(e.target.value)))}
      >
        <option value="">No pen name</option>
        {penNames.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        <option value={NEW_OPTION}>+ New pen name…</option>
      </Select>
      {creating ? (
        <div style={row}>
          <Input value={name} placeholder="New pen name" aria-label="New pen name" onChange={(e) => setName(e.target.value)} style={{ flex: "1 1 140px" }} />
          <Button disabled={busy || !name.trim()} onClick={() => void create()}>Create</Button>
          <Button variant="secondary" onClick={() => { setCreating(false); setErr(""); }}>Cancel</Button>
        </div>
      ) : null}
      {err ? <div role="alert" style={{ ...muted, color: "var(--destructive, #dc2626)" }}>{err}</div> : null}
    </div>
  );
}

/** Shown on a book that has a free-text author but no pen name (a legacy book). */
export function LegacyAuthorChip({ companyId, book, penNames, onChanged }: {
  companyId: string; book: Pick<BookRecord, "id" | "authorName" | "penNameId">; penNames: Array<Pick<PenNameRecord, "id" | "name">>; onChanged: () => void;
}) {
  const createPenName = useBooksAction("create-pen-name");
  const updateBook = useBooksAction("update-book");
  const [linking, setLinking] = useState(false);
  const [target, setTarget] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  if (book.penNameId || !book.authorName.trim()) return null;
  async function link(penNameId: string) {
    await updateBook({ companyId, bookId: book.id, penNameId });
    onChanged();
  }
  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setErr("");
    try { await fn(); } catch (e) { setErr(penNameErrorText(e)); } finally { setBusy(false); }
  }
  return (
    <div style={{ display: "grid", gap: 6 }}>
      <div style={row}>
        <Pill tone="warning" title="This book still uses a typed author name, not a pen name.">Legacy author: {book.authorName}</Pill>
        <Button variant="secondary" disabled={busy} onClick={() => void run(async () => {
          const pen = (await createPenName({ companyId, name: book.authorName.trim() })) as PenNameRecord;
          await link(pen.id);
        })}>Create from this</Button>
        <Button variant="secondary" disabled={busy || penNames.length === 0} onClick={() => setLinking((v) => !v)}>Link to…</Button>
      </div>
      {linking ? (
        <div style={row}>
          <Select value={target} onChange={(e) => setTarget(e.target.value)} aria-label="Link to pen name" style={{ flex: "1 1 160px" }}>
            <option value="">Choose a pen name</option>
            {penNames.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </Select>
          <Button disabled={busy || !target} onClick={() => void run(() => link(target))}>Link</Button>
        </div>
      ) : null}
      {err ? <div role="alert" style={{ ...muted, color: "var(--destructive, #dc2626)" }}>{err}</div> : null}
    </div>
  );
}

/** The "Pen names & imprints" tab: pen-name cards on top, the imprint list (unchanged) below. */
export function PenNameCards({ companyId, penNames, imprints, onChanged, onError, children }: {
  companyId: string; penNames: PenNameListItem[]; imprints: ImprintRecord[]; onChanged: () => void; onError: (text: string) => void; children: React.ReactNode;
}) {
  const nav = useHostNavigation();
  const createPenName = useBooksAction("create-pen-name");
  const listPenNames = useBooksAction("pen-names.list");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [archived, setArchived] = useState<PenNameListItem[]>([]);
  useEffect(() => {
    if (!showArchived) return;
    let alive = true;
    void listPenNames({ companyId, includeArchived: true })
      .then((all) => alive && setArchived((all as PenNameListItem[]).filter((p) => p.status === "archived")))
      .catch((e) => alive && onError(penNameErrorText(e)));
    return () => { alive = false; };
  }, [showArchived, companyId, penNames]);
  async function create() {
    if (!name.trim()) return;
    setBusy(true);
    try {
      const pen = (await createPenName({ companyId, name: name.trim() })) as PenNameRecord;
      setName("");
      onChanged();
      nav.navigate(penNameHref(pen.id));
    } catch (e) {
      onError(penNameErrorText(e));
    } finally {
      setBusy(false);
    }
  }
  const shown = showArchived ? [...penNames, ...archived] : penNames;
  return (
    <div style={{ display: "grid", gap: 14 }}>
      <div style={card}>
        <strong>New pen name</strong>
        <div style={row}>
          <Input value={name} placeholder="A. Vance" aria-label="Pen name" onChange={(e) => setName(e.target.value)} style={{ flex: "1 1 200px" }} />
          <Button disabled={busy || !name.trim()} onClick={() => void create()}>Create pen name</Button>
        </div>
        <label style={{ ...row, fontSize: 12.5 }}>
          <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> Show archived
        </label>
      </div>
      {shown.length === 0 ? <div style={muted}>No pen names yet. A pen name is the author on the cover; it has its own bio, voice and books.</div> : null}
      <div style={grid(260)}>
        {shown.map((p) => (
          <a key={p.id} {...nav.linkProps(penNameHref(p.id))} style={{ ...card, textDecoration: "none", color: "inherit", opacity: p.status === "archived" ? 0.65 : 1 }}>
            <div style={{ ...row, flexWrap: "nowrap" }}>
              <Avatar name={p.name} />
              <div style={{ minWidth: 0 }}>
                <strong style={wrapText}>{p.name}</strong>
                <div style={muted}>{p.bookCount} book{p.bookCount === 1 ? "" : "s"}{p.status === "archived" ? " · archived" : ""}</div>
              </div>
            </div>
            {p.tagline ? <div style={{ ...muted, ...wrapText }}>{p.tagline}</div> : null}
            <div style={row}>
              {Object.entries(p.lifetimeNetByCurrency).map(([cur, net]) => <Pill key={cur} tone={net < 0 ? "danger" : "neutral"} size="sm">{formatMoney(net, cur)} net</Pill>)}
            </div>
          </a>
        ))}
      </div>
      <strong>Imprints</strong>
      {children}
      {imprints.length === 0 ? <div style={muted}>No imprints yet.</div> : null}
    </div>
  );
}

const linesToSocials = (text: string) =>
  text.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => {
    const i = l.search(/\s/);
    return i < 0 ? { platform: l, url: "" } : { platform: l.slice(0, i), url: l.slice(i).trim() };
  });
const linesToCentral = (text: string) => {
  const out: Record<string, string> = {};
  for (const l of text.split("\n").map((x) => x.trim()).filter(Boolean)) {
    const i = l.search(/\s/);
    if (i > 0) out[l.slice(0, i).toUpperCase()] = l.slice(i).trim();
  }
  return out;
};

function Panel({ title, children, onSave, busy, dirty }: { title: string; children: React.ReactNode; onSave: () => void; busy: boolean; dirty: boolean }) {
  return (
    <section style={card} aria-label={title}>
      <strong>{title}</strong>
      {children}
      <div><Button disabled={busy || !dirty} onClick={onSave}>Save {title.toLowerCase()}</Button></div>
    </section>
  );
}

/** /books?penName=<id>: header, Bio, Voice & style, Links, books with assign/unassign, series, money. */
export function PenNameProfilePage({ companyId, penNameId, books, imprints, onBack, onOpenBook, onChanged }: {
  companyId: string; penNameId: string; books: BookRecord[]; imprints: ImprintRecord[]; onBack: () => void; onOpenBook: (id: string) => void; onChanged: () => void;
}) {
  const nav = useHostNavigation();
  const loadProfile = useBooksAction("pen-names.profile");
  const updatePenName = useBooksAction("update-pen-name");
  const archivePenName = useBooksAction("archive-pen-name");
  const restorePenName = useBooksAction("restore-pen-name");
  const updateBook = useBooksAction("update-book");
  const [rev, setRev] = useState(0);
  const [data, setData] = useState<PenNameProfile | null>(null);
  const [loadErr, setLoadErr] = useState("");
  const [msg, setMsg] = useState<{ text: string; tone: "success" | "danger" } | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [assignId, setAssignId] = useState("");

  useEffect(() => {
    let alive = true;
    setLoadErr("");
    void loadProfile({ companyId, penNameId })
      .then((d) => { if (alive) { setData(d as PenNameProfile); setDraft({}); } })
      .catch((e) => { if (alive) setLoadErr(penNameErrorText(e)); });
    return () => { alive = false; };
  }, [companyId, penNameId, rev]);

  const reload = () => { setRev((n) => n + 1); onChanged(); };
  async function run(fn: () => Promise<unknown>, ok: string) {
    setBusy(true);
    setMsg(null);
    try { await fn(); setMsg({ text: ok, tone: "success" }); reload(); } catch (e) { setMsg({ text: penNameErrorText(e), tone: "danger" }); } finally { setBusy(false); }
  }

  if (loadErr) return <div style={card}><div role="alert">{loadErr}</div><div><Button variant="secondary" onClick={onBack}>Back to pen names</Button></div></div>;
  if (!data) return <div style={card}><strong>Loading pen name…</strong></div>;
  const pen = data.penName;
  const archived = pen.status === "archived";
  const val = (k: string, fallback: string) => (k in draft ? draft[k]! : fallback);
  const set = (k: string) => (e: { target: { value: string } }) => setDraft({ ...draft, [k]: e.target.value });
  const dirty = (keys: string[]) => keys.some((k) => k in draft);
  const save = (fields: Record<string, unknown>, label: string) => run(() => updatePenName({ companyId, penNameId, ...fields }), `${label} saved.`);

  const centralText = Object.entries(pen.authorCentralUrls).map(([c, u]) => `${c} ${u}`).join("\n");
  const socialsText = pen.socials.map((s) => `${s.platform} ${s.url}`).join("\n");
  const candidates = books.filter((b) => b.penNameId !== penNameId);
  const imprintName = imprints.find((i) => i.id === pen.imprintId)?.name;

  return (
    <div style={{ display: "grid", gap: 14, minWidth: 0 }}>
      <div><Button variant="secondary" onClick={onBack}>Back to pen names</Button></div>
      {msg ? <div role={msg.tone === "danger" ? "alert" : "status"} style={{ ...card, color: msg.tone === "danger" ? "var(--destructive, #dc2626)" : "inherit" }}>{msg.text}</div> : null}

      <section style={card} aria-label="Pen name">
        <div style={{ ...row, flexWrap: "nowrap", alignItems: "flex-start" }}>
          <HeadshotAvatar companyId={companyId} penNameId={penNameId} name={pen.name} assetId={pen.headshotAssetId} />
          <div style={{ display: "grid", gap: 6, minWidth: 0, flex: 1 }}>
            <h2 style={{ margin: 0, fontSize: 20, ...wrapText }}>{pen.name}</h2>
            <div style={row}>
              <Pill tone={archived ? "neutral" : "success"} size="sm">{archived ? "Archived" : "Active"}</Pill>
              <span style={muted}>{data.books.length} book{data.books.length === 1 ? "" : "s"}{imprintName ? ` · Imprint: ${imprintName}` : ""}</span>
            </div>
            {pen.tagline ? <div style={{ ...muted, ...wrapText }}>{pen.tagline}</div> : null}
          </div>
        </div>
        <div style={grid(220)}>
          <Field label="Name"><Input value={val("name", pen.name)} onChange={set("name")} /></Field>
          <Field label="Imprint (publisher)">
            <Select value={val("imprintId", pen.imprintId ?? "")} onChange={set("imprintId")}>
              <option value="">None</option>
              {imprints.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}
            </Select>
          </Field>
        </div>
        <div style={row}>
          <Button disabled={busy || !dirty(["name", "imprintId"])} onClick={() => void save({ ...("name" in draft ? { name: draft.name } : {}), ...("imprintId" in draft ? { imprintId: draft.imprintId || null } : {}) }, "Pen name")}>Save pen name</Button>
          {archived
            ? <Button variant="secondary" disabled={busy} onClick={() => void run(() => restorePenName({ companyId, penNameId }), "Pen name restored.")}>Restore</Button>
            : <Button variant="secondary" disabled={busy} onClick={() => void run(() => archivePenName({ companyId, penNameId }), "Pen name archived.")}>Archive</Button>}
        </div>
      </section>

      <section style={card} aria-label="Studio images">
        <strong>Studio images</strong>
        <div style={grid(260)}>
          <StudioAssetSlot companyId={companyId} target={{ type: "pen_name", id: penNameId }} label="Headshot" value={pen.headshotAssetId} extra={<StudioGenerateButton companyId={companyId} target={{ type: "pen_name", id: penNameId }} label="Headshot" name={`${pen.name} headshot`} pen={pen} disabled={busy || archived} onRefresh={reload}
            basePrompt={`Professional author headshot portrait of ${pen.name}. ${pen.tagline}`.trim() + " Natural light, neutral background, square crop, no text or watermarks."} />} round disabled={busy || archived}
            onPick={(id) => void save({ headshotAssetId: id }, "Headshot")} onClear={() => void save({ headshotAssetId: null }, "Headshot")} />
          <StudioAssetSlot companyId={companyId} target={{ type: "pen_name", id: penNameId }} label="Logo" value={pen.logoAssetId} extra={<StudioGenerateButton companyId={companyId} target={{ type: "pen_name", id: penNameId }} label="Logo" name={`${pen.name} logo`} pen={pen} disabled={busy || archived} onRefresh={reload}
            basePrompt={`Simple, memorable logo mark for the author brand "${pen.name}". ${pen.tagline}`.trim() + " Flat vector style on a plain background, no watermarks."} />} disabled={busy || archived}
            onPick={(id) => void save({ logoAssetId: id }, "Logo")} onClear={() => void save({ logoAssetId: null }, "Logo")} />
        </div>
      </section>

      <div style={grid(320)}>
        <Panel title="Bio" busy={busy} dirty={dirty(["tagline", "bioShort", "bioLong", "aboutTheAuthor"])}
          onSave={() => void save(Object.fromEntries(["tagline", "bioShort", "bioLong", "aboutTheAuthor"].filter((k) => k in draft).map((k) => [k, draft[k]])), "Bio")}>
          <Field label="Tagline"><Input value={val("tagline", pen.tagline)} onChange={set("tagline")} /></Field>
          <Field label="Short bio"><TextArea rows={3} value={val("bioShort", pen.bioShort)} onChange={set("bioShort")} /></Field>
          <Field label="Long bio"><TextArea rows={5} value={val("bioLong", pen.bioLong)} onChange={set("bioLong")} /></Field>
          <Field label="About the author (back of book)"><TextArea rows={4} value={val("aboutTheAuthor", pen.aboutTheAuthor)} onChange={set("aboutTheAuthor")} /></Field>
        </Panel>
        <Panel title="Voice & style" busy={busy} dirty={dirty(["genres", "voiceGuide", "styleNotes"])}
          onSave={() => void save({
            ...("genres" in draft ? { genres: draft.genres!.split(",").map((g) => g.trim()).filter(Boolean) } : {}),
            ...("voiceGuide" in draft ? { voiceGuide: draft.voiceGuide } : {}),
            ...("styleNotes" in draft ? { styleNotes: draft.styleNotes } : {}),
          }, "Voice & style")}>
          <Field label="Genres (comma separated)"><Input value={val("genres", pen.genres.join(", "))} onChange={set("genres")} /></Field>
          <Field label="Voice guide"><TextArea rows={5} value={val("voiceGuide", pen.voiceGuide)} onChange={set("voiceGuide")} /></Field>
          <Field label="Style notes"><TextArea rows={5} value={val("styleNotes", pen.styleNotes)} onChange={set("styleNotes")} /></Field>
        </Panel>
        <Panel title="Links" busy={busy} dirty={dirty(["websiteUrl", "mailingListUrl", "central", "socials"])}
          onSave={() => void save({
            ...("websiteUrl" in draft ? { websiteUrl: draft.websiteUrl!.trim() || null } : {}),
            ...("mailingListUrl" in draft ? { mailingListUrl: draft.mailingListUrl!.trim() || null } : {}),
            ...("central" in draft ? { authorCentralUrls: linesToCentral(draft.central!) } : {}),
            ...("socials" in draft ? { socials: linesToSocials(draft.socials!) } : {}),
          }, "Links")}>
          <Field label="Website"><Input value={val("websiteUrl", pen.websiteUrl ?? "")} placeholder="https://" onChange={set("websiteUrl")} /></Field>
          <Field label="Mailing list"><Input value={val("mailingListUrl", pen.mailingListUrl ?? "")} placeholder="https://" onChange={set("mailingListUrl")} /></Field>
          <Field label={`Author Central, one per line: ${KDP_MARKETPLACES.slice(0, 3).join(", ")}… then URL`}><TextArea rows={3} value={val("central", centralText)} placeholder="US https://author.amazon.com/…" onChange={set("central")} /></Field>
          <Field label="Socials, one per line: platform then URL"><TextArea rows={3} value={val("socials", socialsText)} placeholder="x https://x.com/…" onChange={set("socials")} /></Field>
        </Panel>
      </div>

      <section style={card} aria-label="Books">
        <strong>Books ({data.books.length})</strong>
        {data.books.length === 0 ? <div style={muted}>No books are assigned to this pen name yet.</div> : (
          <ScrollX label="Books of this pen name" minWidth={560}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
              <thead><tr style={{ textAlign: "left", ...muted }}><th>Title</th><th>Status</th><th>Format</th><th>ASIN</th><th /></tr></thead>
              <tbody>
                {data.books.map((b) => (
                  <tr key={b.id} style={{ borderTop: "1px solid var(--border)" }}>
                    <td style={{ padding: "6px 8px 6px 0", ...wrapText }}><a href={`?book=${b.id}`} onClick={(e) => { e.preventDefault(); onOpenBook(b.id); }}>{b.title}</a></td>
                    <td>{b.status}</td><td>{b.format}</td><td>{b.asin ?? "–"}</td>
                    <td style={{ textAlign: "right" }}>
                      <Button variant="secondary" disabled={busy} onClick={() => void run(() => updateBook({ companyId, bookId: b.id, penNameId: "" }), "Book unassigned.")}>Unassign</Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollX>
        )}
        <div style={row}>
          <Select value={assignId} onChange={(e) => setAssignId(e.target.value)} aria-label="Book to assign" style={{ flex: "1 1 220px" }} disabled={archived}>
            <option value="">{archived ? "Restore the pen name to assign books" : "Assign a book…"}</option>
            {candidates.map((b) => <option key={b.id} value={b.id}>{b.title}{b.authorName ? ` (${b.authorName})` : ""}</option>)}
          </Select>
          <Button disabled={busy || !assignId || archived} onClick={() => void run(async () => { await updateBook({ companyId, bookId: assignId, penNameId }); setAssignId(""); }, "Book assigned.")}>Assign</Button>
        </div>
      </section>

      <section style={card} aria-label="Series">
        <strong>Series</strong>
        <div style={muted}>Derived from the books above.</div>
        {data.series.length === 0 ? <div style={muted}>None yet.</div> : (
          <div style={row}>
            {data.series.map((s) => <a key={s.id} {...nav.linkProps(`/books?tab=series&series=${encodeURIComponent(s.id)}`)}><Pill tone="info">{s.title}</Pill></a>)}
          </div>
        )}
      </section>

      <section style={card} aria-label="Money">
        <strong>Money</strong>
        {data.royalties.length === 0 && data.adCampaignsLifetime.length === 0 ? <div style={muted}>No royalties or ads attributed to this pen name yet.</div> : null}
        <div style={grid(240)}>
          {data.royalties.map((r) => (
            <div key={r.currency} style={{ ...card, background: "transparent" }}>
              <strong>{r.currency}</strong>
              <div>Lifetime net: <strong>{formatMoney(r.lifetime.netCents, r.currency)}</strong></div>
              <div style={muted}>Last 90 days: {formatMoney(r.last90Days.netCents, r.currency)} · {r.lifetime.units} units · {r.lifetime.kenpRead} KENP</div>
              <div style={muted}>Royalty {formatMoney(r.lifetime.royaltyCents, r.currency)} · KENP {formatMoney(r.lifetime.kenpPayoutCents, r.currency)} · Ads {formatMoney(r.lifetime.adSpendCents, r.currency)}</div>
            </div>
          ))}
          {data.adCampaignsLifetime.map((c) => (
            <div key={`ads-${c.currency}`} style={{ ...card, background: "transparent" }}>
              <strong>{c.currency} ads, synced</strong>
              <div style={muted}>{c.campaigns} campaign{c.campaigns === 1 ? "" : "s"} · spend {formatMoney(c.spendCents, c.currency)} · sales {formatMoney(c.salesCents, c.currency)}</div>
            </div>
          ))}
        </div>
        {data.unattributedRoyaltyRows > 0 ? (
          <div style={muted}>{data.unattributedRoyaltyRows} royalty row{data.unattributedRoyaltyRows === 1 ? "" : "s"} in this company have no book, so they are not counted for any pen name.</div>
        ) : null}
      </section>
    </div>
  );
}
