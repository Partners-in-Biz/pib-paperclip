import type { PlatformOverride, SocialPlatform } from "../platforms.js";
import type { ScopeStats } from "../stats.js";

/** Scope fields every scoped record carries. `client` is "company:<id>" / "contact:<id>", null for own work. */
export interface Scoped {
  client: string | null;
  clientKind: "company" | "contact" | null;
  clientRef: string | null;
  clientName: string | null;
}

/** A CRM company or contact, for "Belongs to" pickers. */
export interface ClientOption {
  kind: "company" | "contact";
  id: string;
  name: string;
  domain: string | null;
  email: string | null;
  lifecycle: string | null;
  client: string;
}

export interface Account extends Scoped {
  id: string;
  platform: SocialPlatform;
  scope: string;
  status: "connected" | "expiring" | "needs_reconnect" | "disabled";
  displayName: string;
  handle: string | null;
  externalId: string | null;
  avatarUrl: string | null;
  connected: boolean;
  /** No publishing link: a person posts for this account by hand. Absent from older workers. */
  manual?: boolean;
  tokenExpiresAt: string | null;
  /** The token renews without a person. Absent from older workers. */
  autoRenews?: boolean;
  /** Disconnected and taken off the list. Absent from older workers. */
  hidden?: boolean;
  lastRefreshedAt: string | null;
  lastError: string | null;
  kind: string | null;
  via: string | null;
  boardId: string | null;
  boardName: string | null;
  defaultSubreddit: string | null;
  instanceUrl: string | null;
  pageName: string | null;
  reconnectIssueId: string | null;
}

export interface MediaRef {
  assetId: string | null;
  url: string;
  kind: "image" | "video";
  mime: string | null;
  altText: string | null;
  durationS?: number | null;
}

export interface Destination {
  id: string;
  accountId: string;
  platform: SocialPlatform | null;
  accountName: string;
  accountStatus: string | null;
  status: "pending" | "publishing" | "retrying" | "awaiting_manual" | "published" | "failed" | "skipped";
  /** Who decided not to post this copy, when and why. Only on a skipped copy. */
  skipped?: { at: string | null; by: { kind: "person" | "agent" | "auto" | null; id: string | null }; reason: string | null } | null;
  /** The account has no publishing link. Absent from older workers. */
  manual?: boolean;
  /** What a person needs to post this destination by hand; null once it is published. */
  handPost?: { text: string; title: string | null; firstComment: string | null; url: string; prefilled: boolean; mediaByHand: boolean } | null;
  attempts: number;
  nextAttemptAt: string | null;
  externalId: string | null;
  externalUrl: string | null;
  lastError: string | null;
  publishedAt: string | null;
  issueId: string | null;
  /** A published video's visibility. Absent from older workers. */
  visibility?: { requested: string | null; actual: string | null; checkedAt: string | null; error: string | null } | null;
  problem?: string | null;
  /** "Uploaded; visibility not checked". */
  note?: string | null;
}

export interface Post extends Scoped {
  id: string;
  /** Published, but private on the platform. */
  problem?: string | null;
  body: string;
  status: "draft" | "review" | "approved" | "scheduled" | "publishing" | "published" | "partially_published" | "failed";
  scope: string;
  ownerUserId: string | null;
  /** Draft or in review: the proposed time (approval schedules it). Scheduled: the publish time. */
  scheduledAt: string | null;
  publishedAt: string | null;
  firstComment: string | null;
  /** The X post this draft replies to / quotes, and the team's internal note (never published). */
  replyTo: { url: string; id: string; handle: string | null } | null;
  quote: { url: string; id: string; handle: string | null } | null;
  note: string | null;
  media: MediaRef[];
  overrides: Partial<Record<SocialPlatform, PlatformOverride>>;
  source: string;
  /** Growth Lab: the experiment and arm this post tests. */
  experimentId: string | null;
  experimentArm: "control" | "variant" | null;
  /** Approved without a time: the Social agent's task to pick one. */
  scheduleIssueId: string | null;
  error: string | null;
  failureIssueId: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  destinations: Destination[];
}

