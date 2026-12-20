import { and, asc, count, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  authUsers,
  planningCanvasEngageAnswers,
  planningCanvasEngageSessions,
  planningCanvasItems,
  planningCanvasReactions,
  type Db,
} from "@paperclipai/db";
import {
  PLANNING_CANVAS_ENGAGE_ERROR_CODES as CODES,
  PLANNING_CANVAS_ENGAGE_LIMITS as LIMITS,
  sanitizePlanningCanvasWordcloudText,
  type CreatePlanningCanvasEngageSession,
  type PlanningCanvasEngageAnswerValue,
  type PlanningCanvasEngageResults,
  type PlanningCanvasEngageSession,
  type PlanningCanvasEngageTally,
  type PlanningCanvasReactionEmoji,
  type PlanningCanvasReactionGroup,
} from "@paperclipai/shared";
import { isUniqueViolation } from "../db-errors.js";
import { HttpError } from "../errors.js";
import {
  planningCanvasEngageVoterKey,
  planningCanvasEngageVoterKeyMaterial,
  readPlanningCanvasEngageVoterSecret,
} from "./planning-canvas-engage-secret.js";
import { publishPlanningCanvasEvent } from "./planning-canvas-events.js";

/**
 * Engage sessions, answers and reactions (PAR-21337; plan PAR-14257 D 15a as
 * corrected by wave 4 checks 2-6 and Quinn Q-1 to Q-7). Routes:
 * `routes/planning-canvas-engage.ts`.
 */

