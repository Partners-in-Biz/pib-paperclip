import { jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type { PlanningCanvasTheme } from "@paperclipai/shared";
import { companies } from "./companies.js";

/**
 * Company palette (PAR-21336, plan PAR-14257; migration 0475): one theme per
 * company that boards without their own theme fall back to. Additive, no CHECK.
 */
export const planningCanvasCompanyPalettes = pgTable("planning_canvas_company_palettes", {
  companyId: uuid("company_id")
    .primaryKey()
    .references(() => companies.id, { onDelete: "cascade" }),
  theme: jsonb("theme").$type<PlanningCanvasTheme>(),
  updatedByUserId: text("updated_by_user_id"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});
