/** Spend by member (PAR-16280): owner only. The Usage tab renders this for an owner and for nobody else, so a non-owner never calls the action. */
import { useEffect, useMemo, useState } from "react";
import { Coins, EmptyState, errorText, MetricCard, MetricRow, PageMessage, ScrollX, Section, Select, StackedBar, seriesColor, tokens, Users } from "@partnersinbiz/pib-plugin-ui";
import type { MemberUsagePayload } from "../member-usage.js";
import { USD_PER_CREDIT } from "../seedance-price.js";
import { useStudioAction } from "./action.js";
import { deltaText, FOOTER_NOTE, memberLabel, pctChange, share, sortRows, teamAverage, UNATTRIBUTED, type SortDir, type SortKey } from "./member-usage-view.js";
import { loadDirectoryChecked } from "./people.js";

/** The worker's refusal (`forbidden`), as `useStudioAction` throws it. */
const isForbidden = (err: unknown) => err instanceof Error && (err as { code?: string }).code === "forbidden";
const muted = { fontSize: 13, color: tokens.muted } as const;
const cell = { padding: "8px 10px", textAlign: "left", verticalAlign: "top", borderBottom: `1px solid ${tokens.border}` } as const;
const providerTotal = (r: MemberUsagePayload["members"][number]) => r.providers.reduce((a, p) => a + Math.max(0, p.credits), 0);
const credits = (n: number) => (Math.round(n * 100) / 100).toLocaleString(undefined, { maximumFractionDigits: 2 });
const usd = (n: number) => `$${(n * USD_PER_CREDIT).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const percent = (n: number) => `${Math.round(n)}%`;

const COLUMNS: Array<{ key: SortKey; label: string; right?: boolean }> = [
  { key: "member", label: "Member" },
  { key: "credits", label: "Credits", right: true },
  { key: "share", label: "Share", right: true },
  { key: "change", label: "vs last month", right: true },
  { key: "average", label: "vs team average", right: true },
];

export function MemberUsage({ companyId }: { companyId: string }) {
  const fetchUsage = useStudioAction("member-usage");
  const [period, setPeriod] = useState<string | undefined>(undefined);
  const [data, setData] = useState<MemberUsagePayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The server refused (an owner the host marks restricted): show nothing rather than an error on a page that is otherwise fine.
  const [refused, setRefused] = useState(false);
  const [names, setNames] = useState<{ names: Map<string, string>; loaded: boolean } | null>(null);
  const [sort, setSort] = useState<{ key: SortKey; dir: SortDir }>({ key: "credits", dir: "desc" });

  useEffect(() => {
    let live = true;
    setError(null);
    fetchUsage({ companyId, ...(period ? { period } : {}) })
      .then((out) => live && setData(out as MemberUsagePayload))
      .catch((err) => {
        if (!live) return;
        if (isForbidden(err)) setRefused(true);
        else setError(errorText(err));
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyId, period]);

  useEffect(() => {
    let live = true;
    loadDirectoryChecked(companyId).then((d) => live && setNames(d));
    return () => {
      live = false;
    };
  }, [companyId]);

  const label = (userId: string | null) => memberLabel(userId, names?.names ?? new Map(), names?.loaded === true);
  const average = useMemo(() => (data ? teamAverage(data.members) : null), [data]);
  const rows = useMemo(() => (data ? sortRows(data.members, sort.key, sort.dir, (r) => label(r.userId), average) : []), [data, sort, average, names]);
  const providers = useMemo(() => [...new Set((data?.members ?? []).flatMap((m) => m.providers.map((p) => p.provider)))].sort(), [data]);
  const sortBy = (key: SortKey) => setSort((s) => (s.key === key ? { key, dir: s.dir === "desc" ? "asc" : "desc" } : { key, dir: key === "member" ? "asc" : "desc" }));
  const spenders = data ? data.members.filter((m) => m.userId !== null && m.credits > 0).length : 0;
  const top = data ? data.members.find((m) => m.userId !== null && m.credits > 0) : undefined;

  const picker = (
    <Select aria-label="Month" value={data?.period ?? period ?? ""} onChange={(e) => setPeriod(e.target.value)} style={{ width: "auto" }}>
      {(data?.periods ?? (period ? [period] : [])).map((p) => (
        <option key={p} value={p}>{p}</option>
      ))}
    </Select>
  );

  if (refused) return null;
  return (
    <Section title="Spend by member" icon={Users} actions={data ? picker : undefined}>
      {error ? <PageMessage tone="danger" message={error} /> : null}
      {names && !names.loaded ? <PageMessage tone="warning" message="Member names could not be loaded, so people are shown by a short id." /> : null}
      {!data && !error ? <div style={muted}>Loading…</div> : null}
      {data ? (
        <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
          <MetricRow>
            <MetricCard icon={Coins} value={credits(data.totalCredits)} label="Credits" description={`${usd(data.totalCredits)} in ${data.period}`} />
            <MetricCard icon={Users} value={spenders} label="Members with spend" description={average === null ? "No team average yet" : `Team average ${credits(average)}`} />
            <MetricCard icon={Coins} value={top ? credits(top.credits) : "–"} label="Highest member" description={top ? label(top.userId) : "Nobody yet"} />
          </MetricRow>
          {rows.length === 0 ? (
            <EmptyState compact title="No spend this month" description={`Nothing was charged in ${data.period}.`} />
          ) : (
            <>
              {providers.length > 0 ? <div style={muted}>Bars split each member's credits by provider: {providers.join(", ")}.</div> : null}
              <ScrollX label="Spend by member" minWidth={560}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
                  <thead>
                    <tr>
                      {COLUMNS.map((c) => (
                        <th key={c.key} style={{ ...cell, textAlign: c.right ? "right" : "left" }} aria-sort={sort.key === c.key ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}>
                          <button type="button" onClick={() => sortBy(c.key)} style={{ all: "unset", cursor: "pointer", fontWeight: 600, color: tokens.fg }}>
                            {c.label}{sort.key === c.key ? (sort.dir === "asc" ? " ▲" : " ▼") : ""}
                          </button>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr key={r.userId ?? UNATTRIBUTED}>
                        <td style={{ ...cell, overflowWrap: "anywhere", minWidth: 140 }}>
                          <div style={{ fontWeight: 600 }}>{label(r.userId)}</div>
                          <StackedBar
                            legend={false}
                            height={8}
                            title={label(r.userId)}
                            formatValue={percent}
                            segments={r.providers.map((p) => ({ key: p.provider, label: p.provider, value: share(p.credits, providerTotal(r)), color: seriesColor(providers.indexOf(p.provider)) }))}
                          />
                        </td>
                        <td style={{ ...cell, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                          {credits(r.credits)}
                          <div style={muted}>{usd(r.credits)}</div>
                        </td>
                        <td style={{ ...cell, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{Math.round(share(r.credits, data.totalCredits))}%</td>
                        <td style={{ ...cell, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                          {deltaText(pctChange(r.credits, r.previousCredits))}
                          <div style={muted}>{credits(r.previousCredits)} last month</div>
                        </td>
                        <td style={{ ...cell, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{r.userId === null || average === null ? "–" : deltaText(pctChange(r.credits, average))}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </ScrollX>
            </>
          )}
          <p style={{ ...muted, margin: 0 }}>{FOOTER_NOTE} One credit is {`$${USD_PER_CREDIT}`}.</p>
        </div>
      ) : null}
    </Section>
  );
}
