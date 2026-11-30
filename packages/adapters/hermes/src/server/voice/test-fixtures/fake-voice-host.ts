// In-memory voice session host for the M4e tests (PAR-15339). Not shipped.
// It records what the caller asked of the host; process behaviour is set per test.
import type { AcpSessionUpdate } from "../acp-client.js";
import type { VoiceAcquireInput, VoiceCancelResult, VoiceHostStopReason, VoiceSessionHost, VoiceWarmProcess } from "../session-host.js";
import type { VoiceSessionRoute } from "../session-instructions.js";
import type { VoiceTurnBridge } from "../turn-bridge.js";

export interface FakeProcessBehaviour {
  newSession?: (cwd: string, systemPrompt: string) => Promise<string>;
  loadSession?: (sessionId: string, cwd: string, systemPrompt: string) => Promise<void>;
  prompt?: (input: { sessionId: string; text: string; onUpdate?: (update: AcpSessionUpdate) => void }) => Promise<{ stopReason: string; usage?: unknown }>;
  cancel?: () => Promise<VoiceCancelResult>;
  /** How long `acquire` takes (the host starting the process). */
  acquireMs?: number;
}

export function createFakeVoiceHost(credentialFile: string, behaviour: FakeProcessBehaviour = {}) {
  const calls: Array<{ op: string; args: unknown[] }> = [];
  const binds: Array<{ runId: string; runToken: string }> = [];
  let bound: { runId: string; generation: number } | null = null;
  let generation = 0;
  let stopped = false;
  let stopReason: VoiceHostStopReason | null = null;
  const bridge: VoiceTurnBridge = {
    url: "http://127.0.0.1:1",
    token: "bridge-token",
    bind(turn) {
      if (bound) throw new Error("already bound");
      binds.push(turn);
      bound = { runId: turn.runId, generation: ++generation };
      return bound;
    },
    unbind(g) {
      if (bound?.generation !== g) return false;
      bound = null;
      return true;
    },
    current: () => bound,
    close: async () => {},
  };
  const process: VoiceWarmProcess = {
    key: { companyId: "", agentId: "", chatId: "", personUserId: "" },
    pid: 4242,
    bridge,
    initializeResult: {},
    credentialFile,
    get stopped() {
      return stopped;
    },
    newSession: async (cwd, systemPrompt, route: VoiceSessionRoute) => {
      calls.push({ op: "newSession", args: [cwd, systemPrompt, route] });
      return behaviour.newSession ? behaviour.newSession(cwd, systemPrompt) : "sess-new";
    },
    loadSession: async (sessionId, cwd, systemPrompt, route: VoiceSessionRoute) => {
      calls.push({ op: "loadSession", args: [sessionId, cwd, systemPrompt, route] });
      if (behaviour.loadSession) await behaviour.loadSession(sessionId, cwd, systemPrompt);
    },
    prompt: async (input) => {
      calls.push({ op: "prompt", args: [input.sessionId, input.text] });
      if (behaviour.prompt) return behaviour.prompt(input);
      input.onUpdate?.({ sessionId: input.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "warm reply" } } });
      return { stopReason: "end_turn" };
    },
    cancel: async () => {
      calls.push({ op: "cancel", args: [] });
      return behaviour.cancel ? behaviour.cancel() : { outcome: "prompt_ended", stopReason: "cancelled" };
    },
    stop: async (reason) => {
      calls.push({ op: "stop", args: [reason] });
      stopped = true;
      stopReason = reason;
    },
  };
  const acquires: VoiceAcquireInput[] = [];
  const host: VoiceSessionHost = {
    acquire: async (input) => {
      acquires.push(input);
      if (behaviour.acquireMs) await new Promise((r) => setTimeout(r, behaviour.acquireMs));
      process.key.companyId = input.key.companyId;
      if (stopped) return { kind: "cold", reason: "start_failed" };
      return { kind: "warm", process };
    },
    stopWhere: async () => 0,
    stopStaleConfig: async () => 0,
    stopAll: async () => 0,
    sweep: async () => ({ killed: 0, removed: 0 }),
    size: () => (stopped ? 0 : 1),
    close: async () => {},
  };
  return { host, process, calls, binds, acquires, bridge, stopReason: () => stopReason, ops: () => calls.map((c) => c.op) };
}
