import { GEMINI_LIVE_NEW_SESSION_SECONDS } from "./limits.js";
import { LIVE_CONTEXT_TARGET_TOKENS, LIVE_CONTEXT_TRIGGER_TOKENS, LIVE_SLICE_MINUTES, type LiveThinkingLevel } from "./live-price.js";
import { GEMINI_AUTH_TOKENS_URL, GEMINI_LIVE_MODEL, GEMINI_OPEN_IN_APP, GEMINI_POST_TO_AGENT } from "./namespace.js";
import { VoiceError } from "./xai.js";

type FetchLike = typeof fetch;

export const POST_TO_AGENT = GEMINI_POST_TO_AGENT;
export const OPEN_IN_APP = GEMINI_OPEN_IN_APP;

/**
 * Locked in the token like the rest of the setup, so a client cannot add tools. The browser does the post with the
 * person's own session and answers at once; the agent's reply comes back later as an `[Update]` turn.
 */
export const POST_TO_AGENT_DECLARATION = {
  name: POST_TO_AGENT,
  description:
    "Pass a request to the agent this chat is with, as the person's own comment in Agent Chat. Use it for anything that needs work, a lookup, a change, a message or a decision you cannot answer from the briefing. It returns at once; the agent works in the background and its reply comes later as an [Update].",
  parameters: {
    type: "OBJECT",
    properties: {
      text: { type: "STRING", description: "The request in the person's own words, complete enough to act on without the call." },
    },
    required: ["text"],
  },
};

/** Safe same-origin Paperclip SPA navigation so the agent can pull up a task, chat, or view on the open screen. */
export const OPEN_IN_APP_DECLARATION = {
  name: OPEN_IN_APP,
  description:
    "Open a Paperclip task, agent chat, or workspace screen for the person to see while the voice call continues. Accepts a task ref (e.g. 'PAR-16648'), a chat target (e.g. 'chat:marcus'), or a workspace view ('inbox', 'dashboard', 'tasks', 'agents', 'projects', 'goals', 'costs').",
  parameters: {
    type: "OBJECT",
    properties: {
      target: { type: "STRING", description: "Task ref (PAR-123), chat:<agent>, or view name (inbox, dashboard, tasks, agents, projects, goals, costs)." },
    },
    required: ["target"],
  },
};

/**
 * The setup keys the token locks, and so the `fieldMask` (plan PAR-16196 rev 4, "Locked token setup"; T0 PAR-16210).
 * Top-level names only: a nested path (`generationConfig.speechConfig`) let a client override leak in T0 check 3.
 * `sessionResumption` and `systemInstruction` are left out on purpose: the browser sets those two (T0 check 5, A14).
 */
export const GEMINI_LIVE_LOCKED_FIELDS = [
  "model",
  "generationConfig",
  "realtimeInputConfig",
  "inputAudioTranscription",
  "outputAudioTranscription",
  "contextWindowCompression",
  "proactivity",
  "tools",
] as const;

export const GEMINI_LIVE_FIELD_MASK = GEMINI_LIVE_LOCKED_FIELDS.join(",");

export interface GeminiLiveLock {
  voice: string;
  /** Config `language` (e.g. "en", "af", "en-GB"); mapped to a BCP-47 code where we know it, else left to Gemini. */
  language: string;
  thinkingLevel: LiveThinkingLevel;
  keyterms: string[];
  /** `liveScreenShareEnabled`: lets the model speak up about the shared screen unasked (T5). Locked, so a client cannot turn it on. */
  proactiveVideo: boolean;
}

/** Gemini Live wants a region-tagged code (T0 used en-US). A bare code we cannot map is left out: Gemini detects it. */
export function geminiLanguageCode(language: string): string | undefined {
  const code = language.trim();
  if (/^[a-z]{2,3}-[A-Za-z]{2,4}$/.test(code)) return code;
  const known: Record<string, string> = { en: "en-US", af: "af-ZA" };
  return known[code.toLowerCase()];
}

