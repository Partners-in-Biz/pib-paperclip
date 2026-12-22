import { useEffect, useState, type ReactNode } from "react";
import { Button, ButtonLink, EmptyState, Field, Input, Pill, SectionCard, Select, TextArea, errorText, formatShortDate, tokens, type ToneInput } from "@partnersinbiz/pib-plugin-ui";
import { OWN_SCOPE } from "../platforms.js";
import { formatMoney } from "../money.js";
import { adLibraryUrl, codeWords, missingWords } from "./series.js";
import type { BriefPage, BriefSource, BriefVerdict, BriefsPage, FailedSet, LearningItem, Overview } from "./types.js";

type Call = (key: "ads.briefs" | "ads.brief" | "ads.add-brief-source" | "ads.remove-learning" | "ads.clear-campaign-set", params?: Record<string, unknown>, success?: string) => Promise<any>;

const SOURCE_TYPE: Record<BriefSource["type"], string> = { buyer_question: "Buyer question", competitor_ad: "Competitor ad", own_material: "Own material" };
const VERDICT: Record<BriefVerdict["verdict"], [string, ToneInput]> = { keep: ["Keep", "ok"], remake: ["Remake", "warn"], pause: ["Pause", "bad"], too_little_data: ["Too little data", "neutral"] };
const STATUS_TONE: Record<BriefPage["status"], ToneInput> = { draft: "neutral", proposed: "warn", built: "ok", archived: "neutral" };
const NOTE_MAX = 500;

const stack = { display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 14, minWidth: 0 } as const;
const list = { listStyle: "none", margin: 0, padding: 0, display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 10 } as const;
const item = { display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: 4, padding: 10, border: `1px solid ${tokens.border}`, borderRadius: 8, minWidth: 0, overflowWrap: "anywhere", fontSize: 13 } as const;
const line = { display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center", minWidth: 0 } as const;

function Muted({ children }: { children: ReactNode }) {
  return <p style={{ margin: 0, fontSize: 13, color: tokens.muted, lineHeight: 1.45, overflowWrap: "anywhere" }}>{children}</p>;
}

const money = (minor: number | null | undefined, currency: string | null): string => (minor === null || minor === undefined ? "none" : formatMoney(minor, currency));
const count = (n: number): string => n.toLocaleString("en-US");

/** A read that shows loading, then its answer or an error with a retry. A reload keeps what is on screen until the new answer is in. */
function useRead<T>(read: () => Promise<T>, deps: unknown[]) {
  const [state, setState] = useState<{ data: T | null; error: string }>({ data: null, error: "" });
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let live = true;
    setState((s) => ({ data: s.data, error: "" }));
    read()
      .then((data) => live && setState({ data, error: "" }))
      .catch((e: unknown) => live && setState({ data: null, error: errorText(e) }));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce]);
  return { ...state, reload: () => setNonce((n) => n + 1) };
}

function LoadFailed({ what, error, retry }: { what: string; error: string; retry: () => void }) {
  return (
    <div role="alert" style={{ ...item, borderColor: tokens.destructive }}>
      <strong>Could not load {what}</strong>
      <Muted>{error}</Muted>
      <div><Button type="button" variant="secondary" onClick={retry}>Try again</Button></div>
    </div>
  );
}

