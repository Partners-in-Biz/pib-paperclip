import { clip, type ApiClient } from "./agent-chat.js";
import { errorMessage, errorText } from "./error-text.js";
import { STEP_NAMES, TURN_OUTCOMES, turnStats, type StepName, type TurnRow } from "./turn-timing.js";
import { newUuid } from "./uuid.js";

/** One line of the call, with the time it first appeared. */
export interface LogEntry {
  who: "you" | "voice" | "note";
  text: string;
  at: number;
}

/** Live mode: one spoken turn and how long the voice took to start talking after the person stopped. */
export interface LiveTurnRow {
  n: number;
  /** When the person's speech ended (browser ms). */
  endAt: number;
  /** End of speech to first audio chunk; null when no audio followed (talked over, no reply). */
  firstAudioMs: number | null;
}

export interface ReportApi extends ApiClient {
  put<T>(path: string, body: unknown): Promise<T>;
}

export interface CallRecord {
  entries: LogEntry[];
  startedAt: number;
  endedAt: number;
  /** Recap request id per task, kept so a retry reuses it and the host drops a duplicate. */
  recapIds?: Record<string, string>;
  /** Direct mode only: per-turn timing rows and the stamp (plugin version and constants) they were taken under. */
  turns?: TurnRow[];
  timingStamp?: string;
  /** Live mode only: per-turn time to first audio. */
  liveTurns?: LiveTurnRow[];
  /** Live mode only: the engines that spoke, in order, e.g. "Gemini Live (models/gemini-4-live)" (PAR-16828). */
  liveEngine?: string;
  /** Live mode only: requests Gemini handed to the agent with `post_to_agent`. */
  handOffs?: number;
  /** Live mode only: what each hand-off asked the agent, in order (for the recap). */
  handOffTexts?: string[];
}

export interface SaveTarget {
  /** False: the document only, no recap comment (a person's comment on a task wakes and can reopen it). */
  comment?: boolean;
  issueId: string;
  ref: string;
}

const MAX_TOPICS = 5;
const MAX_TARGETS = 5;

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

function clock(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function duration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? `${m} min ${s} s` : `${s} s`;
}

