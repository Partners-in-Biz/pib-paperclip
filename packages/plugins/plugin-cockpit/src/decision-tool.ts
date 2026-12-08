/**
 * Governed Gemini Decisions API tool for agents (`partnersinbiz.cockpit:decide`).
 *
 * Evaluates text and/or multimodal inputs (video, images, audio, PDFs) against
 * calibrated QA presets or custom `noul` / `choice` / `score` questions using
 * the company's `GEMINI_API_KEY` server-side (never exposed to agent sandboxes).
 */
import type { ToolResult, ToolRunContext } from "@paperclipai/plugin-sdk";
import {
  DECISION_PRESETS,
  decisionMediaPart,
  isDecisionPresetName,
  jevEvaluate,
  summarizeQaAnswers,
  toolFail,
  toolOk,
  type DecisionInputPart,
  type DecisionMediaResolution,
  type DecisionPresetName,
  type JevQuestion,
  type JevQuestions,
  type QaSummary,
} from "@partnersinbiz/pib-plugin-kit";
import { message, type Env } from "./env.js";
import { memoryJevConfig } from "./memory/jev.js";

const MAX_MEDIA_ITEMS = 4;
const MAX_QUESTIONS = 50;
const MAX_TEXT_CHARS = 100_000;
const MAX_INLINE_BASE64_CHARS = 28 * 1024 * 1024; // ~21 MiB raw bytes
const DECISION_TIMEOUT_MS = 45_000;

const RESOLUTIONS = new Set<DecisionMediaResolution>(["low", "medium", "high"]);

function isAllowedMediaUri(uri: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return false;
  if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host)) return false;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(host)) return false;
  if (host === "::1" || host.startsWith("[::1]") || host.startsWith("[fc") || host.startsWith("[fd") || host.startsWith("[fe80:")) return false;
  return true;
}