export interface MediaAsset extends Scoped {
  id: string;
  name: string;
  url: string;
  kind: "image" | "video";
  mime: string | null;
  bytes: number | null;
  durationS?: number | null;
  altText: string | null;
}

export interface Feed extends Scoped {
  id: string;
  url: string;
  title: string | null;
  accountIds: string[];
  isActive: boolean;
  lastCheckedAt: string | null;
  lastError: string | null;
}

export interface InboxItem extends Scoped {
  id: string;
  accountId: string | null;
  platform: string | null;
  kind: string;
  author: string;
  body: string;
  status: string;
  permalink: string | null;
  externalId: string | null;
  postId: string | null;
  replyDraft: string | null;
  replyBody: string | null;
  repliedAt: string | null;
  receivedAt: string | null;
  canReply: boolean;
  /** Triage (Jev, or the built-in rules); null until triaged. */
  triage: InboxTriage | null;
}

export interface InboxTriage {
  needsReply: boolean;
  intent: string;
  intentConfidence: number;
  sentiment: string;
  escalate: boolean;
  action: "spam_read" | "escalated" | "queued" | "none";
  corrected: string[];
  issueId: string | null;
  model: string;
  /** `jev`, or `rules` (the built-in keyword rules). */
  source?: "jev" | "rules";
  /** Rules only: what matched. */
  reasons?: string[];
  triagedAt: string | null;
}

export interface Template {
  id: string;
  name: string;
  body: string;
  platform: string | null;
}

export interface PlatformInfo {
  platform: SocialPlatform;
  label: string;
  mode: "oauth" | "credentials" | "instance";
  configured: boolean;
  missing: string[];
}

export interface Snapshot {
  /** Whose socials this is: the company's (and its clients') or the signed-in user's own. */
  space: "company" | "me";
  /** The page's scope as sent to the worker ("company:<id>" / "contact:<id>"), null for own work. */
  scope: string | null;
  /** The client this page works for, null for own work. */
  client: ClientOption | null;
  /** False when the signed-in user is a viewer: the page hides + New post. Absent from older workers, which means true. */
  canPost?: boolean;
  config: {
    saved: boolean;
    publicBaseUrl: string | null;
    publicBaseUrlError: string | null;
    redirectUri: string | null;
    encryptionKey: boolean;
    r2: boolean;
    timezone: string;
    linkedinOrgPages: boolean;
    linkedinPagesConfigured: boolean;
    allowAgentReplies: boolean;
    blueskyDefaultPds: string;
    mastodonDefaultInstance: string | null;
    /** A Jev (TypeSafe) key is saved and switched on. */
    jev: boolean;
  };
  platforms: PlatformInfo[];
  accounts: Account[];
  posts: Post[];
  /** Draft, review and approved posts due in the next 72 h, counted on the server (the posts above are capped at 300). */
  notScheduledDue72h?: number;
  templates: Template[];
  media: MediaAsset[];
  feeds: Feed[];
  inbox: InboxItem[];
  /** Proposed and running Growth Lab experiments a post in this scope can be tagged with. */
  experiments: ExperimentOption[];
  /** Chart series (worker `stats.ts`); missing from an older worker. */
  stats?: ScopeStats;
  /** Who approves posts in this scope; missing from an older worker. */
  approvalPolicy?: ApprovalPolicyView;
  /** Agents a person may name as this scope's delegated approver; empty for an agent, an off-list scope or a failed read. */
  delegateCandidates?: Array<{ id: string; name: string }>;
  agent: SocialAgent;
  pendingPickers: Array<{ pickerId: string; platform: string }>;
  /** Own page: the weekly plan routine and its last trigger report (null until the agent is linked). */
  routine?: WeeklyRoutineRef | null;
  viewer: { userId: string | null };
  /** Only for a limited person (access stage B2): his clients, by name. */
  clients?: Array<{ client: string; name: string }>;
  /** Only for a limited person: the client shown and his clients' keys, read with `readLimitedTo`. */
  limitedTo?: { client: string; clients: string[] };
}

