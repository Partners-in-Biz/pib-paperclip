import { foreignKey, index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { issues } from "./issues.js";

/**
 * The partner-visible mark of one task (M4, PAR-16427, migration 0465). A task
 * is readable by a project's partners only while this row exists and names the
 * task's current project. Partners read `shared_title` and `shared_description`,
 * a copy taken when a person marked the task, never the live task text.
 * Un-marking deletes the row.
 */
export const issueExternalShares = pgTable(
  "issue_external_shares",
  {
    issueId: uuid("issue_id").primaryKey(),
    companyId: uuid("company_id").notNull(),
    /** The task's project when it was marked. */
    projectId: uuid("project_id").notNull(),
    sharedTitle: text("shared_title").notNull(),
    sharedDescription: text("shared_description"),
    sharedByUserId: text("shared_by_user_id").notNull(),
    sharedAt: timestamp("shared_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    /** Set when the task came from an accepted partner proposal. */
    proposedByCompanyId: uuid("proposed_by_company_id"),
  },
  (table) => ({
    issue: foreignKey({ columns: [table.companyId, table.issueId], foreignColumns: [issues.companyId, issues.id],
      name: "issue_external_shares_company_issue_fk" }).onDelete("cascade"),
    proposedByCompany: foreignKey({ columns: [table.proposedByCompanyId], foreignColumns: [companies.id],
      name: "issue_external_shares_proposed_by_company_fk" }).onDelete("set null"),
    companyProjectIdx: index("issue_external_shares_company_project_idx").on(table.companyId, table.projectId),
  }),
);
