/**
 * The Leads tab of a campaign that has an ICP (W1-20, plan PAR-20807 rev 3, section 5.2 step 4; S7). A person reviews each
 * candidate Prospecting found: fit, the reasons behind it, country, basis and flags. Reject a row, or accept a tranche.
 *
 * - Every scraped value (name, title, organisation, reasons, source) is rendered as a React text node: never as markup,
 *   never through `dangerouslySetInnerHTML`. A source link is a link only when it starts with http(s).
 * - Fit ranks the list; it never selects. Nothing is ticked for the person, and accepting sends only the ticked rows.
 * - The data is Prospecting's: the page calls its actions over the host route. A missing plugin or a missing grant shows
 *   as "ask the owner", never as an empty list. Nothing here sends mail or buys anything.
 * No host hooks: the page passes the api.
 */
import { useCallback, useEffect, useState } from "react";
import { Button, Pill, tokens } from "@partnersinbiz/pib-plugin-ui";
import type { CrmCall } from "./add-people.js";

export const PROSPECTING_ID = "partnersinbiz.prospecting";

export type LeadsView = "scored" | "accepted" | "rejected";
export interface LeadScoreView { criterion: string; score: number; reason: string }
export interface LeadRow {
  id: string; personName: string | null; title: string | null; email: string; emailStatus: string; orgName: string | null; orgDomain: string | null;
  orgSize: string | null; industry: string | null; country: string | null; entityType: string; basis: string; fit: number | null; status: string;
  scores: LeadScoreView[]; sourceUrl: string | null; flags: string[];
}
export interface LeadsPageData {
  ok?: boolean;
  error?: string;
  leads: LeadRow[];
  nextCursor: string | null;
  counts: Record<LeadsView, number>;
  icp: { id: string; name: string; criteriaHash: string | null };
}
export interface AcceptOutcome { ok?: boolean; error?: string; accepted: number; held: Array<{ id: string; reason: string }> }
/** One promotion round (Campaigns `campaigns.promote-tranche`, W1-22). `crm` is the import the page sends next. */
export interface PromoteOutcome { tag: string; icpName: string; total: number; promoted: number; droppedClients: number; pendingTotal: number; sending: number; enrolled: number; crm: CrmCall | null }
export interface PromoteApi {
  promote: () => Promise<PromoteOutcome>;
  runCrm: (call: CrmCall) => Promise<unknown>;
}
export interface LeadsApi {
  list: (input: { status: LeadsView; cursor: string | null }) => Promise<LeadsPageData>;
  reject: (candidateIds: string[]) => Promise<{ ok?: boolean; error?: string; rejected: number }>;
  accept: (candidateIds: string[]) => Promise<AcceptOutcome>;
  /** Present once a person approved the tranche (W1-22). */
  promotion?: PromoteApi;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Adds the approved tranche to the CRM (W1-22, S4): asks Campaigns for the import, sends it to the CRM in this person's
 * session, then asks again until the CRM's copy shows the new contacts (reconcile). A batch the CRM has not confirmed is
 * sent again on the next round; the CRM dedupes by address, so nothing is doubled. Stops when nothing is pending, or
 * when a round made no progress (the person can click again later). Never enrolls anyone (B1).
 */
export async function runPromotion(api: PromoteApi, wait: (ms: number) => Promise<void> = sleep, rounds = 20, checks = 6): Promise<PromoteOutcome> {
  let r = await api.promote();
  for (let round = 0; r.crm && round < rounds; round += 1) {
    const before = r.pendingTotal;
    const sent = r.sending;
    await api.runCrm(r.crm);
    for (let i = 0; i < checks; i += 1) {
      await wait(1500);
      r = await api.promote();
      if (r.pendingTotal <= before - sent) break;
    }
    if (r.pendingTotal >= before) break;
  }
  return r;
}

export function promotionText(r: PromoteOutcome): string {
  const parts = [`${r.promoted} of ${r.total} ${r.total === 1 ? "lead is" : "leads are"} in the CRM with the tag ${r.tag}.`];
  if (r.droppedClients) parts.push(`${r.droppedClients} left out: ${r.droppedClients === 1 ? "is or works at a client" : "are or work at a client"}.`);
  if (r.pendingTotal) parts.push(`${r.pendingTotal} not confirmed by the CRM yet: click Add to the CRM again in a minute.`);
  parts.push("Nobody was enrolled and nothing was sent.");
  return parts.join(" ");
}

/** The approved tranche's Add to the CRM button and its outcome. */
export function PromoteBar({ api }: { api: PromoteApi }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      setMessage(promotionText(await runPromotion(api)));
    } catch (e) {
      setError(e instanceof Error ? e.message : "The tranche could not be added to the CRM");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div style={{ border: `1px solid ${tokens.border}`, borderRadius: 10, padding: 12, display: "grid", gap: 8, minWidth: 0 }}>
      <p style={{ margin: 0, fontSize: 13, lineHeight: 1.5, overflowWrap: "anywhere" }}>
        The tranche is approved. Add its leads to the CRM as contacts (lifecycle lead) with this ICP's outbound tag. Clients are left out. Nobody is enrolled and nothing is sent: a campaign built from an ICP sends nothing until there is a cold sending lane.
      </p>
      <div><Button type="button" style={{ height: 32, fontSize: 12.5 }} disabled={busy} onClick={() => void run()}>{busy ? "Adding to the CRM…" : "Add to the CRM"}</Button></div>
      {error ? <p role="alert" style={{ margin: 0, fontSize: 13, color: tokens.destructive, overflowWrap: "anywhere" }}>{error}</p> : null}
      {message ? <p role="status" style={{ margin: 0, fontSize: 13, overflowWrap: "anywhere" }}>{message}</p> : null}
    </div>
  );
}

