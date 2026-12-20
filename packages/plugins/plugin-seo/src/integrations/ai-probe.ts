/**
 * Search-grounded AI visibility probes for `probe-ai-visibility`.
 *
 * Calls configured third-party search-grounded LLM endpoints (Gemini with Google Search
 * grounding, OpenAI Responses with web_search_preview, Perplexity Sonar). Unconfigured
 * engines return `{ status: "unconfigured" }` and NEVER fabricate mentions or citations.
 */
import type { PluginContext, PluginFinanceEventInput } from "@paperclipai/plugin-sdk";
import { geminiReserveMicroUsd, geminiUsageMicroUsd, releaseGeminiSpend, reserveGeminiSpend, settleGeminiSpend, type GeminiRates } from "@partnersinbiz/pib-plugin-kit";
import { mentionsBrand } from "../checks/geo.js";
import type { AiEngine } from "../engine/geo.js";
import type { FetchLike } from "./google.js";

export type ProbeEngine = "gemini" | "openai" | "perplexity";
export const PROBE_ENGINES: readonly ProbeEngine[] = ["gemini", "openai", "perplexity"] as const;

/**
 * Gemini probe spend cap (PAR-17829 T3), kit namespace `gemini-probe-spend`, instance-wide: USD 1 a UTC month and
 * USD 0.40 a UTC day. gemini-2.5-flash paid-tier rates, Google's published price list: input USD 0.30 and output
 * (thinking included) USD 2.50 per 1M tokens, grounded prompts USD 35 per 1,000. (ai.google.dev/gemini-api/docs/pricing
 * no longer lists 2.5 Flash on 2026-12-20; these are the figures it carried.) Nothing here is billed to a client.
 */
export const PROBE_SPEND_NAMESPACE = "gemini-probe-spend";
export const PROBE_MONTH_CAP_MICRO_USD = 1_000_000;
export const PROBE_DAY_CAP_MICRO_USD = 400_000;
export const GEMINI_FLASH_RATES: GeminiRates = { inputMicroUsdPerToken: 0.3, outputMicroUsdPerToken: 2.5 };
/** USD 35 per 1,000 grounded prompts, counted on every call (the free daily allowance is not assumed). */
export const GEMINI_GROUNDING_MICRO_USD = 35_000;
/** No `maxOutputTokens` is sent, so the model's own ceiling is the worst case. */
export const GEMINI_FLASH_MAX_OUTPUT_TOKENS = 65_536;

/** Worst case for one probe: about queryChars/2 input tokens, the full output ceiling, and the grounding fee. */
export const probeReserveMicroUsd = (query: string): number =>
  geminiReserveMicroUsd(GEMINI_FLASH_RATES, Math.ceil(query.length / 2), GEMINI_FLASH_MAX_OUTPUT_TOKENS) + GEMINI_GROUNDING_MICRO_USD;

/**
 * What a probe needs to spend on Gemini. `refused` is shared by every call of one loop: once one Gemini query is
 * refused, the rest of that loop's Gemini queries are refused without asking again.
 */
export interface ProbeSpend {
  ctx: Pick<PluginContext, "state">;
  companyId: string;
  refused?: string;
}

/** gpt-4o-mini rates, OpenAI's published price list: input USD 0.15 and output USD 0.60 per 1M tokens (tokens only; the web-search tool-call fee is not counted). */
export const OPENAI_MINI_RATES: GeminiRates = { inputMicroUsdPerToken: 0.15, outputMicroUsdPerToken: 0.6 };

/**
 * Where a probe's cost goes in the finance ledger (PAR-21592, plan PAR-21483 T4). Optional: without it a probe writes
 * nothing. `probeRunId` and `occurredAt` are fixed by the caller, so a re-send is the same receipt (`created:false`).
 */
export interface ProbeFinance {
  ctx: Pick<PluginContext, "finance" | "logger">;
  companyId: string;
  probeRunId: string;
  /** The client's linked project from `resolveClientProjectId`, or null. */
  projectId: string | null;
  occurredAt: string;
}

