import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type { PlanningCanvasPartnerAccess, PlanningCanvasPartnerShareStatus } from "@paperclipai/shared";
import { companies } from "./companies.js";
import { planningCanvases } from "./planning_canvases.js";

/**
 * Direct share of one board with one linked partner company (M5, PAR-16414,
 * migration 0462). A row grants nothing on its own: the canvas access code
 * also needs the Partners plugin link `partner_link_id` to be active between
 * the two companies on every check. Revoking sets `status = 'revoked'`.
 */
export const planningCanvasPartnerShares = pgTable(
  "planning_canvas_partner_shares",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    boardId: uuid("board_id")
      .notNull()
      .references(() => planningCanvases.id, { onDelete: "cascade" }),
    partnerCompanyId: uuid("partner_company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    /** Id of the Partners plugin link (text ids in the plugin namespace). */
    partnerLinkId: text("partner_link_id").notNull(),
    access: text("access").$type<PlanningCanvasPartnerAccess>().notNull().default("view"),
    status: text("status").$type<PlanningCanvasPartnerShareStatus>().notNull().default("active"),
    sharedByUserId: text("shared_by_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    boardPartnerUq: uniqueIndex("planning_canvas_partner_shares_board_partner_uq").on(table.boardId, table.partnerCompanyId),
    partnerStatusIdx: index("planning_canvas_partner_shares_partner_status_idx").on(table.partnerCompanyId, table.status),
    accessCheck: check("planning_canvas_partner_shares_access_check", sql`${table.access} IN ('view', 'comment', 'edit')`),
    statusCheck: check("planning_canvas_partner_shares_status_check", sql`${table.status} IN ('active', 'revoked')`),
    distinctCheck: check("planning_canvas_partner_shares_distinct_check", sql`${table.partnerCompanyId} <> ${table.companyId}`),
  }),
);
