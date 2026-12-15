/**
 * Add people (Stage 4c, plan 5.5): one button on the campaign screen. Import a file (upload, map columns, preview the
 * counts, say where they came from and why we may contact them, confirm), Add one, and, for our own campaign, Pick from
 * the CRM (tick contacts or take a tag; they get the campaign's tag). For a client campaign, Pick from CRM ticks that
 * client's CRM leads (Stage 4e): a lead without consent or reach is shown but cannot be ticked. Adding never enrolls or sends. Also the list of
 * a client's people on a draft, and "N new people match this audience" on a launched campaign.
 * No host hooks: the page passes `AddPeopleApi`.
 */
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Button, Field, Input, Modal, Pill, Select, Tabs, tokens, tone, unwrapRefusal } from "@partnersinbiz/pib-plugin-ui";

export interface CrmCall { plugin: string; action: string; params: Record<string, unknown> }
export interface ImportCounts { total: number; new: number; duplicate: number; suppressed: number; invalid: number; noOptIn: number }
export interface ImportRowView { line: number; name: string | null; email: string | null; phone: string | null; status: "new" | "duplicate" | "suppressed" | "invalid"; reason?: string }
export interface PreviewResult { counts: ImportCounts; rows: ImportRowView[] }
export interface ApplyResult extends PreviewResult { added: number; cannotText: number; crm: CrmCall | null }
export interface PickContact { id: string; name: string | null; email: string | null; tagged: boolean }
export interface PickResult { tag: string; tags: string[]; contacts: PickContact[] }
export interface ListMember { id?: string; name: string | null; email: string | null; phone: string | null; reach: { email: boolean; sms: boolean; whatsapp: boolean } }
export interface ClientLeadView {
  leadId: string; name: string | null; email: string | null; phone: string | null; handle: string | null; source: string;
  pickable: boolean; blocked: "not_reachable" | "no_consent" | "consent_inactive" | null; added: boolean;
}
export interface ClientLeadsResult { listName: string; leads: ClientLeadView[]; nextCursor: string | null }
export interface NewPerson { contactId: string; name: string | null; email: string | null }

export interface Provenance { source: string; lawfulBasis: string }
export interface ColumnChoice { name: string | null; email: string | null; phone: string | null }

export interface AddPeopleApi {
  preview: (input: { csv: string; columns: ColumnChoice }) => Promise<PreviewResult>;
  importFile: (input: { csv: string; columns: ColumnChoice } & Provenance) => Promise<ApplyResult>;
  addOne: (input: { name: string; email: string; phone: string } & Provenance) => Promise<ApplyResult>;
  contacts: (input: { query: string; tag: string }) => Promise<PickResult>;
  tick: (contactIds: string[]) => Promise<{ tag: string; count: number; crm: CrmCall }>;
  /** The CRM call an own campaign's result carries (import, or the bulk tag). */
  runCrm: (call: CrmCall) => Promise<unknown>;
  members: () => Promise<{ members: ListMember[] }>;
  /** A client campaign's CRM leads, one page (Stage 4e). Without it a client campaign has no Pick from CRM. */
  leads?: (input: { cursor: string | null }) => Promise<ClientLeadsResult>;
  pickLeads?: (leadIds: string[]) => Promise<{ added: number; counts: ImportCounts; listName: string }>;
}

/**
 * The CRM call an own campaign's result carries, over the host's plugin-action route (the CRM keeps the one list of our
 * contacts). The CRM's guard answers a refusal as a 200: it is thrown, so a refusal never reads as added.
 */
export async function runCrmAction(companyId: string, call: CrmCall): Promise<unknown> {
  const res = await fetch(`/api/plugins/${encodeURIComponent(call.plugin)}/actions/${encodeURIComponent(call.action)}`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ companyId, params: call.params }),
  });
  const body = (await res.json().catch(() => null)) as { data?: unknown; error?: unknown; message?: unknown } | null;
  if (!res.ok) throw new Error(typeof body?.error === "string" ? body.error : typeof body?.message === "string" ? body.message : `The CRM refused it (${res.status})`);
  return unwrapRefusal(body && typeof body === "object" && "data" in body ? body.data : body);
}

