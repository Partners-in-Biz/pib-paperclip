/**
 * Growth Partners view model (PAR-19347 T2). Pure: turns the CRM route answer, the open issues of the
 * partners' projects and the agent list into the cap badge, stage columns, per-partner load rows and
 * the per-agent table. No I/O.
 *
 * "Load unknown" is never zero: a project whose issues could not be read stays `null` all the way down.
 */

// --- Route contract (frozen; GET /api/plugins/partnersinbiz.crm/api/growth-partners) ---
export type CapState = "green" | "amber" | "red";
export type ReportStatus = "not_applicable" | "pending" | "on_time" | "late" | "overdue" | "dry_run" | "skipped";
export interface GrowthPartnerReport {
  period: string;
  status: ReportStatus;
  dueAt: string | null;
  readyAt: string | null;
  readySource: "approval" | "sent" | "created" | null;
  sentAt: string | null;
  workingDaysLate: number | null;
}
export interface GrowthPartnerRow {
  clientKind: "company" | "contact";
  clientRef: string;
  name: string;
  level: "A" | "B" | "C" | null;
  stage: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
  stageName: string;
  stageSince: string;
  deliverySince: string | null;
  exitedAt: string | null;
  projectIds: string[];
  report: GrowthPartnerReport;
}
export interface GrowthPartnersResponse {
  generatedAt: string;
  cap: 3;
  onboardingCount: number;
  queuedCount: number;
  capState: CapState;
  stages: { stage: number; name: string }[];
  partners: GrowthPartnerRow[];
}

/** One open issue of a partner's project, as far as load needs it. */
export interface LoadIssue {
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  createdAt: string | null;
}
/** Open issues per project id; `null` = the fetch failed ("load unknown"), never an empty list. */
export type ProjectLoads = Record<string, LoadIssue[] | null>;

export interface AgentInfo {
  id: string;
  name: string;
  budgetMonthlyCents: number;
  spentMonthlyCents: number;
}

export const CAP = 3;
export const STALE_DAYS = 14;
export const BUSY_STALE_OVER = 5;
export const SPEND_FLAG_RATIO = 0.8;
const DAY_MS = 86_400_000;

export type GrowthTone = "ok" | "warn" | "bad";

/** Green below the cap, amber at it, red above it. Derived from the count so the badge never trusts a stale `capState`. */
export function capStateOf(onboardingCount: number): CapState {
  return onboardingCount > CAP ? "red" : onboardingCount === CAP ? "amber" : "green";
}
export const CAP_TONE: Record<CapState, GrowthTone> = { green: "ok", amber: "warn", red: "bad" };

export interface CapBadge {
  state: CapState;
  tone: GrowthTone;
  label: string;
  queued: string;
}
/** `n / 3` plus `queued: k`. Queued partners (stage 5) are not counted against the cap. */
export function capBadge(response: Pick<GrowthPartnersResponse, "onboardingCount" | "queuedCount">): CapBadge {
  const state = capStateOf(response.onboardingCount);
  return { state, tone: CAP_TONE[state], label: `${response.onboardingCount} / ${CAP}`, queued: `queued: ${response.queuedCount}` };
}

export interface StageColumn {
  stage: number;
  name: string;
  partners: GrowthPartnerRow[];
}
/** Stage columns 0..9 in order, each with the active partners at that stage (exited partners are left out). */
export function stageColumns(response: Pick<GrowthPartnersResponse, "stages" | "partners">): StageColumn[] {
  const names = new Map(response.stages.map((s) => [s.stage, s.name] as const));
  return Array.from({ length: 10 }, (_, stage) => ({
    stage,
    name: names.get(stage) ?? `Stage ${stage}`,
    partners: response.partners.filter((p) => p.stage === stage && !p.exitedAt),
  }));
}

/** Older than 14 days: exactly 14 days is not stale. A missing date is not counted as stale. */
export function isStale(createdAt: string | null, now: Date): boolean {
  if (!createdAt) return false;
  const created = Date.parse(createdAt);
  return Number.isFinite(created) && now.getTime() - created > STALE_DAYS * DAY_MS;
}

export const isBusy = (staleCount: number): boolean => staleCount > BUSY_STALE_OVER;

/** At 80% of the monthly budget or more; never with a budget of 0 (no budget set). */
export const spendFlag = (spentCents: number, budgetCents: number): boolean => budgetCents > 0 && spentCents / budgetCents >= SPEND_FLAG_RATIO;

export interface LoadRow {
  /** `agent:<id>`, `people` or `unassigned`. */
  key: string;
  label: string;
  kind: "agent" | "people" | "unassigned";
  open: number;
  stale: number;
}
export interface PartnerLoad {
  partner: GrowthPartnerRow;
  /** No project linked: there is nothing to count. */
  noProject: boolean;
  /** At least one linked project could not be read. */
  unknown: boolean;
  rows: LoadRow[];
}

