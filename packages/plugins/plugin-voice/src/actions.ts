import type { PluginContext, PluginPerformActionContext } from "@paperclipai/plugin-sdk";
import { DEFAULT_GEMINI_VOICE, GEMINI_VOICES, loadVoiceConfig, validGeminiVoice, validLiveVoiceId, validVoice, XAI_VOICES, type VoiceProvider, type VoiceSettings } from "./config.js";
import { SPEAK_DAILY_CHAR_CAP, SPEAK_DEADLINE_MS, SPEAK_MAX_CHARS, SPEAK_MIN_CHARS, PROVIDER_TIMEOUT_MS, TTS_SAMPLE_RATE } from "./limits.js";
import { cleanStyle, geminiSpeak, xaiSpeak, type TtsOutcome } from "./tts.js";
import { GEMINI_LIVE_MODEL, GEMINI_LIVE_WS_URL, GEMINI_VOICES_URL, XAI_REALTIME_URL, XAI_VOICE_MODEL } from "./namespace.js";
import { mintGeminiLiveToken } from "./gemini-live.js";
import { LIVE_SLICE_MINUTES, LIVE_THINKING_LEVELS, liveSliceMicroUsd, validThinkingLevel, type LiveThinkingLevel } from "./live-price.js";
import { releaseLiveSlice, reserveLiveSlice } from "./spend.js";
import { GEMINI_TTS_MICRO_USD_PER_CHAR, GROK_LIVE_MICRO_USD_PER_MIN, TTS_DAY_CAP_MICRO_USD, TTS_MONTH_CAP_MICRO_USD, TTS_SPEND_NAMESPACE, XAI_TTS_MICRO_USD_PER_CHAR, newFinanceId, recordVoiceFinance } from "./finance.js";
import { releaseGeminiSpend, reserveGeminiSpend, settleGeminiSpend } from "@partnersinbiz/pib-plugin-kit";
import { baseMime, MAX_AUDIO_BYTES, mintLiveToken, transcribe, VoiceError } from "./xai.js";
type FetchLike = typeof fetch;

/** Voice is for people at the board, never for agent runs. */
export function requireBoardUser(context: PluginPerformActionContext): { companyId: string; userId: string } {
  if (context.actor.type !== "user" || !context.actor.userId) {
    throw new VoiceError("Voice is only available to signed-in people.");
  }
  if (!context.companyId) throw new VoiceError("Pick a company first.");
  return { companyId: context.companyId, userId: context.actor.userId };
}

async function requireKey(ctx: PluginContext, companyId: string) {
  const loaded = await loadVoiceConfig(ctx, companyId);
  const apiKey = await loaded.secrets.get("xaiApiKey");
  if (!apiKey) throw new VoiceError("Voice is not set up yet. Save the xAI key in Voice settings.");
  return { apiKey, settings: loaded.settings, secrets: loaded.secrets };
}

/** Agent names help the transcriber spell them; failures here never block a note. */
export async function keytermsFor(ctx: PluginContext, companyId: string, settings: VoiceSettings): Promise<string[]> {
  const terms = [...settings.keyterms];
  try {
    const agents = await ctx.agents.list({ companyId, limit: 100 });
    for (const agent of agents) {
      const name = typeof agent.name === "string" ? agent.name.trim() : "";
      if (name && !terms.some((t) => t.toLowerCase() === name.toLowerCase())) terms.push(name.slice(0, 50));
    }
  } catch {
    // agents.read can fail for a company without agents; the configured terms still apply.
  }
  return terms.slice(0, 100);
}

export async function statusAction(ctx: PluginContext, companyId: string | null) {
  if (!companyId) return { configured: false, geminiConfigured: false, liveEnabled: false, voiceNoteAutoSend: false };
  const loaded = await loadVoiceConfig(ctx, companyId);
  const raw = loaded.config.xaiApiKey;
  const configured = raw != null && raw !== "";
  const geminiRaw = loaded.config.geminiApiKey;
  return {
    configured,
    // A secret ref is present; never the value.
    geminiConfigured: geminiRaw != null && geminiRaw !== "",
    liveEnabled: configured && loaded.settings.liveEnabled,
    voiceNoteAutoSend: loaded.settings.voiceNoteAutoSend,
  };
}

export function decodeAudio(value: unknown): Uint8Array {
  if (typeof value !== "string" || !value) throw new VoiceError("No audio received.");
  const comma = value.indexOf(",");
  const base64 = value.startsWith("data:") && comma > 0 ? value.slice(comma + 1) : value;
  // Reject before decoding so an oversized body costs nothing.
  if ((base64.length * 3) / 4 > MAX_AUDIO_BYTES) throw new VoiceError("The recording is too long. Keep voice notes under about 20 minutes.");
  return new Uint8Array(Buffer.from(base64, "base64"));
}

