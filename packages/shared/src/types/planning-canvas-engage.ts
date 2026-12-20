import type { PlanningCanvasPollMode } from "./planning-canvas.js";

/**
 * Engage sessions, answers and reactions (plan PAR-14257 D 15a; PAR-21337).
 * A session's config is a snapshot taken at create and never changes; the
 * only mutation is close. Answers validate against the session, never against
 * the poll node, which keeps only display config plus `sessionId`.
 */

/** The fixed reaction list, checked server-side. No free text. */
export const PLANNING_CANVAS_REACTION_EMOJI = ["👍", "❤️", "😂", "🎉", "😮", "🤔", "👀", "🔥"] as const;
export type PlanningCanvasReactionEmoji = (typeof PLANNING_CANVAS_REACTION_EMOJI)[number];

export const PLANNING_CANVAS_ENGAGE_SESSION_STATUSES = ["open", "closed"] as const;
export type PlanningCanvasEngageSessionStatus = (typeof PLANNING_CANVAS_ENGAGE_SESSION_STATUSES)[number];

export const PLANNING_CANVAS_ENGAGE_LIMITS = {
  openSessionsPerBoardMax: 20,
  voteMaxVotesDefault: 3,
  voteMaxVotesMax: 10,
  wordcloudTextMaxLength: 40,
  /** Anonymous open session: only the count until this many answers exist. */
  anonymousResultsMinAnswers: 3,
  wordcloudTermsMax: 100,
  reactionsPerPersonPerBoardMax: 200,
  /** Answer and reaction writes per person per minute (in-process limiter). */
  writesPerMinuteMax: 60,
  /** `engage.changed` goes out at most once per this window per session or item. */
  eventCoalesceMs: 3000,
} as const;

export const PLANNING_CANVAS_ENGAGE_ERROR_CODES = {
  /** `PLANNING_CANVAS_ENGAGE` is off, or reading it failed. */
  disabled: "canvas_engage_disabled",
  agentCaller: "canvas_engage_agent_caller",
  personRequired: "canvas_engage_person_required",
  sessionNotFound: "canvas_engage_session_not_found",
  /** The session item is not a live poll node of this board. */
  notPoll: "canvas_engage_not_poll",
  /** A vote option key is not a live item of this board. */
  unknownOption: "canvas_engage_unknown_option",
  itemNotFound: "canvas_engage_item_not_found",
  closed: "canvas_engage_session_closed",
  sessionLimit: "canvas_engage_session_limit",
  itemHasOpenSession: "canvas_engage_item_has_open_session",
  invalidAnswer: "canvas_engage_invalid_answer",
  invalidRequest: "canvas_engage_invalid_request",
  reactionLimit: "canvas_engage_reaction_limit",
  rateLimited: "canvas_engage_rate_limited",
  /** `PAPERCLIP_ENGAGE_VOTER_SECRET` is missing, short, a dev default or unreadable. */
  secretNotConfigured: "canvas_engage_voter_secret_not_configured",
} as const;

export interface PlanningCanvasEngageOption {
  id: string;
  label: string;
}

/** A session as routes return it. Never carries a voter key or the creator. */
export interface PlanningCanvasEngageSession {
  id: string;
  boardId: string;
  itemKey: string;
  mode: PlanningCanvasPollMode;
  anonymous: boolean;
  question: string;
  options: PlanningCanvasEngageOption[];
  maxVotes: number | null;
  scaleMax: number | null;
  status: PlanningCanvasEngageSessionStatus;
  createdAt: string;
  closedAt: string | null;
}

export type PlanningCanvasEngageAnswerValue = string | number | string[];

export type PlanningCanvasEngageTally =
  | { mode: "vote" | "poll"; counts: Array<{ id: string; count: number }> }
  | { mode: "scale"; counts: Array<{ value: number; count: number }>; average: number | null }
  | { mode: "ranking"; points: Array<{ id: string; points: number }> }
  | { mode: "wordcloud"; terms: Array<{ text: string; count: number }> };

/**
 * `GET .../engage/sessions/:sessionId/results`. An anonymous open session with
 * fewer than `anonymousResultsMinAnswers` answers returns only `session` and
 * `answerCount`. `answers` (with names) only in a named session.
 */
export interface PlanningCanvasEngageResults {
  session: PlanningCanvasEngageSession;
  answerCount: number;
  results?: PlanningCanvasEngageTally;
  answers?: Array<{ userId: string; name: string | null; answer: PlanningCanvasEngageAnswerValue }>;
  /** The caller's own answer; per caller, so the body is `Cache-Control: private, no-store`. */
  mine?: PlanningCanvasEngageAnswerValue | null;
}

export interface PlanningCanvasReactionGroup {
  itemKey: string;
  emoji: PlanningCanvasReactionEmoji;
  users: Array<{ userId: string; name: string | null }>;
}

/**
 * Word-cloud text as stored: control characters and Unicode `Cf` (bidi
 * controls, zero-width) stripped, whitespace collapsed, trimmed. Plain text.
 */
export function sanitizePlanningCanvasWordcloudText(raw: string): string {
  return raw.replace(/\p{Cf}/gu, "").replace(/\p{Cc}/gu, " ").replace(/\s+/g, " ").trim();
}
