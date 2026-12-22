/**
 * The Cockpit's pure logic, shared by the page and the worker (no node
 * imports): parsing snapshots, merging "waiting on you", KPI groups, health,
 * stale plugins, agent budget alerts, activity grouping and scorecards.
 */
import {
  worstHealth,
  type ActivityItem,
  type CockpitKpi,
  type CockpitSnapshot,
  type HealthCheck,
  type HealthStatus,
  type QualityMetric,
  type TeamMemberReport,
  type Tone,
  type WaitingItem,
  type WaitsOn,
} from "@partnersinbiz/pib-plugin-kit/cockpit";
import { MODULES, moduleOfPlugin, setupLeftLabel, setupSummary, type ModuleKey, type SetupStatus } from "@partnersinbiz/pib-plugin-kit/setup";
import { TEAM_ROLES } from "@partnersinbiz/pib-plugin-kit/team";
import { BUDGET_ALERT_RATIO, PLUGIN_KEY, STALE_AFTER_MS } from "./constants.js";
import { parseFlowReports } from "./flows.js";
import type { DecisionRights } from "./decision-rights-model.js";
import { routeToSeats } from "./owner-seats.js";

export type { WaitsOn, ActivityItem, CockpitKpi, CockpitSnapshot, HealthCheck, HealthStatus, QualityMetric, TeamMemberReport, Tone, WaitingItem };

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

const TONES: readonly Tone[] = ["ok", "warn", "bad", "neutral"];
const HEALTH: readonly HealthStatus[] = ["ok", "warn", "bad"];
const KPI_GROUPS: readonly CockpitKpi["group"][] = ["money", "pipeline", "marketing", "delivery", "people", "other"];
const WAITING_KINDS: readonly WaitingItem["kind"][] = ["money", "legal", "grant", "judgement", "review", "other"];

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isoOrNull(value: unknown): string | null {
  const text = str(value);
  return text && !Number.isNaN(Date.parse(text)) ? text : null;
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter((row): row is Record<string, unknown> => !!row && typeof row === "object" && !Array.isArray(row)) : [];
}

function parseKpi(row: Record<string, unknown>): CockpitKpi | null {
  const key = str(row.key);
  const label = str(row.label);
  if (!key || !label) return null;
  return {
    key,
    label,
    value: str(row.value) ?? (num(row.value) != null ? String(row.value) : "—"),
    raw: num(row.raw),
    tone: TONES.includes(row.tone as Tone) ? (row.tone as Tone) : "neutral",
    delta: str(row.delta),
    hint: str(row.hint),
    href: str(row.href),
    group: KPI_GROUPS.includes(row.group as CockpitKpi["group"]) ? (row.group as CockpitKpi["group"]) : "other",
  };
}

function parseHealth(row: Record<string, unknown>): HealthCheck | null {
  const key = str(row.key);
  const title = str(row.title);
  if (!key || !title) return null;
  return {
    key,
    title,
    status: HEALTH.includes(row.status as HealthStatus) ? (row.status as HealthStatus) : "warn",
    detail: str(row.detail),
    href: str(row.href),
    fix: str(row.fix),
    since: isoOrNull(row.since),
  };
}

function parseWaiting(row: Record<string, unknown>): WaitingItem | null {
  const key = str(row.key);
  const title = str(row.title);
  if (!key || !title) return null;
  const waitsOn = parseWaitsOn(row.waitsOn);
  return {
    key,
    title,
    why: str(row.why) ?? "Needs a person.",
    href: str(row.href),
    issueId: str(row.issueId),
    kind: WAITING_KINDS.includes(row.kind as WaitingItem["kind"]) ? (row.kind as WaitingItem["kind"]) : "other",
    since: isoOrNull(row.since),
    ...(waitsOn ? { waitsOn } : {}),
  };
}

/** A valid `waitsOn` (an agent with an id, or the client); anything else is dropped, so the item stays with the owner. */
function parseWaitsOn(value: unknown): WaitsOn | null {
  const row = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  if (!row) return null;
  if (row.kind === "client") return { kind: "client" };
  const agentId = str(row.agentId);
  return row.kind === "agent" && agentId ? { kind: "agent", agentId } : null;
}

function parseActivity(row: Record<string, unknown>): ActivityItem | null {
  const at = isoOrNull(row.at);
  const text = str(row.text);
  if (!at || !text) return null;
  return { at, text, href: str(row.href), agentId: str(row.agentId) };
}

function parseQuality(row: Record<string, unknown>): QualityMetric | null {
  const key = str(row.key);
  const label = str(row.label);
  if (!key || !label) return null;
  return {
    key,
    label,
    value: str(row.value) ?? (num(row.value) != null ? String(row.value) : "—"),
    raw: num(row.raw),
    tone: TONES.includes(row.tone as Tone) ? (row.tone as Tone) : "neutral",
    agentId: str(row.agentId),
  };
}

function compact<T>(items: Array<T | null>): T[] {
  return items.filter((item): item is T => item !== null);
}

/**
 * The team roles a snapshot reports (kit `CockpitSnapshot.team`). A plugin
 * may only report the roles it owns (kit `TEAM_ROLES`), once each.
 */
export function parseTeam(value: unknown, pluginKey: string): TeamMemberReport[] {
  const out: TeamMemberReport[] = [];
  for (const row of records(value)) {
    const role = TEAM_ROLES.find((r) => r.key === row.role && r.pluginKey === pluginKey);
    if (!role || out.some((m) => m.role === role.key)) continue;
    out.push({ role: role.key, agentId: str(row.agentId), status: str(row.status) });
  }
  return out;
}

/** A stable string for comparing two team reports (role, agent, status). */
export function teamSignature(team: TeamMemberReport[] | null | undefined): string {
  return [...(team ?? [])].map((m) => `${m.role}=${m.agentId ?? ""}:${m.status ?? ""}`).sort().join("|");
}

/**
 * A `CockpitSnapshot` from a route body or event payload (plain, or wrapped
 * in `{ data }` / `{ snapshot }`). The plugin comes from the caller (the
 * subscription or route that delivered it), so a payload cannot claim to be
 * another plugin. Null when it is not a snapshot. `flows` is kept only when
 * the plugin sends it (older plugins do not), and only for its own stages.
 */
