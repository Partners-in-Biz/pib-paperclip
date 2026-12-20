import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { useHostContext, usePluginData, type PluginDetailTabProps } from "@paperclipai/plugin-sdk/ui";
import { AccessGate, useAccess } from "@partnersinbiz/pib-plugin-ui";
import { useAccessMe, useTabAccessMe, useVoiceAction } from "./actions.js";
import { AgentVoiceTabBody } from "./agent-voice-tab.js";
import {
  describeComposer,
  ensureMount,
  ensureTaskDialogMount,
  findComposerBox,
  findComposers,
  findTaskDialogs,
  insertIntoEditable,
  issueRefFromPath,
  taskDialogEditable,
  trackFieldFocus,
} from "./composers.js";
import { AudioWaveform, type AudioWaveformProps } from "./waveform.js";
import { keepFieldVisible } from "./keyboard.js";
import { buildInstructions } from "./live-instructions.js";
import { buildGeminiInstructions, loadBriefing, type BriefingInput } from "./briefing.js";
import { startWakeLock, type WakeGuard } from "./wake-lock.js";
import { agentForCall, type AgentRow, type ChatTarget } from "./agent-chat.js";
import { CALL_CONTEXT_TIMEOUT_MS, plainChatContext, resolveCallContext, type CallContext } from "./call-context.js";
import { DirectSession, type DirectState } from "./direct-session.js";
import { clearPending, findLateReply, loadPending, playLateReply, savePending, type LateReply, type PendingReply } from "./pending-reply.js";
import { thinkingLabel } from "./panel-label.js";
import { readInterrupt, saveInterrupt } from "./interrupt-pref.js";
import { LiveSession, type LiveSessionInfo, type LiveState, type TranscriptEntry } from "./live-session.js";
import { SCREEN_NOTES, ScreenShare } from "./live-screen.js";
import type { ApiClient } from "./agent-chat.js";
import { failureMessage, showSaveNotice } from "./save-notice.js";
import { hasSpeech, saveLiveTranscript, type CallRecord, type ReportApi, type SaveTarget } from "./transcript-report.js";
import { blobToBase64, formatElapsed, startRecording, voiceSupported, type ActiveRecording } from "./recorder.js";

interface AgentVoiceData {
  voices: { grok: string[] };
  company: { grokVoice: string };
  profile: { grokVoice?: string };
}

interface VoiceStatus {
  configured: boolean;
  liveEnabled: boolean;
  voiceNoteAutoSend: boolean;
}

/** Same-origin calls to Paperclip's API with the person's own session. */
export const paperclipApi: ReportApi = {
  async get<T>(path: string): Promise<T> {
    const res = await fetch(`/api${path}`, { credentials: "include", headers: { Accept: "application/json" } });
    if (!res.ok) throw Object.assign(new Error(`Paperclip answered ${res.status} for ${path.split("?")[0]}`), { status: res.status });
    return (await res.json()) as T;
  },
  async post<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`/api${path}`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const detail = await res.json().catch(() => null) as { error?: unknown } | null;
      throw Object.assign(new Error(typeof detail?.error === "string" ? detail.error : `Paperclip answered ${res.status}`), { status: res.status });
    }
    if (res.status === 204) return null as T;
    return (await res.json()) as T;
  },
  async put<T>(path: string, body: unknown): Promise<T> {
    const res = await fetch(`/api${path}`, {
      method: "PUT",
      credentials: "include",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const detail = await res.json().catch(() => null) as { error?: unknown } | null;
      throw new Error(typeof detail?.error === "string" ? detail.error : `Paperclip answered ${res.status}`);
    }
    return (await res.json()) as T;
  },
};

/**
 * Autosaves and the final save write the same document key, and the host wants the latest revision id each
 * time, so they run one after another: a save started during a slow autosave would otherwise read a stale id.
 */
let saveQueue: Promise<unknown> = Promise.resolve();

function enqueueSave<T>(work: () => Promise<T>): Promise<T> {
  const run = saveQueue.then(work, work);
  saveQueue = run.catch(() => undefined);
  return run;
}

/** The mid-call write: the document on the task the call was opened from, never a comment. No task, no write. */
function autosaveCall(call: CallRecord, pageIssueRef: string | null): Promise<void> {
  if (!pageIssueRef || !hasSpeech(call.entries)) return Promise.resolve();
  return enqueueSave(async () => {
    const issue = await paperclipApi.get<{ id: string; identifier?: string | null }>(`/issues/${encodeURIComponent(pageIssueRef)}`);
    const result = await saveLiveTranscript(
      paperclipApi,
      call,
      [{ issueId: issue.id, ref: issue.identifier ?? pageIssueRef }],
      { comment: false, changeSummary: "Autosaved during a live voice chat" },
    );
    // Left for the final save, which shows the failure and offers Retry.
    if (result.failed.length > 0) throw new Error(result.failed[0]!.error);
  });
}

/**
 * Puts the call on the task it was opened from and on every task it posted to or created. A call opened on a task
 * leaves only the document there: a recap comment would wake the assignee and reopen a done or blocked task.
 */
function saveCall(call: CallRecord, touched: SaveTarget[], pageIssueRef: string | null, pageIsTask = false): Promise<void> {
  return enqueueSave(() => saveCallNow(call, touched, pageIssueRef, pageIsTask));
}

async function saveCallNow(call: CallRecord, touched: SaveTarget[], pageIssueRef: string | null, pageIsTask: boolean): Promise<void> {
  if (!hasSpeech(call.entries)) return;
  const targets = [...touched];
  if (pageIssueRef) {
    try {
      const issue = await paperclipApi.get<{ id: string; identifier?: string | null }>(`/issues/${encodeURIComponent(pageIssueRef)}`);
      targets.unshift({ issueId: issue.id, ref: issue.identifier ?? pageIssueRef, ...(pageIsTask ? { comment: false } : {}) });
    } catch {
      // The task on screen is optional; the tasks the call touched still get the transcript.
    }
  }
  if (targets.length === 0) return;
  const result = await saveLiveTranscript(paperclipApi, call, targets);
  if (result.failed.length === 0 && result.skipped === 0) return;
  const failedRefs = new Set(result.failed.map((f) => f.ref));
  const retryTargets = targets.filter((t) => failedRefs.has(t.ref));
  showSaveNotice(
    failureMessage(result),
    retryTargets.length > 0 ? async () => void (await saveCall(call, retryTargets, null)) : null,
  );
}

