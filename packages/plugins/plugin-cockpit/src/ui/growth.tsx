/**
 * Cockpit → Growth Partners (PAR-19347 T2): the stage board with the onboarding cap, each partner's
 * load by assignee, the per-agent load across the partners' projects, and the monthly report chip.
 * The tab shows only when the CRM route answers (`fetchGrowthPartners` is null otherwise).
 */
import { useCallback, useEffect, useMemo, useState, type CSSProperties } from "react";
import { EmptyState, TriangleAlert, tokens } from "@partnersinbiz/pib-plugin-ui";
import { fetchAgents, fetchGrowthPartners, fetchProjectOpenIssues } from "./api.js";
import { Card, Chip, Muted } from "./components.js";
import {
  agentLoadTable,
  capBadge,
  partnerLoads,
  projectIdsToLoad,
  reportChip,
  stageColumns,
  type AgentInfo,
  type GrowthPartnerRow,
  type GrowthPartnersResponse,
  type ProjectLoads,
} from "./growth-model.js";

const th: CSSProperties = { textAlign: "left", fontSize: 11.5, fontWeight: 600, color: tokens.muted, padding: "8px 6px", borderBottom: `1px solid ${tokens.border}`, lineHeight: 1.3, verticalAlign: "bottom" };
const td: CSSProperties = { fontSize: 12.5, padding: "8px 6px", borderBottom: `1px solid ${tokens.border}`, verticalAlign: "top", overflowWrap: "anywhere" };
const num: CSSProperties = { ...td, textAlign: "right", fontVariantNumeric: "tabular-nums" };

function CapBadge({ data }: { data: GrowthPartnersResponse }) {
  const badge = capBadge(data);
  return (
    <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
      <Chip tone={badge.tone}>Onboarding {badge.label}</Chip>
      <Chip tone="neutral">{badge.queued}</Chip>
    </div>
  );
}

