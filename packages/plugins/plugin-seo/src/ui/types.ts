/**
 * What the SEO worker's page actions return (`seo.load`, `seo.sprint`). Type
 * aliases, not interfaces, so the host DataTable accepts them as records.
 */
import type { NextTask } from "../engine/due.js";
import type { BusinessType } from "../templates/plans.js";
import type { NeedsYouView, ProjectOption, SetupItem, SiteLink, WordPressSite } from "./autonomy.js";
import type { RoutineRef } from "./routines.js";
import type { TrafficDay } from "./series.js";

/** A sprint's counts (service/overview.ts; due, overdue, stuck and waiting follow engine/due.ts). */
export type SprintNumbers = {
  total: number;
  done: number;
  skipped: number;
  open: number;
  due: number;
  overdue: number;
  stuck: number;
  /** Of `stuck`: runs stop at the workspace check (the site repo has no checkout on the server). */
  stuckRuns?: number;
  /** Projects whose Codebase needs the fix for `stuckRuns`. */
  runsProjectIds?: string[];
  waiting: number;
  upcoming: number;
  openIssues: number;
  proposals: number;
  needsYou: number;
  waitingOnYou: number;
};

export type SprintSummary = {
  sprintId: string;
  siteName: string;
  siteUrl: string;
  /** `company:<id>` / `contact:<id>`; null = Partners in Biz's own site. */
  client: string | null;
  clientKind: "company" | "contact" | null;
  clientRef: string | null;
  clientName: string | null;
  legacyClientName?: string;
  status: string;
  pausedReason?: string | null;
  legacy: boolean;
  startDate: string;
  day: number;
  week: number;
  phase: number;
  phaseName: string;
  businessType: BusinessType;
  /** The plan's name for people, e.g. "Local service business". */
  plan: string;
  autopilotMode: string;
  /** auto: tasks open by the calendar. manual: a person starts each week. */
  pacing?: "auto" | "manual";
  /** auto: the plugin handles the client's approval end to end (WordPress sites on pr_only). */
  clientSignoff?: "auto" | "manual";
  /** Manual pacing: the plan runs by itself through this week; null = a person starts each week. */
  releaseThrough?: number | null;
  ownerUserId: string | null;
  rootIssueId: string | null;
  rootIssueIdentifier: string | null;
  health: { score?: number; signals?: Array<{ type: string; severity: string }> };
  lastDailyOn: string | null;
  notes: string | null;
  /** The extras a person switched on for this sprint; all off until then (engine/switches.ts). */
  switches?: { geo: boolean; ga4: boolean; chunks: boolean; geoWeekly?: boolean; growthScout?: boolean; videoRepurpose?: boolean };
  site?: SiteLink;
  /** The site-live gate's record (service/launch.ts); null before the first check. pausedByGate = held as Waiting for launch. */
  launch?: LaunchInfo | null;
  tasks?: SprintNumbers;
  next?: NextTask | null;
};

export type LaunchInfo = { verdict?: string; reason?: string; checkedAt?: string; liveAt?: string | null; pausedByGate?: boolean };

/** One extra (AI search, Google Analytics, page groups): its plain words, whether it is on, and who changed it last (service/switches.ts). */
export type SwitchState = {
  key: "geo" | "ga4" | "chunks" | "geoWeekly" | "growthScout" | "videoRepurpose";
  label: string;
  /** One sentence: what turning it on adds. */
  adds: string;
  detail: string;
  /** A one-time step it needs first, or null. */
  needs: string | null;
  /** What turning it off does. */
  off: string;
  enabled: boolean;
  changedBy: string | null;
  changedAt: string | null;
  effect: Record<string, unknown> | null;
};

export type ScopeClient = { kind: "company" | "contact"; id: string; name: string; domain: string | null; email: string | null; known: boolean };

export type HireAgent = { id: string; name: string; title: string | null; role: string | null; status: string; icon: string | null; createdAt: string | null };
export type HireRecord = {
  issueId: string;
  identifier: string | null;
  title: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  createdAt: string;
  status: "open" | "linked" | "cancelled";
};
export type HireView = {
  agent: HireAgent | null;
  linkedBy: "auto" | "manual" | "managed" | null;
  hire: (HireRecord & { issueStatus: string | null; assigneeName: string | null }) | null;
  candidates: HireAgent[];
};

/** The SEO agent as the page sees it: its status decides whether due work is stuck. */
export type AgentState = { id: string; status: string; name?: string | null } | null;

