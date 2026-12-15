import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, isNull, or, sql, type SQL } from "drizzle-orm";
import { planningCanvases, planningCanvasTemplates, type Db } from "@paperclipai/db";
import {
  PLANNING_CANVAS_TEMPLATE_LIMITS,
  PLANNING_CANVAS_TEMPLATE_PROJECT_BOARD_CODE,
  PlanningCanvasTemplateFrameNotFoundError,
  planningCanvasCapExceeded,
  planningCanvasJsonBytes,
  planningCanvasTemplateSnapshot,
  type ActorCompanyMembership,
  type CreatePlanningCanvasTemplate,
  type PlanningCanvasFromTemplate,
  type PlanningCanvasItemType,
  type PlanningCanvasTemplate,
  type PlanningCanvasTemplateScope,
  type PlanningCanvasTemplateSummary,
  type UpdatePlanningCanvasTemplate,
} from "@paperclipai/shared";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { memberRestrictionForMembership } from "./member-restriction/actor-memberships.js";
import { memberRestrictionResolver } from "./member-restriction/resolver.js";
import { planningCanvasLiveItems, upsertPlanningCanvasItemRows, type PlanningCanvasItemRow } from "./planning-canvas-legacy.js";

/**
 * Planning Canvas templates (PAR-19772; plan PAR-14257 C, D 7a, E 7, G.1).
 *
 * - Only a signed-in person uses templates; the route checks that and the
 *   membership, then asks `planningCanvasTemplateCaller` for the cell.
 * - A personal template is visible to its owner only: everyone else, company
 *   admins included, gets the unknown-id answer.
 * - A company template is visible to every member who is not restricted; only
 *   a company owner or admin who is not restricted creates, edits or archives
 *   one (403 for other members). A restricted member uses personal templates.
 * - A company template comes only from a company or personal board; a project
 *   board is refused (422 `canvas_template_project_board`).
 * - The items are `planningCanvasTemplateSnapshot` of the board's live items:
 *   comments, chat, grants and shares are never read.
 * - Create from template has the rights of `from-blueprint`: a personal board
 *   owned by the caller, every item rebuilt with new keys through the normal
 *   validator, idempotent per caller and key.
 */

export const PLANNING_CANVAS_TEMPLATE_NOT_FOUND = "Planning canvas template not found";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type TemplateRow = typeof planningCanvasTemplates.$inferSelect;
type BoardRow = typeof planningCanvases.$inferSelect;

export interface PlanningCanvasTemplateCaller {
  userId: string;
  /** Company owner or admin and not restricted (or the local implicit operator). */
  admin: boolean;
  restricted: boolean;
}

export function planningCanvasTemplateNotFound() {
  return notFound(PLANNING_CANVAS_TEMPLATE_NOT_FOUND);
}

/** The template cell of a signed-in member. A failed restriction read throws (fails closed). */
export async function planningCanvasTemplateCaller(
  db: Db,
  input: { userId: string; companyId: string; membership: Partial<ActorCompanyMembership> | null; localImplicit: boolean },
): Promise<PlanningCanvasTemplateCaller> {
  if (input.localImplicit) return { userId: input.userId, admin: true, restricted: false };
  const { restricted } = await memberRestrictionForMembership(memberRestrictionResolver(db), input.userId, input.companyId, input.membership);
  const role = input.membership?.membershipRole ?? "";
  return { userId: input.userId, admin: !restricted && (role === "owner" || role === "admin"), restricted };
}

function canRead(caller: PlanningCanvasTemplateCaller, row: TemplateRow) {
  if (row.scope === "personal") return row.ownerUserId === caller.userId;
  return row.scope === "company" && !caller.restricted;
}

function assertCanCreate(caller: PlanningCanvasTemplateCaller, scope: PlanningCanvasTemplateScope) {
  if (scope === "company" && !caller.admin) throw forbidden("Only a company owner or admin can write a company template");
}

function summary(row: TemplateRow): PlanningCanvasTemplateSummary {
  return {
    id: row.id,
    companyId: row.companyId,
    scope: row.scope,
    ownerUserId: row.ownerUserId,
    name: row.name,
    description: row.description,
    tags: row.tags,
    sourceScope: row.sourceScope,
    itemCount: Array.isArray(row.items) ? row.items.length : 0,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
  };
}

function detail(row: TemplateRow): PlanningCanvasTemplate {
  return { ...summary(row), items: row.items };
}

