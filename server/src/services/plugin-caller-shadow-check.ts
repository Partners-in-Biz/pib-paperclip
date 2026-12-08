import { and, eq, sql, type SQL } from "drizzle-orm";
import { activityLog, heartbeatRuns, type Db } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";
import { runAccessTaskIds, runPeople } from "./issue-access-people.js";
import type { PluginCallerClass } from "./run-plugin-caller.js";

/**
 * Shadow check (PAR-16697 plan rev 4, "Target design" 6; PAR-17369).
 *
 * When core classes a run `agent_service` and the run's list of people is
 * empty, it also computes the old answer for the run's tasks and records a
 * mismatch when that answer names an active member who is not an owner or an
 * admin. The same comparison runs read-only over every open task with an
 * empty list (`findOpenTaskShadowMismatches`, script
 * `pnpm plugin-caller:shadow-check`), for the stage 3 entry conditions.
 *
 * The old answer, per task:
 * - `creator_search`: the creator of the task or of any ancestor. The live
 *   search (`loadIssuePeopleChain`, 12 levels, nearest creator) cannot find
 *   anybody for an `agent_service` run, as rule 3 would have classed the run
 *   `person`; so this walks the whole parent chain (cycle-safe) and takes
 *   every creator, a superset of the live search;
 * - `task_person`: `issues.responsible_user_id` of the task or an ancestor;
 * - `creating_run`: the creating run's person (`issues.origin_run_id`: the
 *   run's `responsible_user_id` and its classed `person`), task or ancestor;
 * - `agent_last_run`: the agent's last run on the task (`agent_task_sessions`),
 *   when it was classed `person` (rule 4). The open-task query takes the
 *   session of every agent on the task, so it can name a member the run check
 *   (this agent only) does not.
 *
 * Additive: the check never changes the class, the list or anybody's access.
 * It runs in a savepoint after the classing; a failure rolls back only the
 * savepoint and is logged, so the classing commits.
 *
 * Mismatches are `activity_log` rows with action
 * `PLUGIN_CALLER_SHADOW_MISMATCH_ACTION`, entity `heartbeat_run`, one per
 * classed run revision. Count: see doc/DATABASE.md "Shadow check".
 */

export const PLUGIN_CALLER_SHADOW_MISMATCH_ACTION = "run.plugin_caller_shadow_mismatch";
export const PLUGIN_CALLER_SHADOW_ACTOR_ID = "plugin-caller-shadow-check";

export const SHADOW_FINDERS = ["creator_search", "task_person", "creating_run", "agent_last_run"] as const;
export type ShadowFinder = (typeof SHADOW_FINDERS)[number];

/** Parent chain safety bound; the walk also stops on a cycle. */
const CHAIN_MAX_NODES = 1_000;
const UUID_PATTERN = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

export interface ShadowMember {
  companyId: string;
  issueId: string;
  userId: string;
  /** The member's `membership_role`; null is a member without a role. */
  role: string | null;
  /** The finder that found him; the nearest find when several did. */
  finder: ShadowFinder;
  /** 1 is the task itself, 2 its parent, and so on; null for `agent_last_run`. */
  depth: number | null;
}

type Reader = Pick<Db, "execute">;

function rowsOf<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as T[];
}

/**
 * The comparison: for the target tasks, the active members who are not owners
 * or admins in the old answer. `targets` selects `(task_id, company_id)`.
 */
