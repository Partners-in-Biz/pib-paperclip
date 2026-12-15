/**
 * Cockpit → Member Economics (owner only; PAR-16300, PAR-16278 Stage 8): paid revenue against billed
 * AI/media cost per member, over 30 days, the calendar month or 90 days, each with a trend against
 * the window before it. The worker refuses everyone but the owner before it reads anything; this
 * page only hides the tab and says "not available" when that refusal comes back.
 */
import { Fragment, useState, type CSSProperties } from "react";
import { usePluginData } from "@paperclipai/plugin-sdk/ui";
import { Button, EmptyState, Field, Select, TriangleAlert, tokens } from "@partnersinbiz/pib-plugin-ui";
import type { CurrencyTotal, WindowKey } from "../member-economics-model.js";
import { Card, Chip, Muted } from "./components.js";
import { NO_WORK_FLAG_PCT, economicsView, personName, projectGroups, sortRows, totalsView, type EconomicsData, type EconomicsRow, type SortKey, type Trend, type UsageTotalsView, type UsageViewKey } from "./economics-model.js";

/** The worker's data key (tests check it equals `MEMBER_ECONOMICS_KEY`; the worker module is not bundled into the page). */
export const ECONOMICS_DATA_KEY = "member-economics";

const WINDOW_LABELS: Record<WindowKey, string> = { "30d": "Last 30 days", month: "This month (vs last month)", "90d": "Last 90 days" };
const PRIOR_LABELS: Record<WindowKey, string> = { "30d": "the 30 days before", month: "last month", "90d": "the 90 days before" };

export const zar = (value: number): string => `${value < 0 ? "-" : ""}R${Math.abs(value).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const usd = (value: number): string => `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const pct = (value: number | null, digits = 1): string => (value == null ? "n/a" : `${value.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}%`);
const signed = (value: number | null): string => (value == null ? "n/a" : `${value > 0 ? "+" : ""}${pct(value, 0)}`);
const currencyText = (list: CurrencyTotal[]): string => list.map((c) => `${(c.totalMinor / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${c.currency}`).join(" · ");

const th: CSSProperties = { textAlign: "left", fontSize: 11.5, fontWeight: 600, color: tokens.muted, padding: "8px 6px", borderBottom: `1px solid ${tokens.border}`, whiteSpace: "normal", verticalAlign: "bottom", lineHeight: 1.3 };
const td: CSSProperties = { fontSize: 12.5, padding: "10px 6px", borderBottom: `1px solid ${tokens.border}`, verticalAlign: "top" };
const num: CSSProperties = { ...td, textAlign: "right", fontVariantNumeric: "tabular-nums" };

/** `up` is bad for cost and good for revenue, so the colour follows `goodWhen`. */
export function TrendMark({ trend, goodWhen, label }: { trend: Trend; goodWhen: "up" | "down"; label: string }) {
  if (trend.direction === "none") return <span style={{ fontSize: 11.5, color: tokens.muted }} title={`No ${label} to compare with`}>no prior data</span>;
  const arrow = trend.direction === "up" ? "▲" : trend.direction === "down" ? "▼" : "▬";
  const color = trend.direction === "flat" ? tokens.muted : trend.direction === goodWhen ? tokens.tones.ok.fg : tokens.tones.bad.fg;
  return <span style={{ fontSize: 11.5, color, whiteSpace: "nowrap" }} title={`Against ${label}`}>{arrow} {signed(trend.pct)}</span>;
}

function Kpi({ label, value, sub, trend }: { label: string; value: string; sub?: string; trend?: React.ReactNode }) {
  return (
    <div style={{ border: `1px solid ${tokens.border}`, borderRadius: 10, padding: 12, display: "grid", gap: 4, minWidth: 0, background: tokens.card }}>
      <span style={{ fontSize: 11.5, fontWeight: 600, color: tokens.muted }}>{label}</span>
      <span style={{ fontSize: 18, fontWeight: 700, overflowWrap: "anywhere", fontVariantNumeric: "tabular-nums" }}>{value}</span>
      {sub ? <span style={{ fontSize: 12, color: tokens.muted, overflowWrap: "anywhere" }}>{sub}</span> : null}
      {trend}
    </div>
  );
}

