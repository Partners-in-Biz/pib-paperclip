/**
 * Voice session host (PAR-15073 plan, 5.4 "Warm host", "The Hermes background
 * service", "Stop", "Limits"; PAR-15337).
 *
 * Keeps at most one `hermes acp` process per (company, agent, chat). The key
 * comes from server records (the chat issue and its `conversationUserId`),
 * never from a client value; the host only ever compares whole keys, so two
 * chats of one agent never share a process.
 *
 * - Background service: when a process starts and no service this host
 *   started for that Hermes home still runs, the host starts
 *   `hermes gateway run --quiet --idle-exit` itself, side by side with
 *   `hermes acp` (the start mode PAR-15334 measured), with a fixed env built
 *   here and nothing else: no run, agent or secret value. If a service already
 *   owns the home, the started one exits and the process attaches to the
 *   owner. The host never signals the service: other agents' cold runs attach
 *   to it too, so it ends itself after Hermes's idle time (`--idle-exit`).
 *   The `hermes acp` process gets the same fixed env.
 * - Limits (decision D3): 3 on the host, 2 per company, 1 per person. Over a
 *   limit the caller gets `{ kind: "cold" }` and no process starts.
 * - Stops: 120 s without a turn; `stopWhere` for a switch-off, an agent pause
 *   or a config change; a new fingerprint, Hermes home or command on
 *   `acquire`; `sweepLeftovers` at server start (only records whose owning
 *   server process is gone). Every stop kills the process group, children
 *   included.
 * - A prompt that runs longer than `maxPromptMs` (default 5 min) is cancelled
 *   through the same path as `cancel`, so a hung turn cannot hold a slot.
 * - Cancel: unbind the bridge, ACP `session/cancel`, and a kill after 2 s as a
 *   safety net only. The result names which of the two ended the prompt.
 * - Credentials (PAR-15338): one file per process (`credential-file.ts`),
 *   written with its process record and deleted with it; the sweep deletes
 *   files whose record is gone. Every spawn env drops the identity key and the
 *   per-run scratch keys.
 * - Instructions (PAR-15338, decision D6): only a Hermes whose `initialize`
 *   advertises the per-session prompt becomes a warm process; otherwise the
 *   process is stopped at once and the caller gets the cold path. Each
 *   `session/new` / `session/load` carries the instructions, and `prompt`
 *   refuses a session this process did not open with them, so a warm turn
 *   never runs without instructions.
 * - Route (PAR-15552): the same holds for the per-session route (model,
 *   provider, reasoning, turn limit). A Hermes that does not advertise it runs
 *   the home's default model, so it is never a warm process either. `hermes acp`
 *   runs with `HERMES_YOLO_MODE=1`, as the cold path runs `--yolo`, so the
 *   session it creates saves the same approval launch and a typed cold run can
 *   resume it.
 *
 * Whether the warm path may be used at all (instance flag, company setting at
 * "profile and warm") is decided by the caller before `acquire`.
 */
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { AcpClient, type AcpSessionUpdate } from "./acp-client.js";
import { CREDENTIAL_PREFIX, CREDENTIAL_SUFFIX, credentialFileName, withoutVoiceStrippedKeys, writeVoiceCredentialFile } from "./credential-file.js";
import {
  isPromptUnavailableError,
  perSessionMeta,
  supportsPerSessionPrompt,
  supportsPerSessionRoute,
  VoiceInstructionsError,
  type VoiceSessionRoute,
} from "./session-instructions.js";
import { startVoiceTurnBridge, type VoiceTurnBridge } from "./turn-bridge.js";

/** Every field is read from server records by the caller, never from a request body. */
export interface VoiceHostKey {
  companyId: string;
  agentId: string;
  /** The chat issue id. */
  chatId: string;
  /** The chat's `conversationUserId`; used for the per-person limit only (counted across companies). */
  personUserId: string;
}

export const VOICE_HOST_LIMITS = { host: 3, company: 2, person: 1 } as const;
export const VOICE_HOST_IDLE_MS = 120_000;
export const VOICE_HOST_CANCEL_GRACE_MS = 2_000;
/** Longest a warm prompt may run before the host cancels it; a spoken turn is far shorter. */
export const VOICE_HOST_MAX_PROMPT_MS = 300_000;
const START_TIMEOUT_MS = 60_000;
const LOAD_TIMEOUT_MS = 120_000;
const KILL_CONFIRM_MS = 5_000;
const RECORD_PREFIX = "proc-";
/** How long a Hermes found without the patch is not probed again (per home and command). */
export const VOICE_HOST_SUPPORT_RECHECK_MS = 300_000;

