import { and, asc, eq, isNull } from "drizzle-orm";
import { planningCanvasSidekicks, type Db } from "@paperclipai/db";
import {
  PLANNING_CANVAS_BUILT_IN_SIDEKICKS,
  PLANNING_CANVAS_SIDEKICK_ERROR_CODES as CODES,
  planningCanvasSidekickNameHasLineBreak,
  type CreatePlanningCanvasSidekick,
  type PlanningCanvasSidekick,
  type PlanningCanvasSidekickFormat,
  type UpdatePlanningCanvasSidekick,
} from "@paperclipai/shared";
import { forbidden, notFound, unprocessable } from "../errors.js";
import type { PlanningCanvasTemplateCaller } from "./planning-canvas-templates.js";

/**
 * Planning Canvas Sidekicks (PAR-19775; plan PAR-14257 C, D 17, E 17).
 *
 * - The list is the built-ins (code, no row) plus the company's presets that
 *   are not archived; every member reads it, restricted members included.
 * - Only a company owner or admin who is not restricted creates, edits or
 *   archives a preset (403 for everyone else), because a preset is a stored
 *   prompt. The route refuses agents before this service is reached.
 * - A name is one line (422 otherwise). The instruction is quoted into the
 *   chat body by `planningCanvasSidekickChatText`.
 * - A Sidekick never changes the agent, the access or the credentials: this
 *   service touches only its own table.
 */

export const PLANNING_CANVAS_SIDEKICK_NOT_FOUND = "Planning canvas sidekick not found";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type SidekickRow = typeof planningCanvasSidekicks.$inferSelect;

export function planningCanvasSidekickNotFound() {
  return notFound(PLANNING_CANVAS_SIDEKICK_NOT_FOUND);
}

function present(row: SidekickRow): PlanningCanvasSidekick {
  return {
    id: row.id,
    builtIn: false,
    name: row.name,
    icon: row.icon,
    instruction: row.instruction,
    defaultFormat: (row.defaultFormat as PlanningCanvasSidekickFormat | null) ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function builtIns(): PlanningCanvasSidekick[] {
  return PLANNING_CANVAS_BUILT_IN_SIDEKICKS.map((b) => ({
    id: b.key,
    builtIn: true,
    name: b.name,
    icon: b.icon,
    instruction: b.instruction,
    defaultFormat: b.defaultFormat,
    createdAt: null,
    updatedAt: null,
  }));
}

function assertAdmin(caller: PlanningCanvasTemplateCaller) {
  if (!caller.admin) throw forbidden("Only a company owner or admin can write a Sidekick preset");
}

function assertOneLineName(name: string | undefined) {
  if (name !== undefined && planningCanvasSidekickNameHasLineBreak(name)) {
    throw unprocessable("A Sidekick name must be one line", { code: CODES.invalidName, field: "name" });
  }
}

export function planningCanvasSidekicksService(db: Db) {
  async function findLive(companyId: string, id: string) {
    if (!UUID.test(id)) throw planningCanvasSidekickNotFound();
    const [row] = await db
      .select()
      .from(planningCanvasSidekicks)
      .where(and(eq(planningCanvasSidekicks.id, id), eq(planningCanvasSidekicks.companyId, companyId)))
      .limit(1);
    if (!row) throw planningCanvasSidekickNotFound();
    return row;
  }

  return {
    async list(companyId: string): Promise<PlanningCanvasSidekick[]> {
      const rows = await db
        .select()
        .from(planningCanvasSidekicks)
        .where(and(eq(planningCanvasSidekicks.companyId, companyId), isNull(planningCanvasSidekicks.archivedAt)))
        .orderBy(asc(planningCanvasSidekicks.createdAt), asc(planningCanvasSidekicks.id))
        .limit(200);
      return [...builtIns(), ...rows.map(present)];
    },

    async create(companyId: string, caller: PlanningCanvasTemplateCaller, input: CreatePlanningCanvasSidekick) {
      assertAdmin(caller);
      assertOneLineName(input.name);
      const [row] = await db
        .insert(planningCanvasSidekicks)
        .values({
          companyId,
          name: input.name,
          icon: input.icon,
          instruction: input.instruction,
          defaultFormat: input.defaultFormat ?? null,
          createdBy: caller.userId,
        })
        .returning();
      return present(row!);
    },

    async update(companyId: string, caller: PlanningCanvasTemplateCaller, id: string, patch: UpdatePlanningCanvasSidekick) {
      assertAdmin(caller);
      assertOneLineName(patch.name);
      const current = await findLive(companyId, id);
      if (current.archivedAt) throw planningCanvasSidekickNotFound();
      const [row] = await db
        .update(planningCanvasSidekicks)
        .set({ ...patch, updatedAt: new Date() })
        .where(and(eq(planningCanvasSidekicks.id, id), eq(planningCanvasSidekicks.companyId, companyId)))
        .returning();
      return present(row!);
    },

    /** Archiving twice keeps the first time and reports `changed: false`. */
    async archive(companyId: string, caller: PlanningCanvasTemplateCaller, id: string) {
      assertAdmin(caller);
      const current = await findLive(companyId, id);
      if (current.archivedAt) return { sidekick: present(current), changed: false };
      const now = new Date();
      const [row] = await db
        .update(planningCanvasSidekicks)
        .set({ archivedAt: now, updatedAt: now })
        .where(and(eq(planningCanvasSidekicks.id, id), eq(planningCanvasSidekicks.companyId, companyId)))
        .returning();
      return { sidekick: present(row!), changed: true };
    },

    /**
     * For board chat: a built-in key or a live preset of `companyId`. A preset
     * of another company, an archived one or an unknown key is 422.
     */
    async resolveForChat(companyId: string, sidekickId: string): Promise<{ name: string; instruction: string }> {
      const unknown = () => unprocessable("Sidekick not found", { code: CODES.unknown, field: "sidekickId" });
      const builtIn = PLANNING_CANVAS_BUILT_IN_SIDEKICKS.find((b) => b.key === sidekickId);
      if (builtIn) return { name: builtIn.name, instruction: builtIn.instruction };
      if (!UUID.test(sidekickId)) throw unknown();
      const [row] = await db
        .select({ name: planningCanvasSidekicks.name, instruction: planningCanvasSidekicks.instruction })
        .from(planningCanvasSidekicks)
        .where(
          and(
            eq(planningCanvasSidekicks.id, sidekickId),
            eq(planningCanvasSidekicks.companyId, companyId),
            isNull(planningCanvasSidekicks.archivedAt),
          ),
        )
        .limit(1);
      if (!row) throw unknown();
      return row;
    },
  };
}