function parseQuestions(raw: unknown): JevQuestions {
  if (raw == null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("questions must be an object keyed by question name.");
  const out: JevQuestions = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const cleanKey = key.trim();
    if (!cleanKey || cleanKey.length > 80) throw new Error(`Invalid question key: "${key}"`);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Question "${cleanKey}" must be an object.`);
    const q = value as Record<string, unknown>;
    const instructions = typeof q.instructions === "string" ? q.instructions.trim() : "";
    if (!instructions) throw new Error(`Question "${cleanKey}" needs a non-empty instructions string.`);
    if (q.type === "noul") {
      const c = q.criteria && typeof q.criteria === "object" && !Array.isArray(q.criteria) ? (q.criteria as Record<string, unknown>) : null;
      const trueDesc = typeof c?.true_description === "string" ? c.true_description : typeof c?.true === "string" ? c.true : undefined;
      const falseDesc = typeof c?.false_description === "string" ? c.false_description : typeof c?.false === "string" ? c.false : undefined;
      out[cleanKey] = {
        type: "noul",
        instructions,
        ...(trueDesc || falseDesc ? { criteria: { ...(trueDesc ? { true_description: trueDesc } : {}), ...(falseDesc ? { false_description: falseDesc } : {}) } } : {}),
      };
    } else if (q.type === "choice") {
      if (!q.criteria || typeof q.criteria !== "object" || Array.isArray(q.criteria)) {
        throw new Error(`Choice question "${cleanKey}" needs a criteria map of at least 2 options.`);
      }
      const entries = Object.entries(q.criteria as Record<string, unknown>);
      if (entries.length < 2) throw new Error(`Choice question "${cleanKey}" needs at least 2 options.`);
      const criteria: Record<string, string> = {};
      for (const [opt, desc] of entries) {
        const cleanOpt = opt.trim();
        if (!cleanOpt) throw new Error(`Choice question "${cleanKey}" has an empty option key.`);
        criteria[cleanOpt] = typeof desc === "string" ? desc : desc == null ? "" : JSON.stringify(desc);
      }
      out[cleanKey] = { type: "choice", instructions, criteria };
    } else if (q.type === "score") {
      if (!Array.isArray(q.criteria) || q.criteria.length < 2) {
        throw new Error(`Score question "${cleanKey}" needs a criteria array of at least 2 rubric levels.`);
      }
      const levels = q.criteria.map((item) => (typeof item === "string" ? item.trim() : ""));
      if (levels.some((l) => !l)) throw new Error(`Score question "${cleanKey}" cannot have empty rubric levels.`);
      out[cleanKey] = { type: "score", instructions, criteria: levels };
    } else {
      throw new Error(`Question "${cleanKey}" has unsupported type "${String(q.type)}". Use "noul", "choice", or "score".`);
    }
  }
  return out;
}

function parseMedia(raw: unknown): DecisionInputPart[] {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new Error("media must be an array.");
  if (raw.length > MAX_MEDIA_ITEMS) throw new Error(`At most ${MAX_MEDIA_ITEMS} media items per decision call.`);
  const parts: DecisionInputPart[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("Each media item must be an object.");
    const m = item as Record<string, unknown>;
    const mimeType = typeof m.mimeType === "string" ? m.mimeType.trim() : typeof m.mime_type === "string" ? m.mime_type.trim() : "";
    if (!mimeType) throw new Error("Each media item needs a mimeType (e.g. video/mp4, image/png, audio/mp3, application/pdf).");
    const data = typeof m.data === "string" && m.data.trim() ? m.data.trim() : undefined;
    const uri = typeof m.uri === "string" && m.uri.trim() ? m.uri.trim() : undefined;
    if (!data && !uri) throw new Error("Each media item needs base64 data or an https uri.");
    if (data && data.length > MAX_INLINE_BASE64_CHARS) throw new Error("Inline base64 media exceeds the 20 MB tool limit; pass an https uri instead.");
    if (uri && !isAllowedMediaUri(uri)) throw new Error("Media uri must be a public https:// URL.");
    const resRaw = typeof m.resolution === "string" ? m.resolution.trim().toLowerCase() : undefined;
    const resolution = resRaw && RESOLUTIONS.has(resRaw as DecisionMediaResolution) ? (resRaw as DecisionMediaResolution) : undefined;
    parts.push(decisionMediaPart({ mimeType, data, uri, resolution }));
  }
  return parts;
}

export function formatQaHeadline(qa: QaSummary): string {
  const verdict = qa.verdict.toUpperCase();
  const bits: string[] = [`${qa.preset}: ${verdict}`];
  if (qa.failedChecks.length) {
    bits.push(`failed: ${qa.failedChecks.map((f) => `${f.key} (${Math.round(f.probability * 100)}%)`).join(", ")}`);
  }
  if (qa.warnings.length) {
    bits.push(`watch: ${qa.warnings.map((w) => `${w.key} (${Math.round(w.probability * 100)}%)`).join(", ")}`);
  }
  if (qa.score) {
    bits.push(`${qa.score.key}: ${qa.score.value}/${qa.score.max}`);
  }
  return bits.join(" · ");
}

export async function runDecideTool(env: Env, run: ToolRunContext, p: Record<string, unknown>): Promise<ToolResult> {
  const config = await memoryJevConfig(env.ctx, run.companyId);
  if (!config) {
    return toolFail(
      "Gemini Decisions API is not configured yet. Add the GEMINI_API_KEY secret under Cockpit settings → Smart matching for company memory (Gemini Decisions).",
    ) as ToolResult;
  }

  let presetName: DecisionPresetName | null = null;
  if (p.preset != null && p.preset !== "") {
    if (!isDecisionPresetName(p.preset)) {
      return toolFail(`Unknown preset "${String(p.preset)}". Available presets: ${Object.keys(DECISION_PRESETS).join(", ")}.`) as ToolResult;
    }
    presetName = p.preset;
  }

  let customQuestions: JevQuestions;
  let mediaParts: DecisionInputPart[];
  try {
    customQuestions = parseQuestions(p.questions);
    mediaParts = parseMedia(p.media);
  } catch (error) {
    return toolFail(message(error)) as ToolResult;
  }

  const questions: Record<string, JevQuestion> = {
    ...(presetName ? DECISION_PRESETS[presetName].questions : {}),
    ...customQuestions,
  };
  const questionCount = Object.keys(questions).length;
  if (questionCount === 0) {
    return toolFail("Pass a preset (e.g. video-qa, image-qa, screenshot-qa, ad-compliance, pop-verify) and/or at least one question in questions.") as ToolResult;
  }
  if (questionCount > MAX_QUESTIONS) {
    return toolFail(`Too many questions (${questionCount}); maximum is ${MAX_QUESTIONS} per call.`) as ToolResult;
  }

  const rawText = typeof p.text === "string" ? p.text.trim() : p.text != null ? JSON.stringify(p.text) : "";
  if (rawText.length > MAX_TEXT_CHARS) {
    return toolFail(`text exceeds ${MAX_TEXT_CHARS} characters.`) as ToolResult;
  }
  if (!rawText && mediaParts.length === 0) {
    return toolFail("Provide text and/or media to evaluate.") as ToolResult;
  }

  const input: string | DecisionInputPart[] = mediaParts.length > 0
    ? [...(rawText ? [{ type: "text" as const, text: rawText }] : []), ...mediaParts]
    : rawText;

  try {
    const response = await jevEvaluate({ ...config, timeoutMs: DECISION_TIMEOUT_MS }, input, questions, { fetchImpl: env.fetchImpl, maxRetries: 2 });
    const qa = presetName ? summarizeQaAnswers(presetName, response.answers) : undefined;
    const headline = qa
      ? formatQaHeadline(qa)
      : `Evaluated ${questionCount} decision question${questionCount === 1 ? "" : "s"} (${response.model}).`;
    return toolOk(headline, {
      model: response.model,
      ...(presetName ? { preset: presetName } : {}),
      ...(qa ? { qa } : {}),
      answers: response.answers,
      inputTokens: response.usage?.input_tokens ?? 0,
    }) as ToolResult;
  } catch (error) {
    env.ctx.logger.info("Cockpit decide tool failed", { companyId: run.companyId, preset: presetName, error: message(error) });
    return toolFail(`Gemini Decisions call failed: ${message(error)}`) as ToolResult;
  }
}
