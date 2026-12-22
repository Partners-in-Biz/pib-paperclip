import { and, eq, gte, or } from "drizzle-orm";
import { heartbeatRuns, issueExecutionDecisions, type Db } from "@paperclipai/db";

type DbOrTransaction = Db | Parameters<Parameters<Db["transaction"]>[0]>[0];

/**
 * True when a review decision was recorded on the issue by this run, or after
 * this run was created. Every decision closes the review round it was made in,
 * so a stage that is pending now belongs to a later round and the run says
 * nothing about it: it is neither that round's attempt nor its spent retry.
 *
 * The timestamps are compared in the database because a JS `Date` drops the
 * microseconds that order a run against a decision.
 */
export async function runReviewRoundWasDecided(
  db: DbOrTransaction,
  input: { companyId: string; issueId: string; runId: string },
): Promise<boolean> {
  const rows = await db
    .select({ id: issueExecutionDecisions.id })
    .from(issueExecutionDecisions)
    .innerJoin(
      heartbeatRuns,
      and(
        eq(heartbeatRuns.id, input.runId),
        eq(heartbeatRuns.companyId, issueExecutionDecisions.companyId),
      ),
    )
    .where(
      and(
        eq(issueExecutionDecisions.companyId, input.companyId),
        eq(issueExecutionDecisions.issueId, input.issueId),
        or(
          eq(issueExecutionDecisions.createdByRunId, heartbeatRuns.id),
          gte(issueExecutionDecisions.createdAt, heartbeatRuns.createdAt),
        ),
      ),
    )
    .limit(1);
  return rows.length > 0;
}
