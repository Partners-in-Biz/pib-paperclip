/**
 * PAR-21790: end a Hermes run that makes no progress instead of letting it
 * sit until timeoutSec.
 *
 * Progress is a model or tool event on Hermes' stream-json stdout (`text`,
 * `tool_use`, `tool_result`, `result`). The `system/init` event and the
 * gateway's start banner (`Session:`, `Queued admission:`) are not progress:
 * a run that printed only those never started a turn.
 *
 * Seen in production: a resumed prompt queued behind an earlier run's turn
 * that was still running in the gateway (60 min of nothing), and a Mac whose
 * Claude provider never sent a chunk (Hermes' own stale-stream limit is
 * 1800 s per attempt, 3 attempts: 90 min of nothing).
 */

import type { HermesStreamEvent } from "./session-checkpoint.js";

export const DEFAULT_NO_PROGRESS_TIMEOUT_SEC = 900;
export const NO_PROGRESS_ERROR_CODE = "no_progress";

export type NoProgressPhase = "no_turn" | "idle";

export interface NoProgressStall {
  phase: NoProgressPhase;
  limitSec: number;
  /** The last progress event (e.g. "tool terminal"), or null when none came. */
  lastEvent: string | null;
  /** The run's own reason, for the log, the run error and the issue. */
  reason: string;
}

export interface NoProgressWatchdog {
  /** Call for every stream-json event Hermes prints. */
  noteEvent(event: HermesStreamEvent): void;
  /** The stall that stopped the run, or null. */
  stall(): NoProgressStall | null;
  /** Clears the timer; call once the process has ended. */
  stop(): void;
}

export interface NoProgressWatchdogOptions {
  limitSec: number;
  /** Seconds between SIGTERM and SIGKILL. */
  killGraceSec: number;
  /** The running Hermes process (local, or the ssh client), or null once it has ended. */
  getProcess: () => { signal: (signal: NodeJS.Signals) => void } | null;
  onLog: (line: string) => Promise<void>;
}

/** True for the events that show a turn is moving: model text and tool calls. */
export function isProgressEvent(event: HermesStreamEvent): boolean {
  return event.type === "text" || event.type === "tool_use" || event.type === "tool_result" || event.type === "result";
}

function describeEvent(event: HermesStreamEvent): string {
  if ((event.type === "tool_use" || event.type === "tool_result") && event.name) {
    return `${event.type === "tool_use" ? "tool" : "tool result"} ${event.name}`;
  }
  return event.type === "text" ? "model text" : event.type;
}

function stallReason(phase: NoProgressPhase, limitSec: number, lastEvent: string | null): string {
  const minutes = Math.round((limitSec / 60) * 10) / 10;
  return phase === "no_turn"
    ? `Hermes started but no turn began within ${minutes} min (no model or tool event): the prompt was likely queued behind earlier work in the session, or the model provider never answered. Stopped early instead of waiting for timeoutSec.`
    : `Hermes made no progress for ${minutes} min (last event: ${lastEvent}; no model or tool event since): the model provider or a tool stopped responding. Stopped early instead of waiting for timeoutSec.`;
}

/** Returns null when limitSec is 0 or less (watchdog off). */
export function startNoProgressWatchdog(opts: NoProgressWatchdogOptions): NoProgressWatchdog | null {
  if (!(opts.limitSec > 0)) return null;
  let timer: NodeJS.Timeout | null = null;
  let killTimer: NodeJS.Timeout | null = null;
  let stopped = false;
  let lastEvent: string | null = null;
  let stalled: NoProgressStall | null = null;

  const fire = () => {
    timer = null;
    if (stopped || stalled) return;
    const running = opts.getProcess();
    if (!running) return;
    const phase: NoProgressPhase = lastEvent ? "idle" : "no_turn";
    stalled = { phase, limitSec: opts.limitSec, lastEvent, reason: stallReason(phase, opts.limitSec, lastEvent) };
    void opts.onLog(`[hermes] ${stalled.reason}\n`).catch(() => undefined);
    running.signal("SIGTERM");
    killTimer = setTimeout(() => {
      killTimer = null;
      opts.getProcess()?.signal("SIGKILL");
    }, Math.max(1, opts.killGraceSec) * 1000);
    killTimer.unref?.();
  };
  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(fire, opts.limitSec * 1000);
    timer.unref?.();
  };
  arm();

  return {
    noteEvent(event) {
      if (stopped || stalled || !isProgressEvent(event)) return;
      lastEvent = describeEvent(event);
      arm();
    },
    stall: () => stalled,
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
      // A pending SIGKILL stays armed (unref'd) in case SIGTERM was ignored.
    },
  };
}
