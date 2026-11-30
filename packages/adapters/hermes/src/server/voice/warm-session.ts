/**
 * Which voice turn may run warm (PAR-15073 plan, 5.4 "Call start", "First turn of a call",
 * "Records"; M4e, PAR-15339).
 *
 * The server process owns one voice session host (`setVoiceSessionHost`, at server start). The
 * call-start route pre-warms a chat (`prewarmVoiceChat`): host process, then the chat's session if no
 * run is active on the chat. A voice turn then asks `takeWarmVoiceTurn`:
 * - session loaded: warm;
 * - load still running: wait up to {@link VOICE_FIRST_TURN_WAIT_MS}, then warm;
 * - else cold (with the voice profile). The process is kept, and `reloadAfterColdRun` loads the
 *   session once that run has finished.
 *
 * Route (PAR-15552): the session is opened with the run's route (model, provider, reasoning, turn
 * limit), so it runs the voice profile whatever the Hermes home's default model is. A turn whose route
 * differs from the one the session was opened with runs cold, and `reloadAfterColdRun` reopens the
 * session with that turn's route.
 *
 * Sessions (decision D6, PAR-15338 review): a chat with no saved session gets `newSession` with the
 * instructions. A saved session is loaded only when Hermes's store says an ACP client created it
 * (`sessions.source = "acp"`): a session first created by a cold `hermes chat` run keeps that run's
 * env prompt in its saved policy, so it is never loaded warm; that chat's voice turns run cold. Both
 * paths save `{ sessionId }`, so the cold path resumes a warm-created session as any other.
 *
 * Nothing here is persisted: chat state is process memory, keyed like the host (company, agent,
 * chat), and is dropped when its process stops.
 */
import { createHash } from "node:crypto";
import { readSessionSource } from "../session-metering.js";
import { VoiceInstructionsError, voiceSessionRouteKey, type VoiceSessionRoute } from "./session-instructions.js";
import { voiceHostFingerprint, type VoiceHostKey, type VoiceHostStopReason, type VoiceSessionHost, type VoiceWarmProcess } from "./session-host.js";

export const VOICE_FIRST_TURN_WAIT_MS = 3_000;

/** Everything a warm process and its session depend on, derived from the agent config by the adapter. */
export interface VoiceWarmTarget {
  key: VoiceHostKey;
  command: string;
  hermesHome: string;
  cwd: string;
  fingerprint: string;
  /** The agent instructions the session is opened with (the cold path's ephemeral system prompt). */
  systemPrompt: string;
  /** The route every turn of the session runs with: what the cold path's flags give this run (PAR-15552). */
  route: VoiceSessionRoute;
  /** How Hermes's session store is found (HERMES_HOME). */
  storeEnv: Record<string, string | undefined>;
}

export type VoiceWarmColdReason =
  | "no_host"
  | "not_prewarmed"
  | "load_pending"
  | "run_active"
  | "cold_created_session"
  | "session_unreadable"
  | "session_mismatch"
  | "session_open_failed"
  | "instructions_changed"
  | "config_changed"
  | "instructions_empty"
  | "instructions_too_large"
  | "instructions_unavailable"
  | "switched_off"
  | "route_changed"
  | (string & {});

export type VoicePrewarmResult =
  | { kind: "loaded"; sessionId: string }
  | { kind: "kept"; reason: "run_active" }
  | { kind: "cold"; reason: VoiceWarmColdReason };

export type VoiceWarmTurn =
  | { kind: "warm"; process: VoiceWarmProcess; sessionId: string }
  | { kind: "cold"; reason: VoiceWarmColdReason };

interface ChatState {
  /** Null while the host is still starting it. */
  process: VoiceWarmProcess | null;
  /** Every input the process was started with ({@link startOf}); a turn with other inputs never runs in it. */
  start: string;
  /** The target the chat was pre-warmed with; a reload after a cold run uses it. */
  target: VoiceWarmTarget;
  /** The session this process opened with instructions. */
  sessionId: string | null;
  /** Made by `newSession` for a chat that had no saved session (not saved until a warm turn returns it). */
  created: boolean;
  cwd: string | null;
  promptHash: string | null;
  /** The route the session was opened with ({@link voiceSessionRouteKey}). */
  routeKey: string | null;
  /** Start and session open in flight. */
  loading: Promise<void> | null;
  coldReason: VoiceWarmColdReason | null;
  /** A voice turn of this chat went cold: nothing opens until `reloadAfterColdRun`. */
  coldRunPending: boolean;
}

