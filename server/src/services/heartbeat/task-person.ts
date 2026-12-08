import { and, eq, inArray } from "drizzle-orm";
import { agentTaskSessions, companyMemberships, heartbeatRuns, type Db } from "@paperclipai/db";
import { loadIssuePeopleChain } from "../issue-hierarchy.js";
import { MEMBER_RESTRICTION_MODES } from "@paperclipai/shared";
import {
  MemberRestrictionReadError,
  memberRestrictionFor,
  memberRestrictionKillSwitchOn,
  memberRestrictionModeFor,
  memberRestrictionUnavailable,
} from "../member-restriction/resolver.js";
import { LOW_TRUST_ISSUE_ANCESTRY_MAX_DEPTH } from "../trust-preset-resolver.js";

/**
 * One person per task (PAR-15255 3.2, G3/G21): in a company on `enforce`, a run
 * on a task that a restricted member owns or created works for him, whoever
 * caused the start. The task and its ancestors are walked nearest first (same
 * company, at most `LOW_TRUST_ISSUE_ANCESTRY_MAX_DEPTH` rows, cycle-safe); on
 * one row the responsible person comes before the creator.
 */

/** Identity-context cause written when the task's person replaces another person. */
export const TASK_PERSON_IDENTITY_CAUSE = "task_person";

/**
 * The company's mode when the caller already read it with the task, without a
 * second read: `undefined` means not known. A value the resolver would refuse
 * throws, as a read would. The kill switch wins as in `memberRestrictionModeFor`.
 */
async function enforced(db: Pick<Db, "select">, companyId: string, knownMode: unknown): Promise<boolean> {
  if (knownMode === undefined) return (await memberRestrictionModeFor(db as Db, companyId)) === "enforce";
  if (knownMode === null) return false; // the company row is gone: `off`, as the resolver answers
  if (typeof knownMode !== "string" || !(MEMBER_RESTRICTION_MODES as readonly string[]).includes(knownMode)) {
    throw new MemberRestrictionReadError("companies.member_restriction_mode has an unknown value");
  }
  return knownMode === "enforce";
}

/**
 * The restricted person a run on `issueId` must work for, or null. Kill switch,
 * company mode `off` or `report`, or no issue: null. Only the mode is read, and
 * not even that when the caller passes `knownMode` (the mode it read with the
 * task, `getIssueExecutionContext().memberRestrictionMode`). A failed read
 * throws 503 `MEMBER_RESTRICTION_UNAVAILABLE`; the caller never starts the run.
 */
export async function restrictedTaskPersonFor(
  db: Pick<Db, "select" | "execute">,
  companyId: string,
  issueId: string | null | undefined,
  knownMode?: unknown,
): Promise<string | null> {
  if (!issueId || memberRestrictionKillSwitchOn()) return null;
  try {
    if (!(await enforced(db, companyId, knownMode))) return null;
    const chain = await loadIssuePeopleChain(db, companyId, issueId, LOW_TRUST_ISSUE_ANCESTRY_MAX_DEPTH);
    const candidates = chain.flatMap((row) => [row.responsibleUserId, row.createdByUserId])
      .filter((id): id is string => typeof id === "string" && id.length > 0);
    if (candidates.length === 0) return null;
    const restricted = await db
      .select({ personId: companyMemberships.principalId })
      .from(companyMemberships)
      .where(and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.principalType, "user"),
        inArray(companyMemberships.principalId, [...new Set(candidates)]),
        eq(companyMemberships.restricted, true),
      ))
      .then((rows) => new Set(rows.map((row) => row.personId)));
    return candidates.find((id) => restricted.has(id)) ?? null;
  } catch (error) {
    throw memberRestrictionUnavailable(error);
  }
}

export interface TaskRunAnswerFields {
  runWorksFor?: string;
  wakeSkipped?: "agent_not_listed";
}

/**
 * Extra fields of the assign and comment answers (PAR-15255 3.2): who the
 * assignee's run works for when that is the task's restricted person and not
 * the caller, and `wakeSkipped` when his list lacks the assignee. Empty on a
 * chat, without a task person, and in every mode but `enforce` (today's
 * answer). Throws 503 `MEMBER_RESTRICTION_UNAVAILABLE` when unreadable.
 */
export async function taskRunAnswerFields(
  db: Db,
  input: {
    companyId: string;
    issueId: string;
    conversationAgentId: string | null | undefined;
    callerUserId: string | null;
    assigneeAgentId: string | null | undefined;
  },
): Promise<TaskRunAnswerFields> {
  if (input.conversationAgentId) return {};
  const personId = await restrictedTaskPersonFor(db, input.companyId, input.issueId);
  if (!personId) return {};
  const fields: TaskRunAnswerFields = personId === input.callerUserId ? {} : { runWorksFor: personId };
  if (input.assigneeAgentId) {
    let listed: boolean;
    try {
      listed = (await memberRestrictionFor(db, personId, input.companyId)).agentIds.includes(input.assigneeAgentId);
    } catch (error) {
      throw memberRestrictionUnavailable(error);
    }
    if (!listed) fields.wakeSkipped = "agent_not_listed";
  }
  return fields;
}

/**
 * Whether the agent's saved session on this task was last used by a run for
 * another person (PAR-15255 3.2). Such a session holds context loaded under
 * that person's access, so it is not resumed. Only under `enforce`; kill
 * switch, `off` and `report` answer false after the mode read, or with no read
 * when the caller passes `knownMode`. A failed read throws 503
 * `MEMBER_RESTRICTION_UNAVAILABLE`.
 */
export async function taskSessionPersonChanged(
  db: Pick<Db, "select">,
  input: { companyId: string; agentId: string; adapterType: string; taskKey: string; personId: string; knownMode?: unknown },
): Promise<boolean> {
  if (memberRestrictionKillSwitchOn()) return false;
  try {
    if (!(await enforced(db, input.companyId, input.knownMode))) return false;
    const [last] = await db
      .select({ personId: heartbeatRuns.responsibleUserId })
      .from(agentTaskSessions)
      .innerJoin(heartbeatRuns, and(
        eq(heartbeatRuns.id, agentTaskSessions.lastRunId),
        eq(heartbeatRuns.companyId, agentTaskSessions.companyId),
      ))
      .where(and(
        eq(agentTaskSessions.companyId, input.companyId),
        eq(agentTaskSessions.agentId, input.agentId),
        eq(agentTaskSessions.adapterType, input.adapterType),
        eq(agentTaskSessions.taskKey, input.taskKey),
      ))
      .limit(1);
    return Boolean(last) && last!.personId !== input.personId;
  } catch (error) {
    throw memberRestrictionUnavailable(error);
  }
}
