/**
 * Typed decisions with the Google Gemini Decisions API (`gemini-decision-1`).
 *
 * Evaluates a shared `input` (string or serialized JSON) against structured
 * questions: `noul` (probability yes), `choice` (one of your options, with a
 * distribution) and `score` (a level on your rubric). Zero output tokens.
 * Everything goes in one call per item; the input is sent once.
 *
 * Rules we keep:
 * - Send only the fields a decision needs, never whole documents.
 * - Deterministic code keeps authority: decisions label, route and rank;
 *   money moves and destructive actions still need a person or an approval.
 * - Act only above a threshold that rises with the stakes (`shouldAct`).
 * - Log every decision so people can correct it; corrections become labelled data.
 * - With no API key configured, `decide` returns null and callers fall back.
 * - Spend cap (PAR-17829 T2a/T2b): `config.spend` is required. Every attempt reserves its worst case in the plugin's own
 *   state before the fetch and settles or releases after it. A refused reserve throws `JevError` with code
 *   `gemini_budget` and makes no fetch, and logs one warn line per UTC day per plugin (`spend.logger`).
 *
 * API: POST https://generativelanguage.googleapis.com/v1beta/decisions
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { secretField, SecretResolver } from "./config.js";
import {
  exhaustGeminiSpendDay,
  geminiReserveMicroUsd,
  geminiUsageMicroUsd,
  releaseGeminiSpend,
  reserveGeminiSpend,
  settleGeminiSpend,
  type GeminiRates,
  type GeminiReservation,
  type GeminiSpendCaps,
} from "./gemini-spend.js";

export const GEMINI_DECISIONS_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/decisions";
export const GEMINI_DECISION_MODEL_DEFAULT = "gemini-decision-1";
/** @deprecated Use GEMINI_DECISIONS_ENDPOINT. Kept for backward compatibility. */
export const JEV_ENDPOINT = GEMINI_DECISIONS_ENDPOINT;
/** @deprecated Use GEMINI_DECISION_MODEL_DEFAULT. Kept for backward compatibility. */
export const JEV_MODEL_DEFAULT = GEMINI_DECISION_MODEL_DEFAULT;

type Rubric = string | Record<string, unknown> | unknown[];

export type DecisionMediaResolution = "low" | "medium" | "high";

export type DecisionInputPart =
  | { type: "text"; text: string }
  | { type: "image"; mime_type: string; data?: string; uri?: string; resolution?: DecisionMediaResolution }
  | { type: "video"; mime_type: string; data?: string; uri?: string; resolution?: DecisionMediaResolution }
  | { type: "audio"; mime_type: string; data?: string; uri?: string }
  | { type: "document"; mime_type: string; data?: string; uri?: string };

export type JevQuestion =
  | { type: "noul"; instructions: Rubric; criteria?: { true?: Rubric; false?: Rubric; true_description?: Rubric; false_description?: Rubric } }
  | { type: "choice"; instructions: Rubric; criteria: Record<string, Rubric | null> }
  | { type: "score"; instructions: Rubric; criteria: Rubric[] };

export type JevQuestions = Record<string, JevQuestion>;

export type JevAnswer =
  | { type: "noul"; noul: number }
  | { type: "choice"; choice: string; probabilities: Record<string, number>; confidence: number }
  | { type: "score"; score: number; legend?: Record<string, string>; probabilities: Record<string, number>; confidence: number };

export interface JevResponse {
  model: string;
  answers: Record<string, JevAnswer>;
  usage?: { input_tokens?: number; output_tokens?: number };
}

/**
 * `gemini-decision-1` price (read 2026-12-09, plan PAR-17829 rev 3): USD 0.10 per 1M input tokens, output USD 0.
 * USD per 1M tokens equals micro-USD per token.
 */
export const GEMINI_DECISION_RATES: GeminiRates = { inputMicroUsdPerToken: 0.1, outputMicroUsdPerToken: 0 };
/** The most input tokens one Decisions request may carry; the estimate for any media input. */
export const GEMINI_DECISION_MAX_INPUT_TOKENS = 262_144;
/** State namespace for every plugin's Decisions and Studio QA counters (per plugin, so plugins cannot collide). */
export const GEMINI_DECISIONS_SPEND_NAMESPACE = "gemini-decisions-spend";

/** Where and how much one plugin may spend on Decisions. Counters live in the plugin's own state (rule PAR-6670). */
export interface DecisionSpendConfig {
  state: Pick<PluginContext, "state">;
  companyId: string;
  caps: GeminiSpendCaps;
  namespace: string;
  /** Gets one warn line per UTC day when a reserve is refused (`gemini_budget`). */
  logger?: Pick<PluginContext["logger"], "warn">;
}

/** Spend config for one plugin's Decisions calls: the plugin's own state, the shared namespace, and its logger. */
export function decisionSpend(ctx: Pick<PluginContext, "state" | "logger">, companyId: string, caps: GeminiSpendCaps): DecisionSpendConfig {
  return { state: ctx, companyId, caps, namespace: GEMINI_DECISIONS_SPEND_NAMESPACE, logger: ctx.logger };
}

const budgetWarnedOn = new Map<string, string>();

/** One warn line per UTC day per namespace (each plugin runs in its own worker, so this is per plugin). */
function warnBudgetRefused(spend: DecisionSpendConfig, reason: string, now: Date): void {
  if (!spend.logger) return;
  const day = now.toISOString().slice(0, 10);
  if (budgetWarnedOn.get(spend.namespace) === day) return;
  budgetWarnedOn.set(spend.namespace, day);
  try {
    spend.logger.warn("Gemini Decisions budget refused a call; no request was sent", { reason, namespace: spend.namespace, day });
  } catch {
    // Logging never breaks the caller.
  }
}

/** Test hook: forget which days were already warned. */
export function resetDecisionBudgetWarnings(): void {
  budgetWarnedOn.clear();
}