export type VoiceHostColdReason =
  | "limit_host"
  | "limit_company"
  | "limit_person"
  | "start_failed"
  | "host_closed"
  /** Hermes without the per-session prompt patch (or a service on pre-patch code): voice runs cold. */
  | "no_prompt_support"
  /** Hermes with the prompt patch but not the per-session route (PAR-15552): voice runs cold. */
  | "no_route_support";
export type VoiceHostStopReason =
  | "idle"
  | "switched_off"
  | "agent_paused"
  | "config_changed"
  | "process_exited"
  | "client_closed"
  | "cancel_grace_expired"
  | "prompt_timeout"
  | "start_failed"
  | "host_closed"
  | "no_prompt_support"
  | "prompt_unavailable"
  /** M4g: another run on the chat (typed, cold voice, retry, recovery) takes the session. */
  | "session_released"
  /** M4g: the chat's session was reset. */
  | "session_reset";
/** What ended a cancelled warm prompt (M4f turns the first two into proof for Stop). */
export type VoiceCancelResult =
  | { outcome: "prompt_ended"; stopReason: string }
  | { outcome: "process_killed" }
  | { outcome: "unverified" }
  | { outcome: "no_prompt" };

export interface VoiceWarmProcess {
  readonly key: VoiceHostKey;
  readonly pid: number | undefined;
  readonly bridge: VoiceTurnBridge;
  /** `initialize` result (it advertised the per-session prompt, or no warm process exists). */
  readonly initializeResult: unknown;
  /** Absolute path of this process's credential file; `voiceCredentialPromptLine` names it in each turn. */
  readonly credentialFile: string;
  readonly stopped: boolean;
  /**
   * Both carry the agent instructions as the session's system prompt and the run's route (`_meta`).
   * A service on pre-patch code stops the process and throws `VoiceInstructionsError("unavailable")`.
   */
  newSession(cwd: string, systemPrompt: string, route: VoiceSessionRoute): Promise<string>;
  /** Logs the time from call start to the loaded session (gate G2 is measured from it). */
  loadSession(sessionId: string, cwd: string, systemPrompt: string, route: VoiceSessionRoute): Promise<void>;
  /**
   * One prompt at a time; the idle timer is off while it runs. Refused for a session
   * this process did not open with instructions.
   */
  /** `usage` is the ACP `PromptResponse.usage` as sent (Hermes: the session's counters), when there is one. */
  prompt(input: { sessionId: string; text: string; onUpdate?: (update: AcpSessionUpdate) => void }): Promise<{ stopReason: string; usage?: unknown }>;
  cancel(): Promise<VoiceCancelResult>;
  stop(reason: VoiceHostStopReason): Promise<void>;
}

export type VoiceAcquireResult = { kind: "warm"; process: VoiceWarmProcess } | { kind: "cold"; reason: VoiceHostColdReason };

export interface VoiceAcquireInput {
  key: VoiceHostKey;
  /** Hermes executable, from the agent's adapter config. */
  command: string;
  /** Absolute Hermes home, from the agent's adapter config. */
  hermesHome: string;
  cwd: string;
  /** Hash of the agent config the process was started for; a change stops the process. */
  fingerprint: string;
  /** When the call started, for the call-start-to-loaded log line. Defaults to now. */
  callStartedAt?: number;
}

export interface VoiceSessionHostOptions {
  /**
   * Private directory (0700) for process records the startup sweep reads. It must belong to
   * this Paperclip instance alone (under the instance root), never a shared tmp path: a sweep
   * reads every record in it. Records of a server process that still runs are left alone.
   */
  stateDir: string;
  /** Paperclip origin the per-process bridge forwards to. */
  upstreamUrl: string;
  limits?: { host: number; company: number; person: number };
  idleMs?: number;
  cancelGraceMs?: number;
  /** Longest a prompt may run before the host cancels it. Default `VOICE_HOST_MAX_PROMPT_MS`. */
  maxPromptMs?: number;
  /** How long a Hermes without the patch is not probed again. Default `VOICE_HOST_SUPPORT_RECHECK_MS`. */
  supportRecheckMs?: number;
  log?: (line: string) => void;
  /** Base env for the fixed service env (PATH and HOME only are read). Tests inject it. */
  baseEnv?: NodeJS.ProcessEnv;
}