type SessionRow = typeof planningCanvasEngageSessions.$inferSelect;
type BoardRef = { id: string; companyId: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** One answer for an unknown id, another board's and another company's session. */
export function planningCanvasEngageSessionNotFound() {
  return new HttpError(404, "Engage session not found", { code: CODES.sessionNotFound });
}

/** Validation failures carry the error code only, never the input (Q-4b). */
function invalid(code: string = CODES.invalidAnswer) {
  return new HttpError(400, "Validation error", { code });
}

function toSession(row: SessionRow): PlanningCanvasEngageSession {
  return {
    id: row.id,
    boardId: row.boardId,
    itemKey: row.itemKey,
    mode: row.mode,
    anonymous: row.anonymous,
    question: row.question,
    options: row.options,
    maxVotes: row.maxVotes,
    scaleMax: row.scaleMax,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    closedAt: row.closedAt ? row.closedAt.toISOString() : null,
  };
}

/** The answer as stored, checked against the session snapshot (never the node). Throws `invalid()`. */
export function validatePlanningCanvasEngageAnswer(
  session: Pick<SessionRow, "mode" | "options" | "maxVotes" | "scaleMax">,
  answer: unknown,
): PlanningCanvasEngageAnswerValue {
  const ids = new Set(session.options.map((option) => option.id));
  const optionList = (value: unknown) =>
    Array.isArray(value) && value.every((id) => typeof id === "string" && ids.has(id)) && new Set(value).size === value.length;
  switch (session.mode) {
    case "vote": {
      const max = session.maxVotes ?? LIMITS.voteMaxVotesDefault;
      if (!optionList(answer) || (answer as string[]).length < 1 || (answer as string[]).length > max) throw invalid();
      return answer as string[];
    }
    case "poll":
      if (typeof answer !== "string" || !ids.has(answer)) throw invalid();
      return answer;
    case "scale":
      if (typeof answer !== "number" || !Number.isInteger(answer) || answer < 1 || answer > (session.scaleMax ?? 0)) throw invalid();
      return answer;
    case "ranking":
      if (!optionList(answer) || (answer as string[]).length !== ids.size) throw invalid();
      return answer as string[];
    case "wordcloud": {
      if (typeof answer !== "string") throw invalid();
      const text = sanitizePlanningCanvasWordcloudText(answer);
      if (!text || [...text].length > LIMITS.wordcloudTextMaxLength) throw invalid();
      return text;
    }
    default:
      throw invalid();
  }
}

/** Counts, average, Borda points or term frequency over the answers of one session. */
export function tallyPlanningCanvasEngage(
  session: Pick<SessionRow, "mode" | "options" | "scaleMax">,
  answers: PlanningCanvasEngageAnswerValue[],
): PlanningCanvasEngageTally {
  if (session.mode === "vote" || session.mode === "poll") {
    const counts = new Map(session.options.map((option) => [option.id, 0]));
    for (const answer of answers) {
      for (const id of Array.isArray(answer) ? answer : [answer]) {
        if (typeof id === "string" && counts.has(id)) counts.set(id, counts.get(id)! + 1);
      }
    }
    return { mode: session.mode, counts: [...counts].map(([id, n]) => ({ id, count: n })) };
  }
  if (session.mode === "scale") {
    const max = session.scaleMax ?? 0;
    const counts = Array.from({ length: max }, (_, i) => ({ value: i + 1, count: 0 }));
    const values = answers.filter((a): a is number => typeof a === "number" && a >= 1 && a <= max);
    for (const value of values) counts[value - 1]!.count += 1;
    const average = values.length ? Math.round((values.reduce((s, v) => s + v, 0) / values.length) * 100) / 100 : null;
    return { mode: "scale", counts, average };
  }
  if (session.mode === "ranking") {
    // Borda: with n options, first place earns n-1 points, last place 0.
    const n = session.options.length;
    const points = new Map(session.options.map((option) => [option.id, 0]));
    for (const answer of answers) {
      if (!Array.isArray(answer)) continue;
      answer.forEach((id, place) => {
        if (points.has(id)) points.set(id, points.get(id)! + (n - 1 - place));
      });
    }
    return { mode: "ranking", points: [...points].map(([id, p]) => ({ id, points: p })).sort((a, b) => b.points - a.points) };
  }
  const terms = new Map<string, number>();
  for (const answer of answers) {
    if (typeof answer !== "string") continue;
    const term = answer.toLocaleLowerCase();
    terms.set(term, (terms.get(term) ?? 0) + 1);
  }
  return {
    mode: "wordcloud",
    terms: [...terms]
      .map(([text, n]) => ({ text, count: n }))
      .sort((a, b) => b.count - a.count || a.text.localeCompare(b.text))
      .slice(0, LIMITS.wordcloudTermsMax),
  };
}

// --- engage.changed, coalesced (Q-4d) ---

const pendingEvents = new Map<string, { timer: ReturnType<typeof setTimeout>; fire: () => void }>();

function queueEngageChanged(board: BoardRef, target: { sessionId: string } | { itemKey: string }) {
  const key = "sessionId" in target ? `${board.id}:s:${target.sessionId}` : `${board.id}:i:${target.itemKey}`;
  if (pendingEvents.has(key)) return;
  const fire = () => {
    const pending = pendingEvents.get(key);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingEvents.delete(key);
    publishPlanningCanvasEvent({ type: "engage.changed", companyId: board.companyId, boardId: board.id, ...target });
  };
  const timer = setTimeout(fire, LIMITS.eventCoalesceMs);
  timer.unref?.();
  pendingEvents.set(key, { timer, fire });
}

/** Tests: send every pending `engage.changed` now. */
export function flushPlanningCanvasEngageEvents() {
  for (const pending of [...pendingEvents.values()]) pending.fire();
}

// --- service ---

export function planningCanvasEngageService(db: Db) {
  function voterKeyFor(sessionId: string, userId: string) {
    return planningCanvasEngageVoterKey(planningCanvasEngageVoterKeyMaterial(readPlanningCanvasEngageVoterSecret), sessionId, userId);
  }

  async function liveItemKinds(executor: Pick<Db, "select">, board: BoardRef, keys: string[]) {
    if (keys.length === 0) return new Map<string, string | null>();
    const rows = await executor
      .select({ itemKey: planningCanvasItems.itemKey, itemType: planningCanvasItems.itemType, kind: planningCanvasItems.kind })
      .from(planningCanvasItems)
      .where(and(
        eq(planningCanvasItems.boardId, board.id),
        eq(planningCanvasItems.companyId, board.companyId),
        inArray(planningCanvasItems.itemKey, keys),
        isNull(planningCanvasItems.deletedAt),
      ));
    return new Map(rows.map((row) => [row.itemKey, row.itemType === "node" ? row.kind : null]));
  }

  /** One query on id AND board AND company (Q-3). */
  async function findSession(board: BoardRef, sessionId: string) {
    if (!UUID.test(sessionId)) return null;
    const [row] = await db
      .select()
      .from(planningCanvasEngageSessions)
      .where(and(
        eq(planningCanvasEngageSessions.id, sessionId),
        eq(planningCanvasEngageSessions.boardId, board.id),
        eq(planningCanvasEngageSessions.companyId, board.companyId),
      ));
    return row ?? null;
  }

  return {
    async createSession(board: BoardRef, userId: string, input: CreatePlanningCanvasEngageSession) {
      // Fail closed before writing: a session nobody can answer is useless (Q-4a).
      planningCanvasEngageVoterKeyMaterial(readPlanningCanvasEngageVoterSecret);
      try {
        const row = await db.transaction(async (tx) => {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`planning-canvas-engage:${board.id}`}, 0))`);
          const [open] = await tx
            .select({ n: count() })
            .from(planningCanvasEngageSessions)
            .where(and(eq(planningCanvasEngageSessions.boardId, board.id), eq(planningCanvasEngageSessions.status, "open")));
          if ((open?.n ?? 0) >= LIMITS.openSessionsPerBoardMax) {
            throw new HttpError(409, "Too many open sessions on this board", { code: CODES.sessionLimit });
          }
          const kinds = await liveItemKinds(tx, board, [input.itemKey, ...(input.optionKeys ?? [])]);
          if (kinds.get(input.itemKey) !== "poll") throw new HttpError(404, "Not a poll on this board", { code: CODES.notPoll });
          if (input.optionKeys?.some((key) => !kinds.has(key))) {
            throw new HttpError(422, "A vote option is not an item on this board", { code: CODES.unknownOption });
          }
          const [created] = await tx
            .insert(planningCanvasEngageSessions)
            .values({
              companyId: board.companyId,
              boardId: board.id,
              itemKey: input.itemKey,
              mode: input.mode,
              anonymous: input.anonymous,
              question: input.question,
              options: input.mode === "vote" ? input.optionKeys!.map((key) => ({ id: key, label: key })) : (input.options ?? []),
              maxVotes: input.mode === "vote" ? (input.maxVotes ?? LIMITS.voteMaxVotesDefault) : null,
              scaleMax: input.mode === "scale" ? input.scaleMax! : null,
              createdByUserId: userId,
            })
            .returning();
          return created!;
        });
        queueEngageChanged(board, { sessionId: row.id });
        return toSession(row);
      } catch (error) {
        if (isUniqueViolation(error, "planning_canvas_engage_sessions_open_item_uq")) {
          throw new HttpError(409, "This item already has an open session", { code: CODES.itemHasOpenSession });
        }
        throw error;
      }
    },

    /** Close takes the row lock, so it waits for answers holding `FOR SHARE` and later answers see `closed` (Q-2). */
    async closeSession(board: BoardRef, sessionId: string) {
      if (!UUID.test(sessionId)) throw planningCanvasEngageSessionNotFound();
      const [closed] = await db
        .update(planningCanvasEngageSessions)
        .set({ status: "closed", closedAt: new Date() })
        .where(and(
          eq(planningCanvasEngageSessions.id, sessionId),
          eq(planningCanvasEngageSessions.boardId, board.id),
          eq(planningCanvasEngageSessions.companyId, board.companyId),
          eq(planningCanvasEngageSessions.status, "open"),
        ))
        .returning();
      if (closed) {
        queueEngageChanged(board, { sessionId });
        return { session: toSession(closed), changed: true };
      }
      const existing = await findSession(board, sessionId);
      if (!existing) throw planningCanvasEngageSessionNotFound();
      return { session: toSession(existing), changed: false };
    },

    async answer(board: BoardRef, sessionId: string, userId: string, raw: unknown) {
      if (!UUID.test(sessionId)) throw planningCanvasEngageSessionNotFound();
      const voterKey = voterKeyFor(sessionId, userId);
      const created = await db.transaction(async (tx) => {
        const [session] = await tx
          .select()
          .from(planningCanvasEngageSessions)
          .where(and(
            eq(planningCanvasEngageSessions.id, sessionId),
            eq(planningCanvasEngageSessions.boardId, board.id),
            eq(planningCanvasEngageSessions.companyId, board.companyId),
          ))
          .for("share");
        if (!session) throw planningCanvasEngageSessionNotFound();
        if (session.status !== "open") throw new HttpError(409, "The session is closed", { code: CODES.closed });
        const answer = validatePlanningCanvasEngageAnswer(session, raw);
        const [row] = await tx
          .insert(planningCanvasEngageAnswers)
          .values({ sessionId, voterKey, userId: session.anonymous ? null : userId, answer })
          .onConflictDoUpdate({
            target: [planningCanvasEngageAnswers.sessionId, planningCanvasEngageAnswers.voterKey],
            set: { answer, updatedAt: sql`now()` },
          })
          .returning({ createdAt: planningCanvasEngageAnswers.createdAt, updatedAt: planningCanvasEngageAnswers.updatedAt });
        return row!.createdAt.getTime() === row!.updatedAt.getTime();
      });
      queueEngageChanged(board, { sessionId });
      return { created };
    },

    async results(board: BoardRef, sessionId: string, userId: string): Promise<PlanningCanvasEngageResults> {
      const row = await findSession(board, sessionId);
      if (!row) throw planningCanvasEngageSessionNotFound();
      const session = toSession(row);
      const answers = await db
        .select({ voterKey: planningCanvasEngageAnswers.voterKey, userId: planningCanvasEngageAnswers.userId, answer: planningCanvasEngageAnswers.answer })
        .from(planningCanvasEngageAnswers)
        .where(eq(planningCanvasEngageAnswers.sessionId, row.id))
        .orderBy(asc(planningCanvasEngageAnswers.createdAt), asc(planningCanvasEngageAnswers.voterKey));
      const answerCount = answers.length;
      // Small groups (Q-4d): an anonymous open session shows only the count below the minimum.
      if (row.anonymous && row.status === "open" && answerCount < LIMITS.anonymousResultsMinAnswers) return { session, answerCount };
      const mineKey = voterKeyFor(row.id, userId);
      const body: PlanningCanvasEngageResults = {
        session,
        answerCount,
        results: tallyPlanningCanvasEngage(row, answers.map((a) => a.answer)),
        mine: answers.find((a) => a.voterKey === mineKey)?.answer ?? null,
      };
      if (!row.anonymous) {
        const ids = [...new Set(answers.map((a) => a.userId).filter((id): id is string => Boolean(id)))];
        const names = ids.length
          ? new Map((await db.select({ id: authUsers.id, name: authUsers.name }).from(authUsers).where(inArray(authUsers.id, ids))).map((u) => [u.id, u.name]))
          : new Map<string, string | null>();
        body.answers = answers
          .filter((a) => a.userId)
          .map((a) => ({ userId: a.userId!, name: names.get(a.userId!) ?? null, answer: a.answer }));
      }
      return body;
    },

    async listReactions(board: BoardRef): Promise<PlanningCanvasReactionGroup[]> {
      const rows = await db
        .select({ itemKey: planningCanvasReactions.itemKey, emoji: planningCanvasReactions.emoji, userId: planningCanvasReactions.userId, name: authUsers.name })
        .from(planningCanvasReactions)
        .leftJoin(authUsers, eq(authUsers.id, planningCanvasReactions.userId))
        .where(eq(planningCanvasReactions.boardId, board.id))
        .orderBy(asc(planningCanvasReactions.itemKey), asc(planningCanvasReactions.emoji), asc(planningCanvasReactions.userId));
      const groups = new Map<string, PlanningCanvasReactionGroup>();
      for (const row of rows) {
        const key = JSON.stringify([row.itemKey, row.emoji]);
        let group = groups.get(key);
        if (!group) {
          group = { itemKey: row.itemKey, emoji: row.emoji as PlanningCanvasReactionEmoji, users: [] };
          groups.set(key, group);
        }
        group.users.push({ userId: row.userId, name: row.name ?? null });
      }
      return [...groups.values()];
    },

    async addReaction(board: BoardRef, userId: string, itemKey: string, emoji: PlanningCanvasReactionEmoji) {
      const added = await db.transaction(async (tx) => {
        // Serialise one person's reactions on one board so the cap holds under parallel calls.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["planning-canvas-reactions", board.id, userId])}, 0))`);
        if (!(await liveItemKinds(tx, board, [itemKey])).has(itemKey)) {
          throw new HttpError(404, "No such item on this board", { code: CODES.itemNotFound });
        }
        const [mine] = await tx
          .select({ n: count() })
          .from(planningCanvasReactions)
          .where(and(eq(planningCanvasReactions.boardId, board.id), eq(planningCanvasReactions.userId, userId)));
        if ((mine?.n ?? 0) >= LIMITS.reactionsPerPersonPerBoardMax) {
          throw new HttpError(409, "Too many reactions on this board", { code: CODES.reactionLimit });
        }
        const rows = await tx.insert(planningCanvasReactions).values({ boardId: board.id, itemKey, userId, emoji }).onConflictDoNothing().returning();
        return rows.length > 0;
      });
      if (added) queueEngageChanged(board, { itemKey });
      return { added };
    },

    async removeReaction(board: BoardRef, userId: string, itemKey: string, emoji: PlanningCanvasReactionEmoji) {
      const rows = await db
        .delete(planningCanvasReactions)
        .where(and(
          eq(planningCanvasReactions.boardId, board.id),
          eq(planningCanvasReactions.itemKey, itemKey),
          eq(planningCanvasReactions.userId, userId),
          eq(planningCanvasReactions.emoji, emoji),
        ))
        .returning();
      if (rows.length) queueEngageChanged(board, { itemKey });
      return { removed: rows.length > 0 };
    },
  };
}
