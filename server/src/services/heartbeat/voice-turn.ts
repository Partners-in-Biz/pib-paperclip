import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import { heartbeatRuns, issueComments, issues, type Db } from "@paperclipai/db";
import { issueCommentMetadataSchema } from "@paperclipai/shared";
import { extractWakeCommentIds } from "../../modules/run-dispatch/domain/wake-context.js";
import { isConversation } from "../agent-conversations.js";
import { instanceSettingsService } from "../instance-settings.js";
import { restrictedAgentIdsForActor } from "../member-restriction/agent-read.js";
import { readVoiceRunProfileSetting, type VoiceRunProfileSetting } from "./voice-run-setting.js";

/**
 * Whether a run is a voice turn (plan PAR-15073 rev 3, 5.1 rules 1-4).
 *
 * Decided from stored facts only: the run row, its chat, the comments it wakes for, the voice plugin's
 * rows, the instance flag and the company setting. No caller passes a voice flag, so merged wakes,
 * outbox delivery, retries and recovery all meet the same rule. Every doubt (a missing row, a failed
 * read, a field in an unknown shape) gives a normal run, which is what every run is today.
 *
 * The answer can only make a run lighter for the person's own chat. It grants no access.
 *
 * The queue calls it twice (PAR-15301): when it picks the run for the reserved voice slot, inside the
 * agent start lock, and again when it claims the run. Only the claim result is stored on the run.
 */

export type VoiceTurnRun = Pick<
  typeof heartbeatRuns.$inferSelect,
  | "id"
  | "companyId"
  | "agentId"
  | "issueId"
  | "invocationSource"
  | "retryOfRunId"
  | "scheduledRetryReason"
  | "contextSnapshot"
  | "resultJson"
>;

/** Why a run is a normal run. One code per rule that failed, the first one checked. */
export type NormalRunReason =
  | "not_comment_wake"
  | "retry_or_recovery"
  | "flag_off"
  | "setting_off"
  | "not_chat"
  | "no_comments"
  | "comment_not_found"
  | "comment_not_by_chat_person"
  | "comment_not_voice"
  | "agent_not_listed"
  | "read_failed";

export type VoiceTurnDecision =
  | {
      voice: true;
      setting: Exclude<VoiceRunProfileSetting, "off">;
      chatIssueId: string;
      userId: string;
      commentIds: string[];
    }
  | { voice: false; reason: NormalRunReason };

export type VoiceTurnDeps = {
  /** The instance flag `enableVoiceRunProfile`. Defaults to a read-only settings read. */
  readVoiceFlag?: () => Promise<boolean>;
};

const normal = (reason: NormalRunReason): VoiceTurnDecision => ({ voice: false, reason });

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function present(value: unknown): boolean {
  return value !== undefined && value !== null;
}

/** Rule 1, the retry and recovery part: no single field marks them, so each one is checked. */
function isRetryOrRecovery(run: VoiceTurnRun): boolean {
  return (
    present(run.retryOfRunId) ||
    text(run.scheduledRetryReason) !== null ||
    present(run.contextSnapshot?.executionRetryAccounting) ||
    present(run.resultJson?.systemRecoveryAdoption) ||
    present(run.contextSnapshot?.systemRecoveryAdoption)
  );
}

/** The `voice` marker of a stored comment, read as tolerantly as the comment read path. */
function isVoiceMetadata(metadata: unknown): boolean {
  const parsed = issueCommentMetadataSchema.safeParse(metadata);
  return parsed.success && parsed.data.voice?.mode === "direct";
}

export async function resolveVoiceTurn(
  db: Db,
  run: VoiceTurnRun,
  deps: VoiceTurnDeps = {},
): Promise<VoiceTurnDecision> {
  try {
    return await decide(db, run, deps);
  } catch {
    return normal("read_failed");
  }
}

async function decide(db: Db, run: VoiceTurnRun, deps: VoiceTurnDeps): Promise<VoiceTurnDecision> {
  const context = run.contextSnapshot ?? {};

  // Rule 1: an on-demand comment wake, not a retry or a recovery run.
  const chatIssueId = text(context.issueId);
  if (
    run.invocationSource !== "on_demand" ||
    text(context.wakeReason) !== "issue_commented" ||
    !chatIssueId ||
    (run.issueId != null && run.issueId !== chatIssueId)
  ) {
    return normal("not_comment_wake");
  }
  if (isRetryOrRecovery(run)) return normal("retry_or_recovery");

  // Rule 4, then rule 3 with the company half of rule 4: the reader answers "off" when the plugin is not
  // installed, not ready or disabled for the company, and for no row, no key or an invalid value.
  const readVoiceFlag =
    deps.readVoiceFlag ??
    (async () => (await instanceSettingsService(db).getExperimentalReadOnly(db)).enableVoiceRunProfile === true);
  if (!(await readVoiceFlag())) return normal("flag_off");
  const setting = await readVoiceRunProfileSetting(db, run.companyId);
  if (setting === "off") return normal("setting_off");

  // The run's chat: a conversation of this agent in this company.
  const [chat] = await db
    .select({
      id: issues.id,
      companyId: issues.companyId,
      conversationAgentId: issues.conversationAgentId,
      conversationUserId: issues.conversationUserId,
    })
    .from(issues)
    .where(and(eq(issues.id, chatIssueId), eq(issues.companyId, run.companyId)));
  if (!chat || !isConversation(chat) || chat.conversationAgentId !== run.agentId) return normal("not_chat");
  const userId = chat.conversationUserId!;

  // Rule 2: every comment of the wake carries `voice` and was written by the chat's own person.
  const commentIds = extractWakeCommentIds(context);
  if (commentIds.length === 0) return normal("no_comments");
  const comments = await db
    .select({
      id: issueComments.id,
      authorAgentId: issueComments.authorAgentId,
      authorUserId: issueComments.authorUserId,
      authorType: issueComments.authorType,
      origin: issueComments.origin,
      metadata: issueComments.metadata,
      deletedAt: issueComments.deletedAt,
    })
    .from(issueComments)
    .where(and(
      eq(issueComments.companyId, run.companyId),
      eq(issueComments.issueId, chat.id),
      inArray(issueComments.id, commentIds),
    ));
  if (comments.length !== commentIds.length || comments.some((comment) => comment.deletedAt)) {
    return normal("comment_not_found");
  }
  for (const comment of comments) {
    if (
      comment.authorAgentId ||
      comment.authorUserId !== userId ||
      (comment.authorType != null && comment.authorType !== "user") ||
      comment.origin !== "comment"
    ) {
      return normal("comment_not_by_chat_person");
    }
    if (!isVoiceMetadata(comment.metadata)) return normal("comment_not_voice");
  }

  // A restricted person keeps a voice turn only with an agent still on his list. A failed read throws
  // and so gives a normal run.
  const listed = await restrictedAgentIdsForActor(db, { type: "board", source: "session", userId }, run.companyId);
  if (listed && !listed.has(run.agentId)) return normal("agent_not_listed");

  return { voice: true, setting, chatIssueId: chat.id, userId, commentIds };
}