/**
 * The fixed, minimal env of the background service and of `hermes acp`.
 * Only PATH and HOME of the server process, the Hermes home and a locale:
 * never a run, agent or secret value.
 */
export function buildVoiceServiceEnv(hermesHome: string, baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  if (!path.isAbsolute(hermesHome) || /[\0\n\r]/.test(hermesHome)) throw new Error("voice host: HERMES_HOME must be an absolute path");
  return {
    PATH: baseEnv.PATH || "/usr/local/bin:/usr/bin:/bin",
    HOME: baseEnv.HOME || os.homedir(),
    HERMES_HOME: hermesHome,
    LANG: "C.UTF-8",
  };
}

/** Stable hash of the agent config parts that a warm process depends on. */
export function voiceHostFingerprint(parts: Record<string, unknown>): string {
  const stable = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(stable)
      : value && typeof value === "object"
        ? Object.fromEntries(Object.keys(value as object).sort().map((k) => [k, stable((value as Record<string, unknown>)[k])]))
        : value;
  return createHash("sha256").update(JSON.stringify(stable(parts))).digest("hex");
}

function keyId(key: VoiceHostKey): string {
  for (const field of ["companyId", "agentId", "chatId", "personUserId"] as const) {
    if (typeof key[field] !== "string" || !key[field].trim()) throw new Error(`voice host: ${field} is required`);
  }
  return JSON.stringify([key.companyId, key.agentId, key.chatId]);
}

/** Linux start time of a pid (field 22 of /proc/<pid>/stat), so a recycled pid is never killed. */
function processStartTicks(pid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19] ?? null;
  } catch {
    return null;
  }
}

function signalGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // Group already gone.
  }
}

function exitOf(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => child.once("exit", () => resolve()));
}

function within<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMEOUT> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(TIMEOUT), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined as T);
      },
    );
  });
}
const TIMEOUT = Symbol("timeout");

interface ProcessIdentity {
  pid: number;
  startTicks: string | null;
}

interface ProcessRecord extends ProcessIdentity {
  /** Only `hermes acp` processes are recorded; the background service is never signalled. */
  kind: "acp";
  /** The server process that started it. */
  owner?: ProcessIdentity;
}

/** True when the pid still runs and is the same process (same start time). */
function isSameLiveProcess(identity: ProcessIdentity | undefined): boolean {
  return (
    !!identity &&
    Number.isInteger(identity.pid) &&
    identity.pid > 1 &&
    identity.startTicks !== null &&
    processStartTicks(identity.pid) === identity.startTicks
  );
}

/** The owner a record names is still running (or cannot be judged): its processes are not leftovers. */
function ownerMayLive(owner: ProcessIdentity | undefined): boolean {
  if (!owner || !Number.isInteger(owner.pid) || owner.pid <= 1) return false;
  // No start time (not Linux): the pid alone decides, erring towards "alive".
  return owner.startTicks === null ? existsPid(owner.pid) : isSameLiveProcess(owner);
}