export const LAWFUL_BASIS_CHOICES: Array<{ value: string; label: string }> = [
  { value: "consent", label: "They said yes (consent)" },
  { value: "contract", label: "They are our customer (contract)" },
  { value: "legitimate_interest", label: "A fair business reason (legitimate interest)" },
  { value: "legal_obligation", label: "The law requires it (legal obligation)" },
];

const MAX_FILE_BYTES = 5 * 1024 * 1024;

/** The first line of a CSV, split on commas outside quotes. */
export function csvHeaders(csv: string): string[] {
  const line = csv.replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0] ?? "";
  const out: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cell += '"'; i += 1; } else if (ch === '"') quoted = false; else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") { out.push(cell.trim()); cell = ""; } else cell += ch;
  }
  out.push(cell.trim());
  return out.filter((header) => header !== "");
}

/** The likeliest column for each field, by its heading. */
export function guessColumns(headers: string[]): ColumnChoice {
  const find = (pattern: RegExp) => headers.find((header) => pattern.test(header)) ?? null;
  return { name: find(/^(full[ _-]?)?name$|^contact|first/i) ?? find(/name/i), email: find(/e[-_ ]?mail/i), phone: find(/phone|mobile|cell|tel/i) };
}

const STATUS_TEXT: Record<ImportRowView["status"], string> = { new: "New", duplicate: "Already there", suppressed: "Do not contact", invalid: "Cannot use" };
const STATUS_TONE: Record<ImportRowView["status"], "ok" | "neutral" | "warn" | "bad"> = { new: "ok", duplicate: "neutral", suppressed: "warn", invalid: "bad" };

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong";
}

function Notice({ kind, children }: { kind: "bad" | "ok"; children: ReactNode }) {
  const colors = tone(kind);
  return <p role={kind === "bad" ? "alert" : "status"} style={{ margin: 0, padding: "8px 12px", borderRadius: 10, border: `1px solid ${colors.border}`, background: colors.soft, fontSize: 13, lineHeight: 1.45, overflowWrap: "anywhere" }}>{children}</p>;
}

function CountLine({ counts, own }: { counts: ImportCounts; own: boolean }) {
  const parts = [`${counts.new} new`, `${counts.duplicate} ${own ? "already in the CRM or repeated" : "already on the list or repeated"}`, `${counts.suppressed} on the do-not-contact list`, `${counts.invalid} cannot be used`];
  return (
    <div style={{ display: "grid", gap: 4 }}>
      <p style={{ margin: 0, fontSize: 13, lineHeight: 1.45 }}><strong>{plural(counts.total, "row")}</strong> in the file: {parts.join(" · ")}</p>
      {counts.noOptIn ? <p style={{ margin: 0, fontSize: 12.5, color: tokens.muted }}>{plural(counts.noOptIn, "person", "people")} with a mobile number but no text opt-in for this sender: they can get email only.</p> : null}
    </div>
  );
}

function RowsTable({ rows }: { rows: ImportRowView[] }) {
  if (rows.length === 0) return null;
  const shown = rows.slice(0, 50);
  return (
    <div style={{ maxHeight: 220, overflow: "auto", border: `1px solid ${tokens.border}`, borderRadius: 10 }}>
      <ul style={{ margin: 0, padding: 0, listStyle: "none" }}>
        {shown.map((row) => (
          <li key={row.line} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", padding: "6px 10px", borderBottom: `1px solid ${tokens.border}`, fontSize: 12.5, minWidth: 0 }}>
            <Pill tone={STATUS_TONE[row.status]}>{STATUS_TEXT[row.status]}</Pill>
            <span style={{ minWidth: 0, overflowWrap: "anywhere", flex: "1 1 160px" }}>{row.name ?? "(no name)"} <span style={{ color: tokens.muted }}>{[row.email, row.phone].filter(Boolean).join(" · ")}</span></span>
            {row.reason ? <span style={{ color: tokens.muted }}>{row.reason}</span> : null}
          </li>
        ))}
      </ul>
      {rows.length > shown.length ? <p style={{ margin: 0, padding: "6px 10px", fontSize: 12, color: tokens.muted }}>Showing the first {shown.length} of {rows.length} rows.</p> : null}
    </div>
  );
}

