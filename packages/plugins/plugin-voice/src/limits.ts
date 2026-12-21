/**
 * Every size and timeout of the spoken-reply path in one place, so a dogfood run can retune them
 * without touching logic (plan PAR-14808, T1).
 */

/** The Gemini text-to-speech model. One constant, no per-company setting. */
export const GEMINI_TTS_MODEL = "gemini-3.8-flash-tts";

/** Both providers answer headerless PCM16 little-endian mono at this rate. */
export const TTS_SAMPLE_RATE = 24000;

/** One `speak` call carries at least 1 and at most this many characters. */
export const SPEAK_MIN_CHARS = 1;
export const SPEAK_MAX_CHARS = 600;

/** Characters one person may have spoken per UTC day. */
export const SPEAK_DAILY_CHAR_CAP = 50_000;

/** The provider fetch is aborted after this long. */
export const PROVIDER_TIMEOUT_MS = 12_000;

/** The whole action answers `timeout` itself after this long; the host RPC gives up at 30 s. */
export const SPEAK_DEADLINE_MS = 20_000;

/** A provider answer above this many audio bytes (about 60 s of 24 kHz PCM16) is treated as a bad body. */
export const MAX_TTS_AUDIO_BYTES = 3 * 1024 * 1024;

/** Longest Gemini style line sent in `speech_metadata.style`. */
export const GEMINI_STYLE_MAX_CHARS = 120;

/** Spoken-reply text (T3): cap before "The rest is in the chat.", first and later chunk sizes. */
export const SPEECH_MAX_CHARS = 1_500;
/** PAR-14996 T3: was 160; the first chunk is shorter so speech starts sooner. Revert alone by setting 160. */
export const SPEECH_FIRST_CHUNK_CHARS = 90;
export const SPEECH_CHUNK_CHARS = 300;

/** Direct-mode endpointing (T3): all times in ms, levels are RMS 0..1 from `level()` in `ui/audio.ts`. */
export const ENDPOINT_SPEECH_LEVEL = 0.02;
export const ENDPOINT_START_MS = 150;
/** PAR-14996 T3: was 1_200. Revert alone by setting 1_200. */
export const ENDPOINT_END_QUIET_MS = 900;
export const ENDPOINT_MAX_UTTERANCE_MS = 90_000;
/** Barge-in: level above this multiple of the speech level for this long. */
export const BARGE_IN_LEVEL_FACTOR = 2;
export const BARGE_IN_MS = 300;
/** Audio kept from before speech was detected, so the first syllable is not cut off. */
export const ENDPOINT_PREROLL_MS = 300;

/**
 * PAR-15051 M1 noise filter. A turn starts at a level of max(ENDPOINT_SPEECH_LEVEL, NOISE_FLOOR_FACTOR x noise
 * floor), where the noise floor is the NOISE_FLOOR_PERCENTILE-th percentile of the levels heard outside speech in
 * the last NOISE_WINDOW_MS. ENDPOINT_MAX_START_LEVEL caps it, so a person who talks from the first moment (their
 * own voice fills the window) is still heard. Revert alone by setting NOISE_FLOOR_FACTOR to 0.
 */
export const NOISE_FLOOR_FACTOR = 3;
export const NOISE_FLOOR_PERCENTILE = 20;
export const NOISE_WINDOW_MS = 3_000;
export const ENDPOINT_MAX_START_LEVEL = 0.12;
/**
 * PAR-15051 M1: an utterance with less speech than this (end minus start, minus the quiet tail) is a noise burst:
 * no transcribe call, no turn row and no note, only a count in the timing stamp. Revert alone by setting 0.
 */
export const MIN_SPEECH_MS = 400;
/**
 * PAR-15051 M1 item 8: speech-to-text "phantom" phrases that noise turns into. A transcript that is only one of these
 * (case and punctuation ignored; "" stands for punctuation only, such as ".") is dropped: no post and no turn row,
 * only a count in the timing stamp. Revert alone with an empty list.
 */
export const PHANTOM_TRANSCRIPTS: readonly string[] = ["thank you", "thanks for watching", "subscribe", "you", "bye", ""];
/** PAR-15051 M1: Direct turns are sent to speech-to-text as 16 kHz mono WAV (a third smaller than 24 kHz). */
export const STT_SAMPLE_RATE = 16_000;

/** Direct session (T4): the always-on reply poll, the re-reads after a live event, and retries. */
export const DIRECT_REPLY_POLL_MS = 10_000;
/** After a live event finds nothing yet (the row can land after the event): read again at +1 s and +3 s. */
export const DIRECT_REFETCH_MS = [1_000, 3_000] as const;
/** One turn is posted at most this many times, with one clientRequestId. */
export const DIRECT_SEND_ATTEMPTS = 3;
/** A Grok chunk is tried this many times before the rest of the reply is left in the chat. */
export const XAI_SPEAK_ATTEMPTS = 2;

/** PAR-14996 T3: was off (Grok only). Prefetch one chunk ahead for Gemini too; a non-ok falls back to Grok as before. Revert alone with false. */
export const GEMINI_PREFETCH = true;
/**
 * PAR-14996 T3: was a flat 10 s (DIRECT_REPLY_POLL_MS). For DIRECT_AWAIT_FAST_MS after the latest turn post
 * (`lastTurnPostedAt`) the reply is read every DIRECT_AWAIT_POLL_MS; outside it, every 10 s. Revert alone by
 * setting DIRECT_AWAIT_POLL_MS to 10_000 (or DIRECT_AWAIT_FAST_MS to 0).
 */
export const DIRECT_AWAIT_POLL_MS = 2_000;
export const DIRECT_AWAIT_FAST_MS = 90_000;

/** PAR-15051 T1a: the local "One moment" line plays for a turn with no reply audio this long after its end of speech. */
export const FILLER_AFTER_MS = 300;

/**
 * PAR-21697: an empty transcript for an utterance at least this long and this loud is tried once more before it is
 * called not heard, and a second empty answer is said aloud ("Sorry, I didn't catch that"). Quieter or shorter
 * utterances (room noise, a far voice) stay silent not-heard turns. Live 21 Dec: 3,072 ms at peak 0.395 came back empty.
 */
export const STT_RETRY_MIN_SPEECH_MS = 1_000;
export const STT_RETRY_MIN_PEAK = 0.15;

/**
 * PAR-15051 T1b (Q6): the Direct engine for a person and company that picked none. The rule: the engine with the
 * lower `tts` p50, or Gemini when the two are within 1 s. The T3b after-run on live 0.2.9 (PAR-15103, n=16 per
 * engine) has Gemini `tts` p50 4.50 s and Grok 1.01 s. The gap is 3.49 s, over 1 s, so Grok is the default.
 * Gemini is still used when a person or company saves it (and needs its key). Revert alone by setting "gemini".
 */
export const DIRECT_DEFAULT_ENGINE: "gemini" | "grok" = "grok";

/**
 * PAR-16196 T1: a Gemini Live token must open its first socket within this many seconds of the mint
 * (`newSessionExpireTime`); a resume on the same token still works until the slice ends (T0 check 6).
 * The slice length and money are in live-price.ts.
 */
export const GEMINI_LIVE_NEW_SESSION_SECONDS = 60;
