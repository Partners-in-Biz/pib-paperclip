import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

/**
 * Planning Canvas Sidekick presets (PAR-14257 plan C, D 17; migration 0474): a
 * saved name, instruction and default format that board chat quotes before the
 * person's text. Built-in Sidekicks live in code, not here. A preset changes
 * no agent, access or credential. Additive, no CHECK.
 */
export const planningCanvasSidekicks = pgTable(
  "planning_canvas_sidekicks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    icon: text("icon").notNull(),
    instruction: text("instruction").notNull(),
    defaultFormat: text("default_format"),
    createdBy: text("created_by").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
  },
  (table) => ({
    companyArchivedIdx: index("planning_canvas_sidekicks_company_archived_idx").on(table.companyId, table.archivedAt),
  }),
);