async function restrictedMembersInOldAnswer(
  executor: Reader,
  input: { targets: SQL; agentId?: string | null },
): Promise<ShadowMember[]> {
  const agentFilter = input.agentId ? sql`AND s.agent_id = ${input.agentId}` : sql``;
  const rows = rowsOf<{
    company_id: string; issue_id: string; user_id: string; role: string | null; finder: ShadowFinder; depth: number | null;
  }>(await executor.execute(sql`
    WITH RECURSIVE targets AS (${input.targets}),
    chain AS (
      SELECT t.task_id, t.company_id, i.id, i.parent_id, i.created_by_user_id, i.responsible_user_id, i.origin_run_id,
        1 AS depth, ARRAY[i.id] AS path
      FROM targets t
      JOIN issues i ON i.id = t.task_id AND i.company_id = t.company_id
      UNION ALL
      SELECT c.task_id, c.company_id, p.id, p.parent_id, p.created_by_user_id, p.responsible_user_id, p.origin_run_id,
        c.depth + 1, c.path || p.id
      FROM chain c
      JOIN issues p ON p.id = c.parent_id AND p.company_id = c.company_id
      WHERE NOT p.id = ANY(c.path) AND c.depth < ${CHAIN_MAX_NODES}
    ),
    found AS (
      SELECT task_id, company_id, created_by_user_id AS user_id, 'creator_search' AS finder, depth
        FROM chain WHERE created_by_user_id IS NOT NULL
      UNION ALL
      SELECT task_id, company_id, responsible_user_id, 'task_person', depth
        FROM chain WHERE responsible_user_id IS NOT NULL
      UNION ALL
      SELECT c.task_id, c.company_id, person.user_id, 'creating_run', c.depth
        FROM chain c
        -- Compared as a uuid so the run's primary key is used; a value that is not a uuid finds no run.
        JOIN heartbeat_runs r ON r.company_id = c.company_id
          AND r.id = CASE WHEN c.origin_run_id ~* ${UUID_PATTERN} THEN c.origin_run_id::uuid END
        LEFT JOIN run_identity_contexts ric ON ric.id = r.active_identity_context_id AND ric.company_id = r.company_id
          AND ric.plugin_caller_kind = 'person'
        CROSS JOIN LATERAL (VALUES (r.responsible_user_id), (ric.plugin_caller_user_id)) AS person(user_id)
        WHERE person.user_id IS NOT NULL
      UNION ALL
      SELECT t.task_id, t.company_id, ric.plugin_caller_user_id, 'agent_last_run', NULL::int
        FROM targets t
        JOIN agent_task_sessions s ON s.company_id = t.company_id AND s.task_key = t.task_id::text ${agentFilter}
        JOIN heartbeat_runs r ON r.id = s.last_run_id AND r.company_id = s.company_id AND r.agent_id = s.agent_id
        JOIN run_identity_contexts ric ON ric.id = r.active_identity_context_id AND ric.company_id = r.company_id
        WHERE ric.plugin_caller_kind = 'person' AND ric.plugin_caller_user_id IS NOT NULL
    )
    SELECT DISTINCT ON (f.company_id, f.task_id, f.user_id)
      f.company_id, f.task_id AS issue_id, f.user_id, m.membership_role AS role, f.finder, f.depth
    FROM found f
    JOIN company_memberships m ON m.company_id = f.company_id AND m.principal_type = 'user'
      AND m.principal_id = f.user_id AND m.status = 'active'
    WHERE COALESCE(m.membership_role, '') NOT IN ('owner', 'admin')
    ORDER BY f.company_id, f.task_id, f.user_id, f.depth NULLS LAST, f.finder
  `));
  return rows.map((row) => ({
    companyId: row.company_id, issueId: row.issue_id, userId: row.user_id, role: row.role,
    finder: row.finder, depth: row.depth === null ? null : Number(row.depth),
  }));
}

/**
 * The open-task comparison (read-only): open tasks (status not `done` or
 * `cancelled`) with no live person row whose old answer names an active
 * member who is not an owner or admin. Stage 3 needs this to return nothing.
 */
export async function findOpenTaskShadowMismatches(
  db: Reader,
  options: { companyId?: string } = {},
): Promise<ShadowMember[]> {
  const companyFilter = options.companyId ? sql`AND i.company_id = ${options.companyId}` : sql``;
  return restrictedMembersInOldAnswer(db, {
    targets: sql`
      SELECT i.id AS task_id, i.company_id FROM issues i
      WHERE i.status NOT IN ('done', 'cancelled') ${companyFilter}
        AND NOT EXISTS (
          SELECT 1 FROM issue_access_people p
          WHERE p.issue_id = i.id AND p.company_id = i.company_id AND p.kind = 'person' AND p.removed_at IS NULL
        )`,
  });
}

type ShadowTx = Pick<Db, "select" | "selectDistinct" | "insert" | "execute">;