export interface DecisionClientConfig {
  apiKey: string;
  model?: string;
  endpoint?: string;
  timeoutMs?: number;
  /** Required (T2b): every Decisions call is capped. */
  spend: DecisionSpendConfig;
}

export type JevErrorCode = "gemini_budget";

export class JevError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly retryable: boolean,
    /** `gemini_budget`: the spend cap refused the attempt; no request was sent. */
    readonly code?: JevErrorCode,
    /** For `gemini_budget`: the refusal reason from `reserveGeminiSpend` (`budget_day`, `state_error`, ...). */
    readonly budgetReason?: string,
  ) {
    super(message);
    this.name = "JevError";
  }
}

export const isGeminiBudgetError = (error: unknown): error is JevError => error instanceof JevError && error.code === "gemini_budget";

/**
 * Worst-case input tokens for one request: any media part = the API ceiling (tokens per byte depend on resolution and
 * duration); text/JSON = 2 characters per token over `{input, questions}` (real text runs ~4, so this errs high).
 */
export function estimateDecisionInputTokens(input: unknown, questions: unknown): number {
  const parts = Array.isArray(input) ? input : [input];
  if (parts.some((part) => isDecisionInputPart(part) && part.type !== "text")) return GEMINI_DECISION_MAX_INPUT_TOKENS;
  return Math.min(GEMINI_DECISION_MAX_INPUT_TOKENS, Math.ceil(JSON.stringify({ input, questions }).length / 2));
}

function budgetMessage(reason: string): string {
  if (reason === "budget_day") return "Gemini Decisions budget for this day is used up";
  if (reason === "budget_month") return "Gemini Decisions budget for this month is used up";
  if (reason === "budget_company") return "Gemini Decisions budget for this company today is used up";
  return `Gemini Decisions budget could not be checked (${reason})`;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function resolveDecisionModel(model?: string | null): string {
  const trimmed = typeof model === "string" ? model.trim() : "";
  if (!trimmed || /^jev-/i.test(trimmed)) return GEMINI_DECISION_MODEL_DEFAULT;
  return trimmed;
}

const DECISION_PART_TYPES = new Set(["text", "image", "video", "audio", "document"]);

/** Build a Gemini Decisions API multimodal content block from a MIME type + base64 data or HTTPS/Files URI. */
export function decisionMediaPart(input: {
  mimeType: string;
  data?: string;
  uri?: string;
  resolution?: DecisionMediaResolution;
}): DecisionInputPart {
  let mime = input.mimeType.trim().toLowerCase().split(";")[0]?.trim() ?? "";
  if (mime === "video/quicktime") mime = "video/mov";
  if (!input.data && !input.uri) throw new Error("Media part needs base64 data or a uri");
  const payload = input.data ? { data: input.data } : { uri: input.uri! };
  if (mime.startsWith("image/")) {
    return { type: "image", mime_type: mime, ...payload, ...(input.resolution ? { resolution: input.resolution } : {}) };
  }
  if (mime.startsWith("video/")) {
    return { type: "video", mime_type: mime, ...payload, ...(input.resolution ? { resolution: input.resolution } : {}) };
  }
  if (mime.startsWith("audio/")) {
    return { type: "audio", mime_type: mime, ...payload };
  }
  if (mime === "application/pdf") {
    return { type: "document", mime_type: mime, ...payload };
  }
  throw new Error(`Unsupported Decisions API media MIME type: ${mime || "(empty)"}`);
}

function isDecisionInputPart(value: unknown): value is DecisionInputPart {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.type !== "string" || !DECISION_PART_TYPES.has(obj.type)) return false;
  if (obj.type === "text") return typeof obj.text === "string";
  return typeof obj.mime_type === "string" && (typeof obj.data === "string" || typeof obj.uri === "string");
}

function serializeDecisionInput(state: unknown): string | DecisionInputPart | DecisionInputPart[] {
  if (typeof state === "string") return state;
  if (isDecisionInputPart(state)) return state;
  if (Array.isArray(state) && state.length > 0 && state.every(isDecisionInputPart)) return state;
  return JSON.stringify(state ?? null);
}

function normalizeRubric(rubric: Rubric): string {
  return typeof rubric === "string" ? rubric : JSON.stringify(rubric);
}

function normalizeQuestions(questions: JevQuestions): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [key, q] of Object.entries(questions)) {
    if (q.type === "noul") {
      const normalized: Record<string, unknown> = { type: "noul", instructions: normalizeRubric(q.instructions) };
      if (q.criteria) {
        const criteria: Record<string, string> = {};
        const trueDesc = q.criteria.true_description ?? q.criteria.true;
        const falseDesc = q.criteria.false_description ?? q.criteria.false;
        if (trueDesc !== undefined) criteria.true_description = normalizeRubric(trueDesc);
        if (falseDesc !== undefined) criteria.false_description = normalizeRubric(falseDesc);
        if (Object.keys(criteria).length > 0) normalized.criteria = criteria;
      }
      out[key] = normalized;
    } else if (q.type === "choice") {
      const criteria: Record<string, string> = {};
      for (const [opt, desc] of Object.entries(q.criteria)) {
        criteria[opt] = desc == null ? "" : normalizeRubric(desc);
      }
      out[key] = { type: "choice", instructions: normalizeRubric(q.instructions), criteria };
    } else {
      out[key] = {
        type: "score",
        instructions: normalizeRubric(q.instructions),
        criteria: q.criteria.map((level) => normalizeRubric(level)),
      };
    }
  }
  return out;
}