export type LoadResult = {
  today: string;
  timezone: string;
  userId: string | null;
  settings: {
    saved: boolean;
    publicBaseUrl: string | null;
    redirectUri: string | null;
    googleClientId: boolean;
    googleClientSecret: boolean;
    encryptionKey: boolean;
    pagespeedApiKey: boolean;
    bingApiKey: boolean;
    serviceAccountEmail: string | null;
    serviceAccountError: string | null;
    defaultAutopilotMode: string;
    dailyHourLocal: number;
  };
  agent: AgentState;
  /** The SEO agent's hire state; own page only (null in a client workspace). */
  hire: HireView | null;
  /** Company-level setup checklist (own page only). */
  setup: SetupItem[];
  /** The SEO routines and the page's last schedule report (own page only). */
  routines?: RoutineRef[];
  /** What new sprints of this company start with: the extras, all off unless a person turned one on. */
  newSprintExtras?: SwitchState[];
  /** The page's scope: null = the SEO home (our own sites and every client's). */
  scope: string | null;
  client: ScopeClient | null;
  clientError: string | null;
  sprints: SprintSummary[];
  /** Only for a limited person (access stage B2): the client shown and his clients, read with `readLimitedTo`. */
  limitedTo?: { client: string; clients: Array<{ client: string; name: string }> };
};

export type Task = {
  id: string;
  templateKey: string | null;
  title: string;
  week: number;
  phase: number;
  dueDay: number | null;
  focus: string;
  taskType: string;
  owner: string;
  autopilotEligible: boolean;
  status: string;
  source: string;
  issueId: string | null;
  issueIdentifier: string | null;
  issueStatus: string | null;
  /** Project the issue runs in (the site project for code tasks). */
  issueProjectId?: string | null;
  assigneeKind: string | null;
  blockerReason: string | null;
  humanAsk: string | null;
  completedAt: string | null;
  /** Manual pacing: not started and waiting for a person to start its week. */
  held?: boolean;
  /** Its latest run stopped at the workspace check: stuck until the project's Codebase is fixed. */
  runsFailing?: boolean;
};

export type Keyword = {
  id: string;
  phrase: string;
  intent: string | null;
  isPriority: boolean;
  targetUrl: string | null;
  rankingUrl: string | null;
  currentPosition: number | null;
  impressions: number | null;
  clicks: number | null;
  ctr: number | null;
  status: string;
  retiredAt: string | null;
  difficultyDr: number | null;
  history: Array<{ on: string | null; position: number | null; source: string }>;
};

export type Backlink = { id: string; source: string; domain: string; url: string | null; type: string; dr: number | null; status: string; notes: string | null; submittedAt: string | null; liveAt: string | null };
export type Content = { id: string; title: string; type: string; status: string; targetUrl: string | null; publishedOn: string | null; impressions: number | null; clicks: number | null; position: number | null; linksToPillarIds: string[]; socialPostIds: string[] };
export type Snapshot = { id: string; day: number; kind: string; capturedOn: string | null; source: string; traffic: Record<string, unknown>; rankings: Record<string, unknown>; authority: Record<string, unknown>; content: Record<string, unknown>; geo?: Record<string, unknown>; analytics?: Record<string, unknown>; notes: string | null };

/** AI-search readiness and sampled AI answers (engine/geo.ts GeoSnapshot). */
export type GeoSummary = {
  score: number | null;
  band: "strong" | "good" | "fair" | "weak" | null;
  complete: boolean;
  checkedOn: string | null;
  breakdown: Record<string, { earned: number; possible: number; evaluated: boolean }>;
  blockedSearchBots: string[];
  llms: string | null;
  mentions: { sampled: number; visible: number; rate: number | null; lastSampledOn: string | null } | null;
};

/** GA4: connection and the stored weeks' summary (engine/analytics.ts). */
export type AnalyticsView = {
  connected: boolean;
  propertyId: string | null;
  status: string;
  lastPullAt: string | null;
  lastError: string | null;
  summary: {
    weeks: Array<{ weekStart: string; sessions: number; organicSessions: number; organicKeyEvents: number }>;
    last4: { weeks: number; sessions: number; organicSessions: number; organicKeyEvents: number; aiReferralSessions: number; from: string | null; to: string | null };
    change: { organicSessionsPct: number | null; organicKeyEventsPct: number | null; sessionsPct: number | null };
    organicShare: number | null;
    attribution: { sprintPages: { count: number; organicSessions: number; organicKeyEvents: number; shareOfOrganicSessions: number | null }; top: Array<{ path: string; sessions: number; keyEvents: number }> };
    keyEvents: Array<{ name: string; count: number }>;
    aiReferrals: Array<{ assistant: string; sessions: number }>;
  } | null;
};

