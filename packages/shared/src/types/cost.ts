import type { AgentAppearance } from "../agent-appearance.js";
import type { BillingType, CostStatus } from "../constants.js";

export interface CostEvent {
  subscriptionId?: string | null;
  usageKind?: "agent" | "decision" | "fast_response" | "prompt_injection";
  responsibleUserId?: string | null;
  id: string;
  companyId: string;
  agentId: string | null;
  issueId: string | null;
  projectId: string | null;
  goalId: string | null;
  heartbeatRunId: string | null;
  billingCode: string | null;
  idempotencyKey: string | null;
  provider: string;
  biller: string;
  billingType: BillingType;
  costStatus: CostStatus;
  model: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  costCents: number;
  costCentsExact?: string;
  /** Original usage retained when a late authoritative receipt corrects a placeholder. */
  reportedUsageJson?: Record<string, unknown> | null;
  occurredAt: Date;
  createdAt: Date;
}

export interface CostSummary {
  eventCount: number;
  pendingRunCount: number;
  unpricedEventCount: number;
  estimatedEventCount?: number;
  /** Receipts whose API/subscription billing identity was not established. */
  unknownBillingEventCount?: number;
  pricingComplete: boolean;
  companyId: string;
  spendCents: number;
  spendCentsExact?: string;
  budgetCents: number;
  utilizationPercent: number;
}

export type CostDataQualityReason = "unknown_billing" | "missing_model" | "missing_price"
  | "waiting_for_receipt" | "receipt_unavailable" | "retryable";

export interface CostDataQualityItem {
  id: string;
  runId: string | null;
  agentId: string | null;
  agentName: string | null;
  agentAppearance?: AgentAppearance | null;
  occurredAt: string;
  provider: string | null;
  model: string | null;
  reason: CostDataQualityReason;
}

export interface CostDataQualityReport {
  canRetry: boolean;
  /** Each category is bounded independently so one cannot hide another. */
  events: CostDataQualityItem[];
  runs: CostDataQualityItem[];
  hasMoreEvents: boolean;
  hasMoreRuns: boolean;
}

export interface IssueCostSummary {
  issueId: string;
  issueCount: number;
  includeDescendants: boolean;
  costCents: number;
  costCentsExact?: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** number of distinct heartbeat runs aggregated across the issue tree */
  runCount: number;
  /** sum of wall-clock duration of each run in the tree (ms);
   * still-running runs contribute (now - startedAt) so this ticks up live */
  runtimeMs: number;
}

export interface CostByUser {
  /** The run's recorded responsible user; null means unattributed. */
  userId: string | null;
  userName: string | null;
  userImage: string | null;
  eventCount: number;
  estimatedEventCount: number;
  unpricedEventCount: number;
  costCents: number;
  costCentsExact: string;
  /** Input excludes cached input, as in other cost reports. */
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** Distinct recorded runs with cost events in the selected period. */
  runCount: number;
  /** Flat-plan list price of the person's subscription runs. Not billed: never part of `totalBilledCents`. */
  notionalCents: number;
  /** `notionalCents` as an exact numeric(24,7) string. Optional for older fixtures; the server always sends it. */
  notionalCentsExact?: string;
  /** Subscription runs without a readable per-run list price (missing, malformed or session-cumulative). */
  notionalUnpricedRunCount: number;
  /** Net USD `finance_events` (debit minus credit), without provider cost reports. */
  externalCostCents: number;
  /** `externalCostCents` as an exact string; reconciles with `finance.summary` `netCentsExact`. */
  externalCostCentsExact?: string;
  /** The part of `externalCostCents` from events marked estimated. */
  externalEstimatedCents: number;
  externalEstimatedCentsExact?: string;
  /** `externalCostCents` by biller, highest first; `estimated` when any event of the biller is. */
  externalByBiller: CostByUserBiller[];
  /** `costCents + externalCostCents`. */
  totalBilledCents: number;
  /** `totalBilledCents` as an exact string: `costCentsExact + externalCostCentsExact`. */
  totalBilledCentsExact?: string;
  /** Unrounded 0-100 share of `team.companyTotalBilledCents`; 0 when that total is not above 0. */
  shareOfBilledPct: number;
  /** Unrounded 0-100 share of the company's input + cached + output tokens. */
  shareOfTokensPct: number;
  /** Billed total in the equal-length window just before the range; null when the range is not bounded. */
  prevPeriodBilledCents: number | null;
  /** `prevPeriodBilledCents` as an exact string; null when that is null. */
  prevPeriodBilledCentsExact?: string | null;
}

export interface CostByUserBiller {
  biller: string;
  netCents: number;
  netCentsExact?: string;
  estimated: boolean;
}

/** Peer figures. Averages and the median cover active members whose averaged
 * amount is above 0; with no such member they are 0. Company totals include
 * Unattributed and former members. */