/** One Gemini Decisions API call with retries on 429/529/5xx and network errors (exponential backoff, honours retry-after). */
export async function jevEvaluate(
  config: DecisionClientConfig,
  state: unknown,
  questions: JevQuestions,
  options: { fetchImpl?: typeof fetch; maxRetries?: number; now?: () => Date } = {},
): Promise<JevResponse> {
  if (Object.keys(questions).length === 0) throw new JevError("No questions to ask", null, false);
  const fetchImpl = options.fetchImpl ?? fetch;
  const maxRetries = options.maxRetries ?? 3;
  const model = resolveDecisionModel(config.model);
  const input = serializeDecisionInput(state);
  const normalizedQuestions = normalizeQuestions(questions);
  const body = JSON.stringify({ model, input, questions: normalizedQuestions });
  const spend = config.spend;
  const reserveAmount = geminiReserveMicroUsd(GEMINI_DECISION_RATES, estimateDecisionInputTokens(input, normalizedQuestions), 0);
  const nowOf = options.now ?? (() => new Date());
  let lastError: JevError | null = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    // One reservation per attempt (rule PAR-3756: the counter holds every attempt for the life of the call).
    let reservation: GeminiReservation | null = null;
    {
      const reserveNow = nowOf();
      const reserved = await reserveGeminiSpend(spend.state, { companyId: spend.companyId, amount: reserveAmount, caps: spend.caps, namespace: spend.namespace, now: reserveNow });
      if (!reserved.ok) {
        warnBudgetRefused(spend, reserved.reason, reserveNow);
        throw new JevError(budgetMessage(reserved.reason), null, false, "gemini_budget", reserved.reason);
      }
      reservation = reserved.reservation;
    }
    const release = async () => {
      if (reservation) await releaseGeminiSpend(spend.state, reservation, { charged: "no" });
      reservation = null;
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), config.timeoutMs ?? 30_000);
    try {
      const res = await fetchImpl(config.endpoint || GEMINI_DECISIONS_ENDPOINT, {
        method: "POST",
        headers: { "x-goog-api-key": config.apiKey, "content-type": "application/json" },
        body,
        signal: controller.signal,
      });
      if (res.ok) {
        const raw = (await res.json()) as {
          model?: string;
          answers?: Record<string, JevAnswer>;
          prompt_feedback?: { block_reason?: string };
          usage?: { input_tokens?: number; total_input_tokens?: number; output_tokens?: number };
        };
        if (reservation) {
          // A missing usage field keeps the reservation (settle `no_usage`).
          const inputTokens = raw.usage?.total_input_tokens ?? raw.usage?.input_tokens;
          const cost =
            typeof inputTokens === "number"
              ? geminiUsageMicroUsd(GEMINI_DECISION_RATES, { inputTokens, outputTokens: raw.usage?.output_tokens ?? 0, thoughtTokens: 0 })
              : null;
          await settleGeminiSpend(spend.state, reservation, cost);
          reservation = null;
        }
        const answers = raw.answers ?? {};
        if (raw.prompt_feedback?.block_reason && Object.keys(answers).length === 0) {
          throw new JevError(`Gemini Decisions blocked input: ${raw.prompt_feedback.block_reason}`, res.status, false);
        }
        return {
          model: raw.model || model,
          answers,
          usage: {
            input_tokens: raw.usage?.total_input_tokens ?? raw.usage?.input_tokens ?? 0,
            output_tokens: raw.usage?.output_tokens ?? 0,
          },
        };
      }
      const text = await res.text().catch(() => "");
      const retryable = res.status === 429 || res.status === 529 || res.status >= 500;
      // Not billed: 429/529 and every 4xx. A 5xx keeps the reservation (`charged: "maybe"`).
      if (res.status < 500 || res.status === 529) await release();
      if (res.status === 402) {
        // Balance used up: the rest of this UTC day refuses without calling Google. The month is untouched.
        await exhaustGeminiSpendDay(spend.state, { dayCapMicroUsd: spend.caps.dayCapMicroUsd, namespace: spend.namespace, now: nowOf() });
      }
      lastError = new JevError(`Gemini Decisions returned ${res.status}${text ? `: ${text.slice(0, 300)}` : ""}`, res.status, retryable);
      if (!retryable) throw lastError;
      const retryAfter = Number(res.headers.get("retry-after"));
      await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 20_000) : 500 * 2 ** attempt);
    } catch (error) {
      if (error instanceof JevError && !error.retryable) throw error;
      lastError = error instanceof JevError ? error : new JevError(error instanceof Error ? error.message : String(error), null, true);
      if (attempt < maxRetries) await sleep(500 * 2 ** attempt);
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError ?? new JevError("Gemini Decisions call failed", null, true);
}

export const decisionEvaluate = jevEvaluate;

// ---------------------------------------------------------------------------
// Reading answers
// ---------------------------------------------------------------------------

/** How sure the answer is, 0–1. For noul: distance from 0.5, doubled (0.5 → 0, 0.95 → 0.9). */
export function confidenceOf(answer: JevAnswer | undefined | null): number {
  if (!answer) return 0;
  if (answer.type === "noul") return Math.min(1, Math.abs(answer.noul - 0.5) * 2);
  return typeof answer.confidence === "number" ? answer.confidence : 0;
}

/** The answer as a plain value: probability (noul), option (choice), level mean (score). */
export function valueOf(answer: JevAnswer | undefined | null): number | string | null {
  if (!answer) return null;
  if (answer.type === "noul") return answer.noul;
  if (answer.type === "choice") return answer.choice;
  return answer.score;
}

/** Stakes → minimum confidence before code acts on its own. Below it, a person or agent looks. */
export const RISK_THRESHOLDS = {
  read: 0.5,
  update: 0.7,
  money: 0.8,
  destructive: 0.9,
} as const;
export type DecisionRisk = keyof typeof RISK_THRESHOLDS;

/** True when the answer is confident enough to act on at this risk level. */
export function shouldAct(answer: JevAnswer | undefined | null, risk: DecisionRisk): boolean {
  return confidenceOf(answer) >= RISK_THRESHOLDS[risk];
}

/** For noul questions: yes only when confident (p ≥ 0.5 + threshold/2). */
export function isYes(answer: JevAnswer | undefined | null, risk: DecisionRisk = "read"): boolean {
  return Boolean(answer && answer.type === "noul" && answer.noul >= 0.5 && shouldAct(answer, risk));
}

// ---------------------------------------------------------------------------
// Config and logging
// ---------------------------------------------------------------------------

