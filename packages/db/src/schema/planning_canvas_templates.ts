import { sql } from "drizzle-orm";
import { index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type { PlanningCanvasItemInput, PlanningCanvasScope, PlanningCanvasTemplateScope } from "@paperclipai/shared";
import { companies } from "./companies.js";

/**
 * Planning Canvas templates (PAR-14257 plan C, D 7a; migration 0473): a
 * stripped snapshot of a board or one frame. `scope` is `personal` (only the
 * owner sees it) or `company` (company owners and admins write it).
 * `source_scope` is the scope of the board it came from. Additive, no CHECK.
 */
export const planningCanvasTemplates = pgTable(
  "planning_canvas_templates",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    scope: text("scope").$type<PlanningCanvasTemplateScope>().notNull(),
    ownerUserId: text("owner_user_id").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    tags: jsonb("tags").$type<string[]>().notNull().default(sql`'[]'::jsonb`),
    items: jsonb("items").$type<PlanningCanvasItemInput[]>().notNull().default(sql`'[]'::jsonb`),
    sourceScope: text("source_scope").$type<PlanningCanvasScope>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (table) => ({
    companyScopeArchivedIdx: index("planning_canvas_templates_company_scope_archived_idx").on(table.companyId, table.scope, table.archivedAt),
  }),
);
