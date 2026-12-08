/**
 * Telephony spend in the company's finance ledger (PAR-16296, plan PAR-16281 Stage 6).
 *
 * Ended calls, transcribed recordings and summarised recordings are each sent once through `ctx.finance.recordEvent`
 * by the kit's finance outbox, from their own job (`sync-finance`): calls and the media pipeline never wait on the host
 * call and never fail with it. Every amount is an estimate: duration x a per-minute rate from the Telephony settings
 * (defaults in settings.ts), read when the row is sent. A row already sent is never touched, so a later rate change only
 * prices later rows. The payload is built from stored columns plus that rate; the key makes a replay idempotent.
 *
 * Inbound calls are stored with user_id 'unknown': sent as null, they land in Unattributed.
 *
 * A row the host keeps rejecting is parked after 5 attempts (PAR-16727); a recording counts its transcript and summary
 * attempts apart. Companies are visited in id order, page by page, within a time budget (`forEachFinanceCompany`).
 */
import type { PluginContext, PluginFinanceEventInput } from "@paperclipai/plugin-sdk";
import { forEachFinanceCompany, runFinanceOutbox } from "@partnersinbiz/pib-plugin-kit";
import { NAMESPACE } from "./namespace.js";
import { readSettings } from "./settings.js";

const ns = (name: string) => `${NAMESPACE}.${name}`;

export interface FinanceRates {
  callCentsPerMinute: number;
  transcribeCentsPerMinute: number;
  summaryCentsPerMinute: number;
}

export interface CallFinanceRow extends Record<string, unknown> {
  id: string;
  company_id: string;
  call_sid: string;
  user_id: string;
  direction: string;
  duration_s: unknown;
  created_at: unknown;
}

export interface RecordingFinanceRow extends Record<string, unknown> {
  id: string;
  company_id: string;
  recording_sid: string;
  call_sid: string;
  user_id: string | null;
  duration_s: unknown;
  created_at: unknown;
  /** From tel_transcripts; `gemini` rows carry the settled cost (PAR-16199 T2b). */
  provider?: string | null;
  cost_micro_usd?: unknown;
  cost_settled?: unknown;
}

/** The stored user, or null for inbound calls ('unknown') and missing values. */
export function financeUser(userId: unknown): string | null {
  if (typeof userId !== "string") return null;
  const v = userId.trim();
  return v && v !== "unknown" ? v : null;
}

const cents = (durationS: unknown, perMinute: number): number => Number(((Math.max(0, Number(durationS)) / 60) * perMinute).toFixed(4));
const iso = (v: unknown) => new Date(v as string | number | Date).toISOString();

/** One ended call as a finance event. Pure: same row and rate in, same event out. */
export function callEvent(row: CallFinanceRow, rates: FinanceRates): PluginFinanceEventInput {
  return {
    companyId: row.company_id,
    idempotencyKey: `tel:call:${row.call_sid}`,
    eventKind: "inference_charge",
    direction: "debit",
    biller: "twilio",
    amountCents: cents(row.duration_s, rates.callCentsPerMinute),
    currency: "USD",
    estimated: true,
    occurredAt: iso(row.created_at),
    responsibleUserId: financeUser(row.user_id),
    metadataJson: { category: "tel_call", callSid: row.call_sid, direction: row.direction, durationS: Number(row.duration_s) },
  };
}

function recordingEvent(row: RecordingFinanceRow, category: "tel_transcribe" | "tel_summary", biller: string, perMinute: number): PluginFinanceEventInput {
  return {
    companyId: row.company_id,
    idempotencyKey: `${category === "tel_transcribe" ? "tel:transcribe" : "tel:summary"}:${row.recording_sid}`,
    eventKind: "inference_charge",
    direction: "debit",
    biller,
    amountCents: cents(row.duration_s, perMinute),
    currency: "USD",
    estimated: true,
    occurredAt: iso(row.created_at),
    responsibleUserId: financeUser(row.user_id),
    metadataJson: { category, callSid: row.call_sid, recordingSid: row.recording_sid, durationS: Number(row.duration_s) },
  };
}

/** Deepgram: duration x rate. Gemini: biller `google` (as plugin-voice) with the settled cost (1 cent = 10,000 micro-USD). */
export function transcribeEvent(row: RecordingFinanceRow, rates: FinanceRates): PluginFinanceEventInput {
  const event = recordingEvent(row, "tel_transcribe", "deepgram", rates.transcribeCentsPerMinute);
  const micro = Number(row.cost_micro_usd);
  if (row.provider !== "gemini" || row.cost_micro_usd == null || !Number.isFinite(micro) || micro < 0) return event;
  return {
    ...event,
    biller: "google",
    amountCents: Number((micro / 10_000).toFixed(4)),
    estimated: row.cost_settled !== true && row.cost_settled !== "true",
    metadataJson: { ...event.metadataJson, provider: "gemini", model: "gemini-4-hydrogen", costMicroUsd: micro },
  };
}
export const summaryEvent = (row: RecordingFinanceRow, rates: FinanceRates) => recordingEvent(row, "tel_summary", "anthropic", rates.summaryCentsPerMinute);