/** Stable per call: a retry updates the same document (with its latest revision id) instead of adding a second one. */
export function documentKey(startedAt: number): string {
  const d = new Date(startedAt);
  return `live-chat-transcript-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/** A call is worth saving only when somebody actually said something. */
export function hasSpeech(entries: LogEntry[]): boolean {
  return entries.some((e) => e.who !== "note" && e.text.trim().length > 0);
}

const MAX_TIMING_ROWS = 200;
const STEP_LABELS: Record<StepName, string> = {
  stt: "stt (end of speech to text)",
  sttProvider: "stt.provider (xAI speech-to-text call)",
  sttRest: "stt.rest (stt minus stt.provider: encode, upload, bridge)",
  post: "post (text to comment posted)",
  postRoute: "post.route (task re-read and route)",
  postResolve: "post.resolve (chat resolve)",
  postComment: "post.comment (the comment POST)",
  agent: "agent (first reply, server clock)",
  agentFinal: "agentFinal (last reply, server clock)",
  detect: "detect (reply posted to reply seen)",
  queue: "queue (seen to speaker starts)",
  tts: "tts (speaker starts to first audio)",
  ttsProvider: "tts.provider (speak call for the first chunk)",
  start: "start (first audio to sound out)",
  silence: "silence (end of speech to sound out)",
  gap: "gap (silence between chunks)",
};

const seconds = (ms: number | null) => (ms === null ? "-" : (ms / 1000).toFixed(1));

/** "Outcomes: voiced 3, no_reply 1." plus a blank line; nothing for rows written before 0.2.5. */
function outcomeLine(turns: TurnRow[]): string[] {
  const counts = TURN_OUTCOMES.map((o) => [o, turns.filter((t) => t.outcome === o).length] as const).filter(([, n]) => n > 0);
  const none = turns.filter((t) => !t.outcome).length;
  if (counts.length === 0) return [];
  const parts = counts.map(([o, n]) => `${o} ${n}`);
  if (none > 0) parts.push(`none ${none}`);
  return [`Outcomes: ${parts.join(", ")}.`, ""];
}

/** The "## Turn timing" lines: the stamp, a p50/p95 table and the raw rows. */
function timingSection(turns: TurnRow[], stamp: string | undefined): string[] {
  const stats = turnStats(turns);
  const out = ["", "## Turn timing", ""];
  if (stamp) out.push(`Stamp: ${stamp}`, "");
  out.push(
    `${stats.turns} turns, ${stats.answered} answered. Voiced by Gemini: ${stats.gemini}, by Grok: ${stats.grok}. Split turns: ${stats.splits}. Posts retried: ${stats.retriedPosts}. Clock skew: ${stats.skewMs} ms.`,
    "",
    ...outcomeLine(turns),
    "| Step | n | p50 (s) | p95 (s) |",
    "|---|---|---|---|",
  );
  for (const s of STEP_NAMES) out.push(`| ${STEP_LABELS[s]} | ${stats.steps[s].n} | ${seconds(stats.steps[s].p50)} | ${seconds(stats.steps[s].p95)} |`);
  out.push("", "```json", JSON.stringify(turns.slice(-MAX_TIMING_ROWS)), "```");
  return out;
}

/** Turns answered aloud within this long count as conversational (PAR-16828 acceptance). */
export const LIVE_TURN_TARGET_MS = 2_000;

/** One line: turns, answered within 2 s, p50 and max time to first audio, hand-offs. */
export function liveTurnStats(turns: LiveTurnRow[], handOffs = 0): string {
  const answered = turns.map((t) => t.firstAudioMs).filter((ms): ms is number => ms !== null).sort((a, b) => a - b);
  const fast = answered.filter((ms) => ms <= LIVE_TURN_TARGET_MS).length;
  const p50 = answered.length > 0 ? answered[Math.floor((answered.length - 1) / 2)] : null;
  const max = answered.length > 0 ? answered[answered.length - 1] : null;
  return `${turns.length} turns, ${answered.length} answered aloud, ${fast} within ${LIVE_TURN_TARGET_MS / 1000} s. First audio p50 ${seconds(p50)} s, max ${seconds(max)} s. Hand-offs to the agent: ${handOffs}.`;
}

/** The "## Turn timing" table of a live call: one row per turn with its time to first audio. */
function liveTimingSection(turns: LiveTurnRow[], engine: string | undefined, handOffs: number | undefined): string[] {
  const out = ["", "## Turn timing", ""];
  if (engine) out.push(`Stamp: engine ${engine}`, "");
  out.push(liveTurnStats(turns, handOffs ?? 0), "", "| Turn | Speech ended | First audio (s) |", "|---|---|---|");
  for (const t of turns.slice(-MAX_TIMING_ROWS)) out.push(`| ${t.n} | ${clock(t.endAt)} | ${seconds(t.firstAudioMs)} |`);
  return out;
}

export function buildTranscriptDocument(call: CallRecord): string {
  const lines = call.entries
    .filter((e) => e.text.trim())
    .map((e) => {
      const text = e.text.trim();
      if (e.who === "note") return `- _${clock(e.at)} ${text}_`;
      return `- **${e.who === "you" ? "You" : "Voice"}** (${clock(e.at)}): ${text}`;
    });
  return [
    "# Live chat transcript",
    "",
    `Call started ${new Date(call.startedAt).toLocaleString("en-ZA")}, lasted ${duration(call.endedAt - call.startedAt)}.`,
    "Spoken text is machine-transcribed and may contain mistakes.",
    "",
    ...lines,
    ...(call.turns && call.turns.length > 0 ? timingSection(call.turns, call.timingStamp) : []),
    ...(call.liveTurns && call.liveTurns.length > 0
      ? liveTimingSection(call.liveTurns, call.liveEngine, call.handOffs)
      : call.liveEngine
        ? ["", `Stamp: engine ${call.liveEngine}`]
        : []),
    "",
  ].join("\n");
}

/** The first line of the recap comment; the call context skips comments that carry it. */
export const RECAP_MARKER = "**Live chat recap**";

export function buildRecap(call: CallRecord, key: string): string {
  const spoken = call.entries.filter((e) => e.who !== "note" && e.text.trim());
  const youTurns = spoken.filter((e) => e.who === "you");
  const voiceTurns = spoken.filter((e) => e.who === "voice");
  const actions = call.entries.filter((e) => e.who === "note" && /^(Posted to|Created) /.test(e.text));
  const out = [
    RECAP_MARKER,
    "",
    `${duration(call.endedAt - call.startedAt)} call, ${youTurns.length} turns from you and ${voiceTurns.length} from the voice.`,
  ];
  if (youTurns.length > 0) {
    out.push("", "**What you asked or said**");
    for (const e of youTurns.slice(0, MAX_TOPICS)) out.push(`- ${clip(e.text.trim(), 160)}`);
    if (youTurns.length > MAX_TOPICS) out.push(`- and ${youTurns.length - MAX_TOPICS} more in the transcript`);
  }
  const handOffs = (call.handOffTexts ?? []).filter((t) => t.trim());
  const handOffCount = Math.max(call.handOffs ?? 0, handOffs.length);
  out.push("", "**Done during the call**");
  if (actions.length === 0 && handOffCount === 0) out.push("- No messages posted and no tasks created.");
  for (const e of actions) out.push(`- ${e.text.trim()}`);
  if (handOffCount > 0) {
    out.push(`- ${handOffCount} ${handOffCount === 1 ? "hand-off" : "hand-offs"} passed to the agent:`);
    for (const t of handOffs.slice(0, MAX_TOPICS)) out.push(`  - ${clip(t.trim(), 160)}`);
    if (handOffs.length > MAX_TOPICS) out.push(`  - and ${handOffs.length - MAX_TOPICS} more in the transcript`);
  }
  out.push(
    "",
    `Full two-sided transcript: the document \`${key}\` on this task. No action needed from agents; this is a record of the call.`,
  );
  return out.join("\n");
}