/** One finance event for a probe response that reported usage. A failed write never fails the probe. */
async function recordProbeFinance(
  finance: ProbeFinance | undefined,
  engine: "gemini" | "openai",
  microUsd: number | null,
  model: string,
): Promise<void> {
  if (!finance || microUsd === null || !Number.isFinite(microUsd) || microUsd < 0) return;
  const event: PluginFinanceEventInput = {
    companyId: finance.companyId,
    idempotencyKey: `seo-probe:${finance.probeRunId}:${engine}`,
    eventKind: "inference_charge",
    direction: "debit",
    biller: engine === "gemini" ? "google" : "openai",
    amountCents: (microUsd / 10_000).toFixed(4),
    currency: "USD",
    estimated: true,
    occurredAt: finance.occurredAt,
    projectId: finance.projectId,
    model,
    metadataJson: { category: "seo_probe", engine, probeRunId: finance.probeRunId },
  };
  try {
    await finance.ctx.finance.recordEvent(event);
  } catch (error) {
    finance.ctx.logger?.warn?.("seo probe finance event not recorded", { engine, error: error instanceof Error ? error.message : String(error) });
  }
}

export interface ProbeKeys {
  geminiApiKey?: string;
  openaiApiKey?: string;
  perplexityApiKey?: string;
}

export interface ProbeQueryResult {
  query: string;
  engine: AiEngine;
  provider: ProbeEngine;
  status: "ok" | "unconfigured" | "error";
  mentioned: boolean;
  cited: boolean;
  citedUrls: string[];
  uncitedSources: string[];
  competitors: string[];
  evidence: string | null;
  error?: string;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}

function extractUrlsFromText(text: string): string[] {
  const matches = text.match(/https?:\/\/[^\s)>"'\]]+/gi) ?? [];
  return [...new Set(matches.map((u) => u.replace(/[.,;!?]+$/, "")))].slice(0, 15);
}

function evidenceSnippet(text: string, brandNames: string[]): string | null {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return null;
  for (const name of brandNames) {
    const idx = clean.toLowerCase().indexOf(name.toLowerCase());
    if (idx >= 0) {
      const start = Math.max(0, idx - 80);
      return clean.slice(start, start + 340).trim();
    }
  }
  return clean.slice(0, 340).trim();
}

function extractCompetitors(text: string, knownCompetitors: string[]): string[] {
  const lower = text.toLowerCase();
  return [...new Set(knownCompetitors.filter((c) => c.trim().length >= 3 && lower.includes(c.trim().toLowerCase())))].slice(0, 10);
}

async function timedJson(fetchImpl: FetchLike, url: string, init: RequestInit, timeoutMs = 20_000): Promise<{ ok: boolean; status: number; json: Record<string, unknown>; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      const parsed = text ? JSON.parse(text) : {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
    } catch {
      json = {};
    }
    return { ok: res.ok, status: res.status, json, text };
  } finally {
    clearTimeout(timer);
  }
}

export interface GeminiProbeUsage {
  inputTokens: number;
  outputTokens: number;
  thoughtTokens: number;
}

