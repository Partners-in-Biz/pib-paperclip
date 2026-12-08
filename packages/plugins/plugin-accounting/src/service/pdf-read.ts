/**
 * PDF pre-read (PAR-16199 T3a). Job `pdf-read` (every 2 min) claims one queued PDF and skims it with one blocking
 * Gemini call; job `gemini-sweep` (every 10 min) deletes this plugin's stale uploads and applies the draft retention.
 *
 * One tick: claim the row (before any upload or spend), read the switch and the key, load the bytes, paid-tier
 * canary, reserve spend, upload, ONE call, delete the file in the same tick, settle. A throwing read of the switch,
 * the key, the canary or the spend state makes no Gemini call and counts no attempt. The statement text is untrusted
 * data: it only ever becomes a draft CSV that `import-statement` checks again. A skim that fails the checks (or has a scan page) stays `reading` and is claimed once more: that tick zooms
 * (`page_image` at `high`) on the failing pages only, merges, checks again, and the row is `drafted` or `failed`.
 */
import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import {
  GEMINI_HYDROGEN_RATES, SecretResolver, documentPart, geminiFileDisplayName, geminiFilePrefix, geminiInteract, geminiReserveMicroUsd,
  geminiUsageMicroUsd, paidTierCanary, readConfig, releaseGeminiSpend, reserveGeminiSpend, settleGeminiSpend, sweepGeminiFiles, withGeminiFile,
  type GeminiConn, type GeminiFetch, type GeminiReservation,
} from "@partnersinbiz/pib-plugin-kit";
import * as db from "../db.js";
import { checkSkim, MAX_DRAFT_BYTES, MAX_PREREAD_PAGES, MAX_ZOOM_PAGES, mergeZoom, parseSkim, pdfPageCount, SKIM_PROMPT, SKIM_SCHEMA, skimBudget, skimToCsv, zoomBudget, zoomPages, ZOOM_PROMPT, type Skim, type SkimChecks } from "../domain/pdf-skim.js";
import { errorMessage } from "./common.js";
import { statementSource } from "./bank.js";

export const PDF_READ_MODEL = "gemini-4-hydrogen";
export const PDF_READ_PLUGIN = "accounting";
/** Plan row 3: USD 2 a UTC month, USD 0.50 a UTC day, one company at most 60% of the day. */
export const ACCOUNTING_GEMINI_CAPS = { monthCapMicroUsd: 2_000_000, dayCapMicroUsd: 500_000, companyShare: 0.6 };
export const CLAIM_SECONDS = 280;
export const TICK_DEADLINE_MS = 240_000;
export const BACKOFF_MINUTES = [2, 10, 30];
export const MAX_ATTEMPTS = 3;
const SAFETY_MS = 20_000;
const MIN_LEFT_MS = 60_000;
const REQUEST_MS = 200_000;
const MINUTE = 60_000;

export interface PdfReadDeps {
  clock?: () => number;
  fetchImpl?: GeminiFetch;
  /** The company's Gemini key (the kit's Decisions order: `jev.apiKey`, then `gemini.apiKey`). May throw. */
  resolveKey?: (ctx: PluginContext, companyId: string, raw: Record<string, unknown>) => Promise<string | undefined>;
  loadBytes?: (ctx: PluginContext, companyId: string, objectKey: string) => Promise<Uint8Array>;
}

export type PdfReadTick = { outcome: "idle" } | { outcome: "deferred" | "drafted" | "skimmed" | "retry" | "failed"; reason: string };

export async function geminiKeyFor(ctx: PluginContext, companyId: string, raw: Record<string, unknown>): Promise<string | undefined> {
  const secrets = new SecretResolver(ctx, companyId, raw);
  return (await secrets.get("jev.apiKey")) ?? (await secrets.get("gemini.apiKey"));
}

const loadStatementBytes = async (ctx: PluginContext, companyId: string, objectKey: string) => (await statementSource(ctx, companyId, { objectKey })).bytes;

const nextUtc = (now: number, unit: "day" | "month") => {
  const d = new Date(now);
  return unit === "day" ? Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) : Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
};