export async function transcribeAction(
  ctx: PluginContext,
  params: Record<string, unknown>,
  context: PluginPerformActionContext,
  fetchImpl?: FetchLike,
) {
  const { companyId } = requireBoardUser(context);
  const { apiKey, settings } = await requireKey(ctx, companyId);
  const audio = decodeAudio(params.audio);
  const mimeType = baseMime(params.mimeType);
  const keyterms = await keytermsFor(ctx, companyId, settings);
  const providerStartedAt = Date.now();
  const result = await transcribe(
    { apiKey, audio, mimeType, language: settings.language || undefined, keyterms },
    fetchImpl,
  );
  // The xAI call alone, so the panel can tell it apart from encode, upload and the bridge (PAR-15051).
  const providerMs = Date.now() - providerStartedAt;
  ctx.logger.info("voice note transcribed", { companyId, bytes: audio.byteLength, seconds: result.duration, ms: providerMs });
  return { text: result.text, duration: result.duration, autoSend: settings.voiceNoteAutoSend, providerMs };
}

/** A pass is good for five minutes to open the socket; the session itself can run longer. */
export const LIVE_TOKEN_SECONDS = 300;

const AGENT_VOICE_KEY = "voice";
const AGENT_PROFILE_KEY = "voice-profile";
const agentScope = (agentId: string) => ({ scopeKind: "agent" as const, scopeId: agentId, stateKey: AGENT_VOICE_KEY });
const profileScope = (agentId: string) => ({ scopeKind: "agent" as const, scopeId: agentId, stateKey: AGENT_PROFILE_KEY });

/** One agent's own voices. Every field is optional: a missing one falls back to the company voice. */
export interface AgentVoiceProfile {
  grokVoice?: string;
  geminiVoice?: string;
  geminiStyle?: string;
  /** The Gemini Live voice (Google's preset list); falls back to `geminiVoice`, then the company voice. */
  liveVoice?: string;
  /** The Gemini Live thinking level; falls back to the company `liveThinkingLevel`. */
  thinkingLevel?: LiveThinkingLevel;
}

/** The agent must belong to the caller's company; a state key per foreign agent id is never read or written. */
async function requireCompanyAgent(ctx: PluginContext, companyId: string, agentId: unknown): Promise<string> {
  if (typeof agentId !== "string" || !agentId) throw new VoiceError("Pick an agent first.");
  const agents = await ctx.agents.list({ companyId, limit: 200 });
  if (!agents.some((a) => a.id === agentId)) throw new VoiceError("That agent is not in this company.");
  return agentId;
}

/** The saved profile, each field checked again; the legacy `voice` key fills `grokVoice` when the profile has none. */
async function readProfile(ctx: PluginContext, agentId: string): Promise<AgentVoiceProfile> {
  const profile: AgentVoiceProfile = {};
  const saved = await ctx.state.get(profileScope(agentId));
  if (saved && typeof saved === "object" && !Array.isArray(saved)) {
    const raw = saved as Record<string, unknown>;
    const grok = validVoice(raw.grokVoice);
    const gemini = validGeminiVoice(raw.geminiVoice);
    const style = cleanStyle(raw.geminiStyle);
    if (grok) profile.grokVoice = grok;
    if (gemini) profile.geminiVoice = gemini;
    const live = validLiveVoiceId(raw.liveVoice);
    const thinking = validThinkingLevel(raw.thinkingLevel);
    if (style) profile.geminiStyle = style;
    if (live) profile.liveVoice = live;
    if (thinking) profile.thinkingLevel = thinking;
  }
  if (!profile.grokVoice) {
    const legacy = validVoice(await ctx.state.get(agentScope(agentId)));
    if (legacy) profile.grokVoice = legacy;
  }
  return profile;
}

/** Writes the profile (an empty one is deleted) and keeps the legacy `voice` key in step, so a rollback keeps the Grok voice. */
async function writeProfile(ctx: PluginContext, agentId: string, profile: AgentVoiceProfile): Promise<void> {
  if (Object.keys(profile).length) await ctx.state.set(profileScope(agentId), profile);
  else await ctx.state.delete(profileScope(agentId));
  if (profile.grokVoice) await ctx.state.set(agentScope(agentId), profile.grokVoice);
  else await ctx.state.delete(agentScope(agentId));
}

