/** The shapes the page reads from the worker (`ads.load` and friends). Money is minor units plus formatted text. */
import type { AlertKind, ProposalKind, ProposalStatus } from "../platforms.js";

export interface PlatformInfo {
  platform: "meta" | "google" | "mock";
  label: string;
  enabled: boolean;
  switchedOn: boolean;
  signIn: boolean;
  token: boolean;
  blocker: string | null;
  requestWrite: boolean;
}

export interface ConnectionInfo {
  id: string;
  platform: "meta" | "google" | "mock";
  label: string;
  mode: "oauth" | "token";
  status: "connected" | "expiring" | "needs_reconnect" | "disabled";
  statusDetail: string | null;
  canWrite: boolean;
  expiresAt: string | null;
  lastOkAt: string | null;
}

export interface AccountInfo {
  id: string;
  platform: string;
  platformLabel: string;
  externalId: string;
  name: string;
  currency: string;
  scopeKey: string;
  scopeLabel: string;
  status: string;
  connectionId: string | null;
  connectionStatus: string | null;
  lastSyncAt: string | null;
  lastSyncOkAt: string | null;
  lastSyncError: string | null;
}

export interface BudgetInfo {
  scopeKey: string;
  label: string;
  currency: string;
  month: string;
  capMinor: number | null;
  cap: string;
  spentMinor: number;
  spent: string;
  pctUsed: number | null;
  expectedPctByNow: number;
  daysLeft: number;
  projectedRunRate: string;
  state: "no_cap" | "ok" | "watch" | "alert" | "over";
  alertPct: number;
  targetCpaMinor: number | null;
  allowWrites: boolean;
  signoffs: "owner" | "owner_client";
  overrides: Array<{ month: string; cap_minor: number; note: string | null }>;
  openPauseRequests: Array<{ proposalId: string; status: string }>;
  note?: string;
}

export interface AlertInfo {
  alertId: string;
  kind: AlertKind;
  severity: "info" | "warn" | "bad";
  scopeKey: string;
  title: string;
  text: string;
  status: string;
  issueId: string | null;
  lastSeenAt: string | null;
}

export interface ProposalSummary {
  proposalId: string;
  kind: ProposalKind;
  kindLabel: string;
  status: ProposalStatus;
  statusLabel: string;
  scopeKey: string;
  title: string;
  summary: string;
  capState: "no_cap" | "within" | "exceeds";
  reviewState: string;
  requiresSignoffs: string[];
  issueId: string | null;
  createdAt: string | null;
  currency: string;
}

export interface ProposalDetail extends ProposalSummary {
  scopeLabel: string;
  numbers: string[];
  budget: string[];
  precheck: { findings?: Array<{ level: string; where: string; text: string }>; blockers?: number; warnings?: number };
  reviewNotes: string | null;
  reviewBy: string | null;
  error: string | null;
  execution: { results?: Array<{ what: string; ok: boolean; error?: string }>; step?: string | null; cleared?: { by: string; at: string } } | null;
  signoffs: { required: string[]; missing: string[]; given: Record<string, { by: string; at: string | null; note: string | null }>; refused: { by: string; note: string | null } | null };
  approvalId: string | null;
  clientMessage: string | null;
  next: string;
}

export interface SummaryGroup {
  key: string;
  label: string;
  platform?: string;
  currency: string;
  spendMinor: number;
  spend: string;
  impressions: number;
  clicks: number;
  conversions: number;
  cpc: string | null;
  cpa: string | null;
  roas: number | null;
  ctr: number | null;
}

export interface Summary {
  period: { since: string; until: string; label: string };
  groups: SummaryGroup[];
  totals: Array<Omit<SummaryGroup, "key" | "label"> & { currency: string }>;
  hasData: boolean;
}

export interface AuditEntry {
  at: string | null;
  actor: string;
  action: string;
  scope_key: string | null;
  subject: string | null;
  detail: Record<string, unknown>;
}

export interface Overview {
  today: string;
  platforms: PlatformInfo[];
  writesEnabled: boolean;
  settingsSaved: boolean;
  connections: ConnectionInfo[];
  accounts: AccountInfo[];
  budgets: BudgetInfo[];
  alerts: AlertInfo[];
  proposals: ProposalSummary[];
  month: Summary;
  daily: Summary;
  audit: AuditEntry[];
  agent: { agentId: string | null; name: string | null; status: string | null; active: boolean };
  clients: Record<string, string>;
  /** Only for a limited person (access stage B2): the scope shown and his scopes, read with `readLimitedTo`. */
  limitedTo?: { scopeKey: string; scopeKeys: string[] };
  redirectUri: string | null;
  publicBaseUrlError: string | null;
  encryptionKey: boolean;
}

/** One row of `ads.campaigns`; cap fields are null when no cap is set. */
export interface CampaignRow {
  accountId: string;
  accountName: string;
  platform: string;
  campaignExternalId: string;
  name: string;
  status: string;
  dailyBudget: string | null;
  currency: string;
  currencyExponent: number;
  capMinor: number | null;
  cap: string | null;
  spend: string;
  conversions: number;
  cpa: string | null;
}

export interface LearningItem {
  learningId: string;
  kind: "winner" | "preference";
  text: string;
  createdAt: string | null;
}

export interface BriefListItem {
  briefId: string;
  title: string;
  status: "draft" | "proposed" | "built" | "archived";
  goal: string;
  createdAt: string | null;
}

export interface BriefsPage {
  scopeKey: string;
  briefs: BriefListItem[];
  learnings: LearningItem[];
}

export interface BriefSource {
  id: string;
  type: "buyer_question" | "competitor_ad" | "own_material";
  state: "checked" | "not_checked";
  claim: string | null;
  note: string | null;
  link: string | null;
  seenOn: string | null;
  reason: string | null;
  addedBy: string;
}

export interface BriefVerdict {
  adExternalId: string;
  adName: string;
  windowStart: string;
  windowEnd: string;
  verdict: "too_little_data" | "remake" | "pause" | "keep";
  winner: boolean;
  reason: string;
  spendMinor: number;
  impressions: number;
  clicks: number;
  leads: number | null;
  costPerLeadMinor: number | null;
  currency: string;
}

export interface FailedSet {
  proposalId: string;
  title: string;
  startedAt: string;
  created: { campaignId: string | null; adSetId: string | null; ads: Array<{ name: string; creativeId: string | null; adId: string | null }> };
  step: string | null;
  mismatches: string[];
  errors: string[];
  cleared: { by: string; at: string; note: string | null } | null;
}

export interface BriefPage {
  briefId: string;
  title: string;
  status: BriefListItem["status"];
  goal: string;
  currency: string | null;
  inputs: { totalBudgetMinor?: number; startDate?: string; endDate?: string; landingUrl?: string; event?: string; countries?: string[] };
  dailyBudgetMinor: number | null;
  campaignCapMinor: number | null;
  angles: string[];
  draftAds: Array<{ angle: string; headline: string; body: string; cta?: string; studioAssetId?: string; imageHash?: string }>;
  sources: BriefSource[];
  missing: string[];
  verdicts: BriefVerdict[];
  failedSets: FailedSet[];
  canClear: boolean;
}
