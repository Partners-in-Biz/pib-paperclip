import type { LiveSessionInfo } from "./live-session.js";

/** What a provider connection needs to start (or restart) a call. */
export interface LiveConfig {
  info: LiveSessionInfo;
  instructions: string;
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
}

export type LiveTransportState = "connecting" | "open" | "closed";

export interface LiveTransport {
  readonly state: LiveTransportState;
  open(info: LiveSessionInfo, events: LiveTransportEvents): void;
  /** Sends the session settings; called on every open and again after a refused voice. */
  configure(config: LiveConfig): void;
  /** Starts the voice speaking: a greeting, or the first words after a reconnect. */
  respond(instructions?: string): void;
  sendAudio(pcm: ArrayBuffer): void;
  /** Puts text in front of the voice as context; `respond()` makes it speak about it. */
  sendUpdate(text: string): void;
  close(code?: number, reason?: string): void;
}