function Bars({ rows }: { rows: EconomicsRow[] }) {
  const max = Math.max(1, ...rows.map((r) => Math.max(r.paidZar, r.billedZar)));
  const bar = (value: number, color: string) => <div style={{ height: 8, borderRadius: 4, background: color, width: `${Math.max(value > 0 ? 1 : 0, (value / max) * 100)}%` }} />;
  return (
    <div style={{ display: "grid", gap: 10, minWidth: 0 }} role="img" aria-label="Paid revenue against billed cost per member">
      {rows.map((r) => (
        <div key={r.key} style={{ display: "grid", gap: 3, minWidth: 0 }}>
          <span style={{ fontSize: 12.5, fontWeight: 600, overflowWrap: "anywhere" }}>{r.name}</span>
          <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) auto", gap: 8, alignItems: "center" }}>
            {bar(r.paidZar, tokens.tones.ok.solid)}
            <span style={{ fontSize: 11.5, color: tokens.muted, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>Paid {zar(r.paidZar)}</span>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) auto", gap: 8, alignItems: "center" }}>
            {bar(r.billedZar, tokens.tones.warn.solid)}
            <span style={{ fontSize: 11.5, color: tokens.muted, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap" }}>Billed {zar(r.billedZar)}</span>
          </div>
        </div>
      ))}
    </div>
  );
}

const VIEWS: Array<{ key: UsageViewKey; label: string }> = [{ key: "member", label: "By member" }, { key: "project", label: "By project" }, { key: "company", label: "By company" }];
const count = (value: number): string => value.toLocaleString("en-US");
const RUNS_LABEL = "Runs (per person)";

const COLUMNS: Array<{ key: SortKey; label: string; right: boolean }> = [
  { key: "member", label: "Member", right: false },
  { key: "tokens", label: "Tokens", right: true },
  { key: "runs", label: RUNS_LABEL, right: true },
  { key: "paid", label: "Paid revenue (ZAR)", right: true },
  { key: "billed", label: "Billed cost (ZAR / USD)", right: true },
  { key: "notional", label: "Notional, not billed", right: true },
  { key: "net", label: "Net contribution (ZAR)", right: true },
  { key: "ratio", label: "Cost / revenue %", right: true },
  { key: "share", label: "Share of team spend %", right: true },
  { key: "vsTeam", label: "vs team avg", right: true },
];

function RowCells({ r, open, onToggle }: { r: EconomicsRow; open: boolean; onToggle: () => void }) {
  return (
    <tr>
      <td style={{ ...td, minWidth: 110, overflowWrap: "anywhere" }}>{r.name}{r.house ? <div style={{ fontSize: 11.5, color: tokens.muted }}>Clients without an owner</div> : null}{r.former ? <div style={{ fontSize: 11.5, color: tokens.muted }}>Removed or suspended members</div> : null}{r.usageSplit?.flagged ? <div style={{ marginTop: 4 }}><Callout>{pct(r.usageSplit.noWorkSharePct, 0)} of tokens went to no client or project</Callout></div> : null}</td>
      <td style={num}>{count(r.tokens)}</td>
      <td style={num}>{count(r.runs)}</td>
      <td style={num}>
        {zar(r.paidZar)}
        {r.otherCurrencies.length ? <div style={{ fontSize: 11.5, color: tokens.muted, whiteSpace: "normal" }}>+ {currencyText(r.otherCurrencies)}, not converted</div> : null}
      </td>
      <td style={num}>
        {zar(r.billedZar)}<div style={{ fontSize: 11.5, color: tokens.muted }}>{usd(r.billedUsd)}</div>
        <button type="button" onClick={onToggle} aria-expanded={open} style={{ all: "unset", cursor: "pointer", fontSize: 11.5, color: tokens.primary, fontWeight: 600 }}>{open ? "Hide split" : "Split"}</button>
      </td>
      <td style={{ ...num, color: tokens.muted }}>
        {zar(r.notionalZar)}<div style={{ fontSize: 11.5 }}>{usd(r.notionalUsd)} not billed</div>
        {r.notionalUnpriced ? <div style={{ fontSize: 11.5 }}>{r.notionalUnpriced} runs unpriced</div> : null}
      </td>
      <td style={{ ...num, color: r.netZar < 0 ? tokens.tones.bad.fg : undefined }}>{zar(r.netZar)}</td>
      <td style={num}>{pct(r.ratio)}</td>
      <td style={num}>{pct(r.sharePct)}</td>
      <td style={num}>{r.house || r.former ? "n/a" : signed(r.vsTeamPct)}</td>
      <td style={{ ...num, color: tokens.muted }} title="Revenue of the clients this person closed. Shown for information; never added to a total.">
        {r.originatedClients ? <>{zar(r.originatedZar)}<div style={{ fontSize: 11.5 }}>{r.originatedClients} {r.originatedClients === 1 ? "client" : "clients"}</div></> : "none"}
      </td>
    </tr>
  );
}

function Split({ r }: { r: EconomicsRow }) {
  return (
    <tr>
      <td colSpan={11} style={{ ...td, background: tokens.track }}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 12, fontSize: 12 }}>
          <span>LLM {usd(r.llmUsd)}</span>
          {r.billers.map((b) => <span key={b.biller}>{b.biller} {usd(b.usd)}{b.estimated ? " est." : ""}</span>)}
          {!r.billers.length ? <span style={{ color: tokens.muted }}>No studio or plugin spend</span> : null}
        </div>
        {r.usageSplit ? (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: 8, marginTop: 8 }} aria-label={`Where ${r.name}'s usage went`}>
            {r.usageSplit.buckets.map((b) => {
              const hot = r.usageSplit!.flagged && (b.key === "noClient" || b.key === "noProject");
              return (
                <div key={b.key} data-flagged={hot ? "true" : undefined} style={{ border: `1px solid ${hot ? tokens.tones.warn.border : tokens.border}`, borderRadius: 8, padding: 8, display: "grid", gap: 2, minWidth: 0, background: hot ? tokens.tones.warn.soft : tokens.card }}>
                  <span style={{ fontSize: 11.5, fontWeight: 600, color: tokens.muted }}>{b.label}</span>
                  <span style={{ fontSize: 12.5, fontVariantNumeric: "tabular-nums", overflowWrap: "anywhere" }}>{count(b.tokens)} tokens · {count(b.runs)} runs</span>
                  <span style={{ fontSize: 11.5, color: tokens.muted, fontVariantNumeric: "tabular-nums" }}>{zar(b.billedZar)} billed · {zar(b.notionalZar)} not billed</span>
                </div>
              );
            })}
          </div>
        ) : null}
        {r.usageSplit ? <div style={{ fontSize: 11.5, color: tokens.muted, marginTop: 6 }}>Revenue of the clients {r.name} manages: {zar(r.usageSplit.managedRevenueZar)}, shown beside the usage and never added to it.{r.usageSplit.flagged ? ` Over ${NO_WORK_FLAG_PCT}% of tokens went to no client or project.` : ""}</div> : null}
      </td>
    </tr>
  );
}