export function parseSnapshot(body: unknown, pluginKey: string): CockpitSnapshot | null {
  let root = body;
  for (let i = 0; i < 2; i += 1) {
    if (root && typeof root === "object" && !Array.isArray(root) && !("checkedAt" in root) && !("kpis" in root)) {
      const inner = (root as Record<string, unknown>).data ?? (root as Record<string, unknown>).snapshot;
      if (inner && typeof inner === "object") root = inner;
    }
  }
  if (!root || typeof root !== "object" || Array.isArray(root)) return null;
  const source = root as Record<string, unknown>;
  const lists = ["kpis", "health", "waiting", "activity", "quality"];
  if (!lists.some((key) => Array.isArray(source[key]))) return null;
  const team = parseTeam(source.team, pluginKey);
  return {
    plugin: pluginKey,
    title: str(source.title) ?? pluginTitle(pluginKey),
    checkedAt: isoOrNull(source.checkedAt) ?? new Date().toISOString(),
    kpis: compact(records(source.kpis).map(parseKpi)),
    health: compact(records(source.health).map(parseHealth)),
    waiting: compact(records(source.waiting).map(parseWaiting)),
    activity: compact(records(source.activity).map(parseActivity))
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
      .slice(0, 10),
    quality: compact(records(source.quality).map(parseQuality)),
    ...(team.length ? { team } : {}),
    ...(Array.isArray(source.flows) ? { flows: parseFlowReports(source.flows, pluginKey) } : {}),
  };
}

export function pluginTitle(pluginKey: string): string {
  if (pluginKey === PLUGIN_KEY) return "Cockpit";
  const module = moduleOfPlugin(pluginKey);
  if (module) return MODULES[module].title;
  const tail = pluginKey.split(".").pop() ?? pluginKey;
  return tail.charAt(0).toUpperCase() + tail.slice(1);
}

// ---------------------------------------------------------------------------
// Module switches
// ---------------------------------------------------------------------------

/** False only when the company switched this plugin's module off (no choice saved = on). */
export function pluginEnabled(modules: Partial<Record<ModuleKey, boolean>> | null | undefined, pluginKey: string): boolean {
  const module = moduleOfPlugin(pluginKey);
  if (!module || !modules) return true;
  return modules[module] !== false;
}

export function enabledSnapshots(snapshots: CockpitSnapshot[], modules: Partial<Record<ModuleKey, boolean>> | null | undefined): CockpitSnapshot[] {
  return snapshots.filter((snapshot) => pluginEnabled(modules, snapshot.plugin));
}

// ---------------------------------------------------------------------------
// Waiting on you
// ---------------------------------------------------------------------------

export const KIND_RANK: Record<WaitingItem["kind"], number> = { money: 0, legal: 1, grant: 2, judgement: 3, review: 4, other: 5 };

export const KIND_LABEL: Record<WaitingItem["kind"], string> = {
  money: "Money",
  legal: "Legal",
  grant: "One-time grant",
  judgement: "Your call",
  review: "Review",
  other: "Other",
};

/** A question an agent asked the owner (`ask-owner`), when a waiting item is one. */
export interface WaitingAskInfo {
  id: string;
  kind: "decision" | "grant" | "money" | "legal" | "info";
  question: string;
  options: string[];
  why: string | null;
  askedBy: string | null;
  askedAt: string;
  dueBy: string | null;
  clientName: string | null;
  escalatedAt?: string;
}

/** A waiting item as a source gives it: plain, a question for the owner, or a count with a few examples. */
export type WaitingInput = WaitingItem & { ask?: WaitingAskInfo; examples?: WaitingExample[]; rank?: WaitingRank; /** The issue's origin kind (host issue rows), read by the seat routing. */ originKind?: string | null };

/** What ranks an item the owner must act on: how much it holds up and how long it has waited. */
export interface WaitingRank {
  identifier: string | null;
  link: string | null;
  holdsUp: number;
  ageHours: number | null;
  recommended: string;
}

export interface WaitingExample {
  title: string;
  href: string | null;
  since?: string | null;
  /** The issue it stands for, so a row listed on its own is not counted again. */
  issueId?: string | null;
}

export interface WaitingEntry extends WaitingItem {
  originKind?: string | null;
  /** Where it came from: a plugin key, `asks` or `host`. */
  source: string;
  sourceTitle: string;
  /** Set for questions agents asked the owner: they come first. */
  ask?: WaitingAskInfo;
  rank?: WaitingRank;
  /** A few of the items a count stands for (unassigned issues), with links. */
  examples?: WaitingExample[];
  /** Set on an owner item that waits on another seat for over `OTHERS_MAX_HIDE_DAYS` (or has no readable `since`): it came back to the owner. */
  stale?: boolean;
}

function sinceMs(item: WaitingItem): number {
  const t = item.since ? Date.parse(item.since) : Number.NaN;
  return Number.isNaN(t) ? Number.POSITIVE_INFINITY : t;
}

/**
 * All waiting items, deduped and ordered: questions agents asked the owner
 * first (escalated asks first within asks), then money and legal, grants,
 * judgement, reviews; oldest first within a kind. Duplicates (same key, or
 * the same issue) keep the first source given, so pass asks, then plugins,
 * then the host.
 */