function ProvenanceFields({ value, onChange }: { value: Provenance; onChange: (next: Provenance) => void }) {
  return (
    <>
      <Field label="Where did these people come from?"><Input value={value.source} maxLength={200} placeholder="For example: trade show list, March 2026" onChange={(event) => onChange({ ...value, source: event.target.value })} /></Field>
      <Field label="Why may we contact them?">
        <Select value={value.lawfulBasis} onChange={(event) => onChange({ ...value, lawfulBasis: event.target.value })}>
          <option value="">Choose one</option>
          {LAWFUL_BASIS_CHOICES.map((choice) => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
        </Select>
      </Field>
    </>
  );
}

const emptyProvenance: Provenance = { source: "", lawfulBasis: "" };
const provenanceReady = (p: Provenance) => p.source.trim() !== "" && p.lawfulBasis !== "";

function ImportFile({ api, own, onDone }: { api: AddPeopleApi; own: boolean; onDone: (message: string) => void }) {
  const [csv, setCsv] = useState("");
  const [fileName, setFileName] = useState("");
  const [columns, setColumns] = useState<ColumnChoice>({ name: null, email: null, phone: null });
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [provenance, setProvenance] = useState<Provenance>(emptyProvenance);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const headers = useMemo(() => csvHeaders(csv), [csv]);

  async function pick(file: File | undefined) {
    setError("");
    setPreview(null);
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) { setError("That file is over 5 MB. Split it and add the parts one at a time."); return; }
    const text = await file.text();
    if (text.trim() === "" || csvHeaders(text).length === 0) { setCsv(""); setFileName(file.name); setError("That file is empty. Choose a CSV with a heading row and one person per row."); return; }
    setCsv(text);
    setFileName(file.name);
    setColumns(guessColumns(csvHeaders(text)));
  }
  async function check() {
    setBusy(true); setError("");
    try { setPreview(await api.preview({ csv, columns })); } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  async function confirm() {
    setBusy(true); setError("");
    try {
      const result = await api.importFile({ csv, columns, ...provenance });
      if (result.crm) await api.runCrm(result.crm);
      onDone(`${plural(own ? (result.crm ? going : 0) : result.added, "person", "people")} added${result.cannotText ? `. ${plural(result.cannotText, "person", "people")} cannot get texts (no opt-in)` : ""}.`);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }

  const mapChoice = (key: keyof ColumnChoice, label: string) => (
    <Field label={label}>
      <Select value={columns[key] ?? ""} onChange={(event) => { setColumns({ ...columns, [key]: event.target.value || null }); setPreview(null); }}>
        <option value="">Not in the file</option>
        {headers.map((header) => <option key={header} value={header}>{header}</option>)}
      </Select>
    </Field>
  );
  const going = preview ? preview.counts.new + (own ? preview.counts.duplicate : 0) : 0;
  const canConfirm = Boolean(preview) && going > 0 && provenanceReady(provenance) && !busy;
  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <Field label="CSV file with a heading row">
        <input type="file" accept=".csv,text/csv,text/plain" aria-label="CSV file" onChange={(event) => void pick(event.target.files?.[0])} style={{ fontSize: 13, maxWidth: "100%" }} />
      </Field>
      {csv ? (
        <>
          <p style={{ margin: 0, fontSize: 12.5, color: tokens.muted, overflowWrap: "anywhere" }}>{fileName}</p>
          <div style={{ display: "grid", gap: 10, gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))" }}>
            {mapChoice("name", "Name column")}
            {mapChoice("email", "Email column")}
            {mapChoice("phone", "Mobile column")}
          </div>
          <div><Button type="button" variant="secondary" disabled={busy || (!columns.email && !columns.phone)} onClick={() => void check()}>{busy && !preview ? "Checking…" : "Preview the counts"}</Button></div>
        </>
      ) : null}
      {preview ? (
        <>
          <CountLine counts={preview.counts} own={own} />
          <RowsTable rows={preview.rows} />
          <ProvenanceFields value={provenance} onChange={setProvenance} />
          <p style={{ margin: 0, fontSize: 12.5, color: tokens.muted }}>{own ? "They join the CRM with this campaign's tag." : "They go on the client's list only, never into our contacts."} Nobody is emailed until the campaign is approved.</p>
          <div><Button type="button" disabled={!canConfirm} onClick={() => void confirm()}>{busy ? "Adding…" : going === 0 ? "Nobody to add" : `Add ${plural(going, "person", "people")}`}</Button></div>
        </>
      ) : null}
      {error ? <Notice kind="bad">{error}</Notice> : null}
    </div>
  );
}

function AddOne({ api, own, onDone }: { api: AddPeopleApi; own: boolean; onDone: (message: string) => void }) {
  const [form, setForm] = useState({ name: "", email: "", phone: "" });
  const [provenance, setProvenance] = useState<Provenance>(emptyProvenance);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const ready = (form.email.trim() !== "" || form.phone.trim() !== "") && (!own || form.name.trim() !== "") && provenanceReady(provenance);
  async function add() {
    setBusy(true); setError("");
    try {
      const result = await api.addOne({ ...form, ...provenance });
      if (result.crm) await api.runCrm(result.crm);
      onDone(`${form.name.trim() || form.email.trim() || form.phone.trim()} added.`);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <Field label={own ? "Name" : "Name (optional)"}><Input value={form.name} maxLength={200} onChange={(event) => setForm({ ...form, name: event.target.value })} /></Field>
      <Field label="Email"><Input type="email" value={form.email} maxLength={320} onChange={(event) => setForm({ ...form, email: event.target.value })} /></Field>
      <Field label="Mobile (optional)"><Input type="tel" value={form.phone} maxLength={40} onChange={(event) => setForm({ ...form, phone: event.target.value })} /></Field>
      <ProvenanceFields value={provenance} onChange={setProvenance} />
      {error ? <Notice kind="bad">{error}</Notice> : null}
      <div><Button type="button" disabled={!ready || busy} onClick={() => void add()}>{busy ? "Adding…" : "Add this person"}</Button></div>
    </div>
  );
}

function PickFromCrm({ api, onDone }: { api: AddPeopleApi; onDone: (message: string) => void }) {
  const [query, setQuery] = useState("");
  const [tag, setTag] = useState("");
  const [result, setResult] = useState<PickResult | null>(null);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      api.contacts({ query, tag }).then((next) => { if (live) { setResult(next); setError(""); } }).catch((e) => { if (live) setError(errorText(e)); });
    }, 250);
    return () => { live = false; clearTimeout(timer); };
  }, [api, query, tag]);

  const list = result?.contacts ?? [];
  const untagged = list.filter((contact) => !contact.tagged);
  const toggle = (id: string) => setTicked((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  async function tagThem() {
    setBusy(true); setError("");
    try {
      const answer = await api.tick([...ticked]);
      await api.runCrm(answer.crm);
      onDone(`${plural(answer.count, "contact")} tagged ${answer.tag}.`);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <div style={{ display: "grid", gap: 10, gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))" }}>
        <Field label="Search"><Input value={query} placeholder="Name or email" onChange={(event) => setQuery(event.target.value)} /></Field>
        <Field label="Contacts with the tag">
          <Select value={tag} onChange={(event) => setTag(event.target.value)}>
            <option value="">Any</option>
            {(result?.tags ?? []).map((name) => <option key={name} value={name}>{name}</option>)}
          </Select>
        </Field>
      </div>
      {result ? <p style={{ margin: 0, fontSize: 12.5, color: tokens.muted }}>Ticked people get the tag <strong>{result.tag}</strong> in the CRM, which is this campaign's audience.</p> : null}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <Button type="button" variant="secondary" style={{ height: 28, fontSize: 12.5 }} disabled={untagged.length === 0} onClick={() => setTicked(new Set(untagged.map((contact) => contact.id)))}>Tick all {untagged.length} not yet tagged</Button>
        {ticked.size ? <Button type="button" variant="secondary" style={{ height: 28, fontSize: 12.5 }} onClick={() => setTicked(new Set())}>Clear</Button> : null}
      </div>
      <div style={{ maxHeight: 260, overflow: "auto", border: `1px solid ${tokens.border}`, borderRadius: 10 }}>
        {!result ? <p style={{ margin: 0, padding: 10, fontSize: 13, color: tokens.muted }}>Loading the CRM contacts…</p> : list.length === 0 ? <p style={{ margin: 0, padding: 10, fontSize: 13, color: tokens.muted }}>No CRM contact matches.</p> : (
          <ul style={{ margin: 0, padding: 0, listStyle: "none" }}>
            {list.map((contact) => (
              <li key={contact.id} style={{ borderBottom: `1px solid ${tokens.border}` }}>
                <label style={{ display: "flex", gap: 8, alignItems: "center", padding: "6px 10px", fontSize: 13, minWidth: 0, cursor: contact.tagged ? "default" : "pointer" }}>
                  <input type="checkbox" checked={contact.tagged || ticked.has(contact.id)} disabled={contact.tagged} onChange={() => toggle(contact.id)} />
                  <span style={{ minWidth: 0, overflowWrap: "anywhere", flex: 1 }}>{contact.name ?? "(no name)"} <span style={{ color: tokens.muted }}>{contact.email ?? ""}</span></span>
                  {contact.tagged ? <span style={{ fontSize: 12, color: tokens.muted }}>already in</span> : null}
                </label>
              </li>
            ))}
          </ul>
        )}
      </div>
      {list.length >= 200 ? <p style={{ margin: 0, fontSize: 12, color: tokens.muted }}>Showing the first 200. Search or pick a tag to narrow it.</p> : null}
      {error ? <Notice kind="bad">{error}</Notice> : null}
      <div><Button type="button" disabled={ticked.size === 0 || busy} onClick={() => void tagThem()}>{busy ? "Tagging…" : ticked.size ? `Add ${plural(ticked.size, "person", "people")}` : "Tick people to add"}</Button></div>
    </div>
  );
}

const BLOCKED_TEXT: Record<NonNullable<ClientLeadView["blocked"]>, string> = {
  not_reachable: "Not reachable: social only",
  no_consent: "No consent on record",
  consent_inactive: "Consent withdrawn or expired",
};

/** A client campaign's Pick from CRM: that client's leads, ticked ones copied to the client's list. Leads never join our contacts. */
function PickClientLeads({ api, onDone }: { api: Required<Pick<AddPeopleApi, "leads" | "pickLeads">>; onDone: (message: string) => void }) {
  const [leads, setLeads] = useState<ClientLeadView[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  /** The first page failed: no list, no "no leads" claim, only the error and Try again. */
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setLeads(null); setLoadFailed(false); setError("");
    api.leads({ cursor: null }).then((page) => { if (live) { setLeads(page.leads); setCursor(page.nextCursor); } }).catch((e) => { if (live) { setLoadFailed(true); setError(errorText(e)); } });
    return () => { live = false; };
  }, [api, attempt]);

  async function more() {
    setBusy(true); setError("");
    try {
      const page = await api.leads({ cursor });
      setLeads((current) => [...(current ?? []), ...page.leads]);
      setCursor(page.nextCursor);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  async function pick() {
    setBusy(true); setError("");
    try {
      const answer = await api.pickLeads([...ticked]);
      const skipped = ticked.size - answer.added;
      onDone(`${plural(answer.added, "lead")} added to ${answer.listName}${skipped > 0 ? `. ${skipped} already on the list or on the do-not-contact list` : ""}.`);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  const word = query.trim().toLowerCase();
  const all = leads ?? [];
  const shown = word ? all.filter((lead) => [lead.name, lead.email, lead.phone, lead.handle].some((v) => v?.toLowerCase().includes(word))) : all;
  const open = shown.filter((lead) => lead.pickable && !lead.added);
  const notPickable = all.filter((lead) => !lead.pickable).length;
  const toggle = (id: string) => setTicked((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <Field label="Search"><Input value={query} placeholder="Name, email or mobile" onChange={(event) => setQuery(event.target.value)} /></Field>
      <p style={{ margin: 0, fontSize: 12.5, color: tokens.muted }}>The client's leads from the CRM. Ticked leads go on the client's list only, never into our contacts. Only leads with consent on record can be ticked{notPickable ? `: ${notPickable} cannot` : ""}.</p>
      {loadFailed ? (
        <>
          {error ? <Notice kind="bad">{error}</Notice> : null}
          <div><Button type="button" variant="secondary" onClick={() => setAttempt((n) => n + 1)}>Try again</Button></div>
        </>
      ) : (
      <>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        {leads && open.length > 0 ? <Button type="button" variant="secondary" style={{ height: 28, fontSize: 12.5 }} onClick={() => setTicked(new Set(open.map((lead) => lead.leadId)))}>Tick all {open.length} with consent</Button> : null}
        {ticked.size ? <Button type="button" variant="secondary" style={{ height: 28, fontSize: 12.5 }} onClick={() => setTicked(new Set())}>Clear</Button> : null}
      </div>
      <div style={{ maxHeight: 300, overflow: "auto", border: `1px solid ${tokens.border}`, borderRadius: 10 }}>
        {!leads ? <p style={{ margin: 0, padding: 10, fontSize: 13, color: tokens.muted }}>Loading the client's leads…</p> : shown.length === 0 ? <p style={{ margin: 0, padding: 10, fontSize: 13, color: tokens.muted }}>{all.length ? "No lead matches." : "This client has no leads in the CRM."}</p> : (
          <ul style={{ margin: 0, padding: 0, listStyle: "none" }}>
            {shown.map((lead) => {
              const locked = !lead.pickable || lead.added;
              return (
                <li key={lead.leadId} style={{ borderBottom: `1px solid ${tokens.border}` }}>
                  <label style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", padding: "6px 10px", fontSize: 13, minWidth: 0, cursor: locked ? "default" : "pointer", color: lead.pickable ? undefined : tokens.muted }}>
                    <input type="checkbox" aria-label={lead.name ?? lead.email ?? lead.leadId} checked={lead.added || ticked.has(lead.leadId)} disabled={locked} onChange={() => toggle(lead.leadId)} />
                    <span style={{ minWidth: 0, overflowWrap: "anywhere", flex: "1 1 180px" }}>{lead.name ?? "(no name)"} <span style={{ color: tokens.muted }}>{[lead.email, lead.phone, lead.email || lead.phone ? null : lead.handle].filter(Boolean).join(" · ")}</span></span>
                    {lead.added ? <span style={{ fontSize: 12, color: tokens.muted }}>already in</span> : lead.blocked ? <Pill tone={lead.blocked === "not_reachable" ? "neutral" : "warn"}>{BLOCKED_TEXT[lead.blocked]}</Pill> : null}
                  </label>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {cursor ? <div><Button type="button" variant="secondary" style={{ height: 28, fontSize: 12.5 }} disabled={busy} onClick={() => void more()}>Show more leads</Button></div> : null}
      {error ? <Notice kind="bad">{error}</Notice> : null}
      <div><Button type="button" disabled={ticked.size === 0 || busy} onClick={() => void pick()}>{busy && ticked.size ? "Adding…" : ticked.size ? `Add ${plural(ticked.size, "lead")}` : "Tick leads to add"}</Button></div>
      </>
      )}
    </div>
  );
}

type Way = "file" | "one" | "crm";

/** The one button. Pick from CRM: our own contacts (tagged) for our campaign, the client's CRM leads (copied to its list) for a client's. */
export function AddPeople({ api, own, disabled, onChanged }: { api: AddPeopleApi; own: boolean; disabled?: boolean; onChanged: (message: string) => void }) {
  const [open, setOpen] = useState(false);
  const [way, setWay] = useState<Way>("file");
  const leadsApi = useMemo(() => (api.leads && api.pickLeads ? { leads: api.leads, pickLeads: api.pickLeads } : null), [api]);
  const crm = own || leadsApi !== null;
  const ways = [{ id: "file", label: "Import a file" }, { id: "one", label: "Add one" }, ...(crm ? [{ id: "crm", label: "Pick from CRM" }] : [])];
  const done = (message: string) => { setOpen(false); setWay("file"); onChanged(message); };
  return (
    <>
      <Button type="button" variant="secondary" style={{ height: 32, fontSize: 12.5 }} disabled={disabled} onClick={() => setOpen(true)}>Add people</Button>
      <Modal open={open} title="Add people" description="They are added to this campaign's audience. Nobody is emailed until it is approved." onClose={() => setOpen(false)} width={640}>
        <div style={{ display: "grid", gap: 14, minWidth: 0 }}>
          <Tabs tabs={ways} active={way} onChange={(id) => setWay(id as Way)} />
          {way === "file" ? <ImportFile api={api} own={own} onDone={done} /> : null}
          {way === "one" ? <AddOne api={api} own={own} onDone={done} /> : null}
          {way === "crm" && own ? <PickFromCrm api={api} onDone={done} /> : null}
          {way === "crm" && !own && leadsApi ? <PickClientLeads api={leadsApi} onDone={done} /> : null}
        </div>
      </Modal>
    </>
  );
}

/** A client's list on a draft: the people the approver will see, with what can reach each. */
export function ClientListMembers({ api, refreshKey }: { api: AddPeopleApi; refreshKey: number }) {
  const [members, setMembers] = useState<ListMember[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    api.members().then((answer) => { if (live) { setMembers(answer.members); setFailed(false); } }).catch(() => { if (live) setFailed(true); });
    return () => { live = false; };
  }, [api, refreshKey]);
  if (failed) return <p style={{ margin: 0, fontSize: 12.5, color: tokens.muted }}>The client's list could not be read just now.</p>;
  if (!members) return <p style={{ margin: 0, fontSize: 12.5, color: tokens.muted }}>Loading the client's list…</p>;
  if (members.length === 0) return <p style={{ margin: 0, fontSize: 12.5, color: tokens.muted }}>Nobody is on the client's list yet. Add people to start it.</p>;
  const texts = members.filter((m) => m.reach.sms || m.reach.whatsapp).length;
  return (
    <div style={{ display: "grid", gap: 6, minWidth: 0 }}>
      <p style={{ margin: 0, fontSize: 13 }}><strong>{plural(members.length, "person", "people")}</strong> on the client's list<span style={{ color: tokens.muted }}> · {texts} can get texts</span></p>
      <ul style={{ margin: 0, padding: 0, listStyle: "none", display: "grid", gap: 2, maxHeight: 200, overflow: "auto", fontSize: 12.5 }}>
        {members.slice(0, 50).map((member, index) => (
          <li key={member.id ?? index} style={{ overflowWrap: "anywhere" }}>{member.name ?? "(no name)"} <span style={{ color: tokens.muted }}>{[member.email, member.phone].filter(Boolean).join(" · ")}</span></li>
        ))}
      </ul>
      {members.length > 50 ? <p style={{ margin: 0, fontSize: 12, color: tokens.muted }}>Showing the first 50.</p> : null}
    </div>
  );
}

/** A launched campaign: people who match the audience now and are not in it. A person enrolls each one. */
export function NewPeoplePanel({ count, people, busy, onEnroll }: { count: number; people: NewPerson[]; busy: boolean; onEnroll: (contactId: string) => void }) {
  const [all, setAll] = useState(false);
  if (count <= 0) return null;
  const shown = all ? people : people.slice(0, 5);
  return (
    <div style={{ display: "grid", gap: 6, minWidth: 0 }}>
      <p style={{ margin: 0, fontSize: 13 }}><strong>{plural(count, "new person", "new people")}</strong> {count === 1 ? "matches" : "match"} this audience. They are not in the campaign until you enroll them.</p>
      <ul style={{ margin: 0, padding: 0, listStyle: "none", display: "grid", gap: 4 }}>
        {shown.map((person) => (
          <li key={person.contactId} style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", minWidth: 0, fontSize: 13 }}>
            <span style={{ minWidth: 0, overflowWrap: "anywhere", flex: "1 1 160px" }}>{person.name ?? "(no name)"} <span style={{ color: tokens.muted }}>{person.email ?? ""}</span></span>
            <Button type="button" variant="secondary" style={{ height: 28, fontSize: 12.5 }} disabled={busy} onClick={() => onEnroll(person.contactId)}>Enroll</Button>
          </li>
        ))}
      </ul>
      {people.length > 5 ? <p style={{ margin: 0 }}><button type="button" onClick={() => setAll(!all)} style={{ appearance: "none", border: "none", background: "transparent", padding: 0, font: "inherit", fontSize: 12.5, fontWeight: 600, color: tokens.primary, cursor: "pointer", textDecoration: "underline" }}>{all ? "Show fewer" : `Show ${people.length > 200 ? "the first 200" : "all"}`}</button></p> : null}
    </div>
  );
}