/** A warning that wraps (a Chip does not), for messages longer than a few words. */
function Callout({ children }: { children: React.ReactNode }) {
  return <div role="status" style={{ display: "flex", gap: 6, alignItems: "flex-start", border: `1px solid ${tokens.tones.warn.border}`, background: tokens.tones.warn.soft, color: tokens.tones.warn.fg, borderRadius: 8, padding: "6px 10px", fontSize: 12, lineHeight: 1.4, whiteSpace: "normal", overflowWrap: "anywhere", minWidth: 0 }}><TriangleAlert size={14} style={{ flexShrink: 0, marginTop: 2 }} /><span style={{ minWidth: 0 }}>{children}</span></div>;
}

function Th({ children, right }: { children: React.ReactNode; right?: boolean }) {
  return <th style={{ ...th, textAlign: right ? "right" : "left" }}>{children}</th>;
}

function UsageCells({ u }: { u: UsageTotalsView }) {
  return (
    <>
      <td style={num}>{count(u.tokens)}<div style={{ fontSize: 11.5, color: tokens.muted }}>{count(u.inputTokens + u.cachedInputTokens)} in · {count(u.outputTokens)} out</div></td>
      <td style={num}>{count(u.runs)}</td>
      <td style={num}>{zar(u.billedZar)}<div style={{ fontSize: 11.5, color: tokens.muted }}>{usd(u.billedUsd)} billed LLM</div></td>
      <td style={{ ...num, color: tokens.muted }}>{zar(u.notionalZar)}<div style={{ fontSize: 11.5 }}>not billed</div></td>
    </>
  );
}