export function mergeWaiting(sources: Array<{ source: string; sourceTitle?: string; items: WaitingInput[] }>): WaitingEntry[] {
  const seenKeys = new Set<string>();
  const seenIssues = new Set<string>();
  const out: WaitingEntry[] = [];
  for (const { source, sourceTitle, items } of sources) {
    for (const item of items) {
      if (seenKeys.has(item.key)) continue;
      if (item.issueId && seenIssues.has(item.issueId)) continue;
      seenKeys.add(item.key);
      if (item.issueId) seenIssues.add(item.issueId);
      out.push({ ...item, source, sourceTitle: sourceTitle ?? pluginTitle(source) });
    }
  }
  return out.sort((a, b) => {
    // An escalated ask (deadline passed) is first of all, then whatever holds up the most work
    const aEsc = a.ask?.escalatedAt ? 0 : 1;
    const bEsc = b.ask?.escalatedAt ? 0 : 1;
    if (aEsc !== bEsc) return aEsc - bEsc;
    const aHolds = a.rank?.holdsUp ?? 0;
    const bHolds = b.rank?.holdsUp ?? 0;
    if (aHolds !== bHolds) return bHolds - aHolds;

    // Asks come first
    const aIsAsk = a.ask ? 0 : 1;
    const bIsAsk = b.ask ? 0 : 1;
    if (aIsAsk !== bIsAsk) return aIsAsk - bIsAsk;

    // Within asks, escalated comes first (if both have ask property)
    const aEscalated = a.ask?.escalatedAt ? 0 : 1;
    const bEscalated = b.ask?.escalatedAt ? 0 : 1;
    if (aEscalated !== bEscalated) return aEscalated - bEscalated;

    // Within escalated asks, sort by escalation time (oldest first)
    if (a.ask?.escalatedAt && b.ask?.escalatedAt) {
      const aEscTime = Date.parse(a.ask.escalatedAt);
      const bEscTime = Date.parse(b.ask.escalatedAt);
      if (aEscTime !== bEscTime) return aEscTime - bEscTime;
    }

    // Then by kind
    if (KIND_RANK[a.kind] !== KIND_RANK[b.kind]) return KIND_RANK[a.kind] - KIND_RANK[b.kind];

    // Then by date (oldest first)
    const aSince = sinceMs(a);
    const bSince = sinceMs(b);
    if (aSince !== bSince) return aSince - bSince;

    // Finally by title
    return a.title.localeCompare(b.title);
  });
}

/**
 * Open issues nobody is assigned to (older than a day), as one waiting item
 * with the first few as examples. Issues already listed on their own row
 * (`shown`: an approval a plugin lists, the Finish setup issue) are left out
 * of the count and the examples, so nothing is listed twice.
 */
export function unassignedWaiting(
  input: { count: number; items: Array<{ id: string; identifier?: string | null; title: string; createdAt?: string | null }> } | null | undefined,
  shown: ReadonlySet<string> = new Set(),
): WaitingInput[] {
  if (!input || input.count <= 0) return [];
  const items = input.items.filter((item) => !shown.has(item.id));
  const count = Math.max(0, input.count - (input.items.length - items.length));
  if (count <= 0) return [];
  const oldest = items.reduce<string | null>((min, item) => (item.createdAt && (!min || Date.parse(item.createdAt) < Date.parse(min)) ? item.createdAt : min), null);
  const first = items[0];
  return [{
    key: UNASSIGNED_KEY,
    title: `${count} open ${count === 1 ? "issue has" : "issues have"} nobody assigned`,
    why: "Nobody picks these up. The Operator routes them each morning; route any it missed, or assign them yourself.",
    href: count === 1 && first ? issueHref(first) : null,
    issueId: null,
    kind: "other",
    since: oldest,
    examples: items.slice(0, 5).map((item) => ({ title: item.identifier ? `${item.identifier} ${item.title}` : item.title, href: issueHref(item), since: item.createdAt ?? null, issueId: item.id })),
  }];
}

/** Issue ids that have a row of their own, for `unassignedWaiting`. */
export function shownIssueIds(sources: Array<{ items: WaitingInput[] }>): Set<string> {
  const out = new Set<string>();
  for (const source of sources) for (const item of source.items) if (item.issueId) out.add(item.issueId);
  return out;
}

export interface ApprovalLite {
  id: string;
  type: string;
  status: string;
  payload?: Record<string, unknown> | null;
  createdAt?: string | null;
}

export interface IssueLite {
  id: string;
  identifier?: string | null;
  title: string;
  status: string;
  priority?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  originKind?: string | null;
  updatedAt?: string | null;
  createdAt?: string | null;
  /** Open issues this one blocks, directly or through others. */
  holdsUp?: number;
  ageHours?: number | null;
}

const OPEN_APPROVAL = new Set(["pending", "revision_requested"]);
export const OPEN_ISSUE_STATUSES = ["todo", "in_progress", "in_review", "blocked"] as const;
const MONEY_RE = /\b(invoice|quote|payment|pay|payroll|payslip|vat|tax|bank|budget|refund|statement|expense|bill|emp201|irp5|money)\b/i;
const LEGAL_RE = /\b(contract|legal|terms|agreement|popia|gdpr|consent|licen[cs]e|sign[- ]?off)\b/i;

function approvalTitle(approval: ApprovalLite): string {
  const payload = approval.payload ?? {};
  const named = str(payload.title) ?? str(payload.name) ?? str(payload.summary) ?? str(payload.agentName);
  const label: Record<string, string> = {
    hire_agent: "Approve a new agent",
    approve_ceo_strategy: "Approve the CEO's strategy",
    budget_override_required: "Budget override needed",
    request_board_approval: "Board approval requested",
  };
  const base = label[approval.type] ?? "Approval requested";
  return named ? `${base}: ${named}` : base;
}

function approvalKind(approval: ApprovalLite): WaitingItem["kind"] {
  if (approval.type === "budget_override_required") return "money";
  if (approval.type === "hire_agent") return "grant";
  const text = `${approvalTitle(approval)} ${JSON.stringify(approval.payload ?? {})}`;
  if (MONEY_RE.test(text)) return "money";
  if (LEGAL_RE.test(text)) return "legal";
  return "judgement";
}

export function issueKind(issue: Pick<IssueLite, "title" | "status">): WaitingItem["kind"] {
  if (MONEY_RE.test(issue.title)) return "money";
  if (LEGAL_RE.test(issue.title)) return "legal";
  if (issue.status === "in_review") return "review";
  return "judgement";
}

export function issueHref(issue: Pick<IssueLite, "id" | "identifier">): string {
  return `/issues/${issue.identifier || issue.id}`;
}

