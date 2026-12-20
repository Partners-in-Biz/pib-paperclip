/**
 * Multimodal media QA for Studio assets powered by Google Gemini Decisions API (`gemini-decision-1`).
 *
 * Reads the asset bytes directly from Studio's R2 bucket, pairs them with the original generation
 * prompt (if generated in Studio) plus any caller-provided brief, and runs a calibrated QA rubric
 * (`video-qa`, `image-qa`, `ad-compliance`, `screenshot-qa`, or custom questions) in a single pass.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import {
  DECISION_PRESETS,
  decisionMediaPart,
  isDecisionPresetName,
  decisionSpend,
  jevEvaluate,
  scopeOfRow,
  summarizeQaAnswers,
  type DecisionInputPart,
  type DecisionMediaResolution,
  type DecisionPresetName,
  type JevQuestion,
  type JevQuestions,
  type QaSummary,
} from "@partnersinbiz/pib-plugin-kit";
import { getAssetRow, type AssetRow } from "./assets.js";
import { DECISIONS_GEMINI_CAPS } from "./decisions-caps.js";
import { StudioConfig } from "./config.js";
import { num, table } from "./db.js";
import { StudioError } from "./errors.js";
import { assertReachable } from "./scope.js";
import { getObject, type PrivateBucket } from "./storage.js";

/** Stay comfortably under Gemini Decisions API's 100 MB inline base64 request limit. */
export const MAX_QA_BYTES = 60 * 1024 * 1024;
const QA_TIMEOUT_MS = 60_000;
const RESOLUTIONS = new Set<DecisionMediaResolution>(["low", "medium", "high"]);

export interface QaAssetDeps {
  fetchImpl?: typeof fetch;
  getBytes?: (bucket: PrivateBucket, companyId: string, key: string) => Promise<Uint8Array>;
  config?: Pick<StudioConfig, "geminiKey" | "bucket">;
}

export interface QaAssetResult {
  assetId: string;
  name: string;
  kind: string;
  mime: string;
  model: string;
  preset: DecisionPresetName;
  briefUsed: boolean;
  qa: QaSummary;
  answers: Record<string, unknown>;
  inputTokens: number;
}

function defaultPresetFor(row: Pick<AssetRow, "kind" | "mime">): DecisionPresetName {
  if (row.kind === "video" || row.mime.toLowerCase().startsWith("video/")) return "video-qa";
  return "image-qa";
}

function parseExtraQuestions(raw: unknown): JevQuestions {
  if (raw == null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new StudioError("questions must be an object keyed by question name.", "bad_input");
  }
  const out: JevQuestions = {};
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 30) throw new StudioError("At most 30 extra questions per QA check.", "bad_input");
  for (const [key, value] of entries) {
    const cleanKey = key.trim();
    if (!cleanKey || !value || typeof value !== "object" || Array.isArray(value)) {
      throw new StudioError(`Invalid question "${key}".`, "bad_input");
    }
    const q = value as Record<string, unknown>;
    const instructions = typeof q.instructions === "string" ? q.instructions.trim() : "";
    if (!instructions) throw new StudioError(`Question "${cleanKey}" needs instructions.`, "bad_input");
    if (q.type === "noul") {
      const c = q.criteria && typeof q.criteria === "object" && !Array.isArray(q.criteria) ? (q.criteria as Record<string, unknown>) : null;
      const trueDesc = typeof c?.true_description === "string" ? c.true_description : typeof c?.true === "string" ? c.true : undefined;
      const falseDesc = typeof c?.false_description === "string" ? c.false_description : typeof c?.false === "string" ? c.false : undefined;
      out[cleanKey] = {
        type: "noul",
        instructions,
        ...(trueDesc || falseDesc ? { criteria: { ...(trueDesc ? { true_description: trueDesc } : {}), ...(falseDesc ? { false_description: falseDesc } : {}) } } : {}),
      };
    } else if (q.type === "choice" && q.criteria && typeof q.criteria === "object" && !Array.isArray(q.criteria)) {
      const criteria: Record<string, string> = {};
      for (const [opt, desc] of Object.entries(q.criteria as Record<string, unknown>)) {
        criteria[opt] = typeof desc === "string" ? desc : desc == null ? "" : JSON.stringify(desc);
      }
      if (Object.keys(criteria).length < 2) throw new StudioError(`Choice question "${cleanKey}" needs at least 2 options.`, "bad_input");
      out[cleanKey] = { type: "choice", instructions, criteria };
    } else if (q.type === "score" && Array.isArray(q.criteria) && q.criteria.length >= 2) {
      const levels = q.criteria.map((x) => (typeof x === "string" ? x.trim() : ""));
      if (levels.some((l) => !l)) throw new StudioError(`Score question "${cleanKey}" cannot have empty levels.`, "bad_input");
      out[cleanKey] = { type: "score", instructions, criteria: levels };
    } else {
      throw new StudioError(`Question "${cleanKey}" has invalid type or criteria.`, "bad_input");
    }
  }
  return out;
}