export async function probeGemini(fetchImpl: FetchLike, apiKey: string, query: string): Promise<{ text: string; urls: string[]; usage: GeminiProbeUsage | null }> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`;
  const res = await timedJson(fetchImpl, url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: query }] }],
      tools: [{ google_search: {} }],
    }),
  });
  if (!res.ok) throw new Error(`Gemini HTTP ${res.status}: ${res.text.slice(0, 160)}`);
  const candidates = Array.isArray(res.json.candidates) ? res.json.candidates : [];
  const first = (candidates[0] ?? {}) as Record<string, unknown>;
  const content = (first.content ?? {}) as Record<string, unknown>;
  const parts = Array.isArray(content.parts) ? content.parts : [];
  const text = parts.map((p) => (typeof (p as { text?: unknown }).text === "string" ? (p as { text: string }).text : "")).join(" ").trim();
  const meta = (first.groundingMetadata ?? {}) as Record<string, unknown>;
  const chunks = Array.isArray(meta.groundingChunks) ? meta.groundingChunks : [];
  const groundedUrls = chunks
    .map((c) => ((c as { web?: { uri?: unknown } }).web?.uri ?? ""))
    .filter((u): u is string => typeof u === "string" && /^https?:\/\//i.test(u));
  const um = res.json.usageMetadata as Record<string, unknown> | undefined;
  const usage: GeminiProbeUsage | null =
    um && typeof um.promptTokenCount === "number" && typeof um.candidatesTokenCount === "number"
      ? { inputTokens: um.promptTokenCount, outputTokens: um.candidatesTokenCount, thoughtTokens: typeof um.thoughtsTokenCount === "number" ? um.thoughtsTokenCount : 0 }
      : null;
  return { text, urls: [...new Set([...groundedUrls, ...extractUrlsFromText(text)])].slice(0, 15), usage };
}

export async function probeOpenAi(fetchImpl: FetchLike, apiKey: string, query: string): Promise<{ text: string; urls: string[]; usage: GeminiProbeUsage | null }> {
  const res = await timedJson(fetchImpl, "https://api.openai.com/v1/responses", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
    body: JSON.stringify({
      model: "gpt-4o-mini",
      tools: [{ type: "web_search_preview" }],
      input: query,
    }),
  });
  if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}: ${res.text.slice(0, 160)}`);
  const output = Array.isArray(res.json.output) ? res.json.output : [];
  const texts: string[] = [];
  const urls: string[] = [];
  if (typeof res.json.output_text === "string") texts.push(res.json.output_text);
  for (const item of output) {
    const rec = item as Record<string, unknown>;
    const content = Array.isArray(rec.content) ? rec.content : [];
    for (const part of content) {
      const p = part as Record<string, unknown>;
      if (typeof p.text === "string") texts.push(p.text);
      const annotations = Array.isArray(p.annotations) ? p.annotations : [];
      for (const ann of annotations) {
        const u = (ann as { url?: unknown }).url;
        if (typeof u === "string" && /^https?:\/\//i.test(u)) urls.push(u);
      }
    }
  }
  const text = texts.join(" ").trim();
  const u = res.json.usage as Record<string, unknown> | undefined;
  const usage: GeminiProbeUsage | null =
    u && typeof u.input_tokens === "number" && typeof u.output_tokens === "number"
      ? { inputTokens: u.input_tokens, outputTokens: u.output_tokens, thoughtTokens: 0 }
      : null;
  return { text, urls: [...new Set([...urls, ...extractUrlsFromText(text)])].slice(0, 15), usage };
}

export async function probePerplexity(fetchImpl: FetchLike, apiKey: string, query: string): Promise<{ text: string; urls: string[] }> {
  const res = await timedJson(fetchImpl, "https://api.perplexity.ai/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
    body: JSON.stringify({
      model: "sonar",
      messages: [{ role: "user", content: query }],
    }),
  });
  if (!res.ok) throw new Error(`Perplexity HTTP ${res.status}: ${res.text.slice(0, 160)}`);
  const choices = Array.isArray(res.json.choices) ? res.json.choices : [];
  const msg = ((choices[0] as { message?: { content?: unknown } } | undefined)?.message?.content ?? "") as string;
  const citations = Array.isArray(res.json.citations) ? res.json.citations.filter((u): u is string => typeof u === "string" && /^https?:\/\//i.test(u)) : [];
  const text = String(msg).trim();
  return { text, urls: [...new Set([...citations, ...extractUrlsFromText(text)])].slice(0, 15) };
}