const SCOPED_STATUS_RANK: Record<string, number> = {
  blocked: 0,
  in_review: 1,
  in_progress: 2,
  todo: 3,
};

const SCOPED_STATUS_LABEL: Record<string, string> = {
  blocked: "Blocked",
  in_review: "In review",
  in_progress: "In progress",
  todo: "To do",
};

/**
 * Open tasks across a scoped employee's accessible company projects,
 * excluding any already shown in "On your desk".
 */
export function scopedCompanyIssuesToWaiting(
  issues: IssueLite[],
  excludeIssueIds: Iterable<string> = [],
): WaitingEntry[] {
  const excluded = new Set(excludeIssueIds);
  return issues
    .filter((issue) => (OPEN_ISSUE_STATUSES as readonly string[]).includes(issue.status) && !excluded.has(issue.id))
    .slice()
    .sort((a, b) => {
      const ra = SCOPED_STATUS_RANK[a.status] ?? 9;
      const rb = SCOPED_STATUS_RANK[b.status] ?? 9;
      if (ra !== rb) return ra - rb;
      const ta = Date.parse(a.updatedAt ?? a.createdAt ?? "") || 0;
      const tb = Date.parse(b.updatedAt ?? b.createdAt ?? "") || 0;
      return tb - ta;
    })
    .map((issue) => {
      const statusText = SCOPED_STATUS_LABEL[issue.status] ?? issue.status;
      return {
        key: `company-issue:${issue.id}`,
        title: issue.identifier ? `${issue.identifier} ${issue.title}` : issue.title,
        why: issue.projectName ? `${issue.projectName} · ${statusText}` : statusText,
        href: issueHref(issue),
        issueId: issue.id,
        kind: issueKind(issue),
        since: issue.updatedAt ?? issue.createdAt ?? null,
        source: "host",
        sourceTitle: issue.projectName ?? "Tasks",
      };
    });
}

/**
 * Waiting items from the host: setup steps left (with the Finish setup issue,
 * so that issue is not listed again), open approvals, open issues assigned to
 * the person.
 */
export function hostWaiting(input: { approvals?: ApprovalLite[]; myIssues?: IssueLite[]; setupMissing?: number | null; setupIssueId?: string | null }): WaitingInput[] {
  const items: WaitingInput[] = [];
  if (input.setupMissing && input.setupMissing > 0) {
    items.push({
      key: SETUP_KEY,
      // Kit wording, the same number as the Setup page, its sidebar badge and the weekly issue.
      title: `Finish setup: ${setupLeftLabel(input.setupMissing)}`,
      why: "Agents cannot run these parts on their own until they are set up.",
      href: "/setup",
      issueId: input.setupIssueId ?? null,
      kind: "grant",
      since: null,
    });
  }
  for (const approval of input.approvals ?? []) {
    if (!OPEN_APPROVAL.has(approval.status)) continue;
    items.push({
      key: `host-approval:${approval.id}`,
      title: approvalTitle(approval),
      why: approval.status === "revision_requested" ? "Changes were asked for; check the new version." : "Only a board member can approve this.",
      href: `/approvals/${approval.id}`,
      issueId: null,
      kind: approvalKind(approval),
      since: approval.createdAt ?? null,
    });
  }
  for (const issue of input.myIssues ?? []) {
    if (!(OPEN_ISSUE_STATUSES as readonly string[]).includes(issue.status)) continue;
    items.push({
      key: `issue:${issue.id}`,
      title: issue.identifier ? `${issue.identifier} ${issue.title}` : issue.title,
      why: issue.status === "in_review" ? "Waiting for your review." : issue.status === "blocked" ? "Assigned to you and blocked." : "Assigned to you.",
      href: issueHref(issue),
      issueId: issue.id,
      kind: issueKind(issue),
      since: issue.updatedAt ?? issue.createdAt ?? null,
      originKind: issue.originKind ?? null,
      rank: {
        identifier: issue.identifier ?? null,
        link: issueHref(issue),
        holdsUp: issue.holdsUp ?? 0,
        ageHours: issue.ageHours ?? null,
        recommended: issue.status === "in_review" ? "Review it: approve or ask for changes." : issue.status === "blocked" ? "Unblock it: name what is missing." : "Do it, or hand it back with a reason.",
      },
    });
  }
  return items;
}

/**
 * Required setup steps left across enabled modules (kit `setupSummary`, the
 * one count). Used when the Setup plugin's own count is not available.
 */
export function setupMissingCount(statuses: Record<string, SetupStatus | null | undefined>, modules: Partial<Record<ModuleKey, boolean>> | null | undefined): number {
  const list = Object.entries(statuses)
    .filter(([pluginKey, status]) => !!status && pluginEnabled(modules, pluginKey))
    .map(([pluginKey, status]) => ({ module: status!.module ?? moduleOfPlugin(pluginKey), items: status!.items ?? [] }));
  return setupSummary(list, modules ?? null).requiredLeft;
}

// ---------------------------------------------------------------------------
// KPIs
// ---------------------------------------------------------------------------

export const KPI_GROUP_TITLES: Record<CockpitKpi["group"], string> = {
  money: "Money",
  pipeline: "Pipeline",
  marketing: "Marketing",
  delivery: "Delivery",
  people: "People",
  other: "Other",
};

export interface KpiEntry extends CockpitKpi {
  plugin: string;
  pluginTitle: string;
}

export function groupKpis(snapshots: CockpitSnapshot[]): Record<CockpitKpi["group"], KpiEntry[]> {
  const groups = Object.fromEntries(KPI_GROUPS.map((group) => [group, [] as KpiEntry[]])) as Record<CockpitKpi["group"], KpiEntry[]>;
  for (const snapshot of snapshots) {
    for (const kpi of snapshot.kpis) groups[kpi.group].push({ ...kpi, plugin: snapshot.plugin, pluginTitle: snapshot.title });
  }
  return groups;
}