/** The check itself; throws on a database error (the caller isolates it). */
export async function checkPluginCallerShadow(
  tx: ShadowTx,
  input: { companyId: string; runId: string; caller: PluginCallerClass },
): Promise<ShadowMember[]> {
  if (input.caller.kind !== "agent_service") return [];
  const people = await runPeople(tx, input);
  if (people.userIds.length > 0) return [];
  const taskIds = await runAccessTaskIds(tx, input);
  if (taskIds.length === 0) return [];
  const listed = rowsOf<{ n: number }>(await tx.execute(sql`
    SELECT count(*)::int AS n FROM issue_access_people
    WHERE company_id = ${input.companyId} AND issue_id IN (${sql.join(taskIds.map((id) => sql`${id}::uuid`), sql`, `)})
      AND kind = 'person' AND removed_at IS NULL
  `));
  if (Number(listed[0]?.n ?? 0) > 0) return [];

  const [run] = await tx.select({ agentId: heartbeatRuns.agentId }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)));
  if (!run) return [];
  const members = await restrictedMembersInOldAnswer(tx, {
    targets: sql`
      SELECT i.id AS task_id, i.company_id FROM issues i
      WHERE i.company_id = ${input.companyId}
        AND i.id IN (${sql.join(taskIds.map((id) => sql`${id}::uuid`), sql`, `)})`,
    // The run's own session needs no filter: a run whose own class is `person`
    // has people, so the check returned above.
    agentId: run.agentId,
  });
  if (members.length === 0) return [];
  await tx.insert(activityLog).values({
    companyId: input.companyId,
    actorType: "system",
    actorId: PLUGIN_CALLER_SHADOW_ACTOR_ID,
    action: PLUGIN_CALLER_SHADOW_MISMATCH_ACTION,
    entityType: "heartbeat_run",
    entityId: input.runId,
    agentId: run.agentId,
    runId: input.runId,
    details: {
      kind: input.caller.kind,
      origin: input.caller.origin,
      taskIds,
      members: members.map(({ issueId, userId, role, finder, depth }) => ({ issueId, userId, role, finder, depth })),
    },
  });
  return members;
}

/**
 * Called from the classing (`run-identity.ts` `append`) after the class is
 * stored. Runs the check in a savepoint when the executor is a transaction,
 * so a failure leaves the classing's transaction usable; logs and swallows
 * every error. Never changes the class.
 */
export async function runPluginCallerShadowCheck(
  executor: ShadowTx,
  input: { companyId: string; runId: string; caller: PluginCallerClass },
): Promise<void> {
  if (input.caller.kind !== "agent_service") return;
  try {
    const savepoint = (executor as Partial<Pick<Db, "transaction">>).transaction;
    if (typeof savepoint === "function") {
      await savepoint.call(executor, (tx) => checkPluginCallerShadow(tx, input).then(() => undefined));
    } else {
      await checkPluginCallerShadow(executor, input);
    }
  } catch (err) {
    logger.warn(
      { err, companyId: input.companyId, runId: input.runId },
      "plugin caller shadow check failed; the run's class is unchanged",
    );
  }
}

/**
 * `pnpm plugin-caller:shadow-check` (scripts/plugin-caller-shadow-check.ts):
 * prints the open-task comparison and returns the exit code: 0 when it lists
 * none, 2 when it lists any. Options: `--company <id>`, `--json`. Throws on an
 * unknown option (the script exits 1).
 */
export async function runOpenTaskShadowCheckCli(
  db: Reader,
  argv: readonly string[],
  write: (line: string) => void = (line) => console.log(line),
): Promise<number> {
  const known = new Set(["--company", "--json"]);
  const unknown = argv.filter((arg) => arg.startsWith("--") && arg !== "--" && !known.has(arg));
  if (unknown.length > 0) throw new Error(`unknown option ${unknown.join(", ")}`);
  const companyIndex = argv.indexOf("--company");
  const companyId = companyIndex >= 0 ? argv[companyIndex + 1] : undefined;
  if (companyIndex >= 0 && (!companyId || companyId.startsWith("--"))) throw new Error("--company needs a company id");

  const rows = await findOpenTaskShadowMismatches(db, { companyId });
  if (argv.includes("--json")) {
    write(JSON.stringify(rows, null, 2));
  } else {
    const tasks = new Set(rows.map((row) => `${row.companyId}\u0000${row.issueId}`));
    write(`open tasks with an empty list and a member in the old answer: ${tasks.size} tasks, ${rows.length} (task, member) pairs`);
    for (const row of rows) {
      write(`- company ${row.companyId} task ${row.issueId}: member ${row.userId} (${row.role ?? "no role"}) by ${row.finder}${row.depth === null ? "" : ` at depth ${row.depth}`}`);
    }
  }
  return rows.length > 0 ? 2 : 0;
}