/** Settings block each plugin adds as `jev` in its instanceConfigSchema. */
export function jevConfigSchema() {
  return {
    type: "object",
    title: "Smart sorting (Gemini Decisions)",
    description:
      "Optional smarter sorting, spam filtering, and routing (triage, categories, lead scoring) powered by Google Gemini Decisions API (gemini-decision-1). Pick the same GEMINI_API_KEY Paperclip secret in every PiB plugin. Leave it empty and the built-in rules are used.",
    properties: {
      apiKey: secretField("Gemini API key", "From Google AI Studio (aistudio.google.com → API keys). Stored as a Paperclip secret (GEMINI_API_KEY)."),
      model: { type: "string", title: "Model", default: GEMINI_DECISION_MODEL_DEFAULT, description: "Gemini Decisions model, e.g. gemini-decision-1." },
      enabled: { type: "boolean", title: "Use smart sorting", default: true },
    },
  } as const;
}

/**
 * Resolves the Gemini Decisions settings for a company, or null when no key is set or it is switched off. `spend`
 * caps every call made with the result (required since T2b: a call site that passes none does not compile).
 */
export async function decisionConfig(
  resolver: SecretResolver,
  config: Record<string, unknown> | null | undefined,
  spend: DecisionSpendConfig,
): Promise<DecisionClientConfig | null> {
  const jev = (config?.jev ?? null) as { enabled?: boolean; model?: string } | null;
  if (jev?.enabled === false) return null;
  const apiKey = (await resolver.get("jev.apiKey")) ?? (await resolver.get("gemini.apiKey"));
  if (!apiKey) return null;
  return { apiKey, model: resolveDecisionModel(jev?.model), spend };
}

export function decisionsMigration(ns: string): string {
  return `CREATE TABLE ${ns}.decisions (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  purpose text NOT NULL,
  subject_kind text NOT NULL,
  subject_id text NOT NULL,
  question_key text NOT NULL,
  answer_type text NOT NULL,
  value_text text,
  value_num numeric,
  confidence numeric NOT NULL,
  probabilities jsonb,
  model text NOT NULL,
  acted boolean NOT NULL DEFAULT false,
  corrected_to text,
  corrected_by text,
  corrected_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX decisions_subject ON ${ns}.decisions (company_id, subject_kind, subject_id);
CREATE INDEX decisions_purpose ON ${ns}.decisions (company_id, purpose, created_at);
`;
}

export interface DecisionResult {
  model: string;
  answers: Record<string, JevAnswer>;
  inputTokens: number;
  /** Decision row ids by question key (when logged). */
  ids: Record<string, string>;
}

export interface DecideInput {
  config: DecisionClientConfig | null;
  purpose: string;
  subject: { kind: string; id: string };
  state: unknown;
  questions: JevQuestions;
  /** Question keys the caller will act on without review (marks `acted`). */
  acting?: string[];
  log?: boolean;
  fetchImpl?: typeof fetch;
}

function ns(ctx: PluginContext): string {
  const name = ctx.db.namespace;
  if (!/^plugin_[a-z0-9_]+$/.test(name)) throw new Error("Unsafe namespace");
  return name;
}