async function generationPrompt(ctx: PluginContext, companyId: string, generationId: string | null): Promise<string | null> {
  if (!generationId) return null;
  try {
    const rows = await ctx.db.query<{ prompt: string | null }>(
      `SELECT prompt FROM ${table(ctx, "generations")} WHERE company_id = $1 AND id = $2 LIMIT 1`,
      [companyId, generationId],
    );
    const p = rows[0]?.prompt?.trim();
    return p || null;
  } catch {
    return null;
  }
}

export async function qaStudioAsset(
  ctx: PluginContext,
  companyId: string,
  params: Record<string, unknown>,
  projectId: string | null,
  deps: QaAssetDeps = {},
): Promise<QaAssetResult> {
  const assetId = typeof params.assetId === "string" ? params.assetId.trim() : "";
  if (!assetId) throw new StudioError("assetId is required.", "bad_input");

  const row = await getAssetRow(ctx, companyId, assetId);
  await assertReachable(ctx, companyId, scopeOfRow(row), projectId);

  const bytesCount = num(row.bytes);
  if (bytesCount > MAX_QA_BYTES) {
    throw new StudioError(`Asset is ${Math.round(bytesCount / (1024 * 1024))} MB; inline QA supports files up to 60 MB.`, "too_large");
  }

  let preset: DecisionPresetName = defaultPresetFor(row);
  if (params.preset != null && params.preset !== "") {
    if (!isDecisionPresetName(params.preset)) {
      throw new StudioError(`Unknown preset "${String(params.preset)}". Use one of: ${Object.keys(DECISION_PRESETS).join(", ")}.`, "bad_input");
    }
    preset = params.preset;
  }

  const extraQuestions = parseExtraQuestions(params.questions);
  const questions: Record<string, JevQuestion> = {
    ...DECISION_PRESETS[preset].questions,
    ...extraQuestions,
  };

  const resRaw = typeof params.resolution === "string" ? params.resolution.trim().toLowerCase() : "";
  const resolution: DecisionMediaResolution = RESOLUTIONS.has(resRaw as DecisionMediaResolution)
    ? (resRaw as DecisionMediaResolution)
    : row.kind === "video"
      ? "medium"
      : "high";

  const config = deps.config ?? new StudioConfig(ctx, companyId);
  const apiKey = await config.geminiKey();
  const bucket = await config.bucket();
  const readBytes = deps.getBytes ?? getObject;
  const rawBytes = await readBytes(bucket, companyId, row.r2_key);

  const originalPrompt = await generationPrompt(ctx, companyId, row.generation_id);
  const callerBrief = typeof params.brief === "string" ? params.brief.trim() : "";
  const briefParts: string[] = [];
  if (originalPrompt) briefParts.push(`Original generation prompt:\n${originalPrompt.slice(0, 4000)}`);
  if (callerBrief) briefParts.push(`QA brief / requirements:\n${callerBrief.slice(0, 4000)}`);
  const briefText = briefParts.join("\n\n");

  const mediaPart = decisionMediaPart({
    mimeType: row.mime,
    data: Buffer.from(rawBytes).toString("base64"),
    resolution,
  });
  const input: DecisionInputPart[] = briefText
    ? [{ type: "text", text: briefText }, mediaPart]
    : [mediaPart];

  const response = await jevEvaluate({ apiKey, timeoutMs: QA_TIMEOUT_MS, spend: decisionSpend(ctx, companyId, DECISIONS_GEMINI_CAPS) }, input, questions, {
    fetchImpl: deps.fetchImpl,
    maxRetries: 2,
  });
  const qa = summarizeQaAnswers(preset, response.answers);
  return {
    assetId: row.id,
    name: row.name,
    kind: row.kind,
    mime: row.mime,
    model: response.model,
    preset,
    briefUsed: Boolean(briefText),
    qa,
    answers: response.answers,
    inputTokens: response.usage?.input_tokens ?? 0,
  };
}