function tally(issues: LoadIssue[], agents: Map<string, AgentInfo>, now: Date): LoadRow[] {
  const by = new Map<string, LoadRow>();
  const bump = (key: string, label: string, kind: LoadRow["kind"], stale: boolean) => {
    const row = by.get(key) ?? { key, label, kind, open: 0, stale: 0 };
    row.open += 1;
    if (stale) row.stale += 1;
    by.set(key, row);
  };
  for (const issue of issues) {
    const stale = isStale(issue.createdAt, now);
    if (issue.assigneeAgentId) bump(`agent:${issue.assigneeAgentId}`, agents.get(issue.assigneeAgentId)?.name ?? "Unknown agent", "agent", stale);
    else if (issue.assigneeUserId) bump("people", "People", "people", stale);
    else bump("unassigned", "Unassigned", "unassigned", stale);
  }
  const order = (r: LoadRow) => (r.kind === "agent" ? 0 : r.kind === "people" ? 1 : 2);
  return [...by.values()].sort((a, b) => order(a) - order(b) || b.open - a.open || a.label.localeCompare(b.label));
}

/** Load per partner: one row per agent plus People and Unassigned, counted over the partner's own projects. */
export function partnerLoads(partners: GrowthPartnerRow[], loads: ProjectLoads, agents: AgentInfo[], now: Date): PartnerLoad[] {
  const byId = new Map(agents.map((a) => [a.id, a] as const));
  return partners.map((partner) => {
    const ids = [...new Set(partner.projectIds)];
    if (!ids.length) return { partner, noProject: true, unknown: false, rows: [] };
    // A project we have no answer for (not fetched, or failed) is unknown, not empty.
    const unknown = ids.some((id) => loads[id] == null);
    const issues = ids.flatMap((id) => loads[id] ?? []);
    return { partner, noProject: false, unknown, rows: unknown ? [] : tally(issues, byId, now) };
  });
}

export interface AgentLoadRow {
  agentId: string;
  name: string;
  open: number;
  stale: number;
  busy: boolean;
  spendFlag: boolean;
  spentCents: number;
  budgetCents: number;
}
export interface AgentLoadTable {
  rows: AgentLoadRow[];
  /** Projects whose issues could not be read: the totals leave them out and the page says so. */
  unknownProjects: string[];
}

/** Per-agent load across the projects of the active partners. Each project counts once, however many partners share it. */
export function agentLoadTable(partners: GrowthPartnerRow[], loads: ProjectLoads, agents: AgentInfo[], now: Date): AgentLoadTable {
  const ids = [...new Set(partners.filter((p) => !p.exitedAt).flatMap((p) => p.projectIds))];
  const unknownProjects = ids.filter((id) => loads[id] == null);
  const counts = new Map<string, { open: number; stale: number }>();
  for (const id of ids) {
    for (const issue of loads[id] ?? []) {
      if (!issue.assigneeAgentId) continue;
      const c = counts.get(issue.assigneeAgentId) ?? { open: 0, stale: 0 };
      c.open += 1;
      if (isStale(issue.createdAt, now)) c.stale += 1;
      counts.set(issue.assigneeAgentId, c);
    }
  }
  const byId = new Map(agents.map((a) => [a.id, a] as const));
  const rows: AgentLoadRow[] = [...counts.entries()].map(([agentId, c]) => {
    const agent = byId.get(agentId);
    const budgetCents = agent?.budgetMonthlyCents ?? 0;
    const spentCents = agent?.spentMonthlyCents ?? 0;
    return { agentId, name: agent?.name ?? "Unknown agent", open: c.open, stale: c.stale, busy: isBusy(c.stale), spendFlag: spendFlag(spentCents, budgetCents), spentCents, budgetCents };
  });
  rows.sort((a, b) => b.open - a.open || a.name.localeCompare(b.name));
  return { rows, unknownProjects };
}

/** The projects that need their open issues fetched: every project of an active partner, once. */
export function projectIdsToLoad(partners: GrowthPartnerRow[]): string[] {
  return [...new Set(partners.filter((p) => !p.exitedAt).flatMap((p) => p.projectIds))];
}

export interface ReportChip {
  tone: "ok" | "warn" | "bad" | "neutral";
  label: string;
  period: string;
  due: string | null;
  ready: string | null;
  sent: string | null;
  /** Shown when the ready date does not come from an approval. */
  note: string | null;
}
const STATUS_LABEL: Record<ReportStatus, string> = { not_applicable: "Not applicable", pending: "Pending", on_time: "On time", late: "Late", overdue: "Overdue", dry_run: "Dry run", skipped: "Skipped" };
const STATUS_TONE: Record<ReportStatus, ReportChip["tone"]> = { not_applicable: "neutral", pending: "neutral", on_time: "ok", late: "warn", overdue: "bad", dry_run: "neutral", skipped: "neutral" };
const SOURCE_NOTE: Record<"sent" | "created", string> = {
  sent: "Ready date is when the report was sent, not when it was approved.",
  created: "Ready date is when the report was created, not when it was approved.",
};
const day = (iso: string | null): string | null => (iso ? iso.slice(0, 10) : null);

export function reportChip(report: GrowthPartnerReport): ReportChip {
  const late = report.workingDaysLate && report.workingDaysLate > 0 ? ` (${report.workingDaysLate} working ${report.workingDaysLate === 1 ? "day" : "days"})` : "";
  return {
    tone: STATUS_TONE[report.status],
    label: `${STATUS_LABEL[report.status]}${late}`,
    period: report.period,
    due: day(report.dueAt),
    ready: day(report.readyAt),
    sent: day(report.sentAt),
    note: report.readyAt && report.readySource && report.readySource !== "approval" ? SOURCE_NOTE[report.readySource] : null,
  };
}