/** The locked `bidiGenerateContentSetup`. Its keys are exactly GEMINI_LIVE_LOCKED_FIELDS. */
export function geminiLiveSetup(lock: GeminiLiveLock) {
  const languageCode = geminiLanguageCode(lock.language);
  return {
    model: GEMINI_LIVE_MODEL,
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: { prebuiltVoiceConfig: { voiceName: lock.voice } },
        ...(languageCode ? { languageCode } : {}),
      },
      thinkingConfig: { thinkingLevel: lock.thinkingLevel },
    },
    realtimeInputConfig: { automaticActivityDetection: { disabled: false }, activityHandling: "START_OF_ACTIVITY_INTERRUPTS" },
    inputAudioTranscription: { customVocabulary: lock.keyterms },
    outputAudioTranscription: {},
    // int64 fields go as strings (`@google/genai` ContextWindowCompressionConfig / SlidingWindow).
    contextWindowCompression: {
      triggerTokens: String(LIVE_CONTEXT_TRIGGER_TOKENS),
      slidingWindow: { targetTokens: String(LIVE_CONTEXT_TARGET_TOKENS) },
    },
    // Inside the one top-level `proactivity` mask entry, never a nested mask path (T0 check 3).
    proactivity: { proactiveAudio: true, proactiveVideo: lock.proactiveVideo },
    tools: [{ functionDeclarations: [POST_TO_AGENT_DECLARATION, OPEN_IN_APP_DECLARATION] }],
  };
}

/** The `auth_tokens` body: one use, first socket within 60 s, dead at the slice end. */
export function geminiLiveMintBody(lock: GeminiLiveLock, now: number) {
  return {
    uses: 1,
    expireTime: new Date(now + LIVE_SLICE_MINUTES * 60_000).toISOString(),
    newSessionExpireTime: new Date(now + GEMINI_LIVE_NEW_SESSION_SECONDS * 1000).toISOString(),
    bidiGenerateContentSetup: geminiLiveSetup(lock),
    fieldMask: GEMINI_LIVE_FIELD_MASK,
  };
}

export interface GeminiLiveToken {
  token: string;
  /** Slice end, unix seconds. */
  expiresAt: number;
  /** The first socket must open before this, unix seconds. */
  newSessionExpiresAt: number;
}

/**
 * Mints one locked Gemini Live token. A non-2xx throws a VoiceError with the status only: Google error bodies can
 * echo the request, and the key is never in any text this returns or throws.
 */
export async function mintGeminiLiveToken(
  apiKey: string,
  lock: GeminiLiveLock,
  fetchImpl: FetchLike = fetch,
  now: number = Date.now(),
): Promise<GeminiLiveToken> {
  const res = await fetchImpl(GEMINI_AUTH_TOKENS_URL, {
    method: "POST",
    headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify(geminiLiveMintBody(lock, now)),
  });
  if (!res.ok) {
    const hint = res.status === 401 || res.status === 403 ? " Check the Gemini key in Voice settings." : res.status === 429 ? " Gemini is rate limiting or out of credit." : "";
    throw new VoiceError(`Starting a Gemini live session failed (${res.status}).${hint}`, res.status);
  }
  // A 2xx with a bad body throws without a status: the caller keeps that slice counted (a token may exist).
  let body: { name?: unknown } = {};
  try {
    body = (await res.json()) as { name?: unknown };
  } catch {
    // Handled below as "no token".
  }
  if (typeof body.name !== "string" || !body.name) throw new VoiceError("Gemini returned no session token.");
  return {
    token: body.name,
    expiresAt: Math.floor(now / 1000) + LIVE_SLICE_MINUTES * 60,
    newSessionExpiresAt: Math.floor(now / 1000) + GEMINI_LIVE_NEW_SESSION_SECONDS,
  };
}
