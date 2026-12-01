/**
 * Level-based utterance endpointing for direct voice mode (plan PAR-14808, T3). Fed one level per
 * audio frame with that frame's length in ms, so it is deterministic and needs no timers.
 * Values come from `src/limits.ts`.
 *
 * PAR-15051 M1: the level that starts a turn follows the room. It is the rolling noise floor (a low percentile
 * of the levels heard outside speech) times NOISE_FLOOR_FACTOR, never under ENDPOINT_SPEECH_LEVEL and never over
 * ENDPOINT_MAX_START_LEVEL. It is frozen for the length of an utterance, so its end is judged against the same
 * level that started it.
 */
import {
  BARGE_IN_LEVEL_FACTOR,
  BARGE_IN_MS,
  ENDPOINT_END_QUIET_MS,
  ENDPOINT_MAX_START_LEVEL,
  ENDPOINT_MAX_UTTERANCE_MS,
  ENDPOINT_SPEECH_LEVEL,
  ENDPOINT_START_MS,
  NOISE_FLOOR_FACTOR,
  NOISE_FLOOR_PERCENTILE,
  NOISE_WINDOW_MS,
} from "../limits.js";

export type EndpointEvent = "start" | "end" | "cap" | null;

export interface EndpointOptions {
  speechLevel?: number;
  startMs?: number;
  endQuietMs?: number;
  maxUtteranceMs?: number;
  noiseFactor?: number;
  maxStartLevel?: number;
}

/** What the endpointer measured of the utterance that just ended. */
export interface UtteranceStats {
  /** Speech in the utterance: its length minus the quiet tail that ended it. */
  speechMs: number;
  /** Loudest frame level from the first loud frame to the end. */
  peakLevel: number;
  /** The level that started it (the adaptive start level, frozen at the start). */
  startLevel: number;
}

export class Endpointer {
  private readonly speechLevel: number;
  private readonly startMs: number;
  private readonly endQuietMs: number;
  private readonly maxUtteranceMs: number;
  private readonly noiseFactor: number;
  private readonly maxStartLevel: number;
  private speaking = false;
  private loudMs = 0;
  private quietMs = 0;
  private utteranceMs = 0;
  private peak = 0;
  private frozenLevel: number;
  /** Levels heard outside speech, newest last, with their frame lengths; kept to NOISE_WINDOW_MS. */
  private readonly noise: Array<{ level: number; ms: number }> = [];
  private noiseMs = 0;
  private last: UtteranceStats | null = null;

  constructor(opts: EndpointOptions = {}) {
    this.speechLevel = opts.speechLevel ?? ENDPOINT_SPEECH_LEVEL;
    this.startMs = opts.startMs ?? ENDPOINT_START_MS;
    this.endQuietMs = opts.endQuietMs ?? ENDPOINT_END_QUIET_MS;
    this.maxUtteranceMs = opts.maxUtteranceMs ?? ENDPOINT_MAX_UTTERANCE_MS;
    this.noiseFactor = opts.noiseFactor ?? NOISE_FLOOR_FACTOR;
    this.maxStartLevel = Math.max(this.speechLevel, opts.maxStartLevel ?? ENDPOINT_MAX_START_LEVEL);
    this.frozenLevel = this.speechLevel;
  }

  get inSpeech(): boolean {
    return this.speaking;
  }

  /** The stats of the utterance the last `end` or `cap` closed; null before the first one. */
  get lastUtterance(): UtteranceStats | null {
    return this.last;
  }

  /** The rolling noise floor: the NOISE_FLOOR_PERCENTILE-th percentile of the window, 0 while it is empty. */
  get noiseFloor(): number {
    if (this.noise.length === 0) return 0;
    const sorted = this.noise.map((n) => n.level).sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((NOISE_FLOOR_PERCENTILE / 100) * sorted.length) - 1))]!;
  }

  /** The level a turn starts at now: max(speech level, factor x floor), capped. */
  get startLevel(): number {
    if (this.speaking) return this.frozenLevel;
    return Math.min(this.maxStartLevel, Math.max(this.speechLevel, this.noiseFactor * this.noiseFloor));
  }

  /** `start` once speech held for the start time; `end` after the quiet time; `cap` at the hard limit. */
  push(level: number, frameMs: number): EndpointEvent {
    if (!this.speaking) {
      this.hearNoise(level, frameMs);
      const threshold = this.startLevel;
      const loud = level >= threshold;
      // A short burst (cough, click) resets here.
      this.loudMs = loud ? this.loudMs + frameMs : 0;
      this.peak = loud ? Math.max(this.peak, level) : 0;
      if (this.loudMs < this.startMs) return null;
      this.speaking = true;
      this.frozenLevel = threshold;
      this.utteranceMs = this.loudMs;
      this.quietMs = 0;
      return "start";
    }
    this.utteranceMs += frameMs;
    const loud = level >= this.frozenLevel;
    if (loud) this.peak = Math.max(this.peak, level);
    this.quietMs = loud ? 0 : this.quietMs + frameMs;
    if (this.utteranceMs >= this.maxUtteranceMs) {
      this.close();
      return "cap";
    }
    if (this.quietMs >= this.endQuietMs) {
      this.close();
      return "end";
    }
    return null;
  }

  /** Forgets the utterance in progress; the noise floor is kept (it belongs to the room, not the turn). */
  reset(): void {
    this.speaking = false;
    this.loudMs = 0;
    this.quietMs = 0;
    this.utteranceMs = 0;
    this.peak = 0;
  }

  private close(): void {
    this.last = { speechMs: Math.max(0, this.utteranceMs - this.quietMs), peakLevel: this.peak, startLevel: this.frozenLevel };
    this.reset();
  }

  private hearNoise(level: number, frameMs: number): void {
    this.noise.push({ level, ms: frameMs });
    this.noiseMs += frameMs;
    while (this.noise.length > 1 && this.noiseMs - this.noise[0]!.ms >= NOISE_WINDOW_MS) this.noiseMs -= this.noise.shift()!.ms;
  }
}

/** Barge-in while the agent speaks: a level well above the speech level for a short while. */
export class BargeInDetector {
  private loudMs = 0;
  private readonly threshold: number;
  private readonly holdMs: number;

  constructor(opts: { speechLevel?: number; factor?: number; holdMs?: number } = {}) {
    this.threshold = (opts.speechLevel ?? ENDPOINT_SPEECH_LEVEL) * (opts.factor ?? BARGE_IN_LEVEL_FACTOR);
    this.holdMs = opts.holdMs ?? BARGE_IN_MS;
  }

  /** True once, when the loud stretch reaches the hold time; the stretch then starts over. */
  push(level: number, frameMs: number): boolean {
    this.loudMs = level >= this.threshold ? this.loudMs + frameMs : 0;
    if (this.loudMs < this.holdMs) return false;
    this.loudMs = 0;
    return true;
  }

  reset(): void {
    this.loudMs = 0;
  }
}