/** A few headline KPIs for the widget and the Today line: first of each group, bad/warn first. */
export function headlineKpis(snapshots: CockpitSnapshot[], count = 4): KpiEntry[] {
  const groups = groupKpis(snapshots);
  const toneRank = (tone?: Tone) => (tone === "bad" ? 0 : tone === "warn" ? 1 : 2);
  const picks: KpiEntry[] = [];
  for (const group of ["money", "pipeline", "marketing", "delivery"] as const) {
    const sorted = [...groups[group]].sort((a, b) => toneRank(a.tone) - toneRank(b.tone));
    if (sorted[0]) picks.push(sorted[0]);
  }
  return picks.slice(0, count);
}

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

const HEALTH_RANK: Record<HealthStatus, number> = { bad: 0, warn: 1, ok: 2 };

export interface HealthEntry extends HealthCheck {
  plugin: string;
  pluginTitle: string;
  /** A raw error behind `detail` (shown under Details), when there is one. */
  raw?: string | null;
}

export interface HealthGroup {
  plugin: string;
  title: string;
  status: HealthStatus;
  checks: HealthEntry[];
}

/** Health checks grouped by plugin, worst group first, worst check first within a group. */
export function healthGroups(snapshots: CockpitSnapshot[], extra: HealthEntry[] = []): HealthGroup[] {
  const byPlugin = new Map<string, HealthGroup>();
  const add = (entry: HealthEntry) => {
    const group = byPlugin.get(entry.plugin) ?? { plugin: entry.plugin, title: entry.pluginTitle, status: "ok" as HealthStatus, checks: [] };
    group.checks.push(entry);
    byPlugin.set(entry.plugin, group);
  };
  for (const snapshot of snapshots) for (const check of snapshot.health) add({ ...check, plugin: snapshot.plugin, pluginTitle: snapshot.title });
  for (const entry of extra) add(entry);
  const groups = [...byPlugin.values()].map((group) => ({
    ...group,
    status: worstHealth(group.checks),
    checks: [...group.checks].sort((a, b) => HEALTH_RANK[a.status] - HEALTH_RANK[b.status] || a.title.localeCompare(b.title)),
  }));
  return groups.sort((a, b) => HEALTH_RANK[a.status] - HEALTH_RANK[b.status] || a.title.localeCompare(b.title));
}

export function worstOf(statuses: HealthStatus[]): HealthStatus {
  if (statuses.includes("bad")) return "bad";
  if (statuses.includes("warn")) return "warn";
  return "ok";
}

export interface StaleInput {
  /** Plugins whose module is on and that are installed and ready (or known to report). */
  expected: string[];
  /** Latest snapshot time per plugin. */
  lastSnapshot: Record<string, string | null | undefined>;
  now: Date;
  /** When the Cockpit started listening for this company; a plugin with no snapshot is only stale 3h after this. */
  listeningSince?: string | null;
}

/** "Plugin not reporting" warnings: on, but no snapshot for 3 hours. */
export function staleChecks(input: StaleInput): HealthEntry[] {
  const now = input.now.getTime();
  const listening = input.listeningSince ? Date.parse(input.listeningSince) : Number.NaN;
  const out: HealthEntry[] = [];
  for (const plugin of input.expected) {
    if (plugin === PLUGIN_KEY) continue;
    const last = input.lastSnapshot[plugin];
    const lastMs = last ? Date.parse(last) : Number.NaN;
    let detail: string | null = null;
    if (!Number.isNaN(lastMs)) {
      if (now - lastMs <= STALE_AFTER_MS) continue;
      detail = `Last report ${hoursAgo(now - lastMs)}.`;
    } else {
      if (Number.isNaN(listening) || now - listening <= STALE_AFTER_MS) continue;
      detail = "It has never reported to the Cockpit.";
    }
    const title = pluginTitle(plugin);
    out.push({
      key: `stale:${plugin}`,
      title: `${title} plugin not reporting`,
      status: "warn",
      detail,
      href: "/company/settings/instance/plugins",
      fix: `Check the ${title} plugin is enabled, upgraded and its settings are saved for this company. It reports every hour.`,
      since: last ?? null,
      plugin,
      pluginTitle: title,
    });
  }
  return out;
}

export function hoursAgo(ms: number): string {
  const hours = Math.floor(ms / 3_600_000);
  if (hours < 1) return "less than an hour ago";
  if (hours < 48) return `${hours} ${hours === 1 ? "hour" : "hours"} ago`;
  const days = Math.floor(hours / 24);
  return `${days} days ago`;
}

// ---------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------

export interface AgentLite {
  id: string;
  name: string;
  title?: string | null;
  role?: string | null;
  urlKey?: string | null;
  status: string;
  budgetMonthlyCents: number;
  spentMonthlyCents: number;
  lastRunAt?: string | null;
  errorReason?: string | null;
  pauseReason?: string | null;
}

export interface RunLite {
  /** The run's id (links to its log); older sources do not send it. */
  id?: string | null;
  agentId: string;
  status: string;
  startedAt: string | null;
  finishedAt?: string | null;
  error?: string | null;
}

/**
 * Runs counted by the database, one row per agent and status (the worker's
 * `listRuns`): no row limit, so a busy company is counted in full. `week`,
 * `window` and `day` are the runs that started in the last 7 days, in the
 * activity window the caller asked for, and in the last 24 hours.
 */
export interface RunStat {
  agentId: string;
  status: string;
  week: number;
  window: number;
  day: number;
  /** When the latest run with this status started, and its id (links to its log). */
  lastStartedAt: string | null;
  lastRunId: string | null;
}

export interface AgentRow extends AgentLite {
  budgetRatio: number | null;
  alert: "budget" | "error" | null;
  /** Plain words ("Stopped with an error."); the adapter's own text is `alertRaw`. */
  alertText: string | null;
  alertRaw: string | null;
  /** The agent's latest failed run, to open its log. */
  lastFailedRunId: string | null;
  runs: { total: number; failed: number };
  quality: QualityMetric[];
}

const INACTIVE_AGENT = new Set(["terminated", "archived", "deleted"]);
/** Statuses that count as a failed run (the host writes `failed` and `timed_out`; the others are older names). */
export const FAILED_RUN = new Set(["failed", "error", "timed_out", "timeout", "cancelled_error"]);

