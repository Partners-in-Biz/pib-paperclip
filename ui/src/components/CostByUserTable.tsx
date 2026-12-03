import { useMemo, useState } from "react";
import type { CostByUser, CostByUserReport } from "@paperclipai/shared";
import { CostAmount } from "./CostAmount";
import { Identity } from "./Identity";
import { Card, CardContent, CardHeader, CardTitle } from "./ui/card";
import { formatCents, formatTokens } from "../lib/utils";

/** Billers that Studio emits (its provider is the biller). Every other external biller counts as "other plugins". */
const STUDIO_BILLER = /higgsfield|gemini|seedance|studio|veo|imagen|replicate/i;

export const NOTIONAL_TOOLTIP = "List-price estimate for flat subscription runs, not billed";

type SortKey = "user" | "runs" | "tokens" | "llm" | "notional" | "external" | "total";
type SortDir = "asc" | "desc";

export function splitExternal(row: Pick<CostByUser, "externalCostCents" | "externalByBiller">) {
  const studio = row.externalByBiller.filter(b => STUDIO_BILLER.test(b.biller)).reduce((s, b) => s + b.netCents, 0);
  return { studio, other: row.externalCostCents - studio };
}

function tokensOf(row: CostByUser) {
  return row.inputTokens + row.cachedInputTokens + row.outputTokens;
}

function sortValue(row: CostByUser, key: SortKey): number | string {
  switch (key) {
    case "user": return (row.userName ?? "").toLowerCase();
    case "runs": return row.runCount;
    case "tokens": return tokensOf(row);
    case "llm": return row.costCents;
    case "notional": return row.notionalCents;
    case "external": return row.externalCostCents;
    case "total": return row.totalBilledCents;
  }
}

function pct(value: number) {
  return `${value.toFixed(value > 0 && value < 10 ? 1 : 0)}%`;
}

/** Signed difference, e.g. "+$3.00" or "−$1.50". */
function signedCents(diff: number) {
  if (diff === 0) return formatCents(0);
  return `${diff > 0 ? "+" : "−"}${formatCents(Math.abs(diff))}`;
}

function StackedBar({ llm, studio, other, scale }: { llm: number; studio: number; other: number; scale: number }) {
  const width = (value: number) => (scale > 0 && value > 0 ? Math.max((value / scale) * 100, 1) : 0);
  return (
    <div
      role="img"
      aria-label={`LLM API ${formatCents(llm)}, Studio ${formatCents(studio)}, other plugins ${formatCents(other)}`}
      className="flex h-2 w-full min-w-24 overflow-hidden rounded-full bg-muted"
    >
      <div data-segment="llm" className="h-full bg-chart-2" style={{ width: `${width(llm)}%` }} />
      <div data-segment="studio" className="h-full bg-chart-3" style={{ width: `${width(studio)}%` }} />
      <div data-segment="other" className="h-full bg-chart-4" style={{ width: `${width(other)}%` }} />
    </div>
  );
}

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="min-w-0 rounded-md border border-border px-3 py-2">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="truncate font-mono text-sm font-medium tabular-nums">{value}</div>
      {hint && <div className="truncate text-xs text-muted-foreground">{hint}</div>}
    </div>
  );
}