export function BriefsTab({ data, run, busy, limitedClient }: { data: Overview; run: Call; busy: boolean; limitedClient: string | null }) {
  const [client, setClient] = useState(limitedClient ?? OWN_SCOPE);
  // The brief lives with the scope that was chosen when it was picked, so another client's brief is never asked for.
  const [picked, setPicked] = useState<string | null>(null);
  const page = useRead<BriefsPage>(() => run("ads.briefs", { client }), [client]);
  const shown = page.data?.scopeKey === client ? page.data : null;
  const briefId = shown ? (shown.briefs.some((b) => b.briefId === picked) ? picked : shown.briefs[0]?.briefId ?? null) : null;
  const scopes = [...new Set([OWN_SCOPE, ...Object.keys(data.clients)])];

  return (
    <div style={stack}>
      {limitedClient ? null : (
        <Field label="Whose ads">
          <Select value={client} onChange={(e) => { setClient(e.target.value); setPicked(null); }}>
            {scopes.map((s) => <option key={s} value={s}>{s === OWN_SCOPE ? "PiB's own ads" : data.clients[s] ?? s}</option>)}
          </Select>
        </Field>
      )}
      {page.error ? <LoadFailed what="the briefs" error={page.error} retry={page.reload} /> : null}
      {!shown && !page.error ? <Muted>Loading briefs…</Muted> : null}
      {shown && shown.briefs.length === 0 ? <EmptyState title="No briefs yet" description="The ads agent writes a brief from a goal and a budget. It shows here with its sources and draft ads." /> : null}
      {shown && briefId ? (
        <>
          <Field label="Brief">
            <Select value={briefId} onChange={(e) => setPicked(e.target.value)}>
              {shown.briefs.map((b) => <option key={b.briefId} value={b.briefId}>{`${b.title} (${b.status}${b.createdAt ? `, ${formatShortDate(b.createdAt)}` : ""})`}</option>)}
            </Select>
          </Field>
          <BriefDetail key={briefId} briefId={briefId} today={data.today} run={run} busy={busy} />
        </>
      ) : null}
      {shown ? <Learnings learnings={shown.learnings} run={run} busy={busy} onRemoved={page.reload} /> : null}
    </div>
  );
}