export function budgetRatio(agent: Pick<AgentLite, "budgetMonthlyCents" | "spentMonthlyCents">): number | null {
  return agent.budgetMonthlyCents > 0 ? agent.spentMonthlyCents / agent.budgetMonthlyCents : null;
}

export function formatCents(cents: number): string {
  return `$${(Math.max(0, cents) / 100).toFixed(2)}`;
}

/**
 * Budget (≥80%) and error alerts for one agent, in plain words. An error says
 * "Stopped with an error."; the adapter's own text ("Hermes exited with code
 * 1") is `raw`, for a Details disclosure and for the Operator.
 */
export function agentAlert(agent: AgentLite): { alert: AgentRow["alert"]; text: string | null; raw: string | null } {
  if (agent.status === "error") {
    // The reason is the adapter's own output: it goes under Details, never in the sentence.
    return { alert: "error", text: "Stopped with an error.", raw: agent.errorReason?.trim() || null };
  }
  const ratio = budgetRatio(agent);
  if (ratio !== null && ratio >= BUDGET_ALERT_RATIO) {
    return { alert: "budget", text: `Used ${Math.round(ratio * 100)}% of its ${formatCents(agent.budgetMonthlyCents)} monthly budget (${formatCents(agent.spentMonthlyCents)}).`, raw: null };
  }
  return { alert: null, text: null, raw: null };
}

export function agentRows(agents: AgentLite[], input: { runs?: RunLite[]; stats?: RunStat[]; snapshots?: CockpitSnapshot[]; since?: Date } = {}): AgentRow[] {
  const since = input.since?.getTime() ?? 0;
  const quality = new Map<string, QualityMetric[]>();
  for (const snapshot of input.snapshots ?? []) {
    for (const metric of snapshot.quality) {
      if (!metric.agentId) continue;
      quality.set(metric.agentId, [...(quality.get(metric.agentId) ?? []), metric]);
    }
  }
  const runs = new Map<string, { total: number; failed: number; last: string | null; failedAt: number; failedId: string | null }>();
  for (const run of input.runs ?? []) {
    const at = run.startedAt ? Date.parse(run.startedAt) : Number.NaN;
    const entry = runs.get(run.agentId) ?? { total: 0, failed: 0, last: null, failedAt: Number.NEGATIVE_INFINITY, failedId: null };
    if (!Number.isNaN(at) && (!entry.last || at > Date.parse(entry.last))) entry.last = run.startedAt;
    if (FAILED_RUN.has(run.status) && run.id && !Number.isNaN(at) && at > entry.failedAt) {
      entry.failedAt = at;
      entry.failedId = run.id;
    }
    if (!Number.isNaN(at) && at >= since) {
      entry.total += 1;
      if (FAILED_RUN.has(run.status)) entry.failed += 1;
    }
    runs.set(run.agentId, entry);
  }
  // Counted by the database: the 7-day counts are already in, `since` does not apply.
  for (const stat of input.stats ?? []) {
    const entry = runs.get(stat.agentId) ?? { total: 0, failed: 0, last: null, failedAt: Number.NEGATIVE_INFINITY, failedId: null };
    const at = stat.lastStartedAt ? Date.parse(stat.lastStartedAt) : Number.NaN;
    if (!Number.isNaN(at) && (!entry.last || at > Date.parse(entry.last))) entry.last = stat.lastStartedAt;
    if (FAILED_RUN.has(stat.status) && stat.lastRunId && !Number.isNaN(at) && at > entry.failedAt) {
      entry.failedAt = at;
      entry.failedId = stat.lastRunId;
    }
    entry.total += stat.week;
    if (FAILED_RUN.has(stat.status)) entry.failed += stat.week;
    runs.set(stat.agentId, entry);
  }
  return agents
    .filter((agent) => !INACTIVE_AGENT.has(agent.status))
    .map((agent) => {
      const { alert, text, raw } = agentAlert(agent);
      const run = runs.get(agent.id);
      const lastRunAt = latest(agent.lastRunAt ?? null, run?.last ?? null);
      return {
        ...agent,
        lastRunAt,
        budgetRatio: budgetRatio(agent),
        alert,
        alertText: text,
        alertRaw: raw,
        lastFailedRunId: run?.failedId ?? null,
        runs: { total: run?.total ?? 0, failed: run?.failed ?? 0 },
        quality: quality.get(agent.id) ?? [],
      };
    })
    .sort((a, b) => (a.alert ? 0 : 1) - (b.alert ? 0 : 1) || a.name.localeCompare(b.name));
}

function latest(a: string | null, b: string | null): string | null {
  if (!a) return b;
  if (!b) return a;
  return Date.parse(a) >= Date.parse(b) ? a : b;
}