export function CostByUserTable({ report }: { report: CostByUserReport }) {
  const [sort, setSort] = useState<{ key: SortKey; dir: SortDir }>({ key: "total", dir: "desc" });
  const { team } = report;

  const rows = useMemo(() => {
    const factor = sort.dir === "asc" ? 1 : -1;
    return [...report.rows].sort((a, b) => {
      // Unattributed stays last, whatever the sort.
      if ((a.userId === null) !== (b.userId === null)) return a.userId === null ? 1 : -1;
      const av = sortValue(a, sort.key);
      const bv = sortValue(b, sort.key);
      const cmp = typeof av === "string" && typeof bv === "string" ? av.localeCompare(bv) : (av as number) - (bv as number);
      return cmp * factor;
    });
  }, [report.rows, sort]);

  const topSpender = useMemo(
    () => report.rows
      .filter(r => r.userId !== null && r.totalBilledCents > 0)
      .reduce<CostByUser | null>((top, r) => (!top || r.totalBilledCents > top.totalBilledCents ? r : top), null),
    [report.rows],
  );

  const barScale = useMemo(
    () => report.rows.filter(r => r.userId !== null).reduce((max, r) => Math.max(max, r.totalBilledCents), 0),
    [report.rows],
  );

  const hasPrior = report.rows.some(r => r.prevPeriodBilledCents !== null);
  const unpricedTotal = team.notionalUnpricedRunCount;

  function toggle(key: SortKey) {
    setSort(prev => (prev.key === key ? { key, dir: prev.dir === "asc" ? "desc" : "asc" } : { key, dir: key === "user" ? "asc" : "desc" }));
  }

  function header(key: SortKey, label: string, align: "left" | "right", title?: string) {
    const active = sort.key === key;
    return (
      <th
        scope="col"
        aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}
        title={title}
        className={`px-3 py-2 font-medium ${align === "left" ? "text-left" : "text-right"}`}
      >
        <button type="button" onClick={() => toggle(key)} className="inline-flex items-center gap-1 whitespace-nowrap hover:text-foreground">
          {label}
          <span aria-hidden="true" className="text-xs">{active ? (sort.dir === "asc" ? "▲" : "▼") : ""}</span>
        </button>
      </th>
    );
  }

  return (
    <Card className="gap-3 py-4">
      <CardHeader className="gap-0 px-5">
        <CardTitle className="text-base">By user</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 px-5">
        <div data-testid="by-user-summary" className="grid grid-cols-2 gap-2 lg:grid-cols-4">
          <Stat
            label="Top spender"
            value={topSpender ? formatCents(topSpender.totalBilledCents) : "—"}
            hint={topSpender ? (topSpender.userName ?? "Unknown user") : "No billed spend"}
          />
          <Stat label="Team avg billed" value={formatCents(team.avgBilledCents)} hint={`Median ${formatCents(team.medianBilledCents)}`} />
          <Stat label="Total billed" value={formatCents(team.companyTotalBilledCents)} />
          <Stat
            label="Total flat-plan (notional)"
            value={formatCents(team.companyTotalNotionalCents)}
            hint={unpricedTotal > 0 ? `${unpricedTotal} ${unpricedTotal === 1 ? "run" : "runs"} without a list price` : "Not billed"}
          />
        </div>

        <div className="overflow-x-auto">
          <table aria-label="Costs by user" className="w-full text-sm">
            <thead className="text-muted-foreground">
              <tr className="border-b border-border">
                {header("user", "User", "left")}
                {header("runs", "Runs", "right")}
                {header("tokens", "Tokens", "right")}
                {header("llm", "LLM API", "right")}
                {header("notional", "Flat-plan", "right", NOTIONAL_TOOLTIP)}
                {header("external", "Studio & Plugins", "right")}
                {header("total", "Total billed", "right")}
                <th scope="col" className="whitespace-nowrap py-2 pl-3 text-right font-medium" title="Share of billed, vs team average, vs prior period">Comparison</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && (
                <tr><td colSpan={8} className="py-3 text-muted-foreground">No user-attributed costs yet.</td></tr>
              )}
              {rows.map(row => {
                const { studio, other } = splitExternal(row);
                const attributed = row.userId !== null;
                const prior = row.prevPeriodBilledCents;
                const totalUnpriced = row.totalBilledCents === 0 && row.eventCount > 0 && row.unpricedEventCount === row.eventCount;
                return (
                  <tr key={row.userId ?? "unattributed"} className="border-b border-border last:border-0">
                    <th scope="row" className="py-3 pr-3 text-left font-normal">
                      {attributed ? <div className="w-56 min-w-0 overflow-hidden"><Identity name={row.userName ?? "Unknown user"} avatarUrl={row.userImage} /></div> : "Unattributed"}
                      {attributed && <div className="mt-2"><StackedBar llm={row.costCents} studio={studio} other={other} scale={barScale} /></div>}
                    </th>
                    <td className="px-3 py-3 text-right tabular-nums">{row.runCount.toLocaleString()}</td>
                    <td className="px-3 py-3 text-right tabular-nums">
                      {formatTokens(tokensOf(row))}
                      {row.cachedInputTokens > 0 && <div className="whitespace-nowrap text-xs text-muted-foreground">{formatTokens(row.cachedInputTokens)} cached</div>}
                    </td>
                    <td data-col="llm" className="px-3 py-3 text-right tabular-nums">
                      <CostAmount costCents={row.costCents} eventCount={row.eventCount} estimatedEventCount={row.estimatedEventCount} unpricedEventCount={row.unpricedEventCount} />
                      {row.unpricedEventCount > 0 && <div className="whitespace-nowrap text-xs text-muted-foreground">{row.unpricedEventCount} unpriced {row.unpricedEventCount === 1 ? "charge" : "charges"}</div>}
                    </td>
                    <td data-col="notional" title={NOTIONAL_TOOLTIP} className="px-3 py-3 text-right tabular-nums text-muted-foreground">
                      <div className="whitespace-nowrap font-mono">{row.notionalCents > 0 ? formatCents(row.notionalCents) : "—"}</div>
                      {row.notionalUnpricedRunCount > 0 && (
                        <div className="whitespace-nowrap text-xs">{row.notionalUnpricedRunCount} {row.notionalUnpricedRunCount === 1 ? "run" : "runs"} without a list price</div>
                      )}
                    </td>
                    <td data-col="external" className="px-3 py-3 text-right tabular-nums">
                      {row.externalByBiller.length === 0 ? (
                        <span className="text-muted-foreground">—</span>
                      ) : (
                        <>
                          <div className="whitespace-nowrap font-mono font-medium">
                            {formatCents(row.externalCostCents)}
                            {row.externalEstimatedCents > 0 && <span className="ml-1 text-xs font-normal text-muted-foreground">est.</span>}
                          </div>
                          {row.externalByBiller.map(b => (
                            <div key={b.biller} className="whitespace-nowrap text-xs text-muted-foreground">
                              {b.biller} {formatCents(b.netCents)}{b.estimated ? " est." : ""}
                            </div>
                          ))}
                        </>
                      )}
                    </td>
                    <td data-col="total" className="whitespace-nowrap px-3 py-3 text-right font-mono font-medium tabular-nums">
                      {totalUnpriced ? "—" : formatCents(row.totalBilledCents)}
                    </td>
                    <td className="whitespace-nowrap py-3 pl-3 text-right tabular-nums">
                      <div data-col="share">{attributed ? `${pct(row.shareOfBilledPct)} share` : "—"}</div>
                      <div data-col="vs-avg" className="text-xs text-muted-foreground">{attributed ? `${signedCents(row.totalBilledCents - team.avgBilledCents)} vs avg` : "—"}</div>
                      <div data-col="vs-prior" className="text-xs text-muted-foreground">
                        {attributed && prior !== null ? `${signedCents(row.totalBilledCents - prior)} vs prior` : hasPrior ? "—" : "n/a"}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-chart-2" />LLM API</span>
          <span className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-chart-3" />Studio</span>
          <span className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-chart-4" />Other plugins</span>
        </div>
        {report.rows.some(row => row.userId === null) && (
          <p className="text-xs text-muted-foreground">Unattributed costs have no recorded user in this organization.</p>
        )}
        <p className="text-xs text-muted-foreground">Flat-plan figures are list-price estimates, not billed, and are never part of Total billed.</p>
      </CardContent>
    </Card>
  );
}