function BriefDetail({ briefId, today, run, busy }: { briefId: string; today: string; run: Call; busy: boolean }) {
  const read = useRead<BriefPage>(() => run("ads.brief", { briefId }), [briefId]);
  const b = read.data;
  if (read.error) return <LoadFailed what="this brief" error={read.error} retry={read.reload} />;
  if (!b) return <Muted>Loading the brief…</Muted>;
  const facts: Array<[string, string]> = [
    ["Total budget", money(b.inputs.totalBudgetMinor, b.currency)],
    ["Daily budget", money(b.dailyBudgetMinor, b.currency)],
    ["Campaign cap", money(b.campaignCapMinor, b.currency)],
    ["Runs", b.inputs.startDate && b.inputs.endDate ? `${b.inputs.startDate} to ${b.inputs.endDate}` : "not set"],
    ["Counts", b.inputs.event ? codeWords(b.inputs.event) : "not set"],
    ["Landing page", b.inputs.landingUrl ?? "not set"],
    ["Countries", b.inputs.countries?.join(", ") ?? "not set"],
  ];
  return (
    <>
      {b.failedSets.map((f) => <FailedRun key={f.proposalId} set={f} canClear={b.canClear} run={run} busy={busy} onCleared={read.reload} />)}
      <SectionCard title={<span style={{ overflowWrap: "anywhere" }}>{b.title}</span>} actions={<Pill tone={STATUS_TONE[b.status]} dot>{b.status}</Pill>}>
        <Muted>{b.goal}</Muted>
        <dl style={{ margin: 0, display: "grid", gridTemplateColumns: "minmax(100px, auto) minmax(0, 1fr)", gap: "6px 14px", fontSize: 13 }}>
          {facts.map(([term, value]) => (
            <div key={term} style={{ display: "contents" }}>
              <dt style={{ color: tokens.muted }}>{term}</dt>
              <dd style={{ margin: 0, minWidth: 0, overflowWrap: "anywhere" }}>{value}</dd>
            </div>
          ))}
        </dl>
        {b.angles.length ? <Muted>Angles: {b.angles.join("; ")}</Muted> : null}
        {b.status === "draft" && b.missing.length ? (
          <p style={{ ...item, margin: 0, display: "block", borderColor: tokens.fg }}>
            <strong>Still needed before it can be proposed:</strong> {b.missing.map(missingWords).join(", ")}.
          </p>
        ) : null}
      </SectionCard>

      <SectionCard title="Sources">
        {b.sources.length === 0 ? <Muted>No sources yet.</Muted> : (
          <ul style={list} aria-label="Sources">
            {b.sources.map((s) => (
              <li key={s.id} style={item}>
                <div style={line}>
                  <strong>{SOURCE_TYPE[s.type]}</strong>
                  <Pill tone={s.state === "checked" ? "ok" : "warn"}>{s.state === "checked" ? "Checked" : "Not checked"}</Pill>
                </div>
                {s.state === "not_checked" ? <span>Why not checked: {s.reason ?? "no reason was recorded"}</span> : <span>{s.claim ?? s.note}</span>}
                {s.link ? <a href={s.link} target="_blank" rel="noreferrer noopener" style={{ color: tokens.primary }}>{s.link}</a> : null}
                <Muted>{s.seenOn ? `Seen ${s.seenOn}. ` : ""}Added by {s.addedBy.startsWith("user:") ? "a person" : "the agent"}.</Muted>
              </li>
            ))}
          </ul>
        )}
        <CompetitorForm brief={b} today={today} run={run} busy={busy} onAdded={read.reload} />
      </SectionCard>

      <SectionCard title="Draft ads">
        {b.draftAds.length === 0 ? <Muted>No draft ads yet.</Muted> : (
          <ul style={list} aria-label="Draft ads">
            {b.draftAds.map((ad, i) => (
              <li key={i} style={item}>
                <strong>{ad.headline}</strong>
                <span style={{ whiteSpace: "pre-wrap" }}>{ad.body}</span>
                <Muted>Angle: {ad.angle}{ad.cta ? `. Button: ${codeWords(ad.cta)}` : ""}{ad.studioAssetId ? `. Studio asset ${ad.studioAssetId}` : ""}</Muted>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>

      <SectionCard title="Verdicts" subtitle="Seven days of spend, then one verdict per ad. Advice only.">
        {b.verdicts.length === 0 ? <Muted>No verdicts yet. They come after seven days of spend.</Muted> : (
          <ul style={list} aria-label="Verdicts">
            {b.verdicts.map((v) => (
              <li key={`${v.adExternalId}-${v.windowStart}`} style={item}>
                <div style={line}>
                  <strong>{v.adName}</strong>
                  <Pill tone={VERDICT[v.verdict][1]} dot>{VERDICT[v.verdict][0]}</Pill>
                  {v.winner ? <Pill tone="ok">Winner</Pill> : null}
                </div>
                <span>{v.reason}</span>
                <Muted>{v.windowStart} to {v.windowEnd}. Spend {money(v.spendMinor, v.currency)}, {count(v.impressions)} impressions, {count(v.clicks)} clicks, {v.leads === null ? "leads not known" : `${count(v.leads)} leads`}{v.costPerLeadMinor === null ? "" : `, ${money(v.costPerLeadMinor, v.currency)} per lead`}.</Muted>
              </li>
            ))}
          </ul>
        )}
      </SectionCard>
    </>
  );
}

function CompetitorForm({ brief, today, run, busy, onAdded }: { brief: BriefPage; today: string; run: Call; busy: boolean; onAdded: () => void }) {
  const [search, setSearch] = useState("");
  const [link, setLink] = useState("");
  const [note, setNote] = useState("");
  const [seenOn, setSeenOn] = useState(today);
  const [error, setError] = useState("");
  const submit = async () => {
    setError("");
    try {
      await run("ads.add-brief-source", { briefId: brief.briefId, source: { type: "competitor_ad", state: "checked", link: link.trim(), note: note.trim(), seenOn } }, "Source added");
      setLink("");
      setNote("");
      onAdded();
    } catch (e) {
      setError(errorText(e));
    }
  };
  return (
    <div style={{ ...stack, gap: 10, borderTop: `1px solid ${tokens.border}`, paddingTop: 12 }}>
      <strong style={{ fontSize: 13 }}>Competitor ads</strong>
      <Field label="Competitor or product to look up"><Input value={search} onChange={(e) => setSearch(e.target.value)} maxLength={200} /></Field>
      <div>
        <ButtonLink href={adLibraryUrl(search, brief.inputs.countries?.[0])} target="_blank" rel="noreferrer noopener">Search Meta's Ad Library</ButtonLink>
      </div>
      {brief.status !== "draft" ? <Muted>This brief is {brief.status}, so no more sources can be added to it.</Muted> : (
        <form style={{ ...stack, gap: 10 }} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <Field label="Link to the ad"><Input type="url" required value={link} onChange={(e) => setLink(e.target.value)} placeholder="https://www.facebook.com/ads/library/?id=…" /></Field>
          <Field label={`Your note, in your own words (${NOTE_MAX} characters at most)`}><TextArea required rows={3} maxLength={NOTE_MAX} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
          <Field label="Day you saw it"><Input type="date" required max={today} value={seenOn} onChange={(e) => setSeenOn(e.target.value)} /></Field>
          {error ? <p role="alert" style={{ margin: 0, fontSize: 13, color: tokens.destructive, overflowWrap: "anywhere" }}>{error}</p> : null}
          <div><Button type="submit" disabled={busy || !link.trim() || !note.trim()}>Add source</Button></div>
        </form>
      )}
    </div>
  );
}

function FailedRun({ set, canClear, run, busy, onCleared }: { set: FailedSet; canClear: boolean; run: Call; busy: boolean; onCleared: () => void }) {
  const made = [
    set.created.campaignId ? `Campaign ${set.created.campaignId}` : null,
    set.created.adSetId ? `Ad set ${set.created.adSetId}` : null,
    ...set.created.ads.map((a) => (a.creativeId || a.adId ? `${a.name}: ${[a.creativeId ? `creative ${a.creativeId}` : null, a.adId ? `ad ${a.adId}` : "no ad"].filter(Boolean).join(", ")}` : null)),
  ].filter((x): x is string => x !== null);
  const clear = () => {
    if (!window.confirm("Clear this campaign? Only do this after you checked every part of it in the ad platform. Clearing changes nothing in Meta. After it, resuming becomes possible again, as its own approved change.")) return;
    void run("ads.clear-campaign-set", { proposalId: set.proposalId }, "Cleared").then(onCleared).catch(() => undefined);
  };
  return (
    <SectionCard title={set.cleared ? "A run that did not complete (cleared)" : "This campaign did not complete"} tone={set.cleared ? "neutral" : "bad"} strip>
      <Muted>{set.title}</Muted>
      <div style={item}>
        <strong>Made in Meta (each was created paused)</strong>
        {made.length ? made.map((m) => <span key={m}>{m}</span>) : <span>No created part was recorded.</span>}
        {set.step ? <span>May or may not have happened, so look in Meta: {set.step}.</span> : null}
      </div>
      <div style={item}>
        <strong>What does not match</strong>
        {set.mismatches.length === 0 && set.errors.length === 0 ? <span>No mismatch was recorded. The run stopped before the read-back finished.</span> : null}
        {set.mismatches.map((m, i) => <span key={`m${i}`}>{m}</span>)}
        {set.errors.map((m, i) => <span key={`e${i}`}>Failed: {m}</span>)}
      </div>
      {set.cleared ? <Muted>Cleared {formatShortDate(set.cleared.at)}{set.cleared.note ? `: ${set.cleared.note}` : ""}</Muted> : canClear ? (
        <div><Button type="button" variant="secondary" disabled={busy} onClick={clear}>I checked it, clear it</Button></div>
      ) : <Muted>Only the company owner or an admin can clear it. Until then it cannot be switched on from here.</Muted>}
    </SectionCard>
  );
}

function Learnings({ learnings, run, busy, onRemoved }: { learnings: LearningItem[]; run: Call; busy: boolean; onRemoved: () => void }) {
  const remove = (l: LearningItem) => {
    if (!window.confirm(`Remove this learning? Later briefs will not use it.\n\n${l.text}`)) return;
    void run("ads.remove-learning", { learningId: l.learningId }, "Removed").then(onRemoved).catch(() => undefined);
  };
  return (
    <SectionCard title="Saved learnings" subtitle="Winners and preferences that go into the next brief of this client only.">
      {learnings.length === 0 ? <Muted>Nothing learnt yet.</Muted> : (
        <ul style={list} aria-label="Saved learnings">
          {learnings.map((l) => (
            <li key={l.learningId} style={{ ...item, display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
              <Pill tone={l.kind === "winner" ? "ok" : "neutral"}>{l.kind === "winner" ? "Winner" : "Preference"}</Pill>
              <span style={{ flex: "1 1 200px", minWidth: 0 }}>{l.text}</span>
              <Button type="button" variant="secondary" disabled={busy} onClick={() => remove(l)} aria-label={`Remove: ${l.text}`}>Remove</Button>
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}