function errorText(err: unknown): string {
  if (err && typeof err === "object" && "message" in err && typeof (err as { message: unknown }).message === "string") {
    return (err as { message: string }).message;
  }
  return "Something went wrong.";
}

// ---------------------------------------------------------------------------
// Icons (inline so the bundle needs no icon package)
// ---------------------------------------------------------------------------

function MicIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="9" y="2" width="6" height="12" rx="3" />
      <path d="M5 10a7 7 0 0 0 14 0" />
      <path d="M12 19v3" />
    </svg>
  );
}

function ScreenIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="2" y="3" width="20" height="14" rx="2" />
      <path d="M8 21h8" />
      <path d="M12 17v4" />
    </svg>
  );
}

function WaveIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" aria-hidden>
      <path d="M4 10v4" />
      <path d="M8 6v12" />
      <path d="M12 3v18" />
      <path d="M16 7v10" />
      <path d="M20 10v4" />
    </svg>
  );
}

function SlidersIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <line x1="4" y1="6" x2="20" y2="6" />
      <line x1="4" y1="12" x2="20" y2="12" />
      <line x1="4" y1="18" x2="20" y2="18" />
      <circle cx="9" cy="6" r="2" fill="currentColor" />
      <circle cx="15" cy="12" r="2" fill="currentColor" />
      <circle cx="11" cy="18" r="2" fill="currentColor" />
    </svg>
  );
}

function Spinner() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden style={{ animation: "pib-voice-spin 0.9s linear infinite" }}>
      <path d="M21 12a9 9 0 1 1-6.2-8.56" />
    </svg>
  );
}

const KEYFRAMES = `
@keyframes pib-voice-spin { to { transform: rotate(360deg); } }
@keyframes pib-voice-pulse { 0%,100% { opacity: 1; } 50% { opacity: .35; } }
`;

function useKeyframes() {
  useEffect(() => {
    if (document.getElementById("pib-voice-keyframes")) return;
    const style = document.createElement("style");
    style.id = "pib-voice-keyframes";
    style.textContent = KEYFRAMES;
    document.head.appendChild(style);
  }, []);
}

const iconButton: CSSProperties = {
  display: "grid",
  placeItems: "center",
  width: 30,
  height: 30,
  borderRadius: 999,
  border: "none",
  background: "transparent",
  color: "var(--muted-foreground)",
  cursor: "pointer",
  padding: 0,
  flexShrink: 0,
};

// ---------------------------------------------------------------------------
// Composer buttons
// ---------------------------------------------------------------------------

type NoteState = "idle" | "recording" | "transcribing";

/** "composer": a chat box (mic + live). "task-dialog": the New task dialog (mic only, never sends). */
type MountKind = "composer" | "task-dialog";

/** Matches the dialog's own toolbar chips (Upload, Auto mode). */
const chipButton: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  height: 32,
  padding: "0 10px",
  borderRadius: 6,
  border: "1px solid var(--border)",
  background: "transparent",
  color: "var(--muted-foreground)",
  fontSize: 12,
  cursor: "pointer",
  flexShrink: 0,
};

function ComposerButtons({
  root,
  kind,
  status,
  onLive,
  onToast,
}: {
  root: HTMLElement;
  kind: MountKind;
  status: VoiceStatus;
  onLive: (root: HTMLElement) => void;
  onToast: (message: string) => void;
}) {
  const transcribe = useVoiceAction("transcribe");
  const [state, setState] = useState<NoteState>("idle");
  const [elapsed, setElapsed] = useState(0);
  const recording = useRef<ActiveRecording | null>(null);

  useEffect(() => {
    if (state !== "recording") return;
    const timer = window.setInterval(() => {
      if (recording.current) setElapsed(Date.now() - recording.current.startedAt);
    }, 250);
    return () => window.clearInterval(timer);
  }, [state]);

  useEffect(() => () => recording.current?.cancel(), []);

  const finish = useCallback(async () => {
    const active = recording.current;
    recording.current = null;
    if (!active) return;
    setState("transcribing");
    try {
      const result = await active.stop();
      if (result.durationMs < 600) {
        onToast("That was too short to hear anything.");
        return;
      }
      const audio = await blobToBase64(result.blob);
      const out = (await transcribe({ audio, mimeType: result.mimeType })) as { text?: string; autoSend?: boolean };
      const text = (out.text ?? "").trim();
      if (!text) {
        onToast("No speech was heard in that note.");
        return;
      }
      if (kind === "task-dialog") {
        const field = taskDialogEditable(root);
        if (!field || !insertIntoEditable(field, text)) onToast("Could not place the text in the task.");
        return;
      }
      const target = describeComposer(root);
      if (!target.editable || !insertIntoEditable(target.editable, text)) {
        onToast("Could not place the text in the chat box.");
        return;
      }
      if (out.autoSend && target.sendButton && !target.sendButton.disabled) {
        // Let the host's state catch up with the inserted text before sending.
        window.setTimeout(() => describeComposer(root).sendButton?.click(), 150);
      }
    } catch (err) {
      onToast(errorText(err));
    } finally {
      setState("idle");
      setElapsed(0);
    }
  }, [kind, onToast, root, transcribe]);

  const toggle = useCallback(async () => {
    if (state === "transcribing") return;
    if (state === "recording") {
      await finish();
      return;
    }
    try {
      recording.current = await startRecording(() => void finish());
      setElapsed(0);
      setState("recording");
    } catch {
      onToast("Microphone access was blocked. Allow the mic for this site and try again.");
    }
  }, [finish, onToast, state]);

  const cancel = useCallback(() => {
    recording.current?.cancel();
    recording.current = null;
    setState("idle");
    setElapsed(0);
  }, []);

  return (
    <>
      {state === "recording" ? (
        <>
          <button type="button" onClick={cancel} aria-label="Discard voice note" title="Discard" style={{ ...iconButton, width: 26, fontSize: 16 }}>
            ×
          </button>
          <span style={{ fontSize: 12, fontVariantNumeric: "tabular-nums", color: "var(--destructive)", minWidth: 32, textAlign: "right" }}>
            {formatElapsed(elapsed)}
          </span>
        </>
      ) : null}
      <button
        type="button"
        onClick={() => void toggle()}
        disabled={state === "transcribing"}
        aria-label={state === "recording" ? "Stop and transcribe" : "Record a voice note"}
        title={state === "recording" ? "Stop and transcribe" : "Voice note"}
        data-pib-voice="mic"
        style={{
          ...(kind === "task-dialog" ? chipButton : iconButton),
          color: state === "recording" ? "var(--destructive)" : iconButton.color,
          animation: state === "recording" ? "pib-voice-pulse 1.2s ease-in-out infinite" : undefined,
        }}
      >
        {state === "transcribing" ? <Spinner /> : <MicIcon />}
        {kind === "task-dialog" ? <span>{state === "recording" ? "Stop" : state === "transcribing" ? "Writing…" : "Voice"}</span> : null}
      </button>
      {kind === "composer" && status.liveEnabled && state === "idle" ? (
        <button
          type="button"
          onClick={() => onLive(root)}
          aria-label="Talk live with your agents"
          title="Live voice"
          data-pib-voice="live"
          style={{ ...iconButton, background: "var(--foreground)", color: "var(--background)" }}
        >
          <WaveIcon />
        </button>
      ) : null}
    </>
  );
}

