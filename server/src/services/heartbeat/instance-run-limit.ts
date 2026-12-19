import { and, asc, eq, gte, notInArray, sql } from "drizzle-orm";
import { companies, heartbeatRuns, type Db } from "@paperclipai/db";
import { holdsReservedVoiceSlot } from "./voice-turn.js";

/**
 * The instance-wide run limit (`general.maxConcurrentRuns`).
 *
 * Every agent draws normal runs from one shared pool. The agent's own
 * `maxConcurrentRuns` stays a ceiling inside it. A voice turn uses its reserved
 * slot, so it neither takes nor waits for a shared slot.
 *
 * The state below belongs to the server process, like the agent start locks:
 * several heartbeat services share one process and must share one pool.
 */
const PASSED_OVER_MS = 5 * 60_000;

/** Runs being claimed now. Each holds a slot until its claim commits or fails. */
const reservedRunIds = new Set<string>();
/** Queued runs whose claim did not succeed. They do not put their agent first. */
const passedOverRuns = new Map<string, number>();
/** A run was refused only because another claim, which may still fail, held the slot. */
let refusedByReservation = false;
/** Set by the first full queued-run pass, which runs after restart recovery. */
let handoffReady = false;

export function markSharedPoolHandoffReady() {
  handoffReady = true;
}

export function sharedPoolHandoffReady() {
  return handoffReady;
}

export function resetInstanceRunLimitStateForTests() {
  reservedRunIds.clear();
  passedOverRuns.clear();
  refusedByReservation = false;
  handoffReady = false;
}

/**
 * Take one shared slot for a claim, or return null when the pool is full.
 *
 * The reservation is added before the count, and the count leaves out reserved
 * runs. Of two concurrent claims the later one therefore always sees the
 * earlier one exactly once: as a reservation, or as a committed running row.
 */
export async function reserveInstanceRunSlot(db: Db, runId: string, limit: number): Promise<(() => void) | null> {
  if (reservedRunIds.has(runId)) return null;
  reservedRunIds.add(runId);
  const held = [...reservedRunIds];
  let running: number;
  try {
    // Joining companies lets Postgres use the (company_id, status, ...) index.
    const [row] = await db
      .select({ count: sql<number>`count(*)` })
      .from(companies)
      .innerJoin(heartbeatRuns, eq(heartbeatRuns.companyId, companies.id))
      .where(and(
        eq(heartbeatRuns.status, "running"),
        notInArray(heartbeatRuns.id, held),
        sql`not ${holdsReservedVoiceSlot}`,
      ));
    running = Number(row?.count ?? 0);
  } catch (err) {
    reservedRunIds.delete(runId);
    throw err;
  }
  if (running + held.length > limit) {
    reservedRunIds.delete(runId);
    if (running < limit) refusedByReservation = true;
    return null;
  }
  return () => {
    reservedRunIds.delete(runId);
  };
}

/** True once after a refusal that a finished claim may have made obsolete. */
export function takeReservationRefusal(): boolean {
  if (!refusedByReservation || reservedRunIds.size > 0) return false;
  refusedByReservation = false;
  return true;
}

export function markRunPassedOver(runId: string, now = Date.now()) {
  for (const [id, at] of passedOverRuns) if (now - at >= PASSED_OVER_MS) passedOverRuns.delete(id);
  passedOverRuns.set(runId, now);
}

/** Agents ordered by their longest-waiting run; agents with only passed-over runs come last. */
export function rankWaitingAgents(
  queuedOldestFirst: ReadonlyArray<{ id: string; agentId: string }>,
  isPassedOver: (runId: string) => boolean,
): string[] {
  const ready = new Set<string>();
  const rest = new Set<string>();
  for (const run of queuedOldestFirst) (isPassedOver(run.id) ? rest : ready).add(run.agentId);
  return [...new Set([...ready, ...rest])];
}

export async function listWaitingAgentIds(db: Db, cutoff: Date | null | undefined): Promise<string[]> {
  const queued = await db
    .select({ id: heartbeatRuns.id, agentId: heartbeatRuns.agentId })
    .from(heartbeatRuns)
    .innerJoin(companies, eq(companies.id, heartbeatRuns.companyId))
    .where(and(
      eq(heartbeatRuns.status, "queued"),
      eq(companies.status, "active"),
      cutoff ? gte(heartbeatRuns.createdAt, cutoff) : undefined,
    ))
    .orderBy(asc(heartbeatRuns.createdAt), asc(heartbeatRuns.id));
  const now = Date.now();
  return rankWaitingAgents(queued, (id) => now - (passedOverRuns.get(id) ?? -Infinity) < PASSED_OVER_MS);
}