function StageBoard({ data }: { data: GrowthPartnersResponse }) {
  const columns = stageColumns(data);
  return (
    <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(150px, 1fr))", gap: 10, minWidth: 0 }}>
      {columns.map((c) => (
        <div key={c.stage} style={{ border: `1px solid ${tokens.border}`, borderRadius: 10, padding: 10, display: "grid", gap: 6, alignContent: "start", minWidth: 0, background: tokens.card }}>
          <span style={{ fontSize: 11.5, fontWeight: 600, color: tokens.muted, overflowWrap: "anywhere" }}>{c.stage} · {c.name}</span>
          <span style={{ fontSize: 16, fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{c.partners.length}</span>
          {c.partners.map((p) => (
            <span key={`${p.clientKind}:${p.clientRef}`} style={{ fontSize: 12.5, overflowWrap: "anywhere" }}>{p.name}{p.level ? ` (${p.level})` : ""}</span>
          ))}
        </div>
      ))}
    </div>
  );
}

function ReportCell({ partner }: { partner: GrowthPartnerRow }) {
  const chip = reportChip(partner.report);
  return (
    <div style={{ display: "grid", gap: 4, minWidth: 0 }}>
      <Chip tone={chip.tone}>{chip.label}</Chip>
      <span style={{ fontSize: 11.5, color: tokens.muted, overflowWrap: "anywhere" }}>
        {chip.period}
        {chip.due ? ` · due ${chip.due}` : ""}
        {chip.ready ? ` · ready ${chip.ready}` : ""}
        {chip.sent ? ` · sent ${chip.sent}` : ""}
      </span>
      {chip.note ? <span style={{ fontSize: 11.5, color: tokens.tones.warn.fg, overflowWrap: "anywhere" }}>{chip.note}</span> : null}
    </div>
  );
}

function PartnerLoadCard({ data, loads, agents, now }: { data: GrowthPartnersResponse; loads: ProjectLoads | null; agents: AgentInfo[]; now: Date }) {
  const active = data.partners.filter((p) => !p.exitedAt);
  const rows = useMemo(() => partnerLoads(active, loads ?? {}, agents, now), [active, loads, agents, now]);
  if (!active.length) return <Muted>No growth partners yet.</Muted>;
  return (
    <div style={{ display: "grid", gap: 10, minWidth: 0 }}>
      {rows.map((r) => (
        <div key={`${r.partner.clientKind}:${r.partner.clientRef}`} style={{ border: `1px solid ${tokens.border}`, borderRadius: 10, padding: 12, display: "grid", gap: 8, minWidth: 0, background: tokens.card }}>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", minWidth: 0 }}>
            <span style={{ fontSize: 13.5, fontWeight: 700, overflowWrap: "anywhere" }}>{r.partner.name}</span>
            <Chip tone="neutral">{r.partner.stage} · {r.partner.stageName}</Chip>
          </div>
          <ReportCell partner={r.partner} />
          {r.noProject ? <Muted>no project linked</Muted> : loads === null || r.unknown ? <Chip tone="warn" icon={TriangleAlert}>load unknown</Chip> : r.rows.length === 0 ? <Muted>No open issues.</Muted> : (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {r.rows.map((row) => <Chip key={row.key} tone={row.kind === "agent" ? "neutral" : row.kind === "unassigned" ? "warn" : "info"}>{row.label}: {row.open}</Chip>)}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function AgentTable({ data, loads, agents, now }: { data: GrowthPartnersResponse; loads: ProjectLoads | null; agents: AgentInfo[]; now: Date }) {
  const table = useMemo(() => agentLoadTable(data.partners, loads ?? {}, agents, now), [data.partners, loads, agents, now]);
  if (!projectIdsToLoad(data.partners).length) return <Muted>No growth partner has a project linked.</Muted>;
  return (
    <div style={{ display: "grid", gap: 8, minWidth: 0 }}>
      {loads === null || table.unknownProjects.length ? (
        <div style={{ display: "grid", gap: 4, minWidth: 0 }}>
          <div><Chip tone="warn" icon={TriangleAlert}>{table.unknownProjects.length ? `load unknown: ${table.unknownProjects.length} of ${projectIdsToLoad(data.partners).length} projects` : "load unknown"}</Chip></div>
          {table.unknownProjects.length ? <Muted>Those projects are left out of the counts.</Muted> : null}
        </div>
      ) : null}
      {table.rows.length ? (
        <div style={{ overflowX: "auto", minWidth: 0 }}>
          <table style={{ width: "100%", minWidth: 0, borderCollapse: "collapse" }}>
            <thead>
              <tr>
                <th style={th}>Agent</th>
                <th style={{ ...th, textAlign: "right" }}>Open</th>
                <th style={{ ...th, textAlign: "right" }}>Stale &gt;14 d</th>
                <th style={th}>Flags</th>
              </tr>
            </thead>
            <tbody>
              {table.rows.map((r) => (
                <tr key={r.agentId}>
                  <td style={td}>{r.name}</td>
                  <td style={num}>{r.open}</td>
                  <td style={num}>{r.stale}</td>
                  <td style={td}>
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                      {r.busy ? <Chip tone="warn">busy</Chip> : null}
                      {r.spendFlag ? <Chip tone="bad">spend ≥80%</Chip> : null}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : loads !== null && !table.unknownProjects.length ? <Muted>No agent has open issues in these projects.</Muted> : null}
    </div>
  );
}

/** The page body without loading: also what the tests and the visual checks render. */
export function GrowthBody({ data, loads, agents, now = new Date() }: { data: GrowthPartnersResponse; loads: ProjectLoads | null; agents: AgentInfo[]; now?: Date }) {
  return (
    <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
      <Card title="Growth Partners" subtitle="Partners by stage. Onboarding is the partners at stage 6; queued partners (stage 5) are not counted against the cap.">
        <div style={{ display: "grid", gap: 12, minWidth: 0 }}>
          <CapBadge data={data} />
          <StageBoard data={data} />
        </div>
      </Card>
      <Card title="Load per partner" subtitle="Open issues in each partner's projects, by assignee, with the monthly report.">
        <PartnerLoadCard data={data} loads={loads} agents={agents} now={now} />
      </Card>
      <Card title="Load per agent" subtitle="Open issues across the partners' projects. Busy means more than 5 open issues older than 14 days.">
        <AgentTable data={data} loads={loads} agents={agents} now={now} />
      </Card>
    </div>
  );
}

export type GrowthState = { status: "loading" } | { status: "absent" } | { status: "ready"; data: GrowthPartnersResponse };

/** Loads the CRM answer. `absent` (route missing or refused) hides the tab. */
export function useGrowthPartners(companyId: string | null | undefined): { state: GrowthState; reload: () => void } {
  const [state, setState] = useState<GrowthState>({ status: "loading" });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!companyId) {
      setState({ status: "absent" });
      return;
    }
    let live = true;
    void fetchGrowthPartners(companyId).then((data) => {
      if (live) setState(data ? { status: "ready", data } : { status: "absent" });
    });
    return () => {
      live = false;
    };
  }, [companyId, tick]);
  return { state, reload: useCallback(() => setTick((n) => n + 1), []) };
}

export const growthAllowed = (state: GrowthState): boolean => state.status === "ready";

/** Fetches issue load and agents for the partners' projects, then renders the body. A failed project reads "load unknown". */
export function GrowthPanel({ companyId, data, refreshKey }: { companyId: string; data: GrowthPartnersResponse; refreshKey: number }) {
  const [loads, setLoads] = useState<ProjectLoads | null>(null);
  const [agents, setAgents] = useState<AgentInfo[]>([]);
  useEffect(() => {
    let live = true;
    setLoads(null);
    const ids = projectIdsToLoad(data.partners);
    void Promise.all([
      Promise.all(ids.map(async (id) => [id, await fetchProjectOpenIssues(companyId, id)] as const)),
      fetchAgents(companyId),
    ]).then(([pairs, agentRows]) => {
      if (!live) return;
      setLoads(Object.fromEntries(pairs));
      setAgents(agentRows.map((a) => ({ id: a.id, name: a.name, budgetMonthlyCents: a.budgetMonthlyCents, spentMonthlyCents: a.spentMonthlyCents })));
    });
    return () => {
      live = false;
    };
  }, [companyId, data, refreshKey]);
  return <GrowthBody data={data} loads={loads} agents={agents} />;
}

export function GrowthView({ state, companyId, refreshKey }: { state: GrowthState; companyId: string; refreshKey: number }) {
  if (state.status === "loading") return <Muted>Loading growth partners…</Muted>;
  if (state.status === "absent") return <EmptyState title="Not available" description="Growth Partners is not available for this company." />;
  return <GrowthPanel companyId={companyId} data={state.data} refreshKey={refreshKey} />;
}
