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
import { economicsView, sortRows, type EconomicsData, type EconomicsRow, type SortKey, type Trend } from "./economics-model.js";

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

const COLUMNS: Array<{ key: SortKey; label: string; right: boolean }> = [
  { key: "member", label: "Member", right: false },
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
      <td style={{ ...td, minWidth: 110, overflowWrap: "anywhere" }}>{r.name}{r.house ? <div style={{ fontSize: 11.5, color: tokens.muted }}>Clients without an owner</div> : null}{r.former ? <div style={{ fontSize: 11.5, color: tokens.muted }}>Removed or suspended members</div> : null}</td>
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
      <td colSpan={9} style={{ ...td, background: tokens.track }}>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 12, fontSize: 12 }}>
          <span>LLM {usd(r.llmUsd)}</span>
          {r.billers.map((b) => <span key={b.biller}>{b.biller} {usd(b.usd)}{b.estimated ? " est." : ""}</span>)}
          {!r.billers.length ? <span style={{ color: tokens.muted }}>No studio or plugin spend</span> : null}
        </div>
      </td>
    </tr>
  );
}

/** The page body without loading: also what the tests and the visual checks render. */
export function EconomicsBody({ data, initialWindow = "30d" }: { data: EconomicsData; initialWindow?: WindowKey }) {
  const [windowKey, setWindowKey] = useState<WindowKey>(initialWindow);
  const [sort, setSort] = useState<{ key: SortKey; dir: "asc" | "desc" }>({ key: "billed", dir: "desc" });
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const view = economicsView(data, windowKey);
  const rows = sortRows(view.rows, sort.key, sort.dir);
  const k = view.kpis;
  const prior = PRIOR_LABELS[windowKey];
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
      <Card title="Per member">
        <div style={{ overflowX: "auto", WebkitOverflowScrolling: "touch", minWidth: 0 }}>
          <table style={{ width: "100%", minWidth: 760, borderCollapse: "collapse" }}>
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
        </div>
      </Card>
      <Card title="Notes">
        <div style={{ display: "grid", gap: 6 }}>
          <Muted>Retainer timing: revenue counts when the invoice is paid, so a prepaid or annual invoice lands in one window and a month's retainer can fall in either side of a boundary.</Muted>
          <Muted>House accounts: clients with no owner, contacts, and owners who have left are shown as Unassigned / House. Members plus House equal total paid ZAR.</Muted>
          <Muted>Billed cost of removed or suspended members is shown as Former users, with no revenue. Members, Former users and House add up to the total billed cost; each row's ZAR is its USD cents at R{data.usdRate}, rounded to the cent, and the ZAR total is the sum of the rows.{view.costReconciled ? "" : " The host's company total differs from the sum of the rows; treat the cost figures as incomplete."}</Muted>
          <Muted>Billed cost is cash and credits (LLM API plus studio and plugin spend), converted at R{data.usdRate} per USD. Notional is the flat-plan list price, not billed, and is never part of billed cost, net contribution or the ratios.{view.notionalUnpriced ? ` ${view.notionalUnpriced} flat-plan runs have no readable price and are not counted.` : ""}</Muted>
          <Muted>Cost trend compares with an equal-length window just before; revenue trend compares with {prior}. vs team avg is billed cost against the average of members with spend.</Muted>
          <Muted>Originated by is the revenue of clients a member closed first. It is information only and never adds to a total.</Muted>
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