/** The Prospecting action as a CRM-style call, run in the person's session (the host checks their grant). */
export const prospectingCall = (action: string, params: Record<string, unknown>): CrmCall => ({ plugin: PROSPECTING_ID, action, params });

export const BASIS_LABEL: Record<string, string> = {
  legitimate_interest: "Fair business reason",
  consent_request: "Consent request first",
  existing_customer: "Existing customer",
  none: "No basis proposed",
};
export const HELD_LABEL: Record<string, string> = {
  not_scored: "not waiting for review any more",
  tombstoned: "was rejected or erased before",
  suppressed: "opted out",
  domain_suppressed: "their company opted out",
  client: "is or works at a client",
  unknown_country: "country unknown",
  country_blocked: "country not allowed",
  country_excluded: "country left out by the ICP",
  country_not_targeted: "country not targeted by the ICP",
  entity_type: "not a company",
  duplicate: "already in another ICP",
  needs_consent: "needs consent",
  no_basis: "no lawful basis",
  client_check_unavailable: "client check could not be read, try again",
  suppression_check_unavailable: "opt-out check could not be read, try again",
  dedupe_check_unavailable: "duplicate check could not be read, try again",
};
const VIEW_LABEL: Record<LeadsView, string> = { scored: "To review", accepted: "Accepted", rejected: "Rejected" };

/** A link only for http(s): anything else (a `javascript:` URL in scraped data) shows as plain text. */
export const safeHref = (url: string | null): string | null => (url && /^https?:\/\/[^\s]+$/i.test(url) ? url : null);

const fitTone = (fit: number | null) => (fit === null ? "neutral" : fit >= 70 ? "ok" : fit >= 40 ? "warn" : "bad");
const who = (lead: LeadRow) => lead.personName || lead.email;