export interface CostByUserTeamSummary {
  avgBilledCents: number;
  medianBilledCents: number;
  avgNotionalCents: number;
  companyTotalBilledCents: number;
  companyTotalNotionalCents: number;
  /** Exact strings of the two company totals (PAR-16728). */
  companyTotalBilledCentsExact?: string;
  companyTotalNotionalCentsExact?: string;
  notionalUnpricedRunCount: number;
}

export interface CostByUserReport {
  /** Active human members, excluding the synthetic local-board principal. */
  activeUserCount: number;
  /** Includes zero-spend active users, even in single-user companies. */
  rows: CostByUser[];
  team: CostByUserTeamSummary;
}

/** One (person, project) cell of `costs.byUserProject` (PAR-20114 Q12). Same person
 * fold as `CostByUser`: `userId: null` is Unattributed. `projectId: null` is No
 * project (no project id, or one not in this company). Per person, the cells sum
 * exactly to that person's `CostByUser` row for cost, tokens, runCount and notional.
 * External (finance) spend has no project cut and is only on the member rows. */
export interface CostByUserProjectRow {
  userId: string | null;
  projectId: string | null;
  projectName: string | null;
  /** LLM events, cost and tokens count at the event's own project. */
  eventCount: number;
  estimatedEventCount: number;
  unpricedEventCount: number;
  costCents: number;
  costCentsExact: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** Runs of this person placed at their home project (earliest in-company project
   * event in the window). Summing over people counts a run once per person, so a
   * project total is "runs (per person)", not distinct runs. */
  runCount: number;
  /** Flat-plan list price of the person's subscription runs at their home project. Not billed. */
  notionalCents: number;
  notionalCentsExact: string;
  notionalUnpricedRunCount: number;
}

/** Billed LLM per project in the prior window (no external spend): "billed LLM only". */
export interface CostByUserProjectPriorRow {
  projectId: string | null;
  projectName: string | null;
  costCents: number;
  costCentsExact: string;
}

/** `costs.byUserProject`: all read in one snapshot so the three views reconcile (PAR-20114 Q15). */
export interface CostByUserProjectReport {
  /** The same report `costs.byUser` returns for the range. */
  members: CostByUserReport;
  projects: CostByUserProjectRow[];
  /** byUser's prior window (equal length, exclusive end); null when the range is not bounded. */
  projectPrior: CostByUserProjectPriorRow[] | null;
}

export interface CostByAgent {
  agentId: string | null;
  agentName: string | null;
  agentAppearance?: AgentAppearance | null;
  avatarUrl?: string;
  agentStatus: string | null;
  /** Ledger events in this group and selected date range, not distinct runs. */
  eventCount: number;
  estimatedEventCount: number;
  costCents: number;
  costCentsExact?: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  apiRunCount: number;
  subscriptionRunCount: number;
  subscriptionCachedInputTokens: number;
  subscriptionInputTokens: number;
  subscriptionOutputTokens: number;
}

export interface CostByProviderModel {
  provider: string;
  biller: string;
  billingType: BillingType;
  model: string;
  costCents: number;
  costCentsExact?: string;
  eventCount?: number;
  estimatedEventCount?: number;
  unpricedEventCount?: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  apiRunCount: number;
  subscriptionRunCount: number;
  subscriptionCachedInputTokens: number;
  subscriptionInputTokens: number;
  subscriptionOutputTokens: number;
}

export interface CostByBiller {
  biller: string;
  costCents: number;
  costCentsExact?: string;
  eventCount?: number;
  estimatedEventCount?: number;
  unpricedEventCount?: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  apiRunCount: number;
  subscriptionRunCount: number;
  subscriptionCachedInputTokens: number;
  subscriptionInputTokens: number;
  subscriptionOutputTokens: number;
  providerCount: number;
  modelCount: number;
}

/** per-agent breakdown by provider + model, for identifying token-hungry agents */
export interface CostByAgentModel {
  agentId: string | null;
  agentName: string | null;
  agentAppearance?: AgentAppearance | null;
  avatarUrl?: string;
  provider: string;
  biller: string;
  billingType: BillingType;
  model: string;
  /** Ledger events in this group and selected date range, not distinct runs. */
  eventCount: number;
  estimatedEventCount: number;
  costCents: number;
  costCentsExact?: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

/** spend per provider for a fixed rolling time window */
export interface CostWindowSpendRow {
  provider: string;
  biller: string;
  /** duration label, e.g. "5h", "24h", "7d" */
  window: string;
  /** rolling window duration in hours */
  windowHours: number;
  costCents: number;
  costCentsExact?: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

/** cost attributed to a project via heartbeat run → activity log → issue → project chain */
export interface CostByProject {
  projectId: string | null;
  projectName: string | null;
  /** Ledger events in this project and selected date range, not distinct runs. */
  eventCount: number;
  estimatedEventCount: number;
  costCents: number;
  costCentsExact?: string;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}