// ---------------------------------------------------------------------------
// Live panel
// ---------------------------------------------------------------------------

type PanelState = LiveState | DirectState;
type ModeChoice = "direct-gemini" | "direct-grok" | "classic";

const STATE_LABEL: Record<PanelState, string> = {
  connecting: "Connecting…",
  starting: "Starting…",
  listening: "Listening",
  hearing: "Hearing you",
  sending: "Sending…",
  working: "Working…",
  thinking: "Thinking…",
  speaking: "Speaking",
  reconnecting: "Reconnecting…",
  disconnected: "Disconnected",
  ended: "Call ended",
  error: "Disconnected",
};

const PULSING = new Set<PanelState>(["thinking", "connecting", "reconnecting", "starting", "sending", "working"]);

interface VoiceModeAnswer {
  mode?: unknown;
  provider?: unknown;
  geminiConfigured?: unknown;
  liveProvider?: unknown;
}

/**
 * The select's options, first one first (PAR-16828): the live conversation leads, the slower "agent reads its answer"
 * modes follow. Labels say what each does, not how it is built.
 */
export function modeOptions(liveGemini: boolean, geminiReady: boolean): Array<{ value: ModeChoice; label: string; disabled?: boolean }> {
  return [
    { value: "classic", label: liveGemini ? "Conversation (Gemini Live)" : "Conversation (Grok live)" },
    {
      value: "direct-gemini",
      label: geminiReady ? "Agent reads its answer, Gemini voice (slower)" : "Agent reads its answer, Gemini voice (needs a Gemini key)",
      disabled: !geminiReady,
    },
    { value: "direct-grok", label: "Agent reads its answer, Grok voice (slower)" },
  ];
}

/** The saved mode as the select shows it; nothing readable means Direct – Grok. */
function choiceFrom(answer: VoiceModeAnswer | null): ModeChoice {
  if (answer?.mode === "classic") return "classic";
  return answer?.mode === "direct" && answer.provider === "gemini" ? "direct-gemini" : "direct-grok";
}

/** Must run synchronously inside the tap, or iOS keeps the audio silent. */
function createAudioContext(): AudioContext {
  const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const context = new Ctor();
  void context.resume();
  return context;
}

/** Picks the Grok voice one agent speaks with. It applies to the next call; "Company default" clears it. */
function AgentVoicePicker({ companyId, agent }: { companyId: string; agent: { id: string; name: string } }) {
  const { data, refresh } = usePluginData<AgentVoiceData>("agent-voice", { companyId, agentId: agent.id });
  const save = useVoiceAction("set-agent-voice");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!data) return null;
  return (
    <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--muted-foreground)", minWidth: 0, maxWidth: "100%" }}>
      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{agent.name} voice</span>
      <select
        aria-label={`Voice for ${agent.name}, used on the next call`}
        value={data.profile.grokVoice ?? ""}
        disabled={busy}
        onChange={async (event) => {
          setBusy(true);
          setErr(null);
          try {
            await save({ agentId: agent.id, voice: event.target.value || null });
            refresh();
          } catch (e) {
            setErr(errorText(e));
          } finally {
            setBusy(false);
          }
        }}
        style={{ minHeight: 36, minWidth: 0, maxWidth: "100%", flexShrink: 0, padding: "0 8px", borderRadius: 8, border: "1px solid var(--border)", background: "var(--background)", color: "var(--foreground)", fontSize: 13 }}
      >
        <option value="">Company default ({data.company.grokVoice})</option>
        {data.voices.grok.map((v) => (
          <option key={v} value={v}>{v}</option>
        ))}
      </select>
      {err ? <span role="alert" style={{ color: "var(--destructive)" }}>{err}</span> : null}
    </label>
  );
}