function Lead({ lead, picked, onPick, canPick, open, onOpen }: { lead: LeadRow; picked: boolean; onPick: () => void; canPick: boolean; open: boolean; onOpen: () => void }) {
  const place = [lead.orgName, lead.orgDomain].filter(Boolean).join(" · ");
  const href = safeHref(lead.sourceUrl);
  return (
    <li style={{ border: `1px solid ${tokens.border}`, borderRadius: 10, padding: 12, display: "grid", gap: 8, minWidth: 0, listStyle: "none" }}>
      <div style={{ display: "flex", gap: 10, alignItems: "flex-start", minWidth: 0 }}>
        {canPick ? <input type="checkbox" checked={picked} onChange={onPick} aria-label={`Select ${who(lead)}`} style={{ marginTop: 3 }} /> : null}
        <div style={{ display: "grid", gap: 2, minWidth: 0, flex: 1 }}>
          <strong style={{ fontSize: 14, overflowWrap: "anywhere" }}>{who(lead)}</strong>
          {lead.title ? <span style={{ fontSize: 12.5, color: tokens.muted, overflowWrap: "anywhere" }}>{lead.title}</span> : null}
          {place ? <span style={{ fontSize: 12.5, color: tokens.muted, overflowWrap: "anywhere" }}>{place}</span> : null}
          {lead.personName ? <span style={{ fontSize: 12.5, color: tokens.muted, overflowWrap: "anywhere" }}>{lead.email}</span> : null}
        </div>
        <Pill tone={fitTone(lead.fit)}>{lead.fit === null ? "No fit" : `Fit ${lead.fit}`}</Pill>
      </div>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        <Pill>{lead.country ? `Country ${lead.country}` : "Country unknown"}</Pill>
        <Pill>{BASIS_LABEL[lead.basis] ?? lead.basis}</Pill>
        <Pill>{lead.entityType === "company" ? "Company" : lead.entityType === "sole_trader" ? "Sole trader" : "Type unknown"}</Pill>
      </div>
      {lead.flags.length > 0 ? (
        <ul aria-label="Flags" style={{ margin: 0, padding: 0, display: "grid", gap: 3 }}>
          {lead.flags.map((flag) => <li key={flag} style={{ listStyle: "none", fontSize: 12.5, color: tokens.tones.warn.fg, overflowWrap: "anywhere" }}>⚠ {flag}</li>)}
        </ul>
      ) : null}
      <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center" }}>
        {lead.scores.length > 0 ? (
          <button type="button" onClick={onOpen} aria-expanded={open} style={{ appearance: "none", border: "none", background: "transparent", padding: 0, font: "inherit", fontSize: 12.5, fontWeight: 600, color: tokens.fg, cursor: "pointer", textDecoration: "underline", textUnderlineOffset: 3 }}>
            {open ? "Hide reasons" : `Why this fit (${lead.scores.length})`}
          </button>
        ) : null}
        {lead.sourceUrl ? (
          <span style={{ fontSize: 12.5, color: tokens.muted, overflowWrap: "anywhere", minWidth: 0 }}>
            Found at {href ? <a href={href} target="_blank" rel="noopener noreferrer nofollow" style={{ color: "inherit" }}>{lead.sourceUrl}</a> : lead.sourceUrl}
          </span>
        ) : null}
      </div>
      {open ? (
        <ul style={{ margin: 0, padding: 0, display: "grid", gap: 6 }}>
          {lead.scores.map((s, i) => (
            <li key={i} style={{ listStyle: "none", fontSize: 12.5, lineHeight: 1.45, overflowWrap: "anywhere" }}>
              <strong>{s.score}/5</strong> {s.reason}
            </li>
          ))}
        </ul>
      ) : null}
    </li>
  );
}