const UsageHead = () => (
  <>
    <Th right>Tokens</Th>
    <Th right>{RUNS_LABEL}</Th>
    <Th right>Billed LLM (ZAR / USD)</Th>
    <Th right>Notional, not billed</Th>
  </>
);

function ProjectView({ data, windowKey }: { data: EconomicsData; windowKey: WindowKey }) {
  const window = data.windows.find((w) => w.window.key === windowKey) ?? data.windows[0]!;
  const usage = window.usage;
  if (!usage) return <Muted>Usage could not be read for this window.</Muted>;
  const groups = projectGroups(usage, Boolean(data.linksPending), data.usdRate);
  if (!groups.length) return <Muted>No usage in this window.</Muted>;
  return (
    <div style={{ overflowX: "auto", WebkitOverflowScrolling: "touch", minWidth: 0 }}>
      <table style={{ width: "100%", minWidth: 760, borderCollapse: "collapse" }}>
        <thead><tr><Th>Project</Th><UsageHead /><Th right>Billed LLM, window before</Th></tr></thead>
        <tbody>
          {groups.map((g) => (
            <Fragment key={g.clientRef ?? g.kind}>
              {g.kind !== "flat" ? (
                <tr><td colSpan={6} style={{ ...td, background: tokens.track, fontWeight: 600, overflowWrap: "anywhere" }}>
                  {g.kind === "client" ? g.clientName : g.kind === "noClient" ? "No client" : "No project"}
                  {g.kind === "client" ? <span style={{ fontWeight: 400, color: tokens.muted }}> · paid {zar(g.revenueZar ?? 0)} · {count(g.usage.tokens)} tokens</span> : null}
                </td></tr>
              ) : null}
              {g.lines.map((l) => (
                <tr key={l.projectId ?? "none"}>
                  <td style={{ ...td, minWidth: 110, overflowWrap: "anywhere" }}>{l.projectId === null ? "No project" : l.projectName ?? l.projectId}</td>
                  <UsageCells u={totalsView(l.usage, data.usdRate)} />
                  <td style={{ ...num, color: tokens.muted }}>{l.priorBilledCents == null ? "n/a" : zar(Math.round(l.priorBilledCents * data.usdRate) / 100)}</td>
                </tr>
              ))}
            </Fragment>
          ))}
          <tr>
            <td style={{ ...td, fontWeight: 600 }}>External, no project cut<div style={{ fontSize: 11.5, color: tokens.muted, fontWeight: 400 }}>Studio and plugin spend</div></td>
            <td style={num} />
            <td style={num} />
            <td style={num}>{zar(Math.round(usage.externalNoProjectCents * data.usdRate) / 100)}<div style={{ fontSize: 11.5, color: tokens.muted }}>{usd(usage.externalNoProjectCents / 100)} external</div></td>
            <td style={num} />
            <td style={num} />
          </tr>
        </tbody>
      </table>
    </div>
  );
}