/**
 * The config parts a warm process depends on beyond its command and Hermes home (the host compares
 * those itself). Only keys the voice profile never overrides, so the call start (agent config) and a
 * voice turn (agent config plus the profile) compute the same value.
 */
export function voiceWarmFingerprint(config: Record<string, unknown>): string {
  return voiceHostFingerprint({
    toolsets: config.toolsets ?? config.enabledToolsets ?? null,
    provider: config.provider ?? null,
    persistSession: config.persistSession ?? null,
  });
}

/** The server-owned wake context key that marks a voice turn at "profile and warm" (set by the heartbeat). */
export const VOICE_WARM_CONTEXT_KEY = "paperclipVoiceWarm";

/** The chat and person of a warm-eligible voice turn, read from the run context. Null for every other run. */
export function readVoiceWarmContext(context: unknown): { chatId: string; personUserId: string } | null {
  const raw = (context as Record<string, unknown> | null | undefined)?.[VOICE_WARM_CONTEXT_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { chatId, personUserId } = raw as Record<string, unknown>;
  return typeof chatId === "string" && chatId && typeof personUserId === "string" && personUserId ? { chatId, personUserId } : null;
}

let currentHost: VoiceSessionHost | null = null;
const chats = new Map<string, ChatState>();

/** The server process's host (null: no warm path). Replacing it forgets every chat. */
export function setVoiceSessionHost(host: VoiceSessionHost | null): void {
  currentHost = host;
  chats.clear();
}

export function voiceSessionHost(): VoiceSessionHost | null {
  return currentHost;
}

const chatId = (key: VoiceHostKey) => JSON.stringify([key.companyId, key.agentId, key.chatId]);
/**
 * The process's start inputs: the fingerprint plus the command and the Hermes home. The host compares
 * the last two only in `acquire`, which a turn never calls, so the chat state compares all three.
 */
const startOf = (target: VoiceWarmTarget) => JSON.stringify([target.fingerprint, target.command, target.hermesHome]);
const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");

function liveState(key: VoiceHostKey): ChatState | null {
  const state = chats.get(chatId(key));
  if (!state) return null;
  if (state.process ? !state.process.stopped : state.loading !== null) return state;
  chats.delete(chatId(key));
  return null;
}

/** Opens the chat's session in the process. Never throws: a failure leaves no session and a reason. */
async function openSession(state: ChatState, target: VoiceWarmTarget, savedSessionId: string | null): Promise<void> {
  const process = state.process;
  state.sessionId = null;
  state.created = false;
  if (!process) return;
  try {
    if (!savedSessionId) {
      state.sessionId = await process.newSession(target.cwd, target.systemPrompt, target.route);
      state.created = true;
    } else {
      // D6 caution (PAR-15335): a session a cold `hermes chat` run created first keeps that run's env
      // prompt in its saved policy. Only a session an ACP client created is loaded warm.
      const source = await readSessionSource(target.storeEnv, savedSessionId);
      if (source !== "acp") {
        state.coldReason = source === null ? "session_unreadable" : "cold_created_session";
        return;
      }
      await process.loadSession(savedSessionId, target.cwd, target.systemPrompt, target.route);
      state.sessionId = savedSessionId;
    }
    state.cwd = target.cwd;
    state.promptHash = hashOf(target.systemPrompt);
    state.routeKey = voiceSessionRouteKey(target.route);
    state.coldReason = null;
  } catch (error) {
    // PAR-15338: `unavailable` (process already stopped), `empty`, `too_large`: this turn runs cold, no retry.
    state.sessionId = null;
    state.coldReason = error instanceof VoiceInstructionsError ? `instructions_${error.reason}` : "session_open_failed";
  }
}

function track(state: ChatState, work: Promise<void>): Promise<void> {
  const loading = work.finally(() => {
    if (state.loading === loading) state.loading = null;
  });
  state.loading = loading;
  return loading;
}

function sessionReady(state: ChatState, target: VoiceWarmTarget, savedSessionId: string | null): boolean {
  if (!state.sessionId) return false;
  if (savedSessionId ? savedSessionId !== state.sessionId : !state.created) return false;
  return state.cwd === target.cwd && state.promptHash === hashOf(target.systemPrompt)
    && state.routeKey === voiceSessionRouteKey(target.route);
}

/**
 * Call start at "profile and warm": the process, then the session when no run is active on the chat.
 * `recheck` runs after `acquire` answered warm (a pause or switch-off can land in between); a reason,
 * or a recheck that fails, stops the process.
 */
export async function prewarmVoiceChat(
  target: VoiceWarmTarget,
  input: {
    savedSessionId: string | null;
    runActive: boolean;
    recheck?: () => Promise<VoiceHostStopReason | null>;
    callStartedAt?: number;
  },
): Promise<VoicePrewarmResult> {
  const host = currentHost;
  if (!host) return { kind: "cold", reason: "no_host" };
  const id = chatId(target.key);
  const existing = liveState(target.key);
  if (existing?.loading) await existing.loading;
  const kept = liveState(target.key);
  const state: ChatState = kept && kept.start === startOf(target)
    ? kept
    : { process: null, start: startOf(target), target, sessionId: null, created: false, cwd: null, promptHash: null, routeKey: null, loading: null, coldReason: null, coldRunPending: false };
  state.target = target;
  chats.set(id, state);
  let stopped: VoiceWarmColdReason | null = null;
  await track(state, (async () => {
    const acquired = await host.acquire({
      key: target.key,
      command: target.command,
      hermesHome: target.hermesHome,
      cwd: target.cwd,
      fingerprint: target.fingerprint,
      callStartedAt: input.callStartedAt,
    });
    if (acquired.kind === "cold") {
      stopped = acquired.reason;
      return;
    }
    const stop = input.recheck ? await input.recheck().catch((): VoiceHostStopReason => "switched_off") : null;
    if (stop) {
      await acquired.process.stop(stop);
      stopped = stop;
      return;
    }
    state.process = acquired.process;
    if (input.runActive || state.coldRunPending) {
      // Loaded only when no run is active on the chat; `reloadAfterColdRun` loads it after that run.
      state.coldReason = "run_active";
      state.coldRunPending = true;
      return;
    }
    if (!sessionReady(state, target, input.savedSessionId)) await openSession(state, target, input.savedSessionId);
  })());
  if (stopped) {
    if (chats.get(id) === state) chats.delete(id);
    return { kind: "cold", reason: stopped };
  }
  if (state.coldReason === "run_active") return { kind: "kept", reason: "run_active" };
  return state.sessionId ? { kind: "loaded", sessionId: state.sessionId } : { kind: "cold", reason: state.coldReason ?? "session_open_failed" };
}

/** Whether this voice turn runs warm. `savedSessionId` is the session the run would resume. */
export async function takeWarmVoiceTurn(
  target: VoiceWarmTarget,
  savedSessionId: string | null,
  waitMs = VOICE_FIRST_TURN_WAIT_MS,
): Promise<VoiceWarmTurn> {
  if (!currentHost) return { kind: "cold", reason: "no_host" };
  const state = liveState(target.key);
  if (!state) return { kind: "cold", reason: "not_prewarmed" };
  const cold = (reason: VoiceWarmColdReason): VoiceWarmTurn => {
    state.coldRunPending = true;
    return { kind: "cold", reason };
  };
  if (state.loading) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = await Promise.race([
      state.loading.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), waitMs);
      }),
    ]);
    clearTimeout(timer);
    if (!waited) return cold("load_pending");
  }
  if (!state.process || state.process.stopped) return { kind: "cold", reason: state.coldReason ?? "not_prewarmed" };
  if (state.start !== startOf(target)) {
    // A changed config part, command or Hermes home: the old process never serves this agent's turns.
    await state.process.stop("config_changed");
    chats.delete(chatId(target.key));
    return { kind: "cold", reason: "config_changed" };
  }
  if (!state.sessionId) return cold(state.coldReason ?? "session_open_failed");
  if (savedSessionId ? savedSessionId !== state.sessionId : !state.created) return cold("session_mismatch");
  if (state.cwd !== target.cwd || state.promptHash !== hashOf(target.systemPrompt)) return cold("instructions_changed");
  // A changed model, provider, reasoning or turn limit: cold now, and the reload reopens with the new route.
  if (state.routeKey !== voiceSessionRouteKey(target.route)) return cold("route_changed");
  return { kind: "warm", process: state.process, sessionId: state.sessionId };
}

/**
 * After a cold voice run of the chat: the kept process loads the session that run saved, once any
 * start or open still in flight has settled (a load that ran beside the cold run is stale). Not awaited
 * by the run.
 */
export function reloadAfterColdRun(target: VoiceWarmTarget, sessionId: string | null): Promise<void> | null {
  const state = liveState(target.key);
  if (!state || state.start !== startOf(target)) return null;
  const before = state.loading ?? Promise.resolve();
  return track(state, before.then(async () => {
    state.coldRunPending = false;
    if (!state.process || state.process.stopped || !sessionId) return;
    await openSession(state, target, sessionId);
  }));
}

/** Test seam: forget every chat (the host is kept). */
export function resetVoiceWarmChatsForTest(): void {
  chats.clear();
}