export function LeadsTab({ api, canAccept = true }: { api: LeadsApi; canAccept?: boolean }) {
  const [view, setView] = useState<LeadsView>("scored");
  const [page, setPage] = useState<LeadsPageData | null>(null);
  const [leads, setLeads] = useState<LeadRow[]>([]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [opened, setOpened] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (status: LeadsView, cursor: string | null, append: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const data = await api.list({ status, cursor });
      if (data.ok === false) throw new Error(data.error ?? "The leads could not be read");
      setPage(data);
      setLeads((current) => (append ? [...current, ...data.leads] : data.leads));
      if (!append) setPicked(new Set());
    } catch (e) {
      setError(e instanceof Error ? e.message : "The leads could not be read");
    } finally {
      setBusy(false);
    }
  }, [api]);

  useEffect(() => { void load(view, null, false); }, [view, load]);

  const toggle = (id: string) => setPicked((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const toggleOpen = (id: string) => setOpened((current) => { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  const chosen = leads.filter((l) => picked.has(l.id)).map((l) => l.id);

  async function act(run: () => Promise<string>) {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      setMessage(await run());
      await load(view, null, false);
    } catch (e) {
      setError(e instanceof Error ? e.message : "That did not work");
      setBusy(false);
    }
  }

  const reject = () => {
    if (chosen.length === 0) return;
    if (typeof window !== "undefined" && !window.confirm(`Reject ${chosen.length} ${chosen.length === 1 ? "lead" : "leads"}? They will not be sourced again for this company.`)) return;
    void act(async () => {
      const r = await api.reject(chosen);
      if (r.ok === false) throw new Error(r.error ?? "Could not reject");
      return `${r.rejected} rejected. They will not be offered again.`;
    });
  };
  const accept = () => {
    if (chosen.length === 0) return;
    void act(async () => {
      const r = await api.accept(chosen);
      if (r.ok === false) throw new Error(r.error ?? "Could not accept");
      const held = r.held.length > 0 ? ` ${r.held.length} held back: ${[...new Set(r.held.map((h) => HELD_LABEL[h.reason] ?? h.reason))].join("; ")}.` : "";
      return `${r.accepted} accepted into the tranche.${held} Nothing is sent or added to the CRM yet.`;
    });
  };

  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <p style={{ margin: 0, fontSize: 13, color: tokens.muted, lineHeight: 1.5 }}>
        The people found for {page?.icp.name ? <strong style={{ color: tokens.fg, overflowWrap: "anywhere" }}>{page.icp.name}</strong> : "this ICP"}. Fit only ranks them: nothing is ticked for you, and a lead that fails a check (opted out, a client, a country the rules do not allow) is held back when you accept.
      </p>
      <div role="group" aria-label="Show" style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        {(Object.keys(VIEW_LABEL) as LeadsView[]).map((id) => (
          <Button key={id} type="button" variant={view === id ? "primary" : "secondary"} style={{ height: 32, fontSize: 12.5 }} onClick={() => setView(id)} aria-pressed={view === id}>
            {VIEW_LABEL[id]}{page ? ` (${page.counts[id]})` : ""}
          </Button>
        ))}
      </div>
      {api.promotion ? <PromoteBar api={api.promotion} /> : null}
      {error ? <p role="alert" style={{ margin: 0, fontSize: 13, color: tokens.destructive, overflowWrap: "anywhere" }}>{error}. If this keeps happening, ask the owner to check that Prospecting is installed and that you have access to it.</p> : null}
      {message ? <p role="status" style={{ margin: 0, fontSize: 13, overflowWrap: "anywhere" }}>{message}</p> : null}
      {view === "scored" && leads.length > 0 ? (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <Button type="button" variant="secondary" style={{ height: 32, fontSize: 12.5 }} disabled={busy} onClick={() => setPicked(new Set(leads.map((l) => l.id)))}>Select all shown</Button>
          <Button type="button" variant="secondary" style={{ height: 32, fontSize: 12.5 }} disabled={busy || chosen.length === 0} onClick={() => setPicked(new Set())}>Clear</Button>
          <Button type="button" variant="secondary" style={{ height: 32, fontSize: 12.5 }} disabled={busy || chosen.length === 0} onClick={reject}>Reject selected</Button>
          {canAccept ? <Button type="button" style={{ height: 32, fontSize: 12.5 }} disabled={busy || chosen.length === 0} onClick={accept}>Accept {chosen.length > 0 ? chosen.length : ""} as tranche</Button> : null}
          <span style={{ fontSize: 12.5, color: tokens.muted }}>{chosen.length} selected</span>
        </div>
      ) : null}
      {leads.length === 0 && !error ? (
        <p style={{ margin: 0, fontSize: 13, color: tokens.muted }}>{busy ? "Loading the leads…" : view === "scored" ? "Nothing to review. Ask the agent to run a source and score the new leads." : `No ${VIEW_LABEL[view].toLowerCase()} leads.`}</p>
      ) : (
        <ul style={{ margin: 0, padding: 0, display: "grid", gap: 10 }}>
          {leads.map((lead) => <Lead key={lead.id} lead={lead} picked={picked.has(lead.id)} onPick={() => toggle(lead.id)} canPick={view === "scored"} open={opened.has(lead.id)} onOpen={() => toggleOpen(lead.id)} />)}
        </ul>
      )}
      {page?.nextCursor ? <div><Button type="button" variant="secondary" disabled={busy} onClick={() => void load(view, page.nextCursor, true)}>Show more</Button></div> : null}
    </div>
  );
}