/** Kit events carry numbers and constant codes only. Routine ones go to debug. */
const logTo = (ctx: PluginContext): GeminiConn["log"] => (event, fields) =>
  /\.(uploaded|swept)$/.test(event) ? ctx.logger.debug(event, fields) : ctx.logger.warn(event, fields);

export async function runPdfReadTick(ctx: PluginContext, deps: PdfReadDeps = {}): Promise<PdfReadTick> {
  const clock = deps.clock ?? Date.now;
  const fetchImpl: GeminiFetch = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const deadline = clock() + TICK_DEADLINE_MS;
  const left = () => deadline - clock() - SAFETY_MS;

  let row: db.PdfReadRow | null;
  try {
    row = await db.claimPdfRead(ctx.db, randomUUID(), CLAIM_SECONDS);
  } catch (error) {
    ctx.logger.warn("pdf-read: claim failed", { error: errorMessage(error) });
    return { outcome: "idle" };
  }
  if (!row) return { outcome: "idle" };
  const claimed = row;
  // A row skimmed and waiting for its one zoom: the skim and its checks are in `checks`.
  const { skim: storedSkim, ...skimChecks } = (claimed.status === "reading" && claimed.checks ? claimed.checks : {}) as { skim?: Skim } & Record<string, unknown>;
  const stored: Skim | null = storedSkim && Array.isArray(storedSkim.rows) ? storedSkim : null;
  const base = stored ? skimChecks : {};
  const finish = (patch: db.PdfReadPatch) => db.finishPdfRead(ctx.db, claimed, patch).catch(() => false);
  /** Nothing was sent or charged and it is not the file's fault: try again later, no attempt counted. */
  const defer = async (minutes: number, reason: string): Promise<PdfReadTick> => {
    await finish({ retryInMinutes: minutes });
    return { outcome: "deferred", reason };
  };
  /** The file's own failure: back off 2, 10, 30 min; the third one hands the file back to the agent. */
  const fail = async (reason: string, extra: Partial<db.PdfReadPatch> = {}): Promise<PdfReadTick> => {
    const n = claimed.attempts + 1;
    if (n >= MAX_ATTEMPTS) {
      await finish({ ...extra, status: "failed", attempt: true, checks: { ...base, note: reason } });
      return { outcome: "failed", reason };
    }
    await finish({ ...extra, attempt: true, retryInMinutes: BACKOFF_MINUTES[n - 1] ?? 30 });
    return { outcome: "retry", reason };
  };
  /** A failure we must not retry (the charge may have happened, or the file is not eligible): the agent reads it itself. */
  const giveUp = async (reason: string, extra: Partial<db.PdfReadPatch> = {}): Promise<PdfReadTick> => {
    await finish({ ...extra, status: "failed", attempt: true, checks: { ...base, note: reason } });
    return { outcome: "failed", reason };
  };

  // 1. The switch and the key. A throwing read, a switch that is off or no key: no call, no attempt.
  let raw: Record<string, unknown>;
  let apiKey: string | undefined;
  try {
    raw = await readConfig(ctx, claimed.companyId);
    if (raw.pdfPreRead !== true) return defer(10, "pdfPreRead is off");
    apiKey = await (deps.resolveKey ?? geminiKeyFor)(ctx, claimed.companyId, raw);
  } catch {
    return defer(10, "switch or key unreadable");
  }
  if (!apiKey) return defer(60, "no Gemini key");
  const key = apiKey;
  const conn = (ms: number): GeminiConn => ({ apiKey: key, fetchImpl, now: clock, log: logTo(ctx), timeoutMs: Math.max(1, Math.min(ms, left())) });

  // 2. The bytes, as `statementSource` loads them, and the page limit.
  let bytes: Uint8Array;
  try {
    bytes = await (deps.loadBytes ?? loadStatementBytes)(ctx, claimed.companyId, claimed.objectKey);
  } catch (error) {
    return fail(`file unreadable: ${errorMessage(error)}`.slice(0, 200));
  }
  const pages = pdfPageCount(bytes);
  if (pages < 1) return giveUp("page count unreadable");
  if (pages > MAX_PREREAD_PAGES) return giveUp("too long for pre-read", { pages });
  let plan: number[] | null = null;
  if (stored) {
    plan = zoomPages(stored, skimChecks as unknown as SkimChecks, pages);
    if (!plan || plan.length > MAX_ZOOM_PAGES) return giveUp(plan ? `${plan.length} pages to zoom, over ${MAX_ZOOM_PAGES}` : "nothing to zoom", { pages });
  }
  if (left() < MIN_LEFT_MS) return defer(0, "tick deadline");

  // 3. The paid-tier canary, then the spend reservation. A failed canary or a cap hit waits; it is not an attempt.
  const paid = await paidTierCanary(ctx, key, { fetchImpl, now: clock, log: logTo(ctx) }).catch(() => false);
  if (!paid) return defer(60, "Gemini key not on the paid tier");
  const budget = plan ? zoomBudget(plan.length) : skimBudget(pages);
  const reserved = await reserveGeminiSpend(ctx, {
    companyId: claimed.companyId,
    amount: geminiReserveMicroUsd(GEMINI_HYDROGEN_RATES, budget.inputTokens, budget.maxOutputTokens),
    caps: ACCOUNTING_GEMINI_CAPS,
    now: new Date(clock()),
  }).catch(() => ({ ok: false as const, reason: "state_error" as const }));
  if (!reserved.ok) {
    if (reserved.reason === "budget_month") return defer(Math.ceil((nextUtc(clock(), "month") - clock()) / MINUTE), "Gemini month cap reached");
    if (reserved.reason === "budget_day" || reserved.reason === "budget_company") return defer(Math.ceil((nextUtc(clock(), "day") - clock()) / MINUTE), `Gemini ${reserved.reason}`);
    return defer(10, "Gemini spend state unreadable");
  }
  const reservation: GeminiReservation = reserved.reservation;
  if (left() < MIN_LEFT_MS) {
    await releaseGeminiSpend(ctx, reservation, { charged: "no" });
    return defer(0, "tick deadline");
  }

  // 4. Upload, ONE call, delete (inside withGeminiFile's finally).
  let called = false;
  let outcome: Awaited<ReturnType<typeof geminiInteract>>;
  try {
    outcome = await withGeminiFile(
      { ...conn(120_000), bytes: bytes as Uint8Array<ArrayBuffer>, mimeType: "application/pdf", displayName: geminiFileDisplayName(PDF_READ_PLUGIN, claimed.companyId), deadline: clock() + left() },
      async (file) => {
        called = true;
        return geminiInteract({
          ...conn(Math.min(REQUEST_MS, left())),
          model: PDF_READ_MODEL,
          input: [
            { type: "text", text: plan ? ZOOM_PROMPT(plan, stored!) : SKIM_PROMPT },
            ...(plan
              ? plan.map((p) => documentPart(file.uri, file.mimeType || "application/pdf", { startPage: p, endPage: p, layers: ["page_image"], resolution: "high" }))
              : [documentPart(file.uri, file.mimeType || "application/pdf", { layers: ["page_text"] })]),
          ],
          responseSchema: SKIM_SCHEMA,
          maxOutputTokens: budget.maxOutputTokens,
          thinking: "low",
        });
      },
    );
  } catch (error) {
    if (!called) {
      // The upload failed: nothing reached the model.
      await releaseGeminiSpend(ctx, reservation, { charged: "no" });
      return fail(`upload failed: ${errorMessage(error)}`.slice(0, 200), { pages });
    }
    // The call may have been billed: keep the reservation, and never ask Gemini again for this file.
    return giveUp("Gemini call did not finish", { pages });
  }

  if (!outcome.ok) {
    if (outcome.charged === "no") {
      await releaseGeminiSpend(ctx, reservation, outcome);
      return fail(`Gemini ${outcome.code}`, { pages });
    }
    return giveUp(`Gemini ${outcome.code}`, { pages });
  }
  await settleGeminiSpend(ctx, reservation, geminiUsageMicroUsd(GEMINI_HYDROGEN_RATES, outcome.usage));

  // 5a. Zoom: merge the re-read pages over the skim, check again. One round: the row ends `drafted` or `failed`.
  if (plan) {
    const zoom = parseSkim(withPeriod(outcome.text, stored!));
    if (!zoom) return giveUp("Gemini zoom answer unreadable", { pages });
    const merged = mergeZoom(stored!, zoom, plan, pages);
    const zoomChecks = { ...checkSkim(merged), zoomed: plan };
    const zoomCsv = skimToCsv(merged);
    if (!zoomChecks.passed || new TextEncoder().encode(zoomCsv).byteLength > MAX_DRAFT_BYTES) {
      await finish({ status: "failed", pages, checks: zoomChecks });
      return { outcome: "failed", reason: "checks failed after the zoom" };
    }
    await finish({ status: "drafted", pages, draftCsv: zoomCsv, checks: zoomChecks });
    return { outcome: "drafted", reason: "checks passed after the zoom" };
  }

  // 5. Skim to checks. A skim that fails them stays `reading` with its rows, for the zoom (T3b).
  const skim = parseSkim(outcome.text);
  if (!skim) return fail("Gemini answer unreadable", { pages });
  const checks = checkSkim(skim);
  if (checks.passed && skim.emptyPages.length === 0) {
    const csv = skimToCsv(skim);
    if (new TextEncoder().encode(csv).byteLength > MAX_DRAFT_BYTES) return giveUp("draft over 1 MB", { pages });
    await finish({ status: "drafted", pages, draftCsv: csv, checks });
    return { outcome: "drafted", reason: "checks passed" };
  }
  await finish({ status: "reading", pages, checks: { ...checks, skim } });
  return { outcome: "skimmed", reason: "needs the zoom" };
}

