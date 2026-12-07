/**
 * A reply that lands after the call ended (PAR-16826). The call saves where it was waiting; the next time the
 * panel opens it looks for an agent comment newer than that and offers to play it by text-to-speech.
 */
import { speakable } from "./live-session.js";
import { chunk } from "./speech-text.js";
import { base64ToArrayBuffer, Player } from "./audio.js";

/** An issue whose agent reply was still awaited when the call ended. */
export interface PendingReply {
  issueId: string;
  ref: string;
  agentId: string | null;
  agentName: string;
  /** ISO time the call started waiting; only agent comments after it count. */
  since: string;
}

export interface LateReply {
  text: string;
  from: string;
  commentId: string;
}

const keyOf = (companyId: string, userId: string) => `pib-voice-pending-reply:${companyId}:${userId}`;

export function savePending(companyId: string, userId: string, items: PendingReply[]): void {
  try {
    if (items.length === 0) return;
    localStorage.setItem(keyOf(companyId, userId), JSON.stringify(items.slice(-5)));
  } catch {
    // Storage full or blocked: the reply is still on the task.
  }
}

export function loadPending(companyId: string, userId: string): PendingReply[] {
  try {
    const raw = localStorage.getItem(keyOf(companyId, userId));
    const list = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(list) ? (list as PendingReply[]).filter((p) => p && typeof p.issueId === "string" && typeof p.since === "string") : [];
  } catch {
    return [];
  }
}

export function clearPending(companyId: string, userId: string): void {
  try {
    localStorage.removeItem(keyOf(companyId, userId));
  } catch {
    // Nothing to clear.
  }
}

interface Api {
  get<T>(path: string): Promise<T>;
}

/** The newest agent comment on a pending issue that landed after the call stopped waiting; null when none yet. */
export async function findLateReply(api: Api, pending: PendingReply[]): Promise<{ reply: LateReply; pending: PendingReply } | null> {
  for (const p of [...pending].reverse()) {
    try {
      const rows = await api.get<Array<{ id: string; body: string; authorAgentId?: string | null; createdAt?: string | null }>>(
        `/issues/${p.issueId}/comments?order=desc&limit=10`,
      );
      const row = rows.find((r) => r.authorAgentId && (r.createdAt ?? "") > p.since);
      if (row) {
        const text = speakable(row.body) || `${p.agentName} replied. The details are on ${p.ref}.`;
        return { reply: { text, from: p.agentName, commentId: row.id }, pending: p };
      }
    } catch {
      // Try the next one; the prompt shows on a later open.
    }
  }
  return null;
}

type SpeakFn = (params: { agentId: string; text: string; provider: "grok" | "gemini" }) => Promise<unknown>;

/** Speaks the reply once, chunk by chunk. Throws a plain Error when no audio came back. */
export async function playLateReply(opts: {
  speak: SpeakFn;
  agentId: string;
  text: string;
  provider: "grok" | "gemini";
  audioContext: AudioContext;
  player?: { enqueue: (pcm: ArrayBuffer, rate: number) => unknown; idle: () => Promise<void> };
}): Promise<void> {
  const player = opts.player ?? new Player(opts.audioContext);
  for (const part of chunk(opts.text)) {
    let out = (await opts.speak({ agentId: opts.agentId, text: part, provider: opts.provider }).catch(() => null)) as { audio?: unknown; sampleRate?: unknown } | null;
    if ((typeof out?.audio !== "string" || !out.audio) && opts.provider === "gemini") {
      out = (await opts.speak({ agentId: opts.agentId, text: part, provider: "grok" }).catch(() => null)) as typeof out;
    }
    if (typeof out?.audio !== "string" || !out.audio) throw new Error("The reply could not be voiced. It is on the task.");
    player.enqueue(base64ToArrayBuffer(out.audio), typeof out.sampleRate === "number" ? out.sampleRate : 24_000);
    await player.idle();
  }
}

export type UnheardReply = PendingReply;