/**
 * The reserved voice slot (plan PAR-15073 rev 3, 5.5, decision D2; PAR-15301).
 *
 * A voice turn does not use the agent's `maxConcurrentRuns`. It runs in one reserved slot with its own
 * limits: one running voice turn per agent, per chat and per person (in one company). A voice turn that
 * meets a limit waits in the queue; it never takes a normal slot. Budget stops and daily run caps apply
 * to it as to every run, because it is claimed by the same claim.
 *
 * The claim stores its result under `runner_profile_json.voiceTurn`. A run without the key is a normal
 * run, which is every run queued or started by code before this change. The run profile (M3b) reads it.
 */
export const VOICE_TURN_CLAIM_KEY = "voiceTurn";

export type VoiceTurnClaim = {
  version: 1;
  setting: Exclude<VoiceRunProfileSetting, "off">;
  chatIssueId: string;
  userId: string;
};

export function voiceTurnClaim(decision: Extract<VoiceTurnDecision, { voice: true }>): VoiceTurnClaim {
  return { version: 1, setting: decision.setting, chatIssueId: decision.chatIssueId, userId: decision.userId };
}

/** Tolerant read of the stored claim result. Any other shape is a normal run. */
export function readVoiceTurnClaim(runnerProfileJson: unknown): VoiceTurnClaim | null {
  if (typeof runnerProfileJson !== "object" || runnerProfileJson === null || Array.isArray(runnerProfileJson)) return null;
  const raw = (runnerProfileJson as Record<string, unknown>)[VOICE_TURN_CLAIM_KEY];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const claim = raw as Record<string, unknown>;
  const chatIssueId = text(claim.chatIssueId);
  const userId = text(claim.userId);
  if (claim.version !== 1 || !chatIssueId || !userId) return null;
  if (claim.setting !== "profile" && claim.setting !== "profile_and_warm") return null;
  return { version: 1, setting: claim.setting, chatIssueId, userId };
}

/** SQL: the run holds the reserved voice slot. */
export const holdsReservedVoiceSlot = sql`(${heartbeatRuns.runnerProfileJson} -> ${VOICE_TURN_CLAIM_KEY}::text) is not null`;

/** Running runs of one agent, split into normal slots and the reserved voice slot. */
export async function countRunningSlotsForAgent(db: Db, agentId: string): Promise<{ normal: number; voice: number }> {
  const [row] = await db
    .select({
      total: sql<number>`count(*)`,
      voice: sql<number>`count(*) filter (where ${holdsReservedVoiceSlot})`,
    })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.agentId, agentId), eq(heartbeatRuns.status, "running")));
  const total = Number(row?.total ?? 0);
  const voice = Number(row?.voice ?? 0);
  return { normal: total - voice, voice };
}

/**
 * Inside the claim transaction: whether another running voice turn holds the slot for this agent, this
 * chat or this person. A company-wide transaction lock orders voice claims, so two agents of one person
 * cannot both pass the check; agents of other companies never wait on it.
 */
export async function reservedVoiceSlotTaken(
  tx: Db,
  run: { id: string; companyId: string; agentId: string },
  claim: VoiceTurnClaim,
): Promise<boolean> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`voice-slot:${run.companyId}`}, 0))`);
  const [holder] = await tx
    .select({ id: heartbeatRuns.id })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, run.companyId),
      eq(heartbeatRuns.status, "running"),
      ne(heartbeatRuns.id, run.id),
      holdsReservedVoiceSlot,
      or(
        eq(heartbeatRuns.agentId, run.agentId),
        sql`${heartbeatRuns.runnerProfileJson} -> ${VOICE_TURN_CLAIM_KEY}::text ->> 'chatIssueId' = ${claim.chatIssueId}`,
        sql`${heartbeatRuns.runnerProfileJson} -> ${VOICE_TURN_CLAIM_KEY}::text ->> 'userId' = ${claim.userId}`,
      ),
    ))
    .limit(1);
  return Boolean(holder);
}