function existsPid(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Kill what an earlier server process left behind and delete its records.
 * A record whose owning server process still runs (this one included) is
 * skipped: those processes are live calls, not leftovers. A pid is killed
 * only when its start time still matches the record.
 */
export async function sweepLeftovers(stateDir: string, log: (line: string) => void = () => {}): Promise<{ killed: number; removed: number }> {
  let names: string[];
  try {
    names = await fs.readdir(stateDir);
  } catch {
    return { killed: 0, removed: 0 };
  }
  let killed = 0;
  let removed = 0;
  for (const name of names) {
    if (!name.startsWith(RECORD_PREFIX) || !name.endsWith(".json")) continue;
    const file = path.join(stateDir, name);
    const credential = path.join(stateDir, credentialFileName(name.slice(RECORD_PREFIX.length, -".json".length)));
    try {
      const record = JSON.parse(await fs.readFile(file, "utf8")) as ProcessRecord;
      if (ownerMayLive(record.owner)) continue;
      // Never a service: other runs may use it, and it ends itself.
      if (record.kind === "acp" && isSameLiveProcess(record)) {
        signalGroup(record.pid, "SIGKILL");
        killed += 1;
        log(`[voice-host] sweep: stopped leftover ${record.kind} pid=${record.pid}`);
      }
    } catch {
      // Unreadable record: delete it.
    }
    // The credential file first: it never outlives its record.
    await fs.rm(credential, { force: true });
    await fs.rm(file, { force: true });
    removed += 1;
  }
  // A credential file with no record (a crash between the two deletes). The record is
  // written before its file, so a file listed here after the record loop has its record.
  for (const name of await fs.readdir(stateDir).catch(() => [] as string[])) {
    if (!name.startsWith(CREDENTIAL_PREFIX) || !name.endsWith(CREDENTIAL_SUFFIX)) continue;
    const id = name.slice(CREDENTIAL_PREFIX.length, -CREDENTIAL_SUFFIX.length);
    const record = path.join(stateDir, `${RECORD_PREFIX}${id}.json`);
    if (await fs.stat(record).then(() => true, () => false)) continue;
    await fs.rm(path.join(stateDir, name), { force: true });
    removed += 1;
  }
  return { killed, removed };
}

interface Entry {
  /** The key triple; at most one live entry per id. */
  id: string;
  key: VoiceHostKey;
  fingerprint: string;
  hermesHome: string;
  command: string;
  callStartedAt: number;
  state: "starting" | "ready" | "stopping";
  ready: Promise<Entry | null>;
  child: ChildProcess | null;
  client: AcpClient | null;
  bridge: VoiceTurnBridge | null;
  record: string | null;
  credentialFile: string | null;
  /** Sessions this process opened with instructions; `prompt` refuses any other. */
  instructed: Set<string>;
  /** Why the start failed, when it maps to a cold reason other than `start_failed`. */
  coldReason: VoiceHostColdReason | null;
  initializeResult: unknown;
  idleTimer: ReturnType<typeof setTimeout> | null;
  activePrompt: { sessionId: string; done: Promise<{ stopReason?: string }> } | null;
  listener: ((update: AcpSessionUpdate) => void) | null;
  stopping: Promise<boolean> | null;
}

export interface VoiceSessionHost {
  acquire(input: VoiceAcquireInput): Promise<VoiceAcquireResult>;
  /** Stop every process of a scope (switch-off, agent pause). Resolves with the number stopped. */
  stopWhere(scope: { companyId: string; agentId?: string; chatId?: string }, reason: VoiceHostStopReason): Promise<number>;
  /**
   * M4g: stop the one chat's process, starting, running or already stopping, and wait for its exit.
   * `confirmed` is false when a process group was not seen to exit.
   */
  stopChat(scope: { companyId: string; agentId: string; chatId: string }, reason: VoiceHostStopReason): Promise<{ stopped: number; confirmed: boolean }>;
  /** Stop the agent's processes that were started for another config. */
  stopStaleConfig(scope: { companyId: string; agentId: string }, fingerprint: string): Promise<number>;
  /** Instance flag off. */
  stopAll(reason: VoiceHostStopReason): Promise<number>;
  sweep(): Promise<{ killed: number; removed: number }>;
  size(): number;
  close(): Promise<void>;
}

export function createVoiceSessionHost(options: VoiceSessionHostOptions): VoiceSessionHost {
  const limits = options.limits ?? VOICE_HOST_LIMITS;
  const idleMs = options.idleMs ?? VOICE_HOST_IDLE_MS;
  const cancelGraceMs = options.cancelGraceMs ?? VOICE_HOST_CANCEL_GRACE_MS;
  const maxPromptMs = options.maxPromptMs ?? VOICE_HOST_MAX_PROMPT_MS;
  const supportRecheckMs = options.supportRecheckMs ?? VOICE_HOST_SUPPORT_RECHECK_MS;
  const baseEnv = options.baseEnv ?? process.env;
  const log = (line: string) => {
    try {
      options.log?.(line);
    } catch {
      // A logger fault never stops the host.
    }
  };
  const owner: ProcessIdentity = { pid: process.pid, startTicks: processStartTicks(process.pid) };
  const entries = new Map<string, Entry>();
  /** The service this host last started per Hermes home, only so at most one runs at a time. */
  const services = new Map<string, ChildProcess>();
  /** Entries whose stop has begun but whose process may still run; they still count against the limits. */
  const dying = new Set<Entry>();
  /** Hermes home + command found without the patch, until when: acquire goes cold without a start. */
  const unsupported = new Map<string, number>();
  const supportKey = (hermesHome: string, command: string) => JSON.stringify([hermesHome, command]);
  let closed = false;

  function markUnsupported(entry: Entry, why: string): void {
    unsupported.set(supportKey(entry.hermesHome, entry.command), Date.now() + supportRecheckMs);
    log(`[voice-host] no per-session prompt or route support (${why}): voice runs cold; next check in ${supportRecheckMs} ms`);
  }

  function knownUnsupported(hermesHome: string, command: string): boolean {
    const until = unsupported.get(supportKey(hermesHome, command));
    if (until === undefined) return false;
    if (Date.now() < until) return true;
    unsupported.delete(supportKey(hermesHome, command));
    return false;
  }

  /** The process record, then its credential file (the sweep relies on that order). */
  async function writeProcessFiles(entry: Entry, pid: number | undefined, bridge: VoiceTurnBridge): Promise<void> {
    if (!pid) throw new Error("hermes acp has no pid");
    await fs.mkdir(options.stateDir, { recursive: true, mode: 0o700 });
    await fs.chmod(options.stateDir, 0o700);
    const id = randomUUID();
    const file = path.join(options.stateDir, `${RECORD_PREFIX}${id}.json`);
    const record: ProcessRecord = { kind: "acp", pid, startTicks: processStartTicks(pid), owner };
    await fs.writeFile(file, JSON.stringify(record), { mode: 0o600 });
    entry.record = file;
    entry.credentialFile = await writeVoiceCredentialFile(options.stateDir, id, {
      bridgeUrl: bridge.url,
      bridgeToken: bridge.token,
      agentId: entry.key.agentId,
      companyId: entry.key.companyId,
      chatId: entry.key.chatId,
    });
  }

  async function removeProcessFiles(entry: Entry): Promise<void> {
    if (entry.credentialFile) await fs.rm(entry.credentialFile, { force: true }).catch(() => {});
    if (entry.record) await fs.rm(entry.record, { force: true }).catch(() => {});
  }

  function spawnDetached(command: string, args: string[], env: Record<string, string>, cwd: string, piped: boolean): ChildProcess {
    const child = nodeSpawn(command, args, {
      cwd,
      env: withoutVoiceStrippedKeys(env),
      detached: true,
      stdio: piped ? ["pipe", "pipe", "ignore"] : "ignore",
    });
    child.on("error", (error) => log(`[voice-host] spawn ${args[0]} failed: ${error.message}`));
    return child;
  }

  function ensureService(entry: Entry, command: string): void {
    const running = services.get(entry.hermesHome);
    if (running && running.exitCode === null && running.signalCode === null) return;
    const child = spawnDetached(
      command,
      ["gateway", "run", "--quiet", "--idle-exit"],
      buildVoiceServiceEnv(entry.hermesHome, baseEnv),
      entry.hermesHome,
      false,
    );
    // Not tied to this server: it may serve other runs and outlives a restart until its idle exit.
    child.unref();
    services.set(entry.hermesHome, child);
    child.once("exit", (code, signal) => {
      if (services.get(entry.hermesHome) === child) services.delete(entry.hermesHome);
      // Exit 0 right after start is the normal case when a service already owns the home.
      log(`[voice-host] background service pid=${child.pid ?? "-"} exited code=${code ?? "-"} signal=${signal ?? "-"} (attached to the owner if one runs)`);
    });
  }

  function clearIdle(entry: Entry): void {
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }

  function armIdle(entry: Entry): void {
    clearIdle(entry);
    if (entry.state !== "ready" || entry.activePrompt) return;
    entry.idleTimer = setTimeout(() => void stopEntry(entry, "idle"), idleMs);
    entry.idleTimer.unref?.();
  }

  /** Resolves true once the process group is gone (or never started). */
  function stopEntry(entry: Entry, reason: VoiceHostStopReason): Promise<boolean> {
    if (entry.stopping) return entry.stopping;
    entry.state = "stopping";
    if (entries.get(entry.id) === entry) entries.delete(entry.id);
    dying.add(entry);
    clearIdle(entry);
    entry.stopping = (async () => {
      const binding = entry.bridge?.current();
      if (binding) entry.bridge!.unbind(binding.generation);
      entry.client?.close(`voice host stopped (${reason})`);
      let gone = true;
      if (entry.child) {
        // The group, so the agent's child processes stop too.
        signalGroup(entry.child.pid, "SIGKILL");
        gone = (await within(exitOf(entry.child), KILL_CONFIRM_MS)) !== TIMEOUT;
      }
      await entry.bridge?.close().catch(() => {});
      await removeProcessFiles(entry);
      entry.instructed.clear();
      dying.delete(entry);
      log(`[voice-host] stopped pid=${entry.child?.pid ?? "-"} reason=${reason}`);
      return gone;
    })();
    return entry.stopping;
  }

  // A stop can land at any await of a start; a function call keeps TypeScript from narrowing it away.
  const stopRequested = (entry: Entry) => entry.state === "stopping";

  async function start(entry: Entry, input: VoiceAcquireInput): Promise<void> {
    ensureService(entry, input.command);
    // Each awaited step: if a stop landed meanwhile, `stopEntry` has already run without this
    // step's resource, so the resource is released here before the start gives up.
    const bridge = await startVoiceTurnBridge({ upstreamUrl: options.upstreamUrl });
    if (stopRequested(entry)) {
      await bridge.close();
      throw new Error("stopped during start");
    }
    entry.bridge = bridge;
    // HERMES_YOLO_MODE: the session saves the cold path's `--yolo` launch (a typed run resumes it); the
    // client allows every permission request anyway. Hermes strips it from a service it starts.
    const acpEnv = { ...buildVoiceServiceEnv(entry.hermesHome, baseEnv), HERMES_YOLO_MODE: "1" };
    const child = spawnDetached(input.command, ["acp", "--accept-hooks"], acpEnv, input.cwd, true);
    entry.child = child;
    entry.client = new AcpClient(child, log);
    entry.client.onUpdate = (update) => entry.listener?.(update);
    // A client that closes while its process lives (a line over the size limit) is useless: stop it
    // now, not at the idle stop. A process exit is reported by the exit handler below.
    entry.client.onClosed = (reason) => {
      if (stopRequested(entry) || child.exitCode !== null || child.signalCode !== null) return;
      log(`[voice-host] ACP client closed: ${reason}`);
      void stopEntry(entry, "client_closed");
    };
    child.once("exit", (code, signal) => {
      if (entry.state === "stopping") return;
      log(`[voice-host] hermes acp exited unexpectedly code=${code ?? "-"} signal=${signal ?? "-"}`);
      void stopEntry(entry, "process_exited");
    });
    child.once("error", () => entry.client?.close("hermes acp could not start"));
    try {
      await writeProcessFiles(entry, child.pid, bridge);
    } finally {
      // `stopEntry` may have run while the files were written: delete what it could not see.
      if (stopRequested(entry)) await removeProcessFiles(entry);
    }
    if (stopRequested(entry)) throw new Error("stopped during start");
    entry.initializeResult = await entry.client.request(
      "initialize",
      { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } },
      { timeoutMs: START_TIMEOUT_MS },
    );
    if (stopRequested(entry)) throw new Error("stopped during start");
    // Decision D6: without the patch a warm turn would run without instructions. Never warm.
    if (!supportsPerSessionPrompt(entry.initializeResult)) {
      markUnsupported(entry, "initialize does not advertise it");
      entry.coldReason = "no_prompt_support";
      throw new Error("hermes acp has no per-session prompt support");
    }
    // PAR-15552: without the route a warm turn would run the home's default model. Never warm.
    if (!supportsPerSessionRoute(entry.initializeResult)) {
      markUnsupported(entry, "initialize does not advertise the per-session route");
      entry.coldReason = "no_route_support";
      throw new Error("hermes acp has no per-session route support");
    }
    entry.state = "ready";
    armIdle(entry);
    log(`[voice-host] started pid=${child.pid} initialized ${Date.now() - entry.callStartedAt} ms after call start`);
  }

  function limitRefusal(key: VoiceHostKey): VoiceHostColdReason | null {
    const live = [...entries.values(), ...dying];
    if (live.length >= limits.host) return "limit_host";
    if (live.filter((e) => e.key.companyId === key.companyId).length >= limits.company) return "limit_company";
    // A user id is instance-wide: one person gets one warm process across all companies.
    if (live.filter((e) => e.key.personUserId === key.personUserId).length >= limits.person) return "limit_person";
    return null;
  }

  /** Unbind, ACP cancel, and a kill after the grace as a safety net only. */
  async function cancelPrompt(entry: Entry, killReason: VoiceHostStopReason = "cancel_grace_expired"): Promise<VoiceCancelResult> {
    const active = entry.activePrompt;
    if (!active || !entry.client) return { outcome: "no_prompt" };
    // 1. Revoke first: from here the process can do nothing as the turn's run.
    const binding = entry.bridge?.current();
    if (binding) entry.bridge!.unbind(binding.generation);
    // 2. ACP cancel. 3. A kill after the grace, as a safety net only.
    entry.client.notify("session/cancel", { sessionId: active.sessionId });
    const ended = await within(
      active.done.then((result) => ({ stopReason: String(result?.stopReason ?? "cancelled") })),
      cancelGraceMs,
    );
    const exited = entry.child ? entry.child.exitCode !== null || entry.child.signalCode !== null : false;
    if (exited) {
      await stopEntry(entry, "process_exited");
      return { outcome: "process_killed" };
    }
    if (ended !== TIMEOUT && ended) {
      log(`[voice-host] cancel: prompt ended by ACP cancel (${ended.stopReason})`);
      return { outcome: "prompt_ended", stopReason: ended.stopReason };
    }
    if (ended !== TIMEOUT && entry.state !== "stopping") {
      // The prompt failed while the process lives: it is no longer running.
      return { outcome: "prompt_ended", stopReason: "error" };
    }
    const gone = await stopEntry(entry, killReason);
    log(`[voice-host] cancel: ACP cancel did not end the prompt in ${cancelGraceMs} ms; process ${gone ? "killed" : "kill unconfirmed"}`);
    return gone ? { outcome: "process_killed" } : { outcome: "unverified" };
  }

  function handle(entry: Entry): VoiceWarmProcess {
    const client = () => {
      if (entry.state !== "ready" || !entry.client) throw new Error("voice host process is not running");
      return entry.client;
    };
    /** A service on pre-patch code refuses the prompt: the process is useless for voice, stop it. */
    const withInstructions = async <T>(work: () => Promise<T>): Promise<T> => {
      try {
        return await work();
      } catch (error) {
        if (!isPromptUnavailableError(error)) throw error;
        markUnsupported(entry, "the background service predates the patch");
        await stopEntry(entry, "prompt_unavailable");
        throw new VoiceInstructionsError("unavailable", "voice host: the Hermes background service cannot hold the agent instructions");
      }
    };
    const busy = async <T>(work: () => Promise<T>): Promise<T> => {
      clearIdle(entry);
      try {
        return await work();
      } finally {
        armIdle(entry);
      }
    };
    return {
      key: entry.key,
      get pid() {
        return entry.child?.pid;
      },
      bridge: entry.bridge!,
      initializeResult: entry.initializeResult,
      credentialFile: entry.credentialFile!,
      get stopped() {
        return entry.state === "stopping";
      },
      newSession: (cwd, systemPrompt, route) =>
        busy(async () => {
          const _meta = perSessionMeta(systemPrompt, route);
          const result = await withInstructions(() =>
            client().request<{ sessionId?: unknown }>("session/new", { cwd, mcpServers: [], _meta }, { timeoutMs: LOAD_TIMEOUT_MS }),
          );
          if (typeof result?.sessionId !== "string" || !result.sessionId) throw new Error("ACP session/new returned no session id");
          entry.instructed.add(result.sessionId);
          return result.sessionId;
        }),
      loadSession: (sessionId, cwd, systemPrompt, route) =>
        busy(async () => {
          const _meta = perSessionMeta(systemPrompt, route);
          await withInstructions(() => client().request("session/load", { sessionId, cwd, mcpServers: [], _meta }, { timeoutMs: LOAD_TIMEOUT_MS }));
          entry.instructed.add(sessionId);
          log(`[voice-host] session loaded ${Date.now() - entry.callStartedAt} ms after call start`);
        }),
      prompt: ({ sessionId, text, onUpdate }) => {
        if (entry.activePrompt) return Promise.reject(new Error("voice host process already runs a prompt"));
        if (!entry.instructed.has(sessionId)) {
          return Promise.reject(new VoiceInstructionsError("empty", "voice host: this session was not opened with the agent instructions"));
        }
        let c: AcpClient;
        try {
          c = client();
        } catch (error) {
          return Promise.reject(error);
        }
        clearIdle(entry);
        entry.listener = onUpdate ?? null;
        const done = c.request<{ stopReason?: string; usage?: unknown }>("session/prompt", { sessionId, prompt: [{ type: "text", text }] });
        entry.activePrompt = { sessionId, done };
        // A hung prompt would hold its slots for ever (the idle timer is off while it runs).
        const ceiling = setTimeout(() => {
          if (entry.activePrompt?.done !== done) return;
          log(`[voice-host] prompt ran over ${maxPromptMs} ms: cancelling`);
          void cancelPrompt(entry, "prompt_timeout");
        }, maxPromptMs);
        ceiling.unref?.();
        return done
          .then((result) => ({
            stopReason: String(result?.stopReason ?? "end_turn"),
            ...(result?.usage !== undefined ? { usage: result.usage } : {}),
          }))
          .finally(() => {
            clearTimeout(ceiling);
            if (entry.activePrompt?.done === done) entry.activePrompt = null;
            entry.listener = null;
            armIdle(entry);
          });
      },
      cancel: () => cancelPrompt(entry),
      stop: async (reason) => {
        await stopEntry(entry, reason);
      },
    };
  }

  async function stopMatching(match: (entry: Entry) => boolean, reason: VoiceHostStopReason): Promise<number> {
    const targets = [...entries.values()].filter(match);
    await Promise.all(targets.map((entry) => stopEntry(entry, reason)));
    return targets.length;
  }

  return {
    async acquire(input) {
      const id = keyId(input.key);
      for (;;) {
        if (closed) return { kind: "cold", reason: "host_closed" };
        const existing = entries.get(id);
        if (!existing) break;
        // The home and the command are compared here too, not left to the caller's fingerprint.
        if (existing.fingerprint === input.fingerprint && existing.hermesHome === input.hermesHome && existing.command === input.command) {
          const ready = await existing.ready;
          return ready && ready.state === "ready"
            ? { kind: "warm", process: handle(ready) }
            : { kind: "cold", reason: existing.coldReason ?? "start_failed" };
        }
        await stopEntry(existing, "config_changed");
      }
      if (knownUnsupported(input.hermesHome, input.command)) return { kind: "cold", reason: "no_prompt_support" };
      const refusal = limitRefusal(input.key);
      if (refusal) {
        log(`[voice-host] no warm process: ${refusal}`);
        return { kind: "cold", reason: refusal };
      }
      buildVoiceServiceEnv(input.hermesHome, baseEnv); // validates the home before anything starts
      const entry: Entry = {
        id,
        key: { ...input.key },
        fingerprint: input.fingerprint,
        hermesHome: input.hermesHome,
        command: input.command,
        callStartedAt: input.callStartedAt ?? Date.now(),
        state: "starting",
        ready: Promise.resolve(null),
        child: null,
        client: null,
        bridge: null,
        record: null,
        credentialFile: null,
        instructed: new Set(),
        coldReason: null,
        initializeResult: null,
        idleTimer: null,
        activePrompt: null,
        listener: null,
        stopping: null,
      };
      entries.set(id, entry);
      entry.ready = start(entry, input).then(
        () => entry,
        async (error: unknown) => {
          log(`[voice-host] start failed: ${error instanceof Error ? error.message : String(error)}`);
          const unpatched = entry.coldReason === "no_prompt_support" || entry.coldReason === "no_route_support";
          await stopEntry(entry, unpatched ? "no_prompt_support" : "start_failed");
          return null;
        },
      );
      const ready = await entry.ready;
      return ready && ready.state === "ready"
        ? { kind: "warm", process: handle(ready) }
        : { kind: "cold", reason: entry.coldReason ?? "start_failed" };
    },
    stopWhere: (scope, reason) =>
      stopMatching(
        (e) =>
          e.key.companyId === scope.companyId &&
          (scope.agentId === undefined || e.key.agentId === scope.agentId) &&
          (scope.chatId === undefined || e.key.chatId === scope.chatId),
        reason,
      ),
    async stopChat(scope, reason) {
      const inScope = (e: Entry) => e.key.companyId === scope.companyId && e.key.agentId === scope.agentId && e.key.chatId === scope.chatId;
      // A process whose stop has begun (idle, crash) may still hold the session: wait for it too.
      const targets = [...new Set([...entries.values(), ...dying])].filter(inScope);
      const gone = await Promise.all(targets.map((entry) => stopEntry(entry, reason)));
      return { stopped: targets.length, confirmed: gone.every(Boolean) };
    },
    stopStaleConfig: (scope, fingerprint) =>
      stopMatching((e) => e.key.companyId === scope.companyId && e.key.agentId === scope.agentId && e.fingerprint !== fingerprint, "config_changed"),
    stopAll: (reason) => stopMatching(() => true, reason),
    sweep: () => sweepLeftovers(options.stateDir, log),
    size: () => entries.size,
    async close() {
      closed = true;
      await stopMatching(() => true, "host_closed");
    },
  };
}