export interface WeeklyRoutineRef {
  id: string;
  key: string;
  title: string;
  status: string;
  /** From the page's last report; null when never checked. */
  triggersOn: boolean | null;
}

/** Who approves posts in a scope (worker `approval-policy.ts`). */
export interface ApprovalPolicyView {
  scope: string | null;
  requireReviewer: boolean;
  requireOwner: boolean;
  requireClient: boolean;
  linkExpiryDays: number;
  /** False for a scope nobody has set: the default (a team member approves). */
  custom: boolean;
  summary: string;
  /** The scope's delegated approver (an agent a person named); null when none is set. */
  delegate?: {
    agentId: string;
    name: string | null;
    active: boolean;
    inactiveReason: string | null;
    /** Approves the posts the delegate created itself. */
    backup?: { agentId: string; name: string | null; active: boolean; inactiveReason: string | null } | null;
  } | null;
  updatedBy: string | null;
  updatedAt: string | null;
}

export type SignoffState = "approved" | "changes" | "stale" | "none";

/** One post's approval state (`social.approval-status`): sign-offs for its current version and the client's links. */
export interface ApprovalStatus {
  postId: string;
  status: string;
  policy: ApprovalPolicyView;
  signoffs: { reviewer: SignoffState; owner: SignoffState; client: SignoffState };
  missing: Array<"reviewer" | "owner" | "client">;
  clientLinks: Array<{
    approvalId: string;
    status: "pending" | "approved" | "changes_requested" | "superseded" | "expired";
    /** The link still matches the post's current version. */
    current: boolean;
    sentTo: string | null;
    answeredBy: string | null;
    note: string | null;
    answeredAt: string | null;
    applied: string | null;
    expiresAt: string | null;
    createdAt: string | null;
  }>;
}

/** What `social.request-client-approval` returns: the link (shown once) and the email text. */
export interface RequestedApproval {
  approvalId: string;
  url: string;
  expiresAt: string;
  recipients: Array<{ name: string; email: string }>;
  email: { subject: string; text: string; html: string };
  next: string;
}

/** What approving a post did to its time (`social.approve` result). */
export interface ApprovalOutcome {
  scheduled: boolean;
  scheduledAt: string | null;
  reason?: "no_time" | "time_passed" | "invalid";
  issueId?: string | null;
  message: string;
}

/** An agent in the company (new agents that look like an open hire). */
export interface AgentOption {
  id: string;
  name: string;
  title: string | null;
  role: string | null;
  status: string;
  icon: string | null;
  createdAt: string | null;
  /** Social skill slugs the agent does not have (`social.hire-options` only). */
  missingSkills?: string[];
}

/** The hire task the plugin opened (kit agent-hire). */
export interface HireRecord {
  issueId: string;
  identifier: string | null;
  title: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  createdAt: string;
  status: "open" | "linked" | "cancelled";
}

export type LinkedBy = "auto" | "manual" | "managed" | null;

/** The Social agent box. `hire` and `candidates` are only filled on the own page. */
export interface SocialAgent {
  agentKey: string;
  agentId: string | null;
  name: string | null;
  status: string | null;
  active: boolean;
  linkedBy: LinkedBy;
  hire: HireRecord | null;
  candidates: AgentOption[];
  missingSkills: string[];
}

export type RunAction = (key: string, params: Record<string, unknown>, success?: string) => Promise<unknown>;

// ── Growth Lab ──────────────────────────────────────────────────────────────

export interface ExperimentArm {
  key: "control" | "variant";
  description: string;
}

export interface ExperimentOption {
  experimentId: string;
  hypothesis: string;
  hypothesisType: string;
  status: string;
  arms: ExperimentArm[];
}

export interface FeatureQuestion {
  key: string;
  type: "noul" | "choice" | "score";
  question: string;
  options?: string[];
  levels?: string[];
  status: "active" | "retired";
  proposedBy?: string | null;
  createdAt?: string;
}

