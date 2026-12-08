/**
 * Music on Gemini Lyria (PAR-16130, plan PAR-16114 T2). One seam, `MusicGenerator`, over the T1 Interactions client.
 * Up to 30 s: `lyria-3-clip-preview` (USD 0.04). Longer: `lyria-3.5` (USD 0.08), with "about N seconds long,
 * instrumental" added to the prompt. Unary call with `store: false`; the answer's base64 audio is decoded and must sniff
 * as MP3 (the `mime_type` label is never trusted, rule PAR-9909).
 *
 * `generate` never throws for a provider outcome. `charged` comes straight from the T1 outcome table (client.ts):
 * `"no"` only for a refusal Google did not bill (400, 401, 403, 404, 429); everything else is `"maybe"`, kept, and
 * counted by the USD 30 cap. A timeout (`GEMINI_MUSIC_TIMEOUT_MS`, well under the 10 min stale-row sweep) is `"maybe"`.
 */
import { geminiOutput, geminiClient, type FetchLike, type GeminiClient, type GeminiLog } from "../gemini/client.js";
import { GEMINI_MODELS, lyriaUsd } from "../gemini/price.js";
import { sniffMime } from "../storage.js";
import type { MusicGenerator, MusicResult } from "./stable-audio.js";

/** Unary Lyria call budget. The sweeper fails a `synthesizing` row after 10 minutes, so a live job is never swept. */
export const GEMINI_MUSIC_TIMEOUT_MS = 180_000;
/** The longest track the clip model makes. */
export const GEMINI_CLIP_MAX_SECONDS = 30;

export interface GeminiMusicPlan {
  model: string;
  usd: number;
}

/** The model and price a track of `duration` seconds gets. */
export function geminiMusicPlan(duration: number): GeminiMusicPlan {
  const model = duration <= GEMINI_CLIP_MAX_SECONDS ? GEMINI_MODELS.musicClip : GEMINI_MODELS.musicFull;
  return { model, usd: lyriaUsd(model) };
}

/** The prompt Google gets: the clip model takes it as is; the full-song model is told the length. */
export function geminiMusicPrompt(prompt: string, duration: number): string {
  if (duration <= GEMINI_CLIP_MAX_SECONDS) return prompt;
  return `${prompt}\n\nAbout ${Math.round(duration)} seconds long, instrumental.`;
}

export interface GeminiMusicOptions {
  timeoutMs?: number;
  log?: GeminiLog;
  /** Tests: a ready client (the fake) instead of one built from `apiKey`. */
  client?: GeminiClient;
}

export function geminiMusic(apiKey: string, fetchImpl?: FetchLike, options: GeminiMusicOptions = {}): MusicGenerator {
  const client = options.client ?? geminiClient({ apiKey, fetchImpl, timeoutMs: options.timeoutMs ?? GEMINI_MUSIC_TIMEOUT_MS, log: options.log });
  return {
    key: "gemini",
    model: GEMINI_MODELS.musicClip,
    plan: geminiMusicPlan,
    async generate({ prompt, duration }): Promise<MusicResult> {
      const started = Date.now();
      const plan = geminiMusicPlan(duration);
      const outcome = await client.create({ model: plan.model, input: geminiMusicPrompt(prompt, duration), store: false }, { expect: "audio", timeoutMs: options.timeoutMs ?? GEMINI_MUSIC_TIMEOUT_MS });
      if (!outcome.ok) return { ok: false, charged: outcome.charged, httpStatus: outcome.httpStatus, code: outcome.code, message: outcome.message, ms: outcome.ms };
      const ms = Date.now() - started;
      const out = geminiOutput(outcome.interaction.body, "audio");
      const bytes = out?.data ? new Uint8Array(Buffer.from(out.data, "base64")) : null;
      if (bytes && bytes.length > 0 && sniffMime(bytes) === "audio/mpeg") return { ok: true, audio: bytes, mime: "audio/mpeg", ms };
      return { ok: false, charged: "maybe", httpStatus: outcome.httpStatus, code: "provider_error", message: "Gemini did not send back an MP3 file; it may still have been charged.", ms };
    },
  };
}