const CALL_SELECT = "id, company_id, call_sid, user_id, direction, duration_s, created_at";
const REC_SELECT =
  "r.id, COALESCE(r.company_id::text, c.company_id) AS company_id, r.recording_sid, r.call_sid, c.user_id, c.duration_s, r.created_at, t.provider, t.next_actions->>'costMicroUsd' AS cost_micro_usd, t.next_actions->>'costSettled' AS cost_settled";
const REC_FROM = () => `${ns("tel_recordings")} r JOIN ${ns("tel_calls")} c ON c.call_sid = r.call_sid LEFT JOIN ${ns("tel_transcripts")} t ON t.recording_id = r.id`;

/** One tick of the finance job: never throws. Returns how many rows were sent. */
export async function syncFinance(ctx: PluginContext): Promise<{ sent: number }> {
  let sent = 0;
  try {
    const state = await ctx.db.query<{ cutover: unknown }>(`SELECT cutover FROM ${ns("finance_emit_state")} WHERE id = 1`);
    const cutover = state[0]?.cutover;
    if (!cutover) return { sent }; // no cutover, no emitting: never send history
    const cutoverIso = iso(cutover);
    await forEachFinanceCompany({
      name: "telephony",
      page: async (after, limit) =>
        (
          await ctx.db.query<{ company_id: string }>(
            `SELECT company_id FROM (
               SELECT company_id FROM ${ns("tel_calls")} WHERE finance_synced_at IS NULL AND created_at >= $1::timestamptz AND ended_at IS NOT NULL AND duration_s > 0
               UNION
               SELECT COALESCE(r.company_id::text, c.company_id) AS company_id FROM ${REC_FROM()}
                 WHERE (r.finance_synced_at IS NULL OR r.finance_summary_synced_at IS NULL) AND r.created_at >= $1::timestamptz AND r.state IN ('transcribed', 'summarised', 'noted') AND c.duration_s > 0
             ) x WHERE company_id IS NOT NULL AND company_id > $2 ORDER BY company_id LIMIT ${limit}`,
            [cutoverIso, after],
          )
        ).map((c) => c.company_id),
      visit: async (companyId) => {
        try {
          const s = await readSettings(ctx, companyId);
          const rates: FinanceRates = { callCentsPerMinute: s.callCentsPerMinute, transcribeCentsPerMinute: s.transcribeCentsPerMinute, summaryCentsPerMinute: s.summaryCentsPerMinute };
          const calls = await runFinanceOutbox<CallFinanceRow>(ctx, {
            name: `tel-call:${companyId}`,
            cutover: cutoverIso,
            table: ns("tel_calls"),
            keys: ["id"],
            from: ns("tel_calls"),
            select: CALL_SELECT,
            extraWhere: "company_id = $2 AND ended_at IS NOT NULL AND duration_s > 0",
            extraParams: [companyId],
            toEvent: (row) => callEvent(row, rates),
          });
          const recordingBase = {
            cutover: cutoverIso,
            table: ns("tel_recordings"),
            keys: ["id"],
            from: REC_FROM(),
            alias: "r",
            select: REC_SELECT,
            extraParams: [companyId],
          };
          const transcripts = await runFinanceOutbox<RecordingFinanceRow>(ctx, {
            ...recordingBase,
            name: `tel-transcribe:${companyId}`,
            extraWhere: "COALESCE(r.company_id::text, c.company_id) = $2 AND c.duration_s > 0 AND r.state IN ('transcribed', 'summarised', 'noted')",
            toEvent: (row) => transcribeEvent(row, rates),
          });
          const summaries = await runFinanceOutbox<RecordingFinanceRow>(ctx, {
            ...recordingBase,
            name: `tel-summary:${companyId}`,
            syncedColumn: "finance_summary_synced_at",
            attemptsColumn: "finance_summary_attempts",
            errorColumn: "finance_summary_error",
            extraWhere: "COALESCE(r.company_id::text, c.company_id) = $2 AND c.duration_s > 0 AND r.state IN ('summarised', 'noted')",
            toEvent: (row) => summaryEvent(row, rates),
          });
          sent += calls.sent + transcripts.sent + summaries.sent;
        } catch (error) {
          ctx.logger.warn("Telephony finance sync failed for a company", { companyId, error: error instanceof Error ? error.message : String(error) });
        }
      },
    });
  } catch (error) {
    ctx.logger.warn("Telephony finance sync failed", { error: error instanceof Error ? error.message : String(error) });
  }
  return { sent };
}