function CompanyView({ data, windowKey }: { data: EconomicsData; windowKey: WindowKey }) {
  const window = data.windows.find((w) => w.window.key === windowKey) ?? data.windows[0]!;
  const company = window.usage?.byCompany;
  if (!window.usage) return <Muted>Usage could not be read for this window.</Muted>;
  if (!company) return (data.linksPending ? null : <Callout>Client links are not available, so usage cannot be grouped by company.</Callout>);
  const rate = data.usdRate;
  return (
    <div style={{ overflowX: "auto", WebkitOverflowScrolling: "touch", minWidth: 0 }}>
      <table style={{ width: "100%", minWidth: 760, borderCollapse: "collapse" }}>
        <thead><tr><Th>Client</Th><Th right>Paid revenue (ZAR)</Th><UsageHead /><Th>Carried by</Th></tr></thead>
        <tbody>
          {company.clients.map((c) => (
            <tr key={c.clientRef}>
              <td style={{ ...td, minWidth: 110, overflowWrap: "anywhere" }}>{c.name}<div style={{ fontSize: 11.5, color: tokens.muted }}>{c.projectCount} {c.projectCount === 1 ? "project" : "projects"}</div></td>
              <td style={num}>{zar(c.revenueZarMinor / 100)}</td>
              <UsageCells u={totalsView(c.usage, rate)} />
              <td style={{ ...td, fontSize: 11.5, overflowWrap: "anywhere" }}>{c.carriedBy.length ? c.carriedBy.map((w) => `${personName(data, windowKey, w.userId)} ${count(w.usage.tokens)}`).join(" · ") : "no usage"}</td>
            </tr>
          ))}
          {([["No client", company.noClient], ["No project", company.noProject]] as const).map(([label, u]) => (
            <tr key={label}>
              <td style={{ ...td, fontWeight: 600 }}>{label}</td>
              <td style={num}>n/a</td>
              <UsageCells u={totalsView(u, rate)} />
              <td style={td} />
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The page body without loading: also what the tests and the visual checks render. */
export function EconomicsBody({ data, initialWindow = "30d" }: { data: EconomicsData; initialWindow?: WindowKey }) {
  const [windowKey, setWindowKey] = useState<WindowKey>(initialWindow);
  const [sort, setSort] = useState<{ key: SortKey; dir: "asc" | "desc" }>({ key: "billed", dir: "desc" });
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [usageView, setUsageView] = useState<UsageViewKey>("member");
  const view = economicsView(data, windowKey);
  const rows = sortRows(view.rows, sort.key, sort.dir);
  const k = view.kpis;
  const prior = PRIOR_LABELS[windowKey];
  const windowUsage = data.windows.find((w) => w.window.key === windowKey)?.usage ?? null;
  const externalZar = windowUsage ? Math.round(windowUsage.externalNoProjectCents * data.usdRate) / 100 : null;
  const unattributed = windowUsage?.unattributedUsage ?? null;
  const clickSort = (key: SortKey) => setSort((s) => (s.key === key ? { key, dir: s.dir === "desc" ? "asc" : "desc" } : { key, dir: key === "member" ? "asc" : "desc" }));
  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <Card title="Member economics" subtitle="Paid revenue credited to each client's account owner, against what that member's AI and media use billed. Owner only.">
        <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
          <div style={{ maxWidth: 280 }}>
            <Field label="Window">
              <Select value={windowKey} onChange={(e) => setWindowKey(e.target.value as WindowKey)}>
                {(Object.keys(WINDOW_LABELS) as WindowKey[]).map((key) => <option key={key} value={key}>{WINDOW_LABELS[key]}</option>)}
              </Select>
            </Field>
          </div>
          {view.costMissing ? <Chip tone="warn" icon={TriangleAlert}>Cost could not be read{data.costError ? `: ${data.costError}` : ""}. Revenue is shown; cost reads as zero.</Chip> : null}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 12, minWidth: 0 }}>
            <Kpi label="Highest ROI" value={k.highestRoi ? `${k.highestRoi.multiple.toFixed(1)}× ${k.highestRoi.name}` : "n/a"} sub="Paid revenue per rand billed" />
            <Kpi label="Highest spend" value={k.highestSpend ? k.highestSpend.name : "n/a"} sub={k.highestSpend ? `${usd(k.highestSpend.usd)} billed` : undefined} />
            <Kpi label="Team avg cost / revenue" value={pct(k.teamAvgRatio)} sub="Average of members with paid revenue" />
            <Kpi label="Billed cost" value={`${zar(k.totalBilledZar)} (${usd(k.totalBilledUsd)})`} sub={`against ${zar(k.totalPaidZar)} paid`} trend={<TrendMark trend={k.billedTrend} goodWhen="down" label={`billed cost ${prior}`} />} />
            <Kpi label="Paid revenue" value={zar(k.totalPaidZar)} sub="ZAR, all members and house" trend={<TrendMark trend={k.paidTrend} goodWhen="up" label={`paid revenue ${prior}`} />} />
          </div>
        </div>
      </Card>
      <Card title="Cost against revenue" subtitle="Paid and billed in ZAR, on one scale.">
        <Bars rows={rows} />
      </Card>
      <Card
        title={usageView === "member" ? "Per member" : usageView === "project" ? "Per project" : "Per company"}
        actions={
          <div role="group" aria-label="Group usage by" style={{ display: "inline-flex", border: `1px solid ${tokens.border}`, borderRadius: 8, overflow: "hidden", flexWrap: "wrap" }}>
            {VIEWS.map((v) => (
              <button key={v.key} type="button" aria-pressed={usageView === v.key} onClick={() => setUsageView(v.key)} style={{ appearance: "none", border: "none", minHeight: 36, padding: "6px 14px", fontSize: 13, fontWeight: 600, fontFamily: "inherit", cursor: "pointer", background: usageView === v.key ? tokens.secondary : "transparent", color: usageView === v.key ? tokens.fg : tokens.muted }}>{v.label}</button>
            ))}
          </div>
        }
      >
        {data.linksPending ? <div style={{ marginBottom: 8 }}><Callout>Client links pending: usage by client and the split by where usage went are hidden until they load.</Callout></div> : data.linksStale ? <div style={{ marginBottom: 8 }}><Callout>Client links are stale: the last known project-to-client map is shown while it refreshes.</Callout></div> : null}
        {usageView === "project" ? <ProjectView data={data} windowKey={windowKey} /> : usageView === "company" ? <CompanyView data={data} windowKey={windowKey} /> : <div style={{ overflowX: "auto", WebkitOverflowScrolling: "touch", minWidth: 0 }}>
          <table style={{ width: "100%", minWidth: 960, borderCollapse: "collapse" }}>
            <thead>
              <tr>
                {COLUMNS.map((c) => (
                  <th key={c.key} style={{ ...th, textAlign: c.right ? "right" : "left" }} aria-sort={sort.key === c.key ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}>
                    <button type="button" onClick={() => clickSort(c.key)} style={{ all: "unset", cursor: "pointer" }}>{c.label}{sort.key === c.key ? (sort.dir === "asc" ? " ▲" : " ▼") : ""}</button>
                  </th>
                ))}
                <th style={{ ...th, textAlign: "right" }} title="Never added to a total">Originated by (not in totals)</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <Fragment key={r.key}>
                  <RowCells r={r} open={Boolean(open[r.key])} onToggle={() => setOpen((o) => ({ ...o, [r.key]: !o[r.key] }))} />
                  {open[r.key] ? <Split r={r} /> : null}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>}
      </Card>
      <Card title="Notes">
        <div style={{ display: "grid", gap: 6 }}>
          <Muted>Retainer timing: revenue counts when the invoice is paid, so a prepaid or annual invoice lands in one window and a month's retainer can fall in either side of a boundary.</Muted>
          <Muted>House accounts: clients with no owner, contacts, and owners who have left are shown as Unassigned / House. Members plus House equal total paid ZAR.</Muted>
          <Muted>Billed cost of removed or suspended members is shown as Former users, with no revenue. Members, Former users and House add up to the total billed cost; each row's ZAR is its USD cents at R{data.usdRate}, rounded to the cent, and the ZAR total is the sum of the rows.{view.costReconciled ? "" : " The host's company total differs from the sum of the rows; treat the cost figures as incomplete."}</Muted>
          <Muted>Billed cost is cash and credits (LLM API plus studio and plugin spend), converted at R{data.usdRate} per USD. Notional is the flat-plan list price, not billed, and is never part of billed cost, net contribution or the ratios.{view.notionalUnpriced ? ` ${view.notionalUnpriced} flat-plan runs have no readable price and are not counted.` : ""}</Muted>
          <Muted>Cost trend compares with an equal-length window just before; revenue trend compares with {prior}. vs team avg is billed cost against the average of members with spend.</Muted>
          <Muted>Originated by is the revenue of clients a member closed first. It is information only and never adds to a total.</Muted>
          <Muted>Cost follows the run's responsible person. Revenue follows the client's current Account Owner, so changing an owner moves that client's past revenue too, while its stored cost stays where it was.{unattributed ? ` Unattributed cost: ${zar(Math.round(unattributed.billedCents * data.usdRate) / 100)} and ${count(unattributed.tokens)} tokens.` : ""} Runs are counted per person, so a run two people took part in counts once for each.</Muted>
          <Muted>No project: usage whose project is empty or not in this company is listed as "No project" and never given to a client. The host Costs page may differ.</Muted>
          <Muted>External, no project cut: studio and plugin spend has no project, so it is in the billed cost above but in no project or client line{externalZar != null ? ` (${zar(externalZar)} this window)` : ""}.</Muted>
          <Muted>Billed LLM only: the project and client views, and their trend against {prior}, count billed LLM spend only. They leave out studio and plugin spend, and they never include the notional flat-plan price.</Muted>
          {data.linksPending ? <Muted>Client links pending: the client view and the split are hidden until the project-to-client map has loaded.</Muted> : data.linksStale ? <Muted>Client links stale: the project-to-client map shown is the last one read and is being refreshed.</Muted> : null}
          {data.multiProjectRunShare != null && data.multiProjectRunShare >= 1 ? <Muted>{pct(data.multiProjectRunShare, 0)} of runs touch more than one project; their runs and notional count under the first one.</Muted> : null}
          {view.otherCurrencies.length ? <Muted>Paid in other currencies, listed and not converted: {currencyText(view.otherCurrencies)}.</Muted> : null}
        </div>
      </Card>
    </div>
  );
}

export type EconomicsState = { status: "loading" } | { status: "refused" } | { status: "error"; error: string } | { status: "ready"; data: EconomicsData };

/** The worker's refusal reads "...for the company owner only." */
export const isOwnerRefusal = (message: string): boolean => /owner only/i.test(message);

/** The worker's answer: `allowed: false` for anyone but the owner (PAR-16398); a 0.37.1 worker sends the report bare. */
export type EconomicsAnswer = ({ allowed?: true } & EconomicsData) | { allowed: false };

/** The page state for one answer of `usePluginData`. */
export function economicsState(companyId: string | null | undefined, result: { data: EconomicsAnswer | null; error: { message: string } | null }): EconomicsState {
  if (!companyId) return { status: "refused" };
  if (result.error) return isOwnerRefusal(result.error.message) ? { status: "refused" } : { status: "error", error: result.error.message };
  if (result.data) return result.data.allowed === false ? { status: "refused" } : { status: "ready", data: result.data };
  return { status: "loading" };
}

/** Loads the report. A refusal means this person is not the owner: the tab hides, no error shows. */
export function useMemberEconomics(companyId: string | null | undefined): { state: EconomicsState; reload: () => void } {
  const result = usePluginData<EconomicsAnswer>(ECONOMICS_DATA_KEY, { companyId: companyId ?? "" });
  return { state: economicsState(companyId, result), reload: () => result.refresh() };
}

/** Whether the owner-only tab shows: only once the worker has answered with data. */
export const economicsAllowed = (state: EconomicsState): boolean => state.status === "ready" || state.status === "error";

export function EconomicsView({ state, onRetry }: { state: EconomicsState; onRetry: () => void }) {
  if (state.status === "loading") return <Muted>Loading member economics…</Muted>;
  if (state.status === "refused") return <EmptyState title="Not available" description="Member economics is only available to the company owner." />;
  if (state.status === "error") return <EmptyState tone="bad" icon={TriangleAlert} title="Member economics could not load" description={state.error} action={<Button type="button" variant="secondary" onClick={onRetry}>Try again</Button>} />;
  return <EconomicsBody data={state.data} />;
}
