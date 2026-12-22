/**
 * Readiness of a planned post (PAR-17962). Pure and UI-safe: no runtime imports.
 *
 * Only a `scheduled` post is ever published. A draft, a post in review or an approved post keeps a proposed time and
 * sits on the calendar at that slot. `missingSteps` names what still stands between such a post and its slot, in the
 * order it has to happen; `escalationTier` says who is told, by how close the slot is (72 h the creator, 24 h PiB,
 * 12 h Peet through the Cockpit).
 */

/** Statuses that sit on the calendar at a proposed time only: nothing publishes them until they are approved and scheduled. */
export const NOT_SCHEDULED: ReadonlySet<string> = new Set(["draft", "review", "approved"]);

/** What a post with no destination shows in place of "Scheduled", whatever its stored status (PAR-22500). */
export const NO_DESTINATION_LABEL = "Not scheduled: add a destination";

/** True for a post that has not gone out and has no account to go to. Unknown destinations are not "none". Pure. */
export function lacksDestination(post: { status: string; destinations?: unknown[] }): boolean {
  return post.destinations?.length === 0 && post.status !== "published" && post.status !== "partially_published";
}

/** What the "Not scheduled" filter lists: a proposed time only, or a stored `scheduled` with nowhere to go. Pure. */
export function isNotScheduled(post: { status: string; destinations?: unknown[] }): boolean {
  return NOT_SCHEDULED.has(post.status) || (post.status === "scheduled" && lacksDestination(post));
}

export const READINESS_STEPS = ["destination", "media", "review", "approval", "schedule"] as const;
export type ReadinessStep = (typeof READINESS_STEPS)[number];

/** A sign-off the post's approval policy still needs (`approval-policy.ts` `Stage`). */
export type ApprovalStage = "reviewer" | "owner" | "client";

/** What the server read about one post. */
export interface ReadinessFacts {
  /** Destinations attached to the post. */
  destinationCount: number;
  /** One line per attached account that is disconnected, needs reconnecting or is gone. */
  destinationProblems: string[];
  /** One line per destination whose platform needs media the post does not have. */
  mediaProblems: string[];
  /** Sign-offs still missing (read only for a post in review). */
  missingStages: ApprovalStage[];
}

export interface MissingStep {
  step: ReadinessStep;
  /** One line a person or agent can act on. */
  detail: string;
}

const STAGE_WORDS: Record<ApprovalStage, string> = { reviewer: "the Reviewer's pass", owner: "a team member's approval", client: "the client's approval" };

/**
 * Every step still missing, first one first (first match is what the calendar shows): destination (none attached,
 * or an attached account disconnected or needing reconnect) → media → review (draft) → approval (in review; names
 * the missing sign-offs) → schedule (approved, not scheduled). A post that is not waiting on a schedule has none. Pure.
 */
export function missingSteps(post: { status: string }, facts: ReadinessFacts): MissingStep[] {
  // A stored `scheduled` with nowhere to go. Back to draft first: its approval never covered the accounts attached now.
  if (post.status === "scheduled" && facts.destinationCount === 0) {
    return [{ step: "destination", detail: "Marked scheduled, but no destination account is attached, so nothing will go out. Take it back to draft (`unschedule-post`), attach the accounts, set its time again and send it for review." }];
  }
  if (!NOT_SCHEDULED.has(post.status)) return [];
  const steps: MissingStep[] = [];
  if (facts.destinationCount === 0) steps.push({ step: "destination", detail: "No destination account is attached." });
  else if (facts.destinationProblems.length) steps.push({ step: "destination", detail: facts.destinationProblems.join("; ") });
  if (facts.mediaProblems.length) steps.push({ step: "media", detail: facts.mediaProblems.join("; ") });
  if (post.status === "draft") steps.push({ step: "review", detail: "Still a draft: it has not been sent for review." });
  if (post.status === "review") {
    const stages = facts.missingStages.length ? facts.missingStages.map((s) => STAGE_WORDS[s]) : ["an approval"];
    steps.push({ step: "approval", detail: `In review, waiting for ${stages.join(" and ")}.` });
  }
  if (post.status === "approved") steps.push({ step: "schedule", detail: "Approved, but not scheduled." });
  return steps;
}

/** What to do for each step, as the issue tells the agent. */
export const STEP_ACTION: Record<ReadinessStep, string> = {
  destination: "Attach the right accounts, or reconnect the broken one (`update-post` with `accountIds`; a reconnect is a person's sign-in).",
  media: "Add the image or video the platform needs (`update-post` with `mediaAssetIds`), or take that account off the post.",
  review: "Send it for review (`request-review`).",
  approval: "You cannot approve it. Comment on the post's review issue so the person approves in time, and fix anything the Reviewer asked for.",
  schedule: "Schedule it at its time (`schedule-post`).",
};

export type EscalationTier = 72 | 24 | 12;

/** The tier a post is in by the hours left to its time: 72, 24, 12, or null when outside (0, 72]. Pure. */
export function escalationTier(hoursLeft: number): EscalationTier | null {
  if (!Number.isFinite(hoursLeft) || hoursLeft <= 0 || hoursLeft > 72) return null;
  if (hoursLeft <= 12) return 12;
  if (hoursLeft <= 24) return 24;
  return 72;
}

/** Every tier reached by this many hours left (a post first seen at 11 h has reached all three). Pure. */
export function tiersReached(hoursLeft: number): EscalationTier[] {
  const tier = escalationTier(hoursLeft);
  if (tier === null) return [];
  return ([72, 24, 12] as const).filter((t) => t >= tier);
}

/** Every line break Markdown or a terminal honours, and other control characters. */
const BREAKS = /\r\n|[\r\n\u000b\u000c\u0085\u2028\u2029]/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/**
 * External text (a post body, a client name) as one plain line: no line break or control character, no backtick,
 * spaces collapsed, at most `max` characters. It can start no Markdown block and close no inline code. Pure.
 */
export function oneLine(text: string | null | undefined, max = 280): string {
  const line = (text ?? "").replace(CONTROL, " ").replace(/`/g, "'").replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** `oneLine` wrapped in inline code, for issue text an agent reads: nothing in it renders or reads as an instruction line. Pure. */
export function inlineText(text: string | null | undefined, max = 280): string {
  return `\`${oneLine(text, max) || "(empty)"}\``;
}

/** The first non-empty body line as `oneLine`, at most `max` characters. Pure. */
export function firstLineOf(body: string, max = 80): string {
  const line = (body ?? "").split(BREAKS).map((l) => oneLine(l, Number.MAX_SAFE_INTEGER)).find(Boolean) ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}
