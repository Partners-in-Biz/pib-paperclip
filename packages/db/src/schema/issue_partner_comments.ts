import { foreignKey, index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { issues } from "./issues.js";
import { projectPartnerShares } from "./project_partner_shares.js";

/**
 * Comments written by a partner company's people on a shared task (M4,
 * PAR-16427, migration 0465; plan PAR-16416 5.9). Kept out of `issue_comments`
 * on purpose: no host agent path, wake, mention grant, export or plugin read
 * reaches this table. `company_id` is the host; the partner company is read
 * from the share row.
 */
export const issuePartnerComments = pgTable(
  "issue_partner_comments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull(),
    issueId: uuid("issue_id").notNull(),
    shareId: uuid("share_id").notNull(),
    authorUserId: text("author_user_id").notNull(),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    deletedByUserId: text("deleted_by_user_id"),
  },
  (table) => ({
    issue: foreignKey({ columns: [table.companyId, table.issueId], foreignColumns: [issues.companyId, issues.id],
      name: "issue_partner_comments_company_issue_fk" }).onDelete("cascade"),
    share: foreignKey({ columns: [table.shareId], foreignColumns: [projectPartnerShares.id],
      name: "issue_partner_comments_share_fk" }).onDelete("cascade"),
    issueCreatedAtIdx: index("issue_partner_comments_issue_created_at_idx").on(table.issueId, table.createdAt),
  }),
);