/** UUID-shaped id from the company, the caller and the key: a replay finds the same board by primary key. */
export function planningCanvasTemplateBoardId(companyId: string, userId: string, idempotencyKey: string) {
  const hex = createHash("sha256").update(`planning-canvas-template\u0000${companyId}\u0000user:${userId}\u0000${idempotencyKey}`).digest("hex");
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function itemKeyMaker(prefix: string) {
  const run = randomUUID().slice(0, 8);
  let n = 0;
  return () => `${prefix}_${run}_${(n++).toString(36)}`;
}

export interface PlanningCanvasFromTemplateResult {
  replayed: boolean;
  templateId: string;
  board: { id: string; companyId: string; title: string; description: string; scope: string; revision: number; createdAt: string };
  itemCount: number;
}

function boardAnswer(board: BoardRow): PlanningCanvasFromTemplateResult["board"] {
  return {
    id: board.id,
    companyId: board.companyId,
    title: board.title,
    description: board.description,
    scope: board.scope,
    revision: board.revision,
    createdAt: board.createdAt.toISOString(),
  };
}

export function planningCanvasTemplatesService(db: Db) {
  async function findReadable(companyId: string, caller: PlanningCanvasTemplateCaller, templateId: string, opts: { archived?: boolean } = {}) {
    // A malformed id is the unknown-id answer, never a Postgres uuid cast error (500).
    if (!UUID.test(templateId)) throw planningCanvasTemplateNotFound();
    const [row] = await db
      .select()
      .from(planningCanvasTemplates)
      .where(and(eq(planningCanvasTemplates.id, templateId), eq(planningCanvasTemplates.companyId, companyId)))
      .limit(1);
    if (!row || !canRead(caller, row)) throw planningCanvasTemplateNotFound();
    if (row.archivedAt && !opts.archived) throw planningCanvasTemplateNotFound();
    return row;
  }

  /** Owner of a personal template; company admin for a company template (a member who can read it gets 403). */
  async function findWritable(companyId: string, caller: PlanningCanvasTemplateCaller, templateId: string, opts: { archived?: boolean } = {}) {
    const row = await findReadable(companyId, caller, templateId, opts);
    if (row.scope === "company" && !caller.admin) throw forbidden("Only a company owner or admin can write a company template");
    return row;
  }

  return {
    async list(companyId: string, caller: PlanningCanvasTemplateCaller, scope?: PlanningCanvasTemplateScope) {
      const own = and(eq(planningCanvasTemplates.scope, "personal"), eq(planningCanvasTemplates.ownerUserId, caller.userId))!;
      const visible: SQL = caller.restricted ? own : or(own, eq(planningCanvasTemplates.scope, "company"))!;
      const filters: SQL[] = [eq(planningCanvasTemplates.companyId, companyId), isNull(planningCanvasTemplates.archivedAt), visible];
      if (scope) filters.push(eq(planningCanvasTemplates.scope, scope));
      const rows = await db
        .select()
        .from(planningCanvasTemplates)
        .where(and(...filters))
        .orderBy(desc(planningCanvasTemplates.updatedAt), desc(planningCanvasTemplates.id))
        .limit(500);
      return rows.map(summary);
    },

    async get(companyId: string, caller: PlanningCanvasTemplateCaller, templateId: string) {
      return detail(await findReadable(companyId, caller, templateId));
    },

    /** Snapshot of `board` (the route checked the caller's view access on it). */
    async createFromBoard(caller: PlanningCanvasTemplateCaller, board: BoardRow, input: CreatePlanningCanvasTemplate, now = new Date()) {
      assertCanCreate(caller, input.scope);
      if (input.scope === "company" && board.scope === "project") {
        throw unprocessable("A company template cannot be made from a project board", { code: PLANNING_CANVAS_TEMPLATE_PROJECT_BOARD_CODE });
      }
      const rows = await planningCanvasLiveItems(db, board.id);
      let items;
      try {
        items = planningCanvasTemplateSnapshot(rows, { newKey: itemKeyMaker("t"), frameKey: input.frameKey });
      } catch (err) {
        if (err instanceof PlanningCanvasTemplateFrameNotFoundError) throw unprocessable("Frame not found on the board", { field: "frameKey" });
        throw err;
      }
      if (planningCanvasJsonBytes(items) > PLANNING_CANVAS_TEMPLATE_LIMITS.itemsMaxBytes) {
        throw unprocessable("Board is too large to save as a template", { code: "canvas_template_too_large" });
      }
      const [row] = await db
        .insert(planningCanvasTemplates)
        .values({
          companyId: board.companyId,
          scope: input.scope,
          ownerUserId: caller.userId,
          name: input.name,
          description: input.description,
          tags: input.tags,
          items,
          sourceScope: board.scope,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      return detail(row!);
    },

    async update(companyId: string, caller: PlanningCanvasTemplateCaller, templateId: string, patch: UpdatePlanningCanvasTemplate) {
      await findWritable(companyId, caller, templateId);
      const [row] = await db
        .update(planningCanvasTemplates)
        .set({ ...patch, updatedAt: new Date() })
        .where(and(eq(planningCanvasTemplates.id, templateId), eq(planningCanvasTemplates.companyId, companyId)))
        .returning();
      return summary(row!);
    },

    /** Archived templates are not listed and cannot be used. Archiving twice keeps the first time. */
    async archive(companyId: string, caller: PlanningCanvasTemplateCaller, templateId: string) {
      const current = await findWritable(companyId, caller, templateId, { archived: true });
      if (current.archivedAt) return { template: summary(current), changed: false };
      const now = new Date();
      const [row] = await db
        .update(planningCanvasTemplates)
        .set({ archivedAt: now, updatedAt: now })
        .where(and(eq(planningCanvasTemplates.id, templateId), eq(planningCanvasTemplates.companyId, companyId)))
        .returning();
      return { template: summary(row!), changed: true };
    },

    async createBoard(companyId: string, caller: PlanningCanvasTemplateCaller, input: PlanningCanvasFromTemplate, now = new Date()): Promise<PlanningCanvasFromTemplateResult> {
      const boardId = planningCanvasTemplateBoardId(companyId, caller.userId, input.idempotencyKey);
      const replay = (board: BoardRow): PlanningCanvasFromTemplateResult => {
        if (board.userId !== caller.userId) throw conflict("Idempotency key already used", { field: "idempotencyKey" });
        return { replayed: true, templateId: input.templateId, board: boardAnswer(board), itemCount: 0 };
      };
      const [prior] = await db.select().from(planningCanvases).where(and(eq(planningCanvases.id, boardId), eq(planningCanvases.companyId, companyId)));
      if (prior) return replay(prior);

      const template = await findReadable(companyId, caller, input.templateId);
      // New keys, and every item through the normal validator again (it may be stricter than when the template was saved).
      const items = planningCanvasTemplateSnapshot(
        template.items.map((item) => ({ itemKey: item.key, itemType: item.itemType, data: item })),
        { newKey: itemKeyMaker("n") },
      );
      const counts: Partial<Record<PlanningCanvasItemType, number>> = {};
      for (const item of items) counts[item.itemType] = (counts[item.itemType] ?? 0) + 1;
      const over = planningCanvasCapExceeded(counts);
      if (over) throw unprocessable("Template has more items than a board may hold", { code: "canvas_board_cap", itemType: over });

      const title = input.title ?? template.name;
      const outcome = await db.transaction(async (tx): Promise<{ replay: BoardRow } | { board: BoardRow }> => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`planning-canvas-template:${companyId}:user:${caller.userId}`}))`);
        const [raced] = await tx.select().from(planningCanvases).where(eq(planningCanvases.id, boardId));
        if (raced) return { replay: raced };
        const [inserted] = await tx
          .insert(planningCanvases)
          .values({ id: boardId, companyId, userId: caller.userId, title, description: template.description, revision: 1, createdAt: now, updatedAt: now })
          .returning();
        const [board] = await tx
          .update(planningCanvases)
          .set({ legacyDataMd5: sql`md5(${planningCanvases.data}::text)` })
          .where(eq(planningCanvases.id, inserted!.id))
          .returning();
        let nextZ = 1;
        const rows: PlanningCanvasItemRow[] = items.map((item) => {
          const { itemType, key, ...data } = item;
          return {
            id: randomUUID(),
            companyId,
            boardId,
            itemKey: key,
            itemType,
            kind: item.itemType === "node" ? item.kind : null,
            data: data as PlanningCanvasItemRow["data"],
            zIndex: item.itemType === "node" ? item.zIndex : nextZ++,
            version: 1,
            fieldVersions: {},
            revision: 1,
            deletedAt: null,
            deletedWithKey: null,
            updatedByUserId: caller.userId,
            updatedByAgentId: null,
            createdAt: now,
            updatedAt: now,
          };
        });
        if (rows.length > 0) await upsertPlanningCanvasItemRows(tx, rows);
        return { board: board! };
      });
      if ("replay" in outcome) return replay(outcome.replay);
      return { replayed: false, templateId: template.id, board: boardAnswer(outcome.board), itemCount: items.length };
    },
  };
}