export interface SaveResult {
  saved: string[];
  failed: Array<{ ref: string; error: string }>;
  /** Tasks beyond the limit that got nothing. */
  skipped: number;
}

/** The host refuses an update to an existing key without the latest revision id, so look it up first. */
async function latestRevisionId(api: ReportApi, path: string): Promise<string | null> {
  try {
    const doc = await api.get<{ latestRevisionId?: string | null }>(path);
    return doc.latestRevisionId ?? null;
  } catch (err) {
    // Only "not found" means a first save; a 401, 500 or dropped network must reach the person.
    if ((err as { status?: unknown } | null)?.status === 404 || /\b404\b/.test(errorMessage(err) ?? "")) return null;
    throw err;
  }
}

export interface SaveOptions {
  /** Post the recap comment after the document. Off for the autosave during the call, which must never add comments. */
  comment?: boolean;
  changeSummary?: string;
}

/** Writes the transcript document, then the recap comment, on each task the call touched. */
export async function saveLiveTranscript(
  api: ReportApi,
  call: CallRecord,
  targets: SaveTarget[],
  options: SaveOptions = {},
): Promise<SaveResult> {
  const { comment = true, changeSummary = "Saved from a live voice chat" } = options;
  const result: SaveResult = { saved: [], failed: [], skipped: 0 };
  if (!hasSpeech(call.entries)) return result;
  const key = documentKey(call.startedAt);
  const title = `Live chat transcript ${new Date(call.startedAt).toLocaleDateString("en-ZA")} ${clock(call.startedAt)}`;
  const body = buildTranscriptDocument(call);
  const recap = comment ? buildRecap(call, key) : "";
  const seen = new Set<string>();
  for (const target of targets) {
    if (seen.has(target.issueId)) continue;
    if (seen.size >= MAX_TARGETS) {
      result.skipped++;
      continue;
    }
    seen.add(target.issueId);
    try {
      const docPath = `/issues/${target.issueId}/documents/${key}`;
      const baseRevisionId = await latestRevisionId(api, docPath);
      await api.put(docPath, {
        title,
        format: "markdown",
        body,
        changeSummary,
        ...(baseRevisionId ? { baseRevisionId } : {}),
      });
      if (comment && target.comment !== false) {
        // The comment goes last: a failed document write never leaves a recap pointing at nothing.
        const recapIds = (call.recapIds ??= {});
        const clientRequestId = (recapIds[target.issueId] ??= newUuid());
        await api.post(`/issues/${target.issueId}/comments`, { body: recap, clientRequestId });
      }
      result.saved.push(target.ref);
    } catch (err) {
      result.failed.push({ ref: target.ref, error: errorText(err) });
    }
  }
  return result;
}