/** The agent's profile, or an empty one for an agent outside the company or an unreadable state. */
async function profileFor(ctx: PluginContext, companyId: string, agentId: unknown): Promise<AgentVoiceProfile> {
  if (typeof agentId !== "string" || !agentId) return {};
  try {
    const known = await ctx.agents.list({ companyId, limit: 200 });
    if (!known.some((a) => a.id === agentId)) return {};
    return await readProfile(ctx, agentId);
  } catch {
    return {};
  }
}

/** The voice a call to this agent uses: the agent's own saved Grok voice if it is still valid, else the company voice. */
export async function resolveVoice(ctx: PluginContext, companyId: string, agentId: unknown, companyVoice: string): Promise<string> {
  return (await profileFor(ctx, companyId, agentId)).grokVoice ?? companyVoice;
}

export async function agentVoiceData(ctx: PluginContext, companyId: string | null, agentId: unknown) {
  const loaded = companyId ? await loadVoiceConfig(ctx, companyId) : null;
  const profile = companyId ? await profileFor(ctx, companyId, agentId) : {};
  const raw = loaded?.config.geminiApiKey;
  return {
    profile,
    company: {
      grokVoice: loaded?.settings.voice ?? "eve",
      geminiVoice: loaded?.settings.geminiVoice ?? DEFAULT_GEMINI_VOICE,
      thinkingLevel: loaded?.settings.liveThinkingLevel ?? "LOW",
    },
    thinkingLevels: [...LIVE_THINKING_LEVELS],
    geminiConfigured: raw != null && raw !== "",
    voices: { grok: [...XAI_VOICES], gemini: [...GEMINI_VOICES] },
  };
}

/** Google's Live voice list is cached 24 h in plugin state, per company. */
export const LIVE_VOICES_TTL_MS = 24 * 60 * 60 * 1000;
const voiceCacheScope = (companyId: string) => ({ scopeKind: "company" as const, scopeId: companyId, namespace: "live-voices", stateKey: "prebuilt" });

interface VoiceCache {
  fetchedAt: number;
  voices: string[];
}

async function readVoiceCache(ctx: PluginContext, companyId: string): Promise<VoiceCache | null> {
  try {
    const saved = await ctx.state.get(voiceCacheScope(companyId));
    if (!saved || typeof saved !== "object") return null;
    const { fetchedAt, voices } = saved as Partial<VoiceCache>;
    if (typeof fetchedAt !== "number" || !Array.isArray(voices)) return null;
    const clean = voices.map((v) => validLiveVoiceId(v)).filter((v): v is string => v !== null);
    return clean.length ? { fetchedAt, voices: clean } : null;
  } catch {
    return null;
  }
}

/**
 * Reads the prebuilt voice names from `GET /v1beta/voices` and drops custom ones. Accepts `voices` entries as
 * objects (`voiceName`, `name` or `id`, optionally `voices/` prefixed; `type`/`voiceType` of anything but PREBUILT
 * is dropped; a `custom` flag or id drops it too) or plain strings.
 */