/**
 * Job `gemini-sweep`: per company that queued a PDF lately, with that company's key, deletes this plugin's own-prefix
 * Gemini files older than 10 min. Never throws.
 */
export async function runGeminiSweep(ctx: PluginContext, deps: PdfReadDeps = {}) {
  const clock = deps.clock ?? Date.now;
  const fetchImpl: GeminiFetch = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const deadline = clock() + TICK_DEADLINE_MS;
  const result = { companies: 0, filesDeleted: 0, errors: 0, expired: 0, deleted: 0 };
  // Retention (T3b): drafts not imported in 30 days expire, rows go after 90 days. Needs no key.
  try {
    const kept = await db.retirePdfReads(ctx.db);
    result.expired = kept.expired;
    result.deleted = kept.deleted;
  } catch {
    result.errors += 1;
  }
  let companyIds: string[] = [];
  try {
    companyIds = await db.pdfReadCompanies(ctx.db);
  } catch {
    result.errors += 1;
  }
  for (const companyId of companyIds) {
    if (clock() >= deadline) break;
    try {
      const raw = await readConfig(ctx, companyId);
      const apiKey = await (deps.resolveKey ?? geminiKeyFor)(ctx, companyId, raw);
      if (!apiKey) continue;
      result.companies += 1;
      result.filesDeleted += (await sweepGeminiFiles({ apiKey, fetchImpl, now: clock, log: logTo(ctx), timeoutMs: 20_000, prefix: geminiFilePrefix(PDF_READ_PLUGIN, companyId), deadline })).deleted;
    } catch {
      result.errors += 1;
    }
  }
  return result;
}

/** The zoom shows only some pages, so the printed period (page 1) may be missing from its reply: fall back to the skim's. */
function withPeriod(text: string, skim: Skim): string {
  try {
    const o = JSON.parse(text) as Record<string, any>;
    const ok = (d: unknown) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d);
    if (o && typeof o === "object" && !(ok(o.period?.start) && ok(o.period?.end))) o.period = { start: skim.periodStart, end: skim.periodEnd };
    return JSON.stringify(o);
  } catch {
    return text;
  }
}
