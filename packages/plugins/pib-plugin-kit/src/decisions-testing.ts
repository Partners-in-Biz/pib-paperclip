/**
 * Test helpers for the Gemini Decisions cap (PAR-17829 T2b). Each plugin's `decisions-caps.spec.ts` uses them to show
 * that a call over the cap makes no request, and that one worst-case call (reserve x attempts) fits the day cap.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { GEMINI_DECISIONS_SPEND_NAMESPACE } from "./decisions.js";
import { geminiSpendDayKey, type GeminiSpendCaps } from "./gemini-spend.js";

type StateKey = { scopeKind: string; scopeId?: string; namespace?: string; stateKey: string };
const keyOf = (k: StateKey) => `${k.scopeKind}|${k.scopeId ?? ""}|${k.namespace}|${k.stateKey}`;

/** In-memory plugin state (`get`/`set`/`delete`). `map` holds the counters, keyed `scopeKind|scopeId|namespace|stateKey`. */
export function memorySpendState(): { state: PluginContext["state"]; map: Map<string, unknown> } {
  const map = new Map<string, unknown>();
  const state = {
    get: async (k: StateKey) => map.get(keyOf(k)) ?? null,
    set: async (k: StateKey, v: unknown) => void map.set(keyOf(k), v),
    delete: async (k: StateKey) => void map.delete(keyOf(k)),
  } as unknown as PluginContext["state"];
  return { state, map };
}

const daySlot = (now: Date): StateKey => ({ scopeKind: "instance", namespace: GEMINI_DECISIONS_SPEND_NAMESPACE, stateKey: geminiSpendDayKey(now) });

/** Puts today's (UTC) instance day counter of the decisions namespace at the day cap: the next reserve is refused. */
export async function exhaustDecisionsDay(state: PluginContext["state"], caps: GeminiSpendCaps, now: Date = new Date()): Promise<void> {
  await state.set(daySlot(now) as never, caps.dayCapMicroUsd);
}

/** Today's (UTC) instance day counter of the decisions namespace, in micro-USD. */
export async function decisionsDaySpent(state: PluginContext["state"], now: Date = new Date()): Promise<number> {
  return Number((await state.get(daySlot(now) as never)) ?? 0);
}

/**
 * Reads the largest reserve a test's calls took. Call `seen()` from the fake fetch: the reserve of the request being
 * made is already in the day counter, and an answer without `usage` keeps it, so the step since the last `seen()` is
 * that request's reserve.
 */
export function reserveTracker(state: PluginContext["state"]) {
  let last = 0;
  let max = 0;
  let requests = 0;
  return {
    async seen(): Promise<void> {
      const now = await decisionsDaySpent(state);
      max = Math.max(max, now - last);
      last = now;
      requests += 1;
    },
    /** The largest single reserve seen, in micro-USD. */
    get max(): number {
      return max;
    },
    get requests(): number {
      return requests;
    },
  };
}