export async function runVisibilityProbe(
  fetchImpl: FetchLike,
  input: {
    provider: ProbeEngine;
    query: string;
    siteHost: string;
    brandNames: string[];
    knownCompetitors: string[];
    keys: ProbeKeys;
    spend: ProbeSpend;
    finance?: ProbeFinance;
  },
): Promise<ProbeQueryResult> {
  const engine: AiEngine = input.provider === "openai" ? "chatgpt" : input.provider;
  const apiKey =
    input.provider === "gemini"
      ? input.keys.geminiApiKey
      : input.provider === "openai"
        ? input.keys.openaiApiKey
        : input.keys.perplexityApiKey;
  if (!apiKey) {
    return {
      query: input.query,
      engine,
      provider: input.provider,
      status: "unconfigured",
      mentioned: false,
      cited: false,
      citedUrls: [],
      uncitedSources: [],
      competitors: [],
      evidence: null,
    };
  }
  const failed = (message: string): ProbeQueryResult => ({
    query: input.query,
    engine,
    provider: input.provider,
    status: "error",
    mentioned: false,
    cited: false,
    citedUrls: [],
    uncitedSources: [],
    competitors: [],
    evidence: null,
    error: message,
  });
  // Gemini only: reserve before the call, so a capped probe makes no request at all.
  let reservation: Extract<Awaited<ReturnType<typeof reserveGeminiSpend>>, { ok: true }>["reservation"] | null = null;
  if (input.provider === "gemini") {
    if (input.spend.refused) return failed(input.spend.refused);
    const reserved = await reserveGeminiSpend(input.spend.ctx, {
      companyId: input.spend.companyId,
      amount: probeReserveMicroUsd(input.query),
      caps: { monthCapMicroUsd: PROBE_MONTH_CAP_MICRO_USD, dayCapMicroUsd: PROBE_DAY_CAP_MICRO_USD, companyShare: 1 },
      namespace: PROBE_SPEND_NAMESPACE,
    });
    if (!reserved.ok) {
      const message =
        reserved.reason === "budget_month"
          ? "Gemini probe budget used up (month)"
          : reserved.reason === "budget_day" || reserved.reason === "budget_company"
            ? "Gemini probe budget used up (day)"
            : "Gemini probe budget unavailable";
      input.spend.refused = message;
      return failed(message);
    }
    reservation = reserved.reservation;
  }
  try {
    const raw =
      input.provider === "gemini"
        ? await probeGemini(fetchImpl, apiKey, input.query)
        : input.provider === "openai"
          ? await probeOpenAi(fetchImpl, apiKey, input.query)
          : await probePerplexity(fetchImpl, apiKey, input.query);
    if (reservation && "usage" in raw && (raw.usage === null || typeof raw.usage === "object")) {
      // Tokens x rate plus the grounding fee; no usageMetadata keeps the reservation.
      const tokens = geminiUsageMicroUsd(GEMINI_FLASH_RATES, raw.usage as GeminiProbeUsage | null);
      await settleGeminiSpend(input.spend.ctx, reservation, tokens === null ? null : tokens + GEMINI_GROUNDING_MICRO_USD);
      await recordProbeFinance(input.finance, "gemini", tokens === null ? null : tokens + GEMINI_GROUNDING_MICRO_USD, "gemini-2.5-flash");
    } else if (input.provider === "openai" && "usage" in raw) {
      await recordProbeFinance(input.finance, "openai", geminiUsageMicroUsd(OPENAI_MINI_RATES, raw.usage as GeminiProbeUsage | null), "gpt-4o-mini");
    }
    const mentioned = mentionsBrand(raw.text, input.brandNames);
    const ownUrls = raw.urls.filter((u) => {
      const h = hostOf(u);
      return Boolean(h && input.siteHost && (h === input.siteHost || h.endsWith(`.${input.siteHost}`)));
    });
    const cited = ownUrls.length > 0;
    const thirdPartyUrls = raw.urls.filter((u) => !ownUrls.includes(u));
    const competitors = extractCompetitors(raw.text, input.knownCompetitors);
    return {
      query: input.query,
      engine,
      provider: input.provider,
      status: "ok",
      mentioned,
      cited,
      citedUrls: raw.urls.slice(0, 10),
      uncitedSources: !mentioned && !cited ? thirdPartyUrls.slice(0, 10) : [],
      competitors,
      evidence: evidenceSnippet(raw.text, input.brandNames),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Give back only what Google did not bill (a refused key, a bad request, a rate limit); a timeout keeps it.
    if (reservation && /^Gemini HTTP (400|401|403|429)\b/.test(message)) await releaseGeminiSpend(input.spend.ctx, reservation, { charged: "no" });
    return failed(message);
  }
}
