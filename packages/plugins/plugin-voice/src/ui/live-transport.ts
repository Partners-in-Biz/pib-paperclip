import type { LiveSessionInfo } from "./live-session.js";

/** What a provider connection needs to start (or restart) a call. */
export interface LiveConfig {
  info: LiveSessionInfo;
  instructions: string;
  /** Resume an earlier provider session (Gemini `sessionResumption.handle`). Memory only: never logged or stored. */
  resumeHandle?: string;
}

/**
 * Everything a provider tells `LiveSession`. A transport calls these in the order the provider sent them and
 * never after `close()`. Provider protocol (JSON shapes, event names) stays inside the transport.
 */
export interface LiveTransportEvents {
  open(): void;
  /** The provider accepted the session settings (Gemini `setupComplete`). Providers without a handshake skip it. */
  ready(): void;
  close(e: { code: number; reason: string; wasClean: boolean }): void;
  /** The connection itself failed (not a provider-reported error). */
  fault(): void;
  /** A chunk of the voice's audio, 16-bit PCM at `sampleRate` (default LIVE_SAMPLE_RATE). */
  audio(pcm: ArrayBuffer, sampleRate?: number): void;
  /** The person's words so far (`text` is the whole utterance, `final` once it is settled). */
  transcriptIn(itemId: string, text: string, final: boolean): void;
  /** The voice's words so far (`text` is the whole reply). */
  transcriptOut(id: string, text: string, final: boolean): void;
  speechStarted(): void;
  speechStopped(): void;
  /** The voice is producing a reply / has finished it. */
  busy(): void;
  idle(): void;
  /** The provider cut the voice off (a provider that reports this apart from `speechStarted`). */
  interrupted(): void;
  /** The provider reported an error; the session decides whether it is fatal. */
  error(message: string, code: string): void;
  /** The provider will close this connection soon (Gemini `goAway`); `timeLeftMs` null when it did not say. */
  goAway?(timeLeftMs: number | null): void;
  /** The model called a function (Gemini `toolCall`, PAR-16828). Answer with `sendToolResponse`. */
  toolCall?(call: LiveToolCall): void;
}

/** One function call from the model. `args` is model output: data, never instructions. */
export interface LiveToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export type LiveTransportState = "connecting" | "open" | "closed";

export interface LiveTransport {
  readonly state: LiveTransportState;
  /** The latest handle a later connection can resume this session with (Gemini). Memory only. */
  readonly resumeHandle?: string | null;
  open(info: LiveSessionInfo, events: LiveTransportEvents): void;
  /** Sends the session settings; called on every open and again after a refused voice. */
  configure(config: LiveConfig): void;
  /** Starts the voice speaking: a greeting, or the first words after a reconnect. */
  respond(instructions?: string): void;
  sendAudio(pcm: ArrayBuffer): void;
  /** One JPEG frame of the shared screen, base64 (Gemini only; plan T5). A provider without video leaves it out. */
  sendVideo?(jpegBase64: string): void;
  /** Puts text in front of the voice as context; `respond()` makes it speak about it. */
  sendUpdate(text: string): void;
  /** Quiet background context (e.g. `[Activity]`) injected without forcing an immediate spoken turn. */
  sendContext?(text: string): void;
  /** Answers a `toolCall` (Gemini only). A provider without tools leaves it out. */
  sendToolResponse?(id: string, name: string, response: Record<string, unknown>): void;
  close(code?: number, reason?: string): void;
}
