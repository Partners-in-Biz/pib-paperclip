/**
 * Search-grounded AI visibility probes for `probe-ai-visibility`.
 *
 * Calls configured third-party search-grounded LLM endpoints (Gemini with Google Search
 * grounding, OpenAI Responses with web_search_preview, Perplexity Sonar). Unconfigured
 * engines return `{ status: "unconfigured" }` and NEVER fabricate mentions or citations.
 */
import { mentionsBrand } from "../checks/geo.js";
import type { AiEngine } from "../engine/geo.js";
import type { FetchLike } from "./google.js";

export type ProbeEngine = "gemini" | "openai" | "perplexity";
export const PROBE_ENGINES: readonly ProbeEngine[] = ["gemini", "openai", "perplexity"] as const;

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

export async function probeGemini(fetchImpl: FetchLike, apiKey: string, query: string): Promise<{ text: string; urls: string[] }> {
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
  return { text, urls: [...new Set([...groundedUrls, ...extractUrlsFromText(text)])].slice(0, 15) };
}

export async function probeOpenAi(fetchImpl: FetchLike, apiKey: string, query: string): Promise<{ text: string; urls: string[] }> {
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
  return { text, urls: [...new Set([...urls, ...extractUrlsFromText(text)])].slice(0, 15) };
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
  try {
    const raw =
      input.provider === "gemini"
        ? await probeGemini(fetchImpl, apiKey, input.query)
        : input.provider === "openai"
          ? await probeOpenAi(fetchImpl, apiKey, input.query)
          : await probePerplexity(fetchImpl, apiKey, input.query);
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
    return {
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
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