/** How far a split task's page groups are (service/chunks.ts). */
export type PageGroups = { taskId: string; total: number; done: number; open: number; queued: number; cancelled: number; openIssue: { issueId: string | null; identifier: string | null; seq: number } | null };
export type Finding = { id: string; finding: string; severity: string; category: string | null; url: string | null; source: string | null };
export type Optimization = {
  id: string;
  status: string;
  signalType: string;
  severity: string;
  hypothesis: string;
  hypothesisType: string;
  proposedAction: string;
  evidence: Record<string, unknown>;
  proposedTasks: Array<{ title: string }>;
  detectedOn: string | null;
  measureOn: string | null;
  result: string | null;
  outcome: { reasons?: string[] } | null;
  rejectedReason: string | null;
};
export type Integration = { provider: string; status: string; propertyUrl: string | null; lastPullAt: string | null; lastError: string | null; connected: boolean; auth?: "service_account" | "oauth" | null; stats: Record<string, unknown> };
export type PageHealth = { url: string; strategy: string; performance: number | null; seo: number | null; lcpMs: number | null; cls: number | null; inpMs: number | null; source: string; pulledOn: string | null };

export type SprintBundle = {
  sprint: SprintSummary;
  prefix: string | null;
  scoreboard: Record<string, { wins: number; losses: number; noChange: number; inconclusive?: number }>;
  today: { next?: string[]; warnings?: string[]; asOf?: string };
  tasks: Task[];
  keywords: Keyword[];
  backlinks: Backlink[];
  content: Content[];
  snapshots: Snapshot[];
  findings: Finding[];
  optimizations: Optimization[];
  integrations: Integration[];
  pageHealth: PageHealth[];
  /** Search Console impressions/clicks of tracked keywords per day. */
  traffic?: TrafficDay[];
  needsYou: NeedsYouView | null;
  setup: SetupItem[];
  projects: ProjectOption[];
  /** AI-search readiness and sampled AI answers. */
  geo?: GeoSummary | null;
  /** Google Analytics (GA4): connection and the last weeks; present only where a person switched it on. */
  analytics?: AnalyticsView;
  /** The three extras with their state, for the Extras section on the Integrations tab. */
  extras?: SwitchState[];
  /** Site-wide tasks split into page groups, with their progress. */
  pageGroups?: PageGroups[];
  /** What the copy may claim about how the client's business works. */
  clientFacts?: { status: "draft" | "confirmed" | "none"; facts: Array<{ kind: "say" | "avoid"; text: string; source?: string | null }>; updatedAt: string | null };
  /** Client previews made for this sprint (newest first). */
  previews?: PreviewItem[];
  /** The sprint client's WordPress sites from the CRM (wordpress site mode). */
  wordpressSites?: WordPressSite[];
  /** The scope's learned playbook: version and changes waiting for a decision. */
  playbook?: { playbookId: string | null; version: number | null; pending: number } | null;
};

export type TabId = "plan" | "keywords" | "backlinks" | "content" | "audits" | "optimizations" | "previews" | "playbook" | "growth" | "integrations";

export type PreviewFilter = "awaiting" | "approved" | "declined" | "applied" | "expired";

export type CallFn = (tool: string, params: Record<string, unknown>, success?: string) => Promise<unknown>;

export type PreviewItem = {
  id: string;
  pageUrl: string;
  title: string;
  status: string;
  reviewStatus: string;
  reviewNote: string | null;
  decisionNote: string | null;
  keptPct: number | null;
  addedWords: number | null;
  renderedChecked: boolean;
  createdAt: string;
  expiresAt: string;
  url: string;
  reviewUrl: string | null;
  superseded: boolean;
  taskId: string | null;
  issueId: string | null;
  issueIdentifier: string | null;
  changedFields: string[];
  changes: { title: string | null; metaDescription: string | null; h1: string | null; bodyMode: string | null };
  why: string | null;
  decidedBy: string | null;
  decisionSource: string | null;
  decidedAt: string | null;
  confirmedAt: string | null;
  appliedAt: string | null;
  expired: boolean;
  overlapIds: string[];
};

/** One growth experiment as the `seo.growth-experiments` worker action returns it (kit record). */
export interface GrowthExperimentRow {
  experimentId: string;
  status: "proposed" | "running" | "measured" | "rejected" | "abandoned";
  hypothesis: string;
  hypothesisType: string;
  arms: Array<{ key: string; description: string }>;
  minPerArm: number;
  windowDays: number;
  startedAt: string | null;
  measuredAt: string | null;
  verdict: "win" | "loss" | "no_change" | "inconclusive" | null;
  reason: string | null;
  note: string | null;
  playbookDiff: string | null;
  counts: Record<string, { posts: number; published: number; scored: number }> | null;
  createdAt: string | null;
}

export interface GrowthLoad {
  scope: "own" | "client" | "unlinked";
  clientName?: string | null;
  legacyClientName?: string | null;
  programId: string | null;
  autopilot: string | null;
  maxRunning: number;
  running: number;
  experiments: GrowthExperimentRow[];
  pendingPlaybookChanges: number | null;
}