/** Exported for the offline render harness (visual QA); the overlay is the only real mount. */
export function LivePanel({
  companyId,
  userId,
  audioContext,
  wakeLock,
  wakeNotice,
  composerRoot,
  onClose,
  onSwitch,
}: {
  companyId: string;
  userId: string | null;
  audioContext: AudioContext;
  wakeLock: WakeGuard | null;
  wakeNotice: string | null;
  /** The composer that opened live voice: replaced inline with the audio-waveform bar while connected. */
  composerRoot?: HTMLElement | null;
  onClose: () => void;
  /** Runs inside the select's change: a fresh audio context (and screen lock) for the next session. */
  onSwitch: () => void;
}) {
  const startLive = useVoiceAction("live-session");
  const getMode = useVoiceAction("get-my-voice-mode");
  const saveMode = useVoiceAction("set-my-voice-mode");
  const speak = useVoiceAction("speak");
  const transcribe = useVoiceAction("transcribe");
  const [callAgent, setCallAgent] = useState<{ id: string; name: string } | null>(null);
  const [lateReply, setLateReply] = useState<{ reply: LateReply; pending: PendingReply } | null>(null);
  const [lateBusy, setLateBusy] = useState(false);
  const [lateError, setLateError] = useState<string | null>(null);
  const [choice, setChoice] = useState<ModeChoice | null>(null);
  const [geminiReady, setGeminiReady] = useState(false);
  const [liveGemini, setLiveGemini] = useState(false);
  const [state, setState] = useState<PanelState>("connecting");
  const [activity, setActivity] = useState<string | null>(null);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [inlineBox, setInlineBox] = useState<HTMLElement | null>(() =>
    composerRoot && composerRoot.isConnected ? findComposerBox(composerRoot) : null,
  );
  const [entries, setEntries] = useState<TranscriptEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // While a reply's first chunk is being voiced: when that began; a 1 s tick keeps the seconds on screen current.
  const [voicingSince, setVoicingSince] = useState<number | null>(null);
  const [, setVoicingTick] = useState(0);
  // Direct: when the latest turn was posted and the reply began to be awaited (PAR-15051 M1 thinking label).
  const [waitingSince, setWaitingSince] = useState<number | null>(null);
  const [muted, setMuted] = useState(false);
  // Screen share (plan PAR-16196 T5): offered only while the call is on Gemini with sharing allowed; off at every call start.
  const [screenAvailable, setScreenAvailable] = useState(false);
  const [screen, setScreen] = useState<"off" | "asking" | "on">("off");
  const screenShare = useRef<ScreenShare | null>(null);
  const stopScreen = () => {
    screenShare.current?.stop();
    screenShare.current = null;
    setScreen("off");
  };
  const [levels, setLevels] = useState({ mic: 0, voice: 0 });
  const [interrupt, setInterrupt] = useState(readInterrupt);
  const interruptRef = useRef(interrupt);
  interruptRef.current = interrupt;
  const agentIdRef = useRef<string | null>(null);
  const agentsRef = useRef<AgentRow[]>([]);
  const session = useRef<LiveSession | DirectSession | null>(null);
  const scroller = useRef<HTMLDivElement | null>(null);
  // Resolved once at mount and held for the panel's life: the agent, the header line, the transcript target
  // and the first-turn block do not follow the route if the person navigates during the call.
  const [callCtx, setCallCtx] = useState<CallContext | null>(null);
  const pageIssueRef = callCtx?.kind === "task" ? callCtx.issueRef : null;
  const saveRef = callCtx?.kind === "task" ? callCtx.saveRef : null;
  // A chat-page call has no task: its transcript goes to the chat issue the session resolves (PAR-15051, T1a).
  const chatSaveRef = useRef<string | null>(null);
  const saveTarget = () => saveRef ?? chatSaveRef.current;
  // Where the latest turn went: on the task itself, the header says the words post there (PAR-15051 T1b).
  const [postTarget, setPostTarget] = useState<ChatTarget | null>(null);

  useEffect(() => {
    if (!composerRoot) {
      setInlineBox(null);
      return;
    }
    const check = () => {
      const box = composerRoot.isConnected ? findComposerBox(composerRoot) : null;
      setInlineBox((prev) => (prev === box ? prev : box));
    };
    check();
    const observer = new MutationObserver(check);
    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [composerRoot]);

  useEffect(() => {
    if (!inlineBox) return;
    const prevPosition = inlineBox.style.position;
    const computed = typeof window.getComputedStyle === "function" ? window.getComputedStyle(inlineBox).position : "";
    const changed = !prevPosition && (computed === "" || computed === "static");
    if (changed) inlineBox.style.position = "relative";
    return () => {
      if (changed) inlineBox.style.position = prevPosition;
    };
  }, [inlineBox]);

  useEffect(() => {
    if (voicingSince === null && waitingSince === null) return;
    const id = window.setInterval(() => setVoicingTick((t) => t + 1), 1_000);
    return () => window.clearInterval(id);
  }, [voicingSince, waitingSince]);

  // Who the call is with (it decides the voice) and how this person talks. Either lookup may fail: company voice, Direct – Grok.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const pathname = window.location.pathname;
      const [resolved, mode] = await Promise.all([
        (async (): Promise<{ ctx: CallContext; agents: AgentRow[] }> => {
          // Start waits for this at most 3 s; the agents list shares that bound, the context read has its own.
          const startedAt = Date.now();
          const agents = await Promise.race([
            paperclipApi.get<AgentRow[]>(`/companies/${companyId}/agents`).catch(() => [] as AgentRow[]),
            new Promise<AgentRow[]>((resolve) => window.setTimeout(() => resolve([]), CALL_CONTEXT_TIMEOUT_MS)),
          ]);
          const targetEl = composerRoot?.closest<HTMLElement>("[data-pib-voice-agent-id], [data-pib-voice-issue-id]") ?? null;
          const ctx = await resolveCallContext(paperclipApi, companyId, pathname, agents, {
            timeoutMs: Math.max(0, CALL_CONTEXT_TIMEOUT_MS - (Date.now() - startedAt)),
            agentIdOverride: targetEl?.dataset.pibVoiceAgentId ?? null,
            issueRefOverride: targetEl?.dataset.pibVoiceIssueId ?? null,
          }).catch(() => plainChatContext());
          return { ctx, agents };
        })(),
        (getMode({}) as Promise<VoiceModeAnswer>).catch(() => null),
      ]);
      if (cancelled) return;
      agentsRef.current = resolved.agents;
      const agent = resolved.agents.find((a) => a.id === resolved.ctx.agentId) ?? agentForCall(resolved.agents, resolved.ctx.agentRef);
      if (agent) {
        agentIdRef.current = agent.id;
        setCallAgent({ id: agent.id, name: agent.name });
      }
      setCallCtx(resolved.ctx);
      setGeminiReady(mode?.geminiConfigured === true);
      setLiveGemini(mode?.liveProvider === "gemini");
      setChoice(choiceFrom(mode));
      // A reply that landed after the last call ended is offered as audio (PAR-16826).
      if (userId) {
        const pending = loadPending(companyId, userId);
        if (pending.length > 0) {
          const found = await findLateReply(paperclipApi, pending);
          if (!cancelled && found) setLateReply(found);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // Once per panel.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const playLate = async () => {
    if (!lateReply || !userId) return;
    const agentId = lateReply.pending.agentId ?? callAgent?.id ?? agentIdRef.current;
    if (!agentId) {
      setLateError("No agent to voice this reply. It is on the task.");
      return;
    }
    setLateBusy(true);
    setLateError(null);
    try {
      void audioContext.resume();
      await playLateReply({
        speak: (params) => speak(params),
        agentId,
        text: lateReply.reply.text,
        provider: geminiReady && liveGemini ? "gemini" : "grok",
        audioContext,
      });
      clearPending(companyId, userId);
      setLateReply(null);
    } catch (err) {
      setLateError(errorText(err));
    } finally {
      setLateBusy(false);
    }
  };
  const dismissLate = () => {
    if (userId) clearPending(companyId, userId);
    setLateReply(null);
  };

  // One session per mode; a mode change stops this one (its transcript is saved) and starts the next.
  useEffect(() => {
    if (!choice || !callCtx) return;
    let cancelled = false;
    setEntries([]);
    setError(null);
    setNotice(null);
    setActivity(null);
    setVoicingSince(null);
    setWaitingSince(null);
    setMuted(false);
    stopScreen();
    setScreenAvailable(false);
    setState(choice === "classic" ? "connecting" : "starting");
    const shared = {
      api: paperclipApi,
      companyId,
      context: callCtx,
      agentRef: callCtx.agentRef,
      onAgentChange: (agent: { id: string | null; name: string }) => {
        agentIdRef.current = agent.id;
        if (agent.id) setCallAgent({ id: agent.id, name: agent.name });
      },
      audioContext,
      wakeLock: wakeLock ?? undefined,
      onState: (next: PanelState) => {
        setState(next);
        // The banner belongs to the outage; a recovered call clears it.
        if (next !== "disconnected" && next !== "error") setError(null);
      },
      onTranscript: setEntries,
      onLevel: (mic: number, voice: number) => setLevels({ mic, voice }),
      onError: setError,
      onTarget: (target: ChatTarget) => {
        if (callCtx.kind === "chat") chatSaveRef.current = target.issueId;
        setPostTarget(target);
      },
      onAutosave: (call: CallRecord) => autosaveCall(call, saveTarget()),
      onUnheard: (items: PendingReply[]) => {
        if (userId) savePending(companyId, userId, items);
      },
      onEnd: (call: CallRecord, touched: SaveTarget[]) =>
        void saveCall(call, touched, saveTarget(), callCtx.kind === "task").catch((err) => {
          showSaveNotice(`The call transcript was not saved (${errorText(err)}).`, null);
        }),
    };
    void (async () => {
      try {
        if (choice !== "classic") {
          const direct = new DirectSession({
            ...shared,
            provider: choice === "direct-gemini" ? "gemini" : "grok",
            speak: (params) => speak(params),
            transcribe: (params) => transcribe(params),
            interruptByTalking: () => interruptRef.current,
            onNotice: setNotice,
            onVoicing: setVoicingSince,
            onWaiting: setWaitingSince,
          });
          session.current = direct;
          await direct.start();
          return;
        }
        const agentId = agentIdRef.current;
        // The task the call is about rides along so its spend lands on that task (PAR-21594).
        const taskParam = callCtx.kind === "task" && callCtx.issueId ? { issueId: callCtx.issueId } : {};
        // The briefing (PAR-16828) loads while the token is minted; it waits at most BRIEFING_TIMEOUT_MS.
        const briefingLoad: Promise<BriefingInput | null> = liveGemini
          ? loadBriefing({ api: paperclipApi, companyId, context: callCtx, agents: agentsRef.current, companyName: null }).catch(() => null)
          : Promise.resolve(null);
        // The name only flavours the prompt.
        const nameLoad = paperclipApi.get<{ name?: string }>(`/companies/${companyId}`).then((c) => c.name ?? null, () => null);
        // Gemini or Grok per the company's `liveProvider`; Grok with a `fallbackReason` when Gemini is not available.
        const [info, companyName, briefing] = await Promise.all([startLive({ agentId, ...taskParam }) as Promise<LiveSessionInfo>, nameLoad, briefingLoad]);
        if (cancelled) return;
        const live = new LiveSession({
          ...shared,
          info,
          instructions: buildInstructions({ personName: briefing?.personName ?? null, companyName, pageIssueRef, now: new Date() }),
          // On Gemini the call is a conversation with the briefing; on Grok it passes every utterance on, as before.
          ...(briefing ? { conversation: { instructions: buildGeminiInstructions({ ...briefing, companyName, voiceStyle: info.voiceStyle ?? null }) } } : {}),
          onActivity: setActivity,
          onNavigate: (path: string) => {
            if (window.location.pathname === path) return;
            window.history.pushState({}, "", path);
            window.dispatchEvent(new PopStateEvent("popstate"));
          },
          onAutoClose: () => onClose(),
          userId,
          refreshInfo: () => startLive({ agentId, ...taskParam }) as Promise<LiveSessionInfo>,
          // A Gemini call that fails before its first audio restarts here, and stays on Grok.
          grokInfo: () => startLive({ agentId, provider: "grok", ...taskParam }) as Promise<LiveSessionInfo>,
          onScreenShare: (available: boolean) => {
            if (cancelled) return;
            setScreenAvailable(available);
            // The call left Gemini (or the setting went off at a renewal): sharing stops with it.
            if (!available && screenShare.current) {
              stopScreen();
              setNotice("Screen sharing stopped: this call is no longer on Gemini Live.");
            }
          },
        });
        session.current = live;
        await live.start();
      } catch (err) {
        if (!cancelled) {
          setError(errorText(err));
          setState("error");
        }
      }
    })();
    return () => {
      cancelled = true;
      stopScreen();
      session.current?.stop();
      session.current = null;
      wakeLock?.release();
      // stop() closes it once a session exists; close it here too if it never started.
      if (audioContext.state !== "closed") void audioContext.close().catch(() => undefined);
    };
    // A new session only when the mode (and with it the audio context) changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [choice, callCtx, audioContext]);

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [entries]);

  const hangUp = () => {
    session.current?.stop();
    onClose();
  };

  const chooseMode = (next: ModeChoice) => {
    if (next === choice || (next === "direct-gemini" && !geminiReady)) return;
    onSwitch();
    setChoice(next);
    const saved = next === "classic" ? { mode: "classic" } : { mode: "direct", provider: next === "direct-gemini" ? "gemini" : "grok" };
    void saveMode(saved).catch((err: unknown) => setNotice(`Mode not saved: ${errorText(err)}`));
  };

  const toggleScreen = () => {
    if (screen !== "off") {
      stopScreen();
      return;
    }
    const current = session.current;
    if (!(current instanceof LiveSession)) return;
    const share = new ScreenShare({
      sendFrame: (frame) => {
        current.sendScreenFrame(frame);
      },
      onStop: (reason) => {
        if (screenShare.current !== share) return;
        screenShare.current = null;
        setScreen("off");
        setNotice(SCREEN_NOTES[reason]);
      },
    });
    screenShare.current = share;
    setScreen("asking");
    // `start()` calls getDisplayMedia before any await, so the browser sees this tap (rule PAR-6510).
    void share.start().then((ok) => {
      if (!ok || screenShare.current !== share) return;
      setScreen("on");
      setNotice(null);
    });
  };

  const toggleInterrupt = (on: boolean) => {
    setInterrupt(on);
    saveInterrupt(on);
  };

  // Escape hangs up; focus goes back to where it was when the panel closes.
  const hangUpRef = useRef(hangUp);
  hangUpRef.current = hangUp;
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        hangUpRef.current();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      if (previous?.isConnected) previous.focus();
    };
  }, []);

  const direct = choice !== null && choice !== "classic";
  const live = state !== "ended" && state !== "error";
  // An ended or failed call shares nothing.
  useEffect(() => {
    if (!live && screenShare.current) stopScreen();
  }, [live]);
  const agentName = callAgent?.name ?? "The agent";
  const voicingLabel = state === "speaking" && voicingSince !== null ? `Voicing the reply… ${Math.max(0, Math.floor((Date.now() - voicingSince) / 1000))} s` : null;
  const label = muted && live
    ? "Muted"
    : state === "working"
      ? thinkingLabel(agentName, waitingSince)
      : (voicingLabel ?? (activity && live && state === "listening" ? activity : STATE_LABEL[state]));
  const waveMode: AudioWaveformProps["mode"] = !live
    ? "error"
    : muted
      ? "muted"
      : state === "speaking"
        ? "speaking"
        : state === "hearing"
          ? "hearing"
          : PULSING.has(state) || !!activity
            ? "working"
            : "listening";
  const latestCaption = [...entries].reverse().find((e) => e.who !== "note" && e.text.trim()) ?? null;
  // Tap barge-in: anywhere on the bar except its controls.
  const onPanelTap = (event: { target: EventTarget | null }) => {
    if (!direct || state !== "speaking") return;
    if (event.target instanceof Element && event.target.closest("button, select, input, label, a")) return;
    const current = session.current;
    if (current instanceof DirectSession) current.interrupt();
  };

  const docked = !inlineBox || !inlineBox.isConnected;
  const portalTarget = docked ? document.body : inlineBox;
  const dotColor = !live
    ? "var(--destructive)"
    : muted
      ? "var(--muted-foreground)"
      : state === "speaking"
        ? "var(--foreground)"
        : "var(--primary, #22c55e)";

  const actionCircle: CSSProperties = {
    ...iconButton,
    width: 32,
    height: 32,
    border: "1px solid var(--border)",
    background: "var(--background)",
    color: "var(--foreground)",
  };

  return createPortal(
    <div
      role="region"
      aria-label="Live voice"
      data-pib-voice="inline-bar"
      data-pib-voice-layout={docked ? "docked" : "inline"}
      onPointerDown={onPanelTap}
      style={
        docked
          ? {
              position: "fixed",
              left: "50%",
              transform: "translateX(-50%)",
              bottom: "calc(68px + env(safe-area-inset-bottom))",
              width: "min(640px, calc(100vw - 20px))",
              zIndex: 2147483000,
              borderRadius: 16,
              border: "1px solid var(--border)",
              background: "var(--card, var(--background))",
              color: "var(--foreground)",
              boxShadow: "0 12px 36px rgb(0 0 0 / 0.28)",
              padding: "10px 12px",
              display: "flex",
              flexDirection: "column",
              gap: 6,
              boxSizing: "border-box",
            }
          : {
              position: "absolute",
              inset: 0,
              zIndex: 30,
              borderRadius: "inherit",
              background: "var(--card, var(--muted, var(--background)))",
              color: "var(--foreground)",
              padding: "10px 12px",
              display: "flex",
              flexDirection: "column",
              justifyContent: "space-between",
              gap: 6,
              boxSizing: "border-box",
            }
      }
    >
      {/* Floating popover above the bar for optional transcript, per-agent voice, and Direct interrupt toggle */}
      {optionsOpen || lateReply ? (
        <div
          data-pib-voice="popover"
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            bottom: "calc(100% + 8px)",
            zIndex: 35,
            borderRadius: 12,
            border: "1px solid var(--border)",
            background: "var(--card, var(--background))",
            color: "var(--foreground)",
            boxShadow: "0 10px 30px rgb(0 0 0 / 0.24)",
            padding: "10px 12px",
            display: "flex",
            flexDirection: "column",
            gap: 8,
            maxHeight: "min(45vh, 300px)",
          }}
        >
          {lateReply ? (
            <div
              data-pib-voice="late-reply"
              role="status"
              style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8, padding: "6px 10px", border: "1px solid var(--border)", borderRadius: 8, fontSize: 12, minWidth: 0 }}
            >
              <span style={{ minWidth: 0, overflowWrap: "anywhere", flex: "1 1 140px" }}>
                {lateError ?? `${lateReply.reply.from} replied after your last call.`}
              </span>
              <button type="button" data-pib-voice="play-late-reply" disabled={lateBusy} onClick={() => void playLate()} style={{ minHeight: 30, padding: "0 10px", borderRadius: 8, border: "1px solid var(--border)", background: "var(--accent)", color: "var(--foreground)", fontSize: 12 }}>
                {lateBusy ? "Playing…" : "Play reply"}
              </button>
              <button type="button" disabled={lateBusy} onClick={dismissLate} style={{ minHeight: 30, padding: "0 10px", borderRadius: 8, border: "1px solid var(--border)", background: "var(--background)", color: "var(--foreground)", fontSize: 12 }}>
                Dismiss
              </button>
            </div>
          ) : null}

          {optionsOpen ? (
            <>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                {callAgent && choice !== "direct-gemini" ? <AgentVoicePicker companyId={companyId} agent={callAgent} /> : <span style={{ fontSize: 12, fontWeight: 500 }}>Live voice</span>}
                {direct && live ? (
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--muted-foreground)" }}>
                    <input type="checkbox" checked={interrupt} onChange={(event) => toggleInterrupt(event.target.checked)} />
                    Interrupt by talking
                  </label>
                ) : null}
              </div>
              {entries.length > 0 ? (
                <div ref={scroller} style={{ overflowY: "auto", display: "flex", flexDirection: "column", gap: 6, maxHeight: 170, paddingRight: 2 }}>
                  {entries.map((entry) =>
                    entry.who === "note" ? (
                      <div key={entry.id} style={{ alignSelf: "center", fontSize: 11, color: "var(--muted-foreground)" }}>
                        {entry.text}
                      </div>
                    ) : (
                      <div
                        key={entry.id}
                        style={{
                          alignSelf: entry.who === "you" ? "flex-end" : "flex-start",
                          maxWidth: "88%",
                          fontSize: 13,
                          lineHeight: 1.4,
                          padding: "6px 10px",
                          borderRadius: 12,
                          background: entry.who === "you" ? "var(--accent)" : "transparent",
                          border: entry.who === "you" ? "none" : "1px solid var(--border)",
                          opacity: entry.final ? 1 : 0.72,
                          whiteSpace: "pre-wrap",
                          overflowWrap: "anywhere",
                        }}
                      >
                        {entry.text}
                      </div>
                    ),
                  )}
                </div>
              ) : (
                <div style={{ fontSize: 12, color: "var(--muted-foreground)" }}>
                  Speak naturally — your chat stays visible behind this bar.
                </div>
              )}
            </>
          ) : null}
        </div>
      ) : null}

      {/* Row 1: Agent status · Live audio waveform · Controls */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, minWidth: 0, width: "100%" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 7, minWidth: 0, flex: "1 1 0", overflow: "hidden" }}>
          <span
            aria-hidden
            style={{
              width: 8,
              height: 8,
              borderRadius: 999,
              background: dotColor,
              flexShrink: 0,
              animation: live && !muted ? "pib-voice-pulse 1.5s ease-in-out infinite" : undefined,
            }}
          />
          <div style={{ minWidth: 0, flex: "1 1 0", overflow: "hidden" }}>
            <div
              data-pib-voice="talking-with"
              title={callAgent ? `Talking with ${callAgent.name}` : undefined}
              style={{ fontSize: 13, fontWeight: 600, lineHeight: 1.2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
            >
              {callAgent ? `Talking with ${callAgent.name}` : "Live voice"}
            </div>
            <div
              aria-live="polite"
              style={{ fontSize: 11, color: "var(--muted-foreground)", lineHeight: 1.25, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
            >
              {label}
            </div>
          </div>
        </div>

        <AudioWaveform micLevel={levels.mic} voiceLevel={levels.voice} mode={waveMode} />

        <div style={{ display: "flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
          {state === "disconnected" ? (
            <button
              type="button"
              onClick={() => {
                const current = session.current;
                if (current instanceof LiveSession) current.retry();
              }}
              style={{ height: 32, padding: "0 10px", borderRadius: 999, border: "1px solid var(--border)", background: "var(--accent)", color: "var(--foreground)", fontSize: 12, fontWeight: 500, cursor: "pointer" }}
            >
              Retry
            </button>
          ) : null}
          {live ? (
            <button
              type="button"
              onClick={() => {
                const next = !muted;
                session.current?.setMuted(next);
                setMuted(next);
              }}
              aria-label={muted ? "Unmute" : "Mute"}
              title={muted ? "Unmute" : "Mute"}
              style={{
                ...actionCircle,
                color: muted ? "var(--destructive)" : "var(--foreground)",
                borderColor: muted ? "var(--destructive)" : "var(--border)",
              }}
            >
              <MicIcon />
            </button>
          ) : null}
          {live && screenAvailable ? (
            <button
              type="button"
              data-pib-voice="share-screen"
              onClick={toggleScreen}
              aria-pressed={screen !== "off"}
              aria-label={screen === "off" ? "Share screen" : "Stop sharing screen"}
              title={screen === "off" ? "Share your screen with the voice" : "Stop sharing"}
              style={{
                ...actionCircle,
                color: screen === "off" ? "var(--foreground)" : "var(--destructive)",
                borderColor: screen === "off" ? "var(--border)" : "var(--destructive)",
              }}
            >
              <ScreenIcon />
            </button>
          ) : null}
          <button
            type="button"
            data-pib-voice="options"
            aria-expanded={optionsOpen}
            aria-label={optionsOpen ? "Hide voice options" : "Voice options and transcript"}
            title="Voice options & transcript"
            onClick={() => setOptionsOpen((open) => !open)}
            style={{
              ...actionCircle,
              background: optionsOpen ? "var(--accent)" : "var(--background)",
            }}
          >
            <SlidersIcon />
          </button>
          <button
            type="button"
            onClick={hangUp}
            aria-label={live ? "End call" : "Close"}
            title={live ? "End call" : "Close"}
            style={{
              ...iconButton,
              width: 32,
              height: 32,
              background: live ? "var(--destructive)" : "var(--accent)",
              color: live ? "var(--background)" : "var(--foreground)",
              fontSize: 18,
              fontWeight: 500,
            }}
          >
            ×
          </button>
        </div>
      </div>

      {/* Row 2: Compact mode selector + live caption / alerts / task context */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, minWidth: 0, width: "100%", overflow: "hidden" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, maxWidth: "56%", flex: "0 1 auto" }}>
          <select
            aria-label="Voice mode"
            data-pib-voice="mode"
            value={choice ?? ""}
            disabled={!choice}
            onChange={(event) => chooseMode(event.target.value as ModeChoice)}
            style={{
              height: 26,
              minWidth: 0,
              maxWidth: "100%",
              padding: "0 6px",
              borderRadius: 7,
              border: "1px solid var(--border)",
              background: "var(--background)",
              color: "var(--muted-foreground)",
              fontSize: 11,
            }}
          >
            {choice === null ? <option value="">Loading…</option> : null}
            {modeOptions(liveGemini, geminiReady).map((o) => (
              <option key={o.value} value={o.value} disabled={o.disabled}>
                {o.label}
              </option>
            ))}
          </select>
          {screen === "on" && live ? (
            <span
              data-pib-voice="sharing-screen"
              role="status"
              style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "2px 8px", borderRadius: 999, border: "1px solid var(--destructive)", color: "var(--destructive)", fontSize: 11, fontWeight: 500, flexShrink: 0 }}
            >
              <ScreenIcon />
              Sharing screen
            </span>
          ) : null}
        </div>

        <div style={{ flex: "1 1 120px", minWidth: 0, textAlign: "right", fontSize: 11, color: error ? "var(--destructive)" : "var(--muted-foreground)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {error ? (
            <span role="alert">{error}</span>
          ) : notice && live ? (
            <span role="status">{notice}</span>
          ) : wakeNotice && live ? (
            <span role="status">{wakeNotice}</span>
          ) : postTarget?.kind === "task" && !(choice === "classic" && liveGemini) ? (
            <span data-pib-voice="posts-on">
              Your words post on {postTarget.ref} as your comments. {postTarget.agentName} is woken on each turn.
            </span>
          ) : latestCaption ? (
            <span title={latestCaption.text}>
              {latestCaption.who === "you" ? "You: " : `${agentName}: `}
              {latestCaption.text}
            </span>
          ) : callCtx?.kind === "task" ? (
            <span>About {callCtx.issueRef}</span>
          ) : direct && state === "speaking" ? (
            <span>Tap bar to stop</span>
          ) : null}
        </div>
      </div>
    </div>,
    portalTarget,
  );
}

// ---------------------------------------------------------------------------
// Overlay: one mount for the whole app shell
// ---------------------------------------------------------------------------

function Toast({ message }: { message: string }) {
  return createPortal(
    <div
      role="status"
      style={{
        position: "fixed",
        left: "50%",
        bottom: "calc(24px + env(safe-area-inset-bottom))",
        transform: "translateX(-50%)",
        zIndex: 2147483001,
        maxWidth: "min(92vw, 420px)",
        padding: "10px 14px",
        borderRadius: 10,
        background: "var(--foreground)",
        color: "var(--background)",
        fontSize: 13,
        boxShadow: "0 6px 24px rgb(0 0 0 / 0.2)",
      }}
    >
      {message}
    </div>,
    document.body,
  );
}

/** The Voice tab on the agent page, behind the same access gate as the overlay. */
export function AgentVoiceTab(props: PluginDetailTabProps) {
  const access = useAccess(useTabAccessMe(), props.context.companyId);
  return (
    <AccessGate state={access} kind="widget">
      <AgentVoiceTabBody {...props} />
    </AccessGate>
  );
}

/**
 * The app-shell mount. It asks `access.me` first (access stage A, spec 4.6): closed or still loading, there is no mic
 * and no waveform in any chat box (the guard still refuses every call behind it).
 */
export function VoiceOverlay() {
  const host = useHostContext();
  const access = useAccess(useAccessMe(), host.companyId);
  // Phone keyboard: scroll the focused field above it (works on every page, configured or not, open or closed).
  useEffect(() => keepFieldVisible(document), []);
  return (
    <AccessGate state={access} kind="widget">
      <VoiceButtons />
    </AccessGate>
  );
}

function VoiceButtons() {
  useKeyframes();
  const host = useHostContext();
  const companyId = host.companyId;
  const { data } = usePluginData<VoiceStatus>("status", companyId ? { companyId } : {});
  const [roots, setRoots] = useState<Array<{ root: HTMLElement; kind: MountKind }>>([]);
  const [liveAudio, setLiveAudio] = useState<AudioContext | null>(null);
  const [liveRoot, setLiveRoot] = useState<HTMLElement | null>(null);
  const keys = useRef(new WeakMap<HTMLElement, string>());
  const nextKey = useRef(0);
  const [toast, setToast] = useState<string | null>(null);
  const supported = voiceSupported();
  const enabled = supported && !!companyId && !!data?.configured;

  // Follow the page: composers and the New task dialog come and go as the person navigates.
  useEffect(() => {
    if (!enabled) {
      setRoots([]);
      return;
    }
    let frame = 0;
    const scan = () => {
      frame = 0;
      const found = [
        ...findComposers(document).map((root) => ({ root, kind: "composer" as const })),
        ...findTaskDialogs(document).map((root) => ({ root, kind: "task-dialog" as const })),
      ];
      for (const { root, kind } of found) (kind === "composer" ? ensureMount : ensureTaskDialogMount)(root);
      setRoots((prev) =>
        prev.length === found.length && prev.every((r, i) => r.root === found[i]!.root && r.kind === found[i]!.kind) ? prev : found,
      );
    };
    const observer = new MutationObserver(() => {
      if (!frame) frame = window.requestAnimationFrame(scan);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const untrack = trackFieldFocus(document);
    scan();
    return () => {
      observer.disconnect();
      untrack();
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, [enabled]);

  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 4000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const showToast = useCallback((message: string) => setToast(message), []);
  const liveAudioRef = useRef<AudioContext | null>(null);
  // Created right here in the tap handler (not in a state updater, which React runs later).
  const wakeRef = useRef<WakeGuard | null>(null);
  const [wakeNotice, setWakeNotice] = useState<string | null>(null);
  // The screen lock starts in the same tap, before any await: iOS refuses it outside a gesture.
  const openLive = useCallback((root: HTMLElement | null) => {
    if (liveAudioRef.current) return;
    liveAudioRef.current = createAudioContext();
    wakeRef.current = startWakeLock({ audioContext: liveAudioRef.current, onNotice: setWakeNotice });
    setLiveRoot(root);
    setLiveAudio(liveAudioRef.current);
  }, []);
  // A mode change in the panel: a new context in the same gesture, and a screen lock tied to it.
  const switchLive = useCallback(() => {
    wakeRef.current?.release();
    liveAudioRef.current = createAudioContext();
    wakeRef.current = startWakeLock({ audioContext: liveAudioRef.current, onNotice: setWakeNotice });
    setLiveAudio(liveAudioRef.current);
  }, []);
  const closeLive = useCallback(() => {
    wakeRef.current?.release();
    wakeRef.current = null;
    setWakeNotice(null);
    liveAudioRef.current = null;
    setLiveRoot(null);
    setLiveAudio(null);
  }, []);
  const keyFor = (root: HTMLElement) => {
    let key = keys.current.get(root);
    if (!key) {
      nextKey.current += 1;
      key = `pib-voice-${nextKey.current}`;
      keys.current.set(root, key);
    }
    return key;
  };

  if (!enabled || !data || !companyId) return null;

  const hasComposer = roots.some((r) => r.kind === "composer" && r.root.isConnected);

  return (
    <>
      {roots.map(({ root, kind }) => {
        const key = keyFor(root);
        return createPortal(
          <ComposerButtons root={root} kind={kind} status={data} onLive={openLive} onToast={showToast} />,
          kind === "composer" ? ensureMount(root) : ensureTaskDialogMount(root),
          key,
        );
      })}
      {data.liveEnabled && !liveAudio && !hasComposer
        ? createPortal(
            <button
              type="button"
              onClick={() => openLive(null)}
              aria-label="Talk live with your agents"
              title="Live voice"
              data-pib-voice="floating-live"
              style={{
                position: "fixed",
                right: 20,
                bottom: "calc(76px + env(safe-area-inset-bottom))",
                zIndex: 40,
                display: "grid",
                placeItems: "center",
                width: 44,
                height: 44,
                borderRadius: 999,
                border: "1px solid var(--border)",
                background: "var(--foreground)",
                color: "var(--background)",
                boxShadow: "0 6px 20px rgb(0 0 0 / 0.22)",
                cursor: "pointer",
                padding: 0,
              }}
            >
              <WaveIcon />
            </button>,
            document.body,
          )
        : null}
      {liveAudio ? (
        <LivePanel
          companyId={companyId}
          userId={host.userId ?? null}
          audioContext={liveAudio}
          wakeLock={wakeRef.current}
          wakeNotice={wakeNotice}
          composerRoot={liveRoot}
          onClose={closeLive}
          onSwitch={switchLive}
        />
      ) : null}
      {toast ? <Toast message={toast} /> : null}
    </>
  );
}