/** Writes one `decisions` row per answer; returns the row ids by question key. A failed write is logged and skipped. */
async function logAnswers(
  ctx: PluginContext,
  companyId: string,
  input: { config: DecisionClientConfig; purpose: string; subject: { kind: string; id: string }; acting?: string[]; log?: boolean },
  answers: Record<string, JevAnswer>,
  model: string | undefined,
): Promise<Record<string, string>> {
  const ids: Record<string, string> = {};
  if (input.log === false) return ids;
  for (const [key, answer] of Object.entries(answers)) {
    const id = crypto.randomUUID();
    const value = valueOf(answer);
    try {
      await ctx.db.execute(
        `INSERT INTO ${ns(ctx)}.decisions (id, company_id, purpose, subject_kind, subject_id, question_key, answer_type, value_text, value_num, confidence, probabilities, model, acted)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13)`,
        [
          id,
          companyId,
          input.purpose,
          input.subject.kind,
          input.subject.id,
          key,
          answer.type,
          typeof value === "string" ? value : null,
          typeof value === "number" ? value : null,
          confidenceOf(answer),
          answer.type === "noul" ? null : JSON.stringify(answer.probabilities ?? {}),
          model ?? input.config.model ?? JEV_MODEL_DEFAULT,
          Boolean(input.acting?.includes(key)),
        ],
      );
      ids[key] = id;
    } catch (error) {
      ctx.logger.info("Decision log write failed", { key, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return ids;
}

/**
 * Ask Jev and log the answers. Returns null when Jev is not configured or the
 * call fails (the failure is logged; callers fall back to their rules).
 */
export async function decide(ctx: PluginContext, companyId: string, input: DecideInput): Promise<DecisionResult | null> {
  return decideOnce(ctx, companyId, input, false);
}

/** `decide`, but with `rethrowBudget` a `gemini_budget` refusal is thrown so `decideBatch` can stop at once. */
async function decideOnce(ctx: PluginContext, companyId: string, input: DecideInput, rethrowBudget: boolean): Promise<DecisionResult | null> {
  if (!input.config) return null;
  let response: JevResponse;
  try {
    response = await jevEvaluate(input.config, input.state, input.questions, { fetchImpl: input.fetchImpl });
  } catch (error) {
    if (rethrowBudget && isGeminiBudgetError(error)) throw error;
    ctx.logger.warn("Gemini decision failed; falling back", { purpose: input.purpose, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
  const ids = await logAnswers(ctx, companyId, { ...input, config: input.config }, response.answers ?? {}, response.model);
  return { model: response.model, answers: response.answers ?? {}, inputTokens: response.usage?.input_tokens ?? 0, ids };
}

/** Items per Jev request, and the most characters of state one request carries (Jev reads about 32k tokens). */
export const BATCH_MAX_ITEMS = 25;
export const BATCH_MAX_CHARS = 60_000;

export interface DecideBatchInput<T> {
  config: DecisionClientConfig | null;
  purpose: string;
  subjectKind: string;
  items: T[];
  /** A stable id per item: the subject id in the decision log, and how the answers find their way back. */
  idOf: (item: T) => string;
  /** What Jev reads about one item (only the fields the decision needs). */
  stateOf: (item: T) => unknown;
  /** The same questions asked of every item. Keys are returned per item exactly as written here. */
  questions: JevQuestions;
  /** Shared by every item and sent once per request instead of once per item (the rules, the site name, the rubric context). */
  context?: unknown;
  acting?: string[];
  maxItems?: number;
  maxChars?: number;
  log?: boolean;
  fetchImpl?: typeof fetch;
}

/** Splits items into requests: at most `maxItems` and `maxChars` of state each. An item that is too big alone still goes alone. */
export function chunkForBatch<T>(items: T[], stateChars: (item: T) => number, maxItems = BATCH_MAX_ITEMS, maxChars = BATCH_MAX_CHARS): T[][] {
  const chunks: T[][] = [];
  let current: T[] = [];
  let size = 0;
  for (const item of items) {
    const n = stateChars(item);
    if (current.length > 0 && (current.length >= maxItems || size + n > maxChars)) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(item);
    size += n;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Judge many items in one pass: one Jev request per chunk of items instead of one per item. The shared context is sent once,
 * each item's state once, and every item gets the same questions under its own names. Answers come back split per item
 * and are logged per item, exactly as `decide` would. The result lines up with `items`; an item is null when Jev is not
 * configured or its request failed after the single-item retry, so callers fall back to their rules as they do today.
 *
 * Questions about one item must not depend on another item (ranking, "better than #40"): those run afterwards on the
 * scored set, in a second stage the caller owns.
 */
export async function decideBatch<T>(ctx: PluginContext, companyId: string, input: DecideBatchInput<T>): Promise<Array<DecisionResult | null>> {
  const out: Array<DecisionResult | null> = new Array(input.items.length).fill(null);
  const config = input.config;
  if (!config || input.items.length === 0) return out;
  const index = new Map<T, number>(input.items.map((item, i) => [item, i]));
  const states = new Map<T, unknown>(input.items.map((item) => [item, input.stateOf(item)]));
  const chunks = chunkForBatch(input.items, (item) => JSON.stringify(states.get(item) ?? "").length + 80, input.maxItems, input.maxChars);
  // A spend-cap refusal makes no request; asking item by item would only be refused again. Every remaining item is null.
  let budgetHit = false;
  const stopOnBudget = (error: unknown) => {
    budgetHit = true;
    ctx.logger.warn("Gemini decision batch stopped: budget used up", { purpose: input.purpose, error: error instanceof Error ? error.message : String(error) });
  };

  for (const chunk of chunks) {
    if (budgetHit) break;
    const state: Record<string, unknown> = { items: Object.fromEntries(chunk.map((item) => [input.idOf(item), states.get(item)])) };
    if (input.context !== undefined) state.context = input.context;
    const questions: JevQuestions = {};
    const names = new Map<string, { item: T; key: string }>();
    chunk.forEach((item, n) => {
      for (const [key, question] of Object.entries(input.questions)) {
        const name = `${key}__${n}`;
        names.set(name, { item, key });
        questions[name] = { ...question, instructions: `Answer for the item with id "${input.idOf(item)}" in state.items. ${typeof question.instructions === "string" ? question.instructions : JSON.stringify(question.instructions)}` } as JevQuestion;
      }
    });
    let response: JevResponse | null = null;
    try {
      response = await jevEvaluate(config, state, questions, { fetchImpl: input.fetchImpl });
    } catch (error) {
      if (isGeminiBudgetError(error)) {
        stopOnBudget(error);
        break;
      }
      ctx.logger.warn("Gemini decision batch failed; asking one item at a time", { purpose: input.purpose, items: chunk.length, error: error instanceof Error ? error.message : String(error) });
    }
    if (!response) {
      // One bad item or a long request can fail a whole chunk: retry singly so nothing is lost.
      for (const item of chunk) {
        try {
          out[index.get(item)!] = await decideOnce(
            ctx,
            companyId,
            {
              config,
              purpose: input.purpose,
              subject: { kind: input.subjectKind, id: input.idOf(item) },
              state: input.context !== undefined ? { context: input.context, item: states.get(item) } : states.get(item),
              questions: input.questions,
              acting: input.acting,
              log: input.log,
              fetchImpl: input.fetchImpl,
            },
            true,
          );
        } catch (error) {
          stopOnBudget(error);
          break;
        }
      }
      continue;
    }
    const perItem = new Map<T, Record<string, JevAnswer>>(chunk.map((item) => [item, {}]));
    for (const [name, answer] of Object.entries(response.answers ?? {})) {
      const target = names.get(name);
      if (target) perItem.get(target.item)![target.key] = answer;
    }
    const share = Math.round((response.usage?.input_tokens ?? 0) / chunk.length);
    for (const item of chunk) {
      const answers = perItem.get(item)!;
      if (Object.keys(answers).length === 0) {
        out[index.get(item)!] = null;
        continue;
      }
      const ids = await logAnswers(ctx, companyId, { config, purpose: input.purpose, subject: { kind: input.subjectKind, id: input.idOf(item) }, acting: input.acting, log: input.log }, answers, response.model);
      out[index.get(item)!] = { model: response.model, answers, inputTokens: share, ids };
    }
  }
  return out;
}

/** Run `decide` over many items with bounded concurrency (Jev allows ~1,200 requests/min). */
export async function decideMany<T>(
  items: T[],
  concurrency: number,
  run: (item: T) => Promise<DecisionResult | null>,
): Promise<Array<DecisionResult | null>> {
  const out: Array<DecisionResult | null> = new Array(items.length).fill(null);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (next < items.length) {
      const index = next++;
      try {
        out[index] = await run(items[index]!);
      } catch {
        out[index] = null;
      }
    }
  });
  await Promise.all(workers);
  return out;
}

/** A person corrects a logged decision (used as labelled data and to tune rubrics). */
export async function correctDecision(ctx: PluginContext, companyId: string, decisionId: string, correctedTo: string, userId: string | null): Promise<boolean> {
  const res = await ctx.db.execute(
    `UPDATE ${ns(ctx)}.decisions SET corrected_to = $3, corrected_by = $4, corrected_at = now() WHERE id = $1 AND company_id = $2`,
    [decisionId, companyId, correctedTo, userId],
  );
  return (res.rowCount ?? 0) > 0;
}

/** Accuracy per purpose/question from corrections: share of decisions nobody corrected away. */
export async function decisionStats(ctx: PluginContext, companyId: string, sinceDays = 30) {
  return ctx.db.query<{ purpose: string; question_key: string; total: string; corrected: string; avg_confidence: string }>(
    `SELECT purpose, question_key, count(*)::text AS total,
            count(*) FILTER (WHERE corrected_to IS NOT NULL AND corrected_to <> coalesce(value_text, value_num::text))::text AS corrected,
            round(avg(confidence), 3)::text AS avg_confidence
       FROM ${ns(ctx)}.decisions
      WHERE company_id = $1 AND created_at >= now() - ($2 || ' days')::interval
      GROUP BY purpose, question_key ORDER BY purpose, question_key`,
    [companyId, String(sinceDays)],
  );
}

/** Labelled rows for export (training a self-hosted model later). */
export async function exportLabelledDecisions(ctx: PluginContext, companyId: string, purpose: string) {
  return ctx.db.query<Record<string, unknown>>(
    `SELECT id, subject_kind, subject_id, question_key, value_text, value_num, confidence, corrected_to, model, created_at
       FROM ${ns(ctx)}.decisions WHERE company_id = $1 AND purpose = $2 AND corrected_to IS NOT NULL ORDER BY created_at`,
    [companyId, purpose],
  );
}

/** Bucket an amount for `state` so exact balances never leave the server. */
export function amountBucket(minor: number): string {
  const rands = Math.abs(minor) / 100;
  if (rands < 100) return "under R100";
  if (rands < 1_000) return "R100–R1k";
  if (rands < 10_000) return "R1k–R10k";
  if (rands < 50_000) return "R10k–R50k";
  if (rands < 250_000) return "R50k–R250k";
  return "over R250k";
}

// ---------------------------------------------------------------------------
// Calibrated QA rubric presets (multimodal video / image / ad / screenshot / POP)
// ---------------------------------------------------------------------------

export const DECISION_PRESET_NAMES = ["video-qa", "image-qa", "ad-compliance", "screenshot-qa", "pop-verify"] as const;
export type DecisionPresetName = (typeof DECISION_PRESET_NAMES)[number];

export interface DecisionPreset {
  name: DecisionPresetName;
  description: string;
  /** Question keys where `true` indicates a defect / failure. */
  defectKeys: readonly string[];
  /** Question keys where `true` is required / desired. */
  positiveKeys: readonly string[];
  /** Primary score question key (if any). */
  scoreKey?: string;
  questions: JevQuestions;
}

export const DECISION_PRESETS: Record<DecisionPresetName, DecisionPreset> = {
  "video-qa": {
    name: "video-qa",
    description: "Grade a rendered video for AI visual artifacts, garbled text, flicker, lip-sync drift, audio issues, watermarks, brief adherence, and client readiness.",
    defectKeys: ["visual_artifacts", "garbled_text", "flicker_or_glitch", "lip_sync_off", "audio_defect", "watermark_or_border"],
    positiveKeys: ["matches_brief"],
    scoreKey: "client_ready",
    questions: {
      visual_artifacts: {
        type: "noul",
        instructions: "Does the video have noticeable AI visual artifacts, warped faces/eyes/hands, extra fingers, morphing limbs, or unnatural geometry?",
        criteria: {
          true_description: "Visible anatomical distortion, melting/warping objects, extra limbs/fingers, or unnatural AI glitches.",
          false_description: "Clean, anatomically coherent, natural-looking visuals throughout.",
        },
      },
      garbled_text: {
        type: "noul",
        instructions: "Does the video contain misspelled, gibberish, warped, or unreadable on-screen text or logos?",
        criteria: {
          true_description: "Garbled letters, misspelled brand/headline words, distorted logos, or unreadable captions.",
          false_description: "All on-screen text and logos are crisp and spelled cleanly, or there is no text.",
        },
      },
      flicker_or_glitch: {
        type: "noul",
        instructions: "Does the video suffer from severe flickering, abrupt frame jumps, frozen frames, black flashes, or broken transitions?",
        criteria: {
          true_description: "Noticeable temporal flicker, stuck frames, jump-glitching, or broken cuts.",
          false_description: "Smooth, stable playback and intentional transitions.",
        },
      },
      lip_sync_off: {
        type: "noul",
        instructions: "If a person speaks on camera, is their lip-sync visibly out of sync with the spoken audio?",
        criteria: {
          true_description: "Mouth movement clearly lags, leads, or mismatches the speech, or stays frozen while talking.",
          false_description: "Lip-sync looks natural, or there is no on-camera speaker talking.",
        },
      },
      audio_defect: {
        type: "noul",
        instructions: "Does the video's audio have technical defects such as clipping, heavy static, robotic distortion, or speech abruptly cut off mid-word?",
        criteria: {
          true_description: "Broken, clipped, heavily distorted, or abruptly cut-off audio.",
          false_description: "Clean audio, or a silent clip with no audio issues.",
        },
      },
      watermark_or_border: {
        type: "noul",
        instructions: "Does the video show unwanted stock/AI watermarks, accidental black borders, or awkward cropping that cuts off faces or text?",
        criteria: {
          true_description: "Visible unwanted watermark, accidental letterboxing, or cut-off subject/text.",
          false_description: "Clean framing with no unwanted watermarks or accidental borders.",
        },
      },
      matches_brief: {
        type: "noul",
        instructions: "Does the video accurately match the requested prompt/brief (or look coherent and purposeful if no brief text was supplied)?",
        criteria: {
          true_description: "Clearly delivers the requested subject, style, and message.",
          false_description: "Wrong subject, ignored key instructions, or off-brief.",
        },
      },
      client_ready: {
        type: "score",
        instructions: "Overall, how ready is this video to show a paying agency client?",
        criteria: [
          "Unusable: obvious defects, broken visuals/audio, or wrong subject.",
          "Needs rework: noticeable flaws a client will catch and reject.",
          "Usable with minor blemishes: mostly clean, small imperfections.",
          "Client-ready: clean visuals, smooth motion, sharp copy, and polished feel.",
        ],
      },
    },
  },
  "image-qa": {
    name: "image-qa",
    description: "Grade a generated or edited image for anatomical/visual artifacts, garbled text, watermarks/cropping, brief adherence, and client readiness.",
    defectKeys: ["visual_artifacts", "garbled_text", "watermark_or_crop"],
    positiveKeys: ["matches_brief"],
    scoreKey: "client_ready",
    questions: {
      visual_artifacts: {
        type: "noul",
        instructions: "Does the image have noticeable AI artifacts, warped hands/faces/eyes, melted objects, or impossible geometry?",
        criteria: {
          true_description: "Visible anatomical flaws, warped faces/hands, doubled limbs, or obvious AI glitches.",
          false_description: "Clean, coherent, natural-looking image.",
        },
      },
      garbled_text: {
        type: "noul",
        instructions: "Does the image contain misspelled, gibberish, warped, or unreadable text or logos?",
        criteria: {
          true_description: "Garbled letters, typos, distorted logos, or illegible typography.",
          false_description: "Text and logos are crisp and accurate, or there is no text.",
        },
      },
      watermark_or_crop: {
        type: "noul",
        instructions: "Does the image have unwanted watermarks, severe blur/low resolution, or bad cropping that cuts off a face, product, or headline?",
        criteria: {
          true_description: "Unwanted watermark, blurry/pixelated quality, or clipped subject/headline.",
          false_description: "Sharp, well-framed image with no unwanted watermarks.",
        },
      },
      matches_brief: {
        type: "noul",
        instructions: "Does the image accurately match the requested prompt/brief (or look polished and intentional if no brief was supplied)?",
        criteria: {
          true_description: "Matches the requested subject, setting, and style.",
          false_description: "Misses the subject, key product details, or brief.",
        },
      },
      client_ready: {
        type: "score",
        instructions: "Overall, how ready is this image to deliver to a paying client?",
        criteria: [
          "Unusable: obvious defects or wrong subject.",
          "Needs rework: visible flaws a client will spot.",
          "Usable with minor imperfections.",
          "Client-ready: crisp, on-brief, and polished.",
        ],
      },
    },
  },
  "ad-compliance": {
    name: "ad-compliance",
    description: "Check an ad creative (image/video + copy) for Meta/Google ad policy risk, cluttered text overlay, legibility, CTA clarity, and ad quality.",
    defectKeys: ["policy_violation", "excessive_text", "unreadable_copy"],
    positiveKeys: ["clear_cta"],
    scoreKey: "ad_quality",
    questions: {
      policy_violation: {
        type: "noul",
        instructions: "Does this ad creative or copy risk rejection under Meta or Google Ads policies (misleading guarantees, before/after body claims, personal-attribute callouts, prohibited health/financial claims, or deceptive UI buttons)?",
        criteria: {
          true_description: "Likely policy violation or misleading/prohibited claim.",
          false_description: "Compliant commercial advertising.",
        },
      },
      excessive_text: {
        type: "noul",
        instructions: "Is the visual overcrowded with too much text overlay that hurts readability or feed performance?",
        criteria: {
          true_description: "Wall of text or cluttered overlays covering much of the image/frame.",
          false_description: "Clean, balanced visual with concise text (or none).",
        },
      },
      unreadable_copy: {
        type: "noul",
        instructions: "Is any headline, logo, or CTA text cut off, misspelled, too small, or low-contrast against its background?",
        criteria: {
          true_description: "Poor contrast, tiny/cropped text, or spelling mistakes.",
          false_description: "All text is easy to read on a phone screen.",
        },
      },
      clear_cta: {
        type: "noul",
        instructions: "Does the ad clearly communicate an offer or next step (CTA)?",
        criteria: {
          true_description: "Clear value proposition and obvious next action.",
          false_description: "Unclear what is being offered or what to do next.",
        },
      },
      ad_quality: {
        type: "score",
        instructions: "Rate the overall readiness and thumb-stopping quality of this ad creative.",
        criteria: [
          "Reject: policy risk or visibly broken creative.",
          "Weak: cluttered, unclear message, or amateur layout.",
          "Solid: clean, compliant, and clear.",
          "Strong: scroll-stopping visual, clear CTA, fully compliant.",
        ],
      },
    },
  },
  "screenshot-qa": {
    name: "screenshot-qa",
    description: "Inspect a webpage or app screenshot for broken layout, missing media, contrast/blocking overlays, leftover placeholder copy, and visual polish.",
    defectKeys: ["layout_broken", "broken_media", "unreadable_contrast", "placeholder_left"],
    positiveKeys: [],
    scoreKey: "visual_polish",
    questions: {
      layout_broken: {
        type: "noul",
        instructions: "Does the screenshot show broken layout issues such as overlapping text/elements, clipped headings, horizontal overflow, collapsed columns, or unstyled HTML?",
        criteria: {
          true_description: "Visible overlap, clipping, misalignment, or broken CSS layout.",
          false_description: "Clean, well-aligned layout.",
        },
      },
      broken_media: {
        type: "noul",
        instructions: "Are there broken images, missing icons, empty loading skeletons, raw error banners, or stack traces visible?",
        criteria: {
          true_description: "Broken image icon, missing media box, error toast, or crash screen.",
          false_description: "All media and UI components rendered cleanly.",
        },
      },
      unreadable_contrast: {
        type: "noul",
        instructions: "Is key text illegible due to low contrast, or is a cookie banner/modal obstructing the main content or CTA?",
        criteria: {
          true_description: "Text blends into background or overlay blocks primary content.",
          false_description: "Clear contrast and unobstructed content.",
        },
      },
      placeholder_left: {
        type: "noul",
        instructions: "Is placeholder or debug text visible (e.g. Lorem ipsum, TODO, undefined, NaN, or template dummy copy)?",
        criteria: {
          true_description: "Placeholder text, raw template variables, or NaN/undefined visible.",
          false_description: "Real, finished copy throughout.",
        },
      },
      visual_polish: {
        type: "score",
        instructions: "Rate the overall visual quality and ship-readiness of this screen.",
        criteria: [
          "Broken: visibly broken or unusable.",
          "Rough: noticeable spacing, alignment, or copy issues.",
          "Clean: functional with minor polish opportunities.",
          "Ship-ready: crisp hierarchy, spacing, and visual polish.",
        ],
      },
    },
  },
  "pop-verify": {
    name: "pop-verify",
    description: "Verify a financial PDF or image attachment (Proof of Payment vs tax invoice vs quote, VAT number presence, tampering/phishing check).",
    defectKeys: ["suspicious_or_tampered"],
    positiveKeys: [],
    questions: {
      document_type: {
        type: "choice",
        instructions: "What kind of financial document is this?",
        criteria: {
          proof_of_payment: "Bank EFT confirmation, payment advice, or remittance confirming money was paid.",
          tax_invoice: "A supplier tax invoice requesting payment.",
          quote_or_proforma: "A quote, estimate, or pro-forma invoice (not a final tax invoice or payment).",
          bank_statement: "A periodic bank account statement.",
          receipt: "A till slip or point-of-sale receipt.",
          other: "Anything else.",
        },
      },
      is_proof_of_payment: {
        type: "noul",
        instructions: "Is this a genuine bank Proof of Payment / EFT confirmation?",
        criteria: {
          true_description: "Official bank payment confirmation showing payer, beneficiary, amount, and reference.",
          false_description: "Invoice, quote, statement, or non-payment document.",
        },
      },
      has_vat_number: {
        type: "noul",
        instructions: "Does the document display a VAT registration number?",
        criteria: {
          true_description: "A VAT number is clearly printed on the document.",
          false_description: "No VAT number is shown.",
        },
      },
      suspicious_or_tampered: {
        type: "noul",
        instructions: "Does the document show signs of tampering, edited fonts/alignment around amounts or bank details, phishing links, or fraud?",
        criteria: {
          true_description: "Visual tampering, mismatched typography on totals/account numbers, or phishing cues.",
          false_description: "Consistent, legitimate-looking document.",
        },
      },
    },
  },
};

export function isDecisionPresetName(value: unknown): value is DecisionPresetName {
  return typeof value === "string" && (DECISION_PRESET_NAMES as readonly string[]).includes(value);
}

export interface QaCheckFinding {
  key: string;
  kind: "defect" | "missing_requirement";
  probability: number;
}

export interface QaSummary {
  preset: DecisionPresetName;
  verdict: "pass" | "warn" | "fail";
  failedChecks: QaCheckFinding[];
  warnings: QaCheckFinding[];
  score?: { key: string; value: number; max: number; topLabel?: string };
}

/** Turn raw preset answers into a crisp pass / warn / fail verdict with exact failing checks. */
export function summarizeQaAnswers(presetName: DecisionPresetName, answers: Record<string, JevAnswer>): QaSummary {
  const preset = DECISION_PRESETS[presetName];
  const failedChecks: QaCheckFinding[] = [];
  const warnings: QaCheckFinding[] = [];

  for (const key of preset.defectKeys) {
    const ans = answers[key];
    if (ans?.type === "noul") {
      if (ans.noul >= 0.7) failedChecks.push({ key, kind: "defect", probability: ans.noul });
      else if (ans.noul >= 0.45) warnings.push({ key, kind: "defect", probability: ans.noul });
    }
  }
  for (const key of preset.positiveKeys) {
    const ans = answers[key];
    if (ans?.type === "noul") {
      if (ans.noul < 0.45) failedChecks.push({ key, kind: "missing_requirement", probability: ans.noul });
      else if (ans.noul < 0.7) warnings.push({ key, kind: "missing_requirement", probability: ans.noul });
    }
  }

  let score: QaSummary["score"];
  if (preset.scoreKey) {
    const ans = answers[preset.scoreKey];
    const q = preset.questions[preset.scoreKey];
    if (ans?.type === "score" && q?.type === "score") {
      const max = Math.max(1, q.criteria.length - 1);
      const topIdx = Object.entries(ans.probabilities ?? {}).sort((a, b) => b[1] - a[1])[0]?.[0];
      const topLabel = topIdx != null ? ans.legend?.[topIdx] ?? String(q.criteria[Number(topIdx)] ?? "") : undefined;
      score = { key: preset.scoreKey, value: Math.round(ans.score * 100) / 100, max, ...(topLabel ? { topLabel } : {}) };
      if (ans.score < 1.25 && failedChecks.length === 0) {
        failedChecks.push({ key: preset.scoreKey, kind: "missing_requirement", probability: Math.round((ans.score / max) * 100) / 100 });
      } else if (ans.score < 2.0 && failedChecks.length === 0 && warnings.length === 0) {
        warnings.push({ key: preset.scoreKey, kind: "missing_requirement", probability: Math.round((ans.score / max) * 100) / 100 });
      }
    }
  }

  const verdict: QaSummary["verdict"] = failedChecks.length > 0 ? "fail" : warnings.length > 0 ? "warn" : "pass";
  return { preset: presetName, verdict, failedChecks, warnings, ...(score ? { score } : {}) };
}