export interface GrowthProgram {
  programId: string;
  client: string | null;
  clientName: string | null;
  objective: string;
  metric: string;
  autopilot: "off" | "safe" | "full";
  topics: string[];
  brandVoice: string | null;
  platforms: string | null;
  cadence: string | null;
  playbookVersion: number;
  scoreboard: Record<string, { wins: number; losses: number; noChange: number; inconclusive: number }>;
  featureQuestions: FeatureQuestion[];
  ownerUserId: string | null;
}

export interface ArmCount {
  posts: number;
  published: number;
  scored: number;
}

export interface GrowthExperiment {
  experimentId: string;
  status: "proposed" | "running" | "measured" | "rejected" | "abandoned";
  hypothesis: string;
  hypothesisType: string;
  variable: string;
  arms: ExperimentArm[];
  minPerArm: number;
  windowDays: number;
  proposedBy: string | null;
  approvalIssueId: string | null;
  approvedAt: string | null;
  startedAt: string | null;
  measureBy: string | null;
  measuredAt: string | null;
  verdict: "win" | "loss" | "no_change" | "inconclusive" | null;
  reason: string | null;
  relativeChange: number | null;
  controlMedian: number | null;
  variantMedian: number | null;
  playbookDiff: string | null;
  playbookDecision: "pending" | "kept" | "discarded" | null;
  note: string | null;
  counts: { control: ArmCount; variant: ArmCount } | null;
  createdAt: string | null;
}

export interface GrowthChange {
  changeId: string;
  status: "pending" | "kept" | "discarded";
  op: "add" | "remove" | "replace";
  section: string | null;
  text: string | null;
  diff: string;
  reason: string;
  experimentId: string | null;
  baseVersion: number;
  resultVersion: number | null;
  proposedBy: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  note: string | null;
  createdAt: string | null;
}

export interface GrowthPost {
  postId: string;
  caption: string;
  platforms: string[];
  publishedAt: string | null;
  lift: number | null;
  engagementRate: number | null;
  destinations: number;
  features: Record<string, string>;
  experimentId: string | null;
  arm: string | null;
}

export interface RankedType {
  type: string;
  tries: number;
  score: number | null;
  untried: boolean;
  running: boolean;
  observedLift: number | null;
  observedPosts: number;
}

export interface GrowthFocus {
  month: string;
  theme: string;
  audience: string;
  offer: string;
  proof: string[];
  metric: string;
  setBy?: string;
  setAt?: string;
  learned?: string | null;
}

export interface GrowthFocusView {
  focus: GrowthFocus | null;
  state: "none" | "current" | "next" | "expired";
  thisMonth: string;
  note?: string;
  past: GrowthFocus[];
}

export interface GrowthPartRow {
  name: string;
  posts: number;
  reach: number;
  actions: number;
  rate: number | null;
  verdict: "double down" | "keep testing" | "drop" | "too little reach";
}

export interface GrowthHookBoard {
  periodDays: number;
  published: number;
  tagged: number;
  reach: number;
  minReach: number;
  control: { hook: string | null; body: string | null; cta: string | null };
  hooks: GrowthPartRow[];
  bodies: GrowthPartRow[];
  ctas: GrowthPartRow[];
  notes: string[];
}

export interface GrowthSnapshot {
  /** Since 0.13.0; absent from an older worker. */
  focus?: GrowthFocusView;
  hookBoard?: GrowthHookBoard;
  program: GrowthProgram;
  periodDays: number;
  summary: { postsScored: number; postsWithLift: number; medianLift: number | null };
  top: GrowthPost[];
  bottom: GrowthPost[];
  featureLifts: Array<{ key: string; count: number; medianLift: number }>;
  runningExperiments: GrowthExperiment[];
  maxRunning: number;
  proposedExperiments: GrowthExperiment[];
  pendingChanges: GrowthChange[];
  rankedHypothesisTypes: RankedType[];
  featureQuestions: { builtIn: string[]; custom: FeatureQuestion[]; slotsLeft: number };
  notes: string[];
  playbook: string;
  versions: Array<{ version: number; reason: string; experimentId: string | null; createdBy: string | null; createdAt: string | null; playbook: string }>;
  changes: GrowthChange[];
  experiments: GrowthExperiment[];
  jevConfigured: boolean;
  canDecide: boolean;
}
