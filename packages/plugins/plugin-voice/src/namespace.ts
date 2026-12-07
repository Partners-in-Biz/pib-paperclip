export const PLUGIN_ID = "partnersinbiz.voice";
export const PLUGIN_VERSION = "0.5.1";

/** xAI endpoints. Grok voice for both the voice note and the live session. */
export const XAI_STT_URL = "https://api.x.ai/v1/stt";
export const XAI_CLIENT_SECRETS_URL = "https://api.x.ai/v1/realtime/client_secrets";
export const XAI_REALTIME_URL = "wss://api.x.ai/v1/realtime";
export const XAI_STT_MODEL = "grok-voice-transcribe-2.0";
export const XAI_VOICE_MODEL = "grok-voice-latest";

/** Text-to-speech endpoints (direct voice mode, `speak` action). */
export const GEMINI_INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";
export const XAI_TTS_URL = "https://api.x.ai/v1/tts";

/** Gemini Live (plan PAR-16196): the worker mints a locked one-use token; the browser opens the constrained socket. */
export const GEMINI_AUTH_TOKENS_URL = "https://generativelanguage.googleapis.com/v1beta/auth_tokens";
export const GEMINI_LIVE_WS_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContentConstrained";
export const GEMINI_LIVE_MODEL = "models/gemini-4-live";
/** Functions Gemini Live may call (locked in the ephemeral token): background agent work + showing a page on screen. */
export const GEMINI_POST_TO_AGENT = "post_to_agent";
export const GEMINI_OPEN_IN_APP = "open_in_app";
export const GEMINI_VOICES_URL = "https://generativelanguage.googleapis.com/v1beta/voices?type=prebuilt";