export function parseLiveVoices(body: unknown): string[] {
  const list = body && typeof body === "object" ? (body as { voices?: unknown }).voices : null;
  if (!Array.isArray(list)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    let raw: unknown = item;
    if (item && typeof item === "object") {
      const v = item as Record<string, unknown>;
      const kind = String(v.type ?? v.voiceType ?? "prebuilt").toLowerCase();
      if (!kind.includes("prebuilt") || v.custom === true || v.isCustom === true) continue;
      raw = v.voiceName ?? v.name ?? v.id;
    }
    const id = validLiveVoiceId(typeof raw === "string" ? raw.replace(/^voices\//, "") : raw);
    if (!id || seen.has(id.toLowerCase())) continue;
    seen.add(id.toLowerCase());
    out.push(id);
  }
  return out.sort((a, b) => a.localeCompare(b));
}

/**
 * The Gemini Live preset voices. Fresh cache (under 24 h) answers without a call. Otherwise one GET to Google; on
 * trouble the stale cache answers, else the built-in list. The key goes only in the request header, never in the
 * answer, a log line or an error.
 */
export async function listLiveVoicesAction(ctx: PluginContext, context: PluginPerformActionContext, fetchImpl: FetchLike = fetch, now: number = Date.now()) {
  const { companyId } = requireBoardUser(context);
  const cached = await readVoiceCache(ctx, companyId);
  if (cached && now - cached.fetchedAt < LIVE_VOICES_TTL_MS) return { voices: cached.voices, source: "cache" as const };
  const loaded = await loadVoiceConfig(ctx, companyId);
  let key: string | undefined;
  try {
    key = await loaded.secrets.get("geminiApiKey");
  } catch {
    key = undefined;
  }
  if (!key) throw new VoiceError("Gemini voices are not set up yet. Save a Gemini key in Voice settings.");
  try {
    const res = await fetchImpl(GEMINI_VOICES_URL, { method: "GET", headers: { "x-goog-api-key": key, Accept: "application/json" } });
    if (!res.ok) throw new VoiceError(`Listing Gemini voices failed (${res.status}).`, res.status);
    const voices = parseLiveVoices(await res.json());
    if (!voices.length) throw new VoiceError("Gemini returned no voices.");
    try {
      await ctx.state.set(voiceCacheScope(companyId), { fetchedAt: now, voices });
    } catch {
      ctx.logger.warn("live voice list not cached", { companyId });
    }
    return { voices, source: "google" as const };
  } catch (err) {
    ctx.logger.warn("live voice list failed", { companyId, status: err instanceof VoiceError ? (err.status ?? null) : null });
    if (cached) return { voices: cached.voices, source: "cache" as const };
    return { voices: [...GEMINI_VOICES], source: "builtin" as const };
  }
}

/** Saves (or, with an empty voice, clears) one agent's Grok voice. Unknown ids are refused. */
export async function setAgentVoiceAction(ctx: PluginContext, params: Record<string, unknown>, context: PluginPerformActionContext) {
  const { companyId } = requireBoardUser(context);
  const agentId = await requireCompanyAgent(ctx, companyId, params.agentId);
  const profile = await readProfile(ctx, agentId);
  if (params.voice === null || params.voice === "") {
    delete profile.grokVoice;
    await writeProfile(ctx, agentId, profile);
    return { agentVoice: null };
  }
  const voice = validVoice(params.voice);
  if (!voice) throw new VoiceError(`Unknown voice. Pick one of: ${XAI_VOICES.join(", ")}.`);
  await writeProfile(ctx, agentId, { ...profile, grokVoice: voice });
  return { agentVoice: voice };
}

/**
 * Saves one agent's voice profile. A field left out is unchanged; an empty or null one is cleared.
 * Unknown voices are refused before anything is written; the style is cleaned (never rejected).
 */
export async function setAgentVoiceProfileAction(ctx: PluginContext, params: Record<string, unknown>, context: PluginPerformActionContext) {
  const { companyId } = requireBoardUser(context);
  const agentId = await requireCompanyAgent(ctx, companyId, params.agentId);
  const profile = await readProfile(ctx, agentId);
  const cleared = (value: unknown) => value === null || value === "";
  if ("grokVoice" in params && params.grokVoice !== undefined) {
    if (cleared(params.grokVoice)) delete profile.grokVoice;
    else {
      const voice = validVoice(params.grokVoice);
      if (!voice) throw new VoiceError(`Unknown Grok voice. Pick one of: ${XAI_VOICES.join(", ")}.`);
      profile.grokVoice = voice;
    }
  }
  if ("geminiVoice" in params && params.geminiVoice !== undefined) {
    if (cleared(params.geminiVoice)) delete profile.geminiVoice;
    else {
      const voice = validGeminiVoice(params.geminiVoice);
      if (!voice) throw new VoiceError(`Unknown Gemini voice. Pick one of: ${GEMINI_VOICES.join(", ")}.`);
      profile.geminiVoice = voice;
    }
  }
  if ("geminiStyle" in params && params.geminiStyle !== undefined) {
    if (params.geminiStyle !== null && typeof params.geminiStyle !== "string") throw new VoiceError("The style must be text.");
    const style = cleanStyle(params.geminiStyle);
    if (style) profile.geminiStyle = style;
    else delete profile.geminiStyle;
  }
  if ("liveVoice" in params && params.liveVoice !== undefined) {
    if (cleared(params.liveVoice)) delete profile.liveVoice;
    else {
      const voice = validLiveVoiceId(params.liveVoice);
      if (!voice) throw new VoiceError("Unknown Live voice. Pick one from the list.");
      // Keep Google's own spelling when the cached list has this voice.
      const known = (await readVoiceCache(ctx, companyId))?.voices.find((v) => v.toLowerCase() === voice.toLowerCase());
      profile.liveVoice = known ?? voice;
    }
  }
  if ("thinkingLevel" in params && params.thinkingLevel !== undefined) {
    if (cleared(params.thinkingLevel)) delete profile.thinkingLevel;
    else {
      const level = validThinkingLevel(params.thinkingLevel);
      if (!level) throw new VoiceError(`Unknown thinking level. Pick one of: ${LIVE_THINKING_LEVELS.join(", ")}.`);
      profile.thinkingLevel = level;
    }
  }
  await writeProfile(ctx, agentId, profile);
  return { profile };
}

/** A person's saved way of talking: straight to the agent in `direct` mode (with a voice engine), or the `classic` live call. */
export type VoiceMode = { mode: "direct"; provider: VoiceProvider } | { mode: "classic" };

const modeScope = (companyId: string, userId: string) => ({
  scopeKind: "company" as const,
  scopeId: companyId,
  namespace: "voice-mode",
  stateKey: userId,
});

async function geminiConfigured(ctx: PluginContext, companyId: string) {
  const loaded = await loadVoiceConfig(ctx, companyId);
  const raw = loaded.config.geminiApiKey;
  return {
    configured: raw != null && raw !== "",
    defaultProvider: loaded.settings.defaultProvider,
    liveProvider: loaded.settings.liveProvider,
    liveEnabled: loaded.settings.liveEnabled,
  };
}

/**
 * The mode for a person who has not picked one (PAR-16826, PAR-16828): the live call whenever live calls are on,
 * on whichever engine `liveProvider` names; else Direct, with the company's default voice engine.
 *
 * PAR-21697: this used to need `liveProvider: "gemini"`. Moving live calls to Grok (PAR-21283) then silently moved
 * every person without a saved choice to Direct, where each turn waits for the agent run and only the local
 * "One moment" line played. A live call answers every turn aloud at once on either engine; a Gemini call refused
 * by its key or caps already falls back to Grok in `liveSessionAction`.
 */
export function defaultVoiceMode(input: { configured: boolean; defaultProvider: VoiceProvider; liveProvider: VoiceProvider; liveEnabled: boolean }): VoiceMode {
  if (input.liveEnabled) return { mode: "classic" };
  return { mode: "direct", provider: input.configured && input.defaultProvider === "gemini" ? "gemini" : "grok" };
}

/** The caller's own mode. Nothing saved, or a state that cannot be read, answers the default and writes nothing. */
export async function getMyVoiceModeAction(ctx: PluginContext, context: PluginPerformActionContext): Promise<VoiceMode & { geminiConfigured: boolean; liveProvider: VoiceProvider }> {
  const { companyId, userId } = requireBoardUser(context);
  const setup = await geminiConfigured(ctx, companyId);
  const { configured, liveProvider } = setup;
  // Nothing saved means the person never chose (only `set-my-voice-mode` writes the state), so the default may move:
  // with Gemini Live on and its key set the call opens in Live; a saved explicit Direct choice is kept below.
  const fallback = defaultVoiceMode(setup);
  let saved: unknown = null;
  try {
    saved = await ctx.state.get(modeScope(companyId, userId));
  } catch {
    ctx.logger.warn("voice mode unreadable", { companyId });
  }
  const value = saved && typeof saved === "object" ? (saved as Record<string, unknown>) : null;
  let mode: VoiceMode = fallback;
  if (value?.mode === "classic") mode = { mode: "classic" };
  else if (value?.mode === "direct" && value.provider === "grok") mode = { mode: "direct", provider: "grok" };
  // A saved Direct choice stays Direct; Gemini without its key plays on Grok.
  else if (value?.mode === "direct" && value.provider === "gemini") mode = { mode: "direct", provider: configured ? "gemini" : "grok" };
  return { ...mode, geminiConfigured: configured, liveProvider };
}

/** Saves the caller's own mode; the person comes from the actor, never from a param. */
export async function setMyVoiceModeAction(ctx: PluginContext, params: Record<string, unknown>, context: PluginPerformActionContext) {
  const { companyId, userId } = requireBoardUser(context);
  let next: VoiceMode;
  if (params.mode === "classic") next = { mode: "classic" };
  else if (params.mode === "direct") {
    if (params.provider !== "grok" && params.provider !== "gemini") throw new VoiceError("Pick a voice engine: grok or gemini.");
    if (params.provider === "gemini" && !(await geminiConfigured(ctx, companyId)).configured) {
      throw new VoiceError("Gemini voices are not set up yet. Save a Gemini key in Voice settings.");
    }
    next = { mode: "direct", provider: params.provider };
  } else throw new VoiceError("Unknown mode. Pick direct or classic.");
  await ctx.state.set(modeScope(companyId, userId), next);
  return next;
}

/** Why a call asked for Gemini runs on Grok (plan PAR-16196). The panel shows it as a one-line note. */
export type LiveFallbackReason = "no_key" | "budget_day" | "budget_month" | "state_error" | "mint_failed";

/**
 * Starts a Live call. Order (plan T1, A13): caller, xAI key, `liveEnabled`, then for Gemini the reservation and the
 * mint. Gemini trouble of any kind is not an error: the call gets the Grok info with a `fallbackReason`.
 * `params.provider: "grok"` asks for Grok whatever the setting (the panel's restart after Gemini failed before
 * its first audio, plan T3a): no reservation, no Gemini mint.
 */
/** The task issue id a panel sent with its call; anything but a non-empty string is no task. */
function taskIssueIdOf(params: Record<string, unknown>): string | null {
  return typeof params.issueId === "string" && params.issueId.trim() ? params.issueId.trim() : null;
}

export async function liveSessionAction(
  ctx: PluginContext,
  context: PluginPerformActionContext,
  fetchImpl?: FetchLike,
  params: Record<string, unknown> = {},
) {
  const { companyId, userId } = requireBoardUser(context);
  const { apiKey, settings, secrets } = await requireKey(ctx, companyId);
  if (!settings.liveEnabled) throw new VoiceError("Live voice is switched off in Voice settings.");
  if (settings.liveProvider === "gemini" && params.provider !== "grok") {
    const gemini = await geminiLiveSession(ctx, companyId, userId, settings, secrets, params, fetchImpl);
    if (gemini.ok) {
      ctx.logger.info("live voice session started", { companyId, userId, provider: "gemini" });
      return gemini.info;
    }
    ctx.logger.warn("gemini live fell back to grok", { companyId, reason: gemini.reason });
    return { ...(await grokLiveSession(ctx, companyId, userId, apiKey, settings, params, fetchImpl)), fallbackReason: gemini.reason };
  }
  return grokLiveSession(ctx, companyId, userId, apiKey, settings, params, fetchImpl);
}

async function geminiLiveSession(
  ctx: PluginContext,
  companyId: string,
  userId: string,
  settings: VoiceSettings,
  secrets: { get(path: string): Promise<string | undefined> },
  params: Record<string, unknown>,
  fetchImpl?: FetchLike,
) {
  let geminiKey: string | undefined;
  try {
    geminiKey = await secrets.get("geminiApiKey");
  } catch {
    geminiKey = undefined;
  }
  if (!geminiKey) return { ok: false as const, reason: "no_key" as LiveFallbackReason };
  const keyterms = await keytermsFor(ctx, companyId, settings);
  const profile = await profileFor(ctx, companyId, params.agentId);
  const voice = profile.liveVoice ?? profile.geminiVoice ?? settings.geminiVoice;
  const thinkingLevel = profile.thinkingLevel ?? settings.liveThinkingLevel;

  const screenShare = settings.liveScreenShareEnabled;
  const reserved = await reserveLiveSlice(ctx, liveSliceMicroUsd(thinkingLevel, screenShare));
  if (!reserved.ok) return { ok: false as const, reason: reserved.reason as LiveFallbackReason };
  const sliceId = newFinanceId();
  const sliceEvent = {
    id: sliceId,
    companyId,
    userId,
    agentId: typeof params.agentId === "string" ? params.agentId : null,
    issueId: taskIssueIdOf(params),
    category: "voice_live" as const,
    biller: "google" as const,
    provider: "gemini" as const,
    model: GEMINI_LIVE_MODEL,
    microUsd: reserved.reservation.amount,
  };
  let minted;
  try {
    minted = await mintGeminiLiveToken(geminiKey, { voice, language: settings.language, thinkingLevel, keyterms, proactiveVideo: screenShare }, fetchImpl);
  } catch (err) {
    // Give the slice back only when Google said no (non-2xx) or the call itself threw. A 2xx with a bad body may
    // have minted a token, so it stays counted.
    const refused = !(err instanceof VoiceError) || err.status !== undefined;
    const released = refused ? await releaseLiveSlice(ctx, reserved.reservation) : false;
    ctx.logger.warn("gemini live mint failed", { companyId, status: err instanceof VoiceError ? (err.status ?? null) : null, released });
    await recordVoiceFinance(ctx, { ...sliceEvent, direction: "debit", description: "Gemini Live slice reserved" });
    if (released) await recordVoiceFinance(ctx, { ...sliceEvent, suffix: "release", direction: "credit", description: "Gemini Live slice released" });
    return { ok: false as const, reason: "mint_failed" as LiveFallbackReason };
  }
  await recordVoiceFinance(ctx, { ...sliceEvent, direction: "debit", description: "Gemini Live slice reserved" });
  return {
    ok: true as const,
    info: {
      provider: "gemini" as const,
      token: minted.token,
      expiresAt: minted.expiresAt,
      newSessionExpiresAt: minted.newSessionExpiresAt,
      sliceMinutes: LIVE_SLICE_MINUTES,
      // The browser adds `?access_token=<token>`; the token is never put in a URL here.
      url: GEMINI_LIVE_WS_URL,
      model: GEMINI_LIVE_MODEL,
      voice,
      ...(profile.geminiStyle ? { voiceStyle: profile.geminiStyle } : {}),
      thinkingLevel,
      language: settings.language,
      keyterms,
      // The panel shows the Share screen toggle only for this (and only while the call is on Gemini).
      screenShare,
    },
  };
}

async function grokLiveSession(
  ctx: PluginContext,
  companyId: string,
  userId: string,
  apiKey: string,
  settings: VoiceSettings,
  params: Record<string, unknown>,
  fetchImpl?: FetchLike,
) {
  const minted = await mintLiveToken(apiKey, LIVE_TOKEN_SECONDS, fetchImpl);
  const keyterms = await keytermsFor(ctx, companyId, settings);
  // The whole pass is counted: an upper bound, since the call may end sooner.
  await recordVoiceFinance(ctx, {
    id: newFinanceId(),
    companyId,
    userId,
    agentId: typeof params.agentId === "string" ? params.agentId : null,
    issueId: taskIssueIdOf(params),
    category: "voice_live",
    direction: "debit",
    biller: "xai",
    provider: "grok",
    model: XAI_VOICE_MODEL,
    microUsd: (LIVE_TOKEN_SECONDS / 60) * GROK_LIVE_MICRO_USD_PER_MIN,
    description: "Grok realtime token minted",
    metadata: { basis: "upper_bound", seconds: LIVE_TOKEN_SECONDS },
  });
  ctx.logger.info("live voice session started", { companyId, userId, provider: "grok" });
  return {
    provider: "grok" as const,
    token: minted.token,
    expiresAt: minted.expiresAt,
    url: `${XAI_REALTIME_URL}?model=${encodeURIComponent(XAI_VOICE_MODEL)}`,
    // Sent to xAI as `voice` in the session.update the call opens with.
    voice: await resolveVoice(ctx, companyId, params.agentId, settings.voice),
    // Tried once by the panel if the realtime socket refuses the agent's own voice id.
    companyVoice: settings.voice,
    language: settings.language,
    keyterms,
  };
}

/** One `speak` call and the outcome it came to. The audio is base64 PCM16 mono at `sampleRate`. */
export type SpeakResult =
  | { audio: string; sampleRate: number; provider: VoiceProvider; voice: string; providerMs: number }
  | { error: Exclude<TtsOutcome, "ok"> };

const usageScope = (companyId: string, userId: string, now: Date) => ({
  scopeKind: "company" as const,
  scopeId: companyId,
  namespace: "speak-usage",
  stateKey: `${userId}:${now.toISOString().slice(0, 10)}`,
});

/** Runs `work`, answering `timeout` itself if it has not finished when the deadline passes. */
async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T | { error: "timeout" }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<{ error: "timeout" }>((resolve) => {
    timer = setTimeout(() => resolve({ error: "timeout" }), ms);
  });
  work.catch(() => undefined);
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Turns one chunk of an agent's reply into audio. Provider trouble is an answer (`{error}`), not a throw,
 * so the panel can fall back to the other engine. Wrong caller, wrong agent and bad text throw a VoiceError.
 * One provider call, no retries.
 */
export async function speakAction(
  ctx: PluginContext,
  params: Record<string, unknown>,
  context: PluginPerformActionContext,
  fetchImpl: FetchLike = fetch,
): Promise<SpeakResult> {
  const startedAt = Date.now();
  const { companyId, userId } = requireBoardUser(context);
  const text = params.text;
  if (typeof text !== "string" || text.trim().length < SPEAK_MIN_CHARS) throw new VoiceError("There is nothing to say.");
  if (text.length > SPEAK_MAX_CHARS) throw new VoiceError(`Keep each spoken piece under ${SPEAK_MAX_CHARS} characters.`);
  const agentId = await requireCompanyAgent(ctx, companyId, params.agentId);

  const run = async (): Promise<SpeakResult> => {
    const loaded = await loadVoiceConfig(ctx, companyId);
    const provider: VoiceProvider =
      params.provider === "gemini" || params.provider === "grok" ? params.provider : loaded.settings.defaultProvider;
    const apiKey = await loaded.secrets.get(provider === "gemini" ? "geminiApiKey" : "xaiApiKey");
    if (!apiKey) return { error: "not_configured" };

    // Read before the call, added after an `ok`. Two calls at the same moment can overshoot the cap by one call
    // (at most 600 characters); accepted, a lock would cost more than it saves.
    const scope = usageScope(companyId, userId, new Date());
    let used = 0;
    try {
      const saved = await ctx.state.get(scope);
      used = typeof saved === "number" && Number.isFinite(saved) && saved > 0 ? saved : 0;
    } catch {
      ctx.logger.warn("voice speak usage unreadable", { companyId });
      return { error: "provider_error" };
    }
    if (used + text.length > SPEAK_DAILY_CHAR_CAP) return { error: "daily_limit" };

    const remaining = SPEAK_DEADLINE_MS - (Date.now() - startedAt);
    if (remaining <= 0) return { error: "timeout" };
    const timeoutMs = Math.min(PROVIDER_TIMEOUT_MS, remaining);
    const profile = await profileFor(ctx, companyId, agentId);
    const voice = provider === "gemini" ? (profile.geminiVoice ?? loaded.settings.geminiVoice) : (profile.grokVoice ?? loaded.settings.voice);
    // Gemini TTS cap (PAR-17829 T3): reserve before the call. Refused (cap or unreadable counter) = no Gemini fetch;
    // the answer is a non-ok one, which the panel already turns into the xAI path.
    let reservation: Extract<Awaited<ReturnType<typeof reserveGeminiSpend>>, { ok: true }>["reservation"] | null = null;
    if (provider === "gemini") {
      const reserved = await reserveGeminiSpend(ctx, {
        companyId,
        amount: text.length * GEMINI_TTS_MICRO_USD_PER_CHAR,
        caps: { monthCapMicroUsd: TTS_MONTH_CAP_MICRO_USD, dayCapMicroUsd: TTS_DAY_CAP_MICRO_USD, companyShare: 1 },
        namespace: TTS_SPEND_NAMESPACE,
      });
      if (!reserved.ok) {
        ctx.logger.warn("voice speak gemini budget", { companyId, reason: reserved.reason });
        return { error: "budget" };
      }
      reservation = reserved.reservation;
    }
    const providerStartedAt = Date.now();
    const result =
      provider === "gemini"
        ? await geminiSpeak({ apiKey, text, voice, style: cleanStyle(profile.geminiStyle), timeoutMs }, fetchImpl)
        : await xaiSpeak({ apiKey, text, voice, language: loaded.settings.language, timeoutMs }, fetchImpl);
    const providerMs = Date.now() - providerStartedAt;
    if (reservation) {
      // Settle at the same figure on ok; give back only what Google did not bill; a timeout or 5xx keeps it.
      if (result.outcome === "ok") await settleGeminiSpend(ctx, reservation, reservation.amount);
      else if (result.outcome === "auth_failed" || result.outcome === "rate_limited") await releaseGeminiSpend(ctx, reservation, { charged: "no" });
    }
    // Counts and outcomes only: never the key, the text or a provider error body.
    ctx.logger.info("voice speak", { companyId, provider, outcome: result.outcome, chars: text.length, ms: providerMs });
    if (result.outcome !== "ok") return { error: result.outcome };
    await recordVoiceFinance(ctx, {
      id: newFinanceId(),
      companyId,
      userId,
      agentId,
      issueId: taskIssueIdOf(params),
      category: "voice_tts",
      direction: "debit",
      biller: provider === "gemini" ? "google" : "xai",
      provider: provider === "gemini" ? "gemini" : "grok",
      model: provider === "gemini" ? "gemini-tts" : "xai-tts",
      microUsd: text.length * (provider === "gemini" ? GEMINI_TTS_MICRO_USD_PER_CHAR : XAI_TTS_MICRO_USD_PER_CHAR),
      description: "Voice speak",
      metadata: { characters: text.length, voice },
    });
    try {
      await ctx.state.set(scope, used + text.length);
    } catch {
      ctx.logger.warn("voice speak usage not saved", { companyId });
    }
    return { audio: result.audio, sampleRate: TTS_SAMPLE_RATE, provider, voice, providerMs };
  };

  return withDeadline(run(), SPEAK_DEADLINE_MS);
}