/** Health entries for agents over budget or in error (for the System health issue). */
export function agentHealth(agents: AgentLite[]): HealthEntry[] {
  const out: HealthEntry[] = [];
  for (const agent of agents) {
    if (INACTIVE_AGENT.has(agent.status)) continue;
    const { alert, text, raw } = agentAlert(agent);
    if (!alert) continue;
    out.push({
      key: `agent:${alert}:${agent.id}`,
      title: alert === "budget" ? `${agent.name} is near its budget` : `${agent.name} stopped with an error`,
      status: alert === "error" ? "bad" : (budgetRatio(agent) ?? 0) >= 1 ? "bad" : "warn",
      detail: text,
      raw,
      href: `/agents/${agent.urlKey || agent.id}`,
      fix: alert === "budget"
        ? "Check what it is spending on (Costs), then raise its budget or narrow its work. It stops at 100%."
        : "Open the agent's last run to see what failed, fix the cause (often the model key), then clear the error and resume it.",
      since: null,
      plugin: "agents",
      pluginTitle: "Agents",
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Activity
// ---------------------------------------------------------------------------

export interface HostActivityLite {
  actorType: string;
  actorId: string;
  action: string;
  entityType: string;
  entityId: string;
  agentId?: string | null;
  details?: Record<string, unknown> | null;
  createdAt: string;
}

export interface ActivityLine {
  at: string;
  text: string;
  href: string | null;
  source: string;
}

export interface ActivityGroup {
  /** Agent id, or `plugin:<key>` for work a plugin did without an agent. */
  key: string;
  name: string;
  agentId: string | null;
  lines: ActivityLine[];
  runs: { total: number; failed: number };
}

function words(value: string): string {
  return value.replace(/[._]+/g, " ").trim();
}

function capital(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

/** A readable past-tense-ish line for a host activity row. */
export function hostActivityText(row: HostActivityLite): { text: string; href: string | null } {
  const parts = row.action.split(".");
  const verb = words(parts.length > 1 ? parts.slice(1).join(" ") : parts[0] ?? row.action);
  const details = row.details ?? {};
  const label = str(details.identifier) ?? str(details.issueIdentifier) ?? str(details.title) ?? str(details.name) ?? null;
  const entity = words(row.entityType);
  const text = label ? `${capital(verb)} ${entity} ${label}` : `${capital(verb)} ${entity}`;
  const href = row.entityType === "issue" ? `/issues/${str(details.identifier) ?? row.entityId}` : row.entityType === "approval" ? `/approvals/${row.entityId}` : null;
  return { text, href };
}

/**
 * What the agents did in the window, grouped by agent (busiest first):
 * plugin activity lines, host activity by agents, and run counts.
 */
export function activityGroups(input: {
  snapshots: CockpitSnapshot[];
  host?: HostActivityLite[];
  runs?: RunLite[];
  /** Counted by the database; `window` is already the activity window. */
  stats?: RunStat[];
  agents?: Array<Pick<AgentLite, "id" | "name">>;
  now: Date;
  windowMs: number;
  perGroup?: number;
}): ActivityGroup[] {
  const from = input.now.getTime() - input.windowMs;
  const names = new Map((input.agents ?? []).map((agent) => [agent.id, agent.name]));
  const groups = new Map<string, ActivityGroup>();
  const group = (key: string, name: string, agentId: string | null) => {
    const found = groups.get(key);
    if (found) return found;
    const created: ActivityGroup = { key, name, agentId, lines: [], runs: { total: 0, failed: 0 } };
    groups.set(key, created);
    return created;
  };
  const inWindow = (at: string | null | undefined) => {
    const t = at ? Date.parse(at) : Number.NaN;
    return !Number.isNaN(t) && t >= from && t <= input.now.getTime() + 60_000;
  };
  for (const snapshot of input.snapshots) {
    for (const item of snapshot.activity) {
      if (!inWindow(item.at)) continue;
      const g = item.agentId ? group(item.agentId, names.get(item.agentId) ?? "Agent", item.agentId) : group(`plugin:${snapshot.plugin}`, snapshot.title, null);
      g.lines.push({ at: item.at, text: item.text, href: item.href ?? null, source: snapshot.title });
    }
  }
  for (const row of input.host ?? []) {
    const agentId = row.actorType === "agent" ? row.actorId : row.agentId ?? null;
    if (!agentId || !inWindow(row.createdAt)) continue;
    const { text, href } = hostActivityText(row);
    group(agentId, names.get(agentId) ?? "Agent", agentId).lines.push({ at: row.createdAt, text, href, source: "Paperclip" });
  }
  for (const run of input.runs ?? []) {
    if (!inWindow(run.startedAt)) continue;
    const g = group(run.agentId, names.get(run.agentId) ?? "Agent", run.agentId);
    g.runs.total += 1;
    if (FAILED_RUN.has(run.status)) g.runs.failed += 1;
  }
  for (const stat of input.stats ?? []) {
    if (stat.window <= 0) continue;
    const g = group(stat.agentId, names.get(stat.agentId) ?? "Agent", stat.agentId);
    g.runs.total += stat.window;
    if (FAILED_RUN.has(stat.status)) g.runs.failed += stat.window;
  }
  const limit = input.perGroup ?? 8;
  return [...groups.values()]
    .map((g) => {
      const seen = new Set<string>();
      const lines = g.lines
        .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
        .filter((line) => {
          const k = `${line.text}|${line.href ?? ""}`;
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });
      return { ...g, lines: lines.slice(0, limit), total: lines.length };
    })
    .filter((g) => g.lines.length > 0 || g.runs.total > 0)
    .sort((a, b) => b.total + b.runs.total - (a.total + a.runs.total) || a.name.localeCompare(b.name))
    .map(({ total: _total, ...g }) => g);
}

// ---------------------------------------------------------------------------
// Summary line
// ---------------------------------------------------------------------------

export function todayLine(input: { waiting: number; health: HealthStatus; healthAvailable?: boolean; degraded?: string[]; problems: number; agentAlerts: number; activeAgents: number | null }): string {
  const parts: string[] = [];
  parts.push(input.waiting === 0 ? "Nothing waiting on you" : `${input.waiting} ${input.waiting === 1 ? "thing waits" : "things wait"} on you`);
  if (input.problems > 0) parts.push(`${input.problems} ${input.problems === 1 ? "problem" : "problems"} to fix`);
  else if (input.healthAvailable === false) {
    const unavailableSections = (input.degraded ?? []).filter((s) => s === "snapshots" || s === "ownChecks").join(", ");
    parts.push(unavailableSections ? `health unavailable (${unavailableSections} timed out)` : "health unavailable");
  } else parts.push(input.health === "ok" ? "all systems ok" : "a few warnings");
  if (input.agentAlerts > 0) parts.push(`${input.agentAlerts} agent ${input.agentAlerts === 1 ? "alert" : "alerts"}`);
  if (input.activeAgents !== null) parts.push(`${input.activeAgents} ${input.activeAgents === 1 ? "agent" : "agents"} working`);
  return `${parts.join(" · ")}.`;
}

export const HEALTH_LABEL: Record<HealthStatus, string> = { ok: "All good", warn: "Needs attention", bad: "Problems" };

// ---------------------------------------------------------------------------
// One owner-list rule (PAR-10548): every surface calls splitOwnerWaiting
// ---------------------------------------------------------------------------

/** How long an item may wait on someone else before it comes back to the owner. Same bound SEO uses for stale Needs you items. */
export const OTHERS_MAX_HIDE_DAYS = 7;
const UNASSIGNED_KEY = "unassigned-issues";
const SETUP_KEY = "setup:missing";

/** What the rule needs to know: the agents that can act, and the issues that never belong on the owner's list. */
export interface OwnerFilter {
  activeAgentIds: string[];
  hiddenIssueIds: string[];
  /** The Finish setup row is a board ask tracked in the standing queue (PAR-13579): it waits on others, not on the owner. */
  setupRouted?: boolean;
  /** PAR-13992: the company's decision-rights seats; rows of a routed kind wait on the seat, not the owner. */
  rights?: DecisionRights | null;
}

/** Ids of the agents that can act (not terminated, archived or deleted). */
export function activeAgentIdsOf(agents: ReadonlyArray<{ id: string; status: string }>): string[] {
  return agents.filter((a) => !INACTIVE_AGENT.has(a.status)).map((a) => a.id);
}

/**
 * Split the merged waiting list into what the owner must decide and what waits
 * on someone else. Rules, in order: (a) an issue in `hiddenIssueIds` is dropped;
 * (b) no valid `waitsOn` -> owner; (c) an agent that is not active -> owner;
 * (d) `since` missing, unreadable or older than 7 days -> owner, marked stale;
 * (d2) except an active agent with a readable `since`: stays in others, marked stale,
 * for PiB (PAR-13877);
 * (e) otherwise -> others. No filter (an old worker) gives (b) to (e) with no
 * active agent, so agent items stay with the owner.
 */
export function splitOwnerWaiting(entries: WaitingEntry[], filter: Partial<OwnerFilter> | null | undefined, now: Date): { owner: WaitingEntry[]; others: WaitingEntry[] } {
  const hidden = new Set(filter?.hiddenIssueIds ?? []);
  entries = routeToSeats(entries, filter?.rights);
  const active = new Set(filter?.activeAgentIds ?? []);
  const owner: WaitingEntry[] = [];
  const others: WaitingEntry[] = [];
  for (const entry of entries) {
    if (entry.issueId && hidden.has(entry.issueId)) continue;
    // PAR-13579: the Operator routes unassigned work each morning, and a standing-queue company tracks setup there: neither is a decision. Intended: the unassigned row stays
    // on others with no 7-day return, and is still listed there (the Operator brief keeps its own `unassigned` section).
    if (entry.key === UNASSIGNED_KEY) {
      others.push(entry);
      continue;
    }
    if (entry.key === SETUP_KEY && filter?.setupRouted) {
      // PAR-14783: a row on others must name a seat. The setup seat is the `other` one (PiB); with no seat set the row is left out rather than waiting on nobody.
      const seat = filter.rights?.seats?.other;
      if (entry.waitsOn) others.push(entry);
      else if (seat) others.push({ ...entry, waitsOn: { kind: "agent", agentId: seat } });
      continue;
    }
    const waitsOn = parseWaitsOn(entry.waitsOn);
    if (!waitsOn || (waitsOn.kind === "agent" && !active.has(waitsOn.agentId))) {
      owner.push(entry);
      continue;
    }
    const since = entry.since ? Date.parse(entry.since) : Number.NaN;
    const overdue = !Number.isFinite(since) || now.getTime() - since > OTHERS_MAX_HIDE_DAYS * 86_400_000;
    // PAR-13877: a row routed to an active delegate seat that passes 7 days escalates to that seat's manager (PiB, agent-facing): it never returns to the owner.
    if (overdue && waitsOn.kind === "agent" && Number.isFinite(since)) {
      others.push({ ...entry, stale: true, why: `Waiting on another seat for over ${OTHERS_MAX_HIDE_DAYS} days: escalated to PiB, not the owner. ${entry.why}`.trim() });
      continue;
    }
    if (overdue) {
      owner.push({ ...entry, stale: true, why: `Waiting on another seat for over ${OTHERS_MAX_HIDE_DAYS} days. ${entry.why}`.trim() });
      continue;
    }
    others.push(entry);
  }
  return { owner: dedupeByTitle(owner), others: dedupeByTitle(others) };
}

/** PAR-14783: the same ask listed by several sources (same title bar an issue identifier prefix) is one card: the oldest one stays. */
export function dedupeByTitle(entries: WaitingEntry[]): WaitingEntry[] {
  const norm = (t: string) => t.replace(/^\s*[A-Z][A-Z0-9]*-\d+\s+/, "").replace(/\s+/g, " ").trim().toLowerCase();
  const first = new Map<string, number>();
  const counts = new Map<string, number>();
  const out: WaitingEntry[] = [];
  for (const entry of entries) {
    const k = norm(entry.title);
    const at = first.get(k);
    if (at === undefined) {
      first.set(k, out.length);
      out.push(entry);
    } else {
      counts.set(k, (counts.get(k) ?? 1) + 1);
      if (sinceMs(entry) < sinceMs(out[at])) out[at] = entry;
    }
  }
  // The merged count is kept visible, so a merge never hides how many asks stood behind the card.
  return out.map((e) => { const n = counts.get(norm(e.title)) ?? 1; return n > 1 ? { ...e, why: `${e.why} (${n} listings merged into this card.)`.trim() } : e; });
}

/** The "others" part of a brief or tool answer. */
/** The post a Social sign-off row is about, read from its key (PAR-9994). Empty for every other row. */
export function postIdOf(key: string): { postId?: string } {
  const match = /^social:(?:review|schedule):(.+)$/.exec(key);
  return match ? { postId: match[1] } : {};
}

export function othersData(others: WaitingEntry[], link: (href: string | null | undefined) => string | null = (h) => h ?? null) {
  return {
    count: others.length,
    escalated: others.filter((w) => w.stale).length,
    items: others.map((w) => ({ title: w.title, href: link(w.href), ...postIdOf(w.key), waitsOn: w.waitsOn ?? null, from: w.sourceTitle, since: w.since ?? null, ...(w.stale ? { escalatedTo: "pib" } : {}) })),
  };
}
