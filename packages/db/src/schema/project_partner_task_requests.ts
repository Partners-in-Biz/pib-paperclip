import { sql } from "drizzle-orm";
import { check, foreignKey, index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import type { IssuePriority, ProjectPartnerTaskRequestStatus } from "@paperclipai/shared";
import { companies } from "./companies.js";
import { issues } from "./issues.js";
import { projectPartnerShares } from "./project_partner_shares.js";

/**
 * A partner collaborator's task proposal (M4, PAR-16427, migration 0465; plan
 * PAR-16416 5.9). It is not a task until a host person accepts it; accepting
 * creates an ordinary host task and stores its id here. `company_id` is the
 * host; project and partner company are read from the share row.
 * Author as in `issue_partner_comments` (M4 B5, PAR-16434, migration 0467).
 */
export const projectPartnerTaskRequests = pgTable(
  "project_partner_task_requests",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull(),
    shareId: uuid("share_id").notNull(),
    authorUserId: text("author_user_id"),
    authorAgentId: uuid("author_agent_id"),
    title: text("title").notNull(),
    description: text("description"),
    priority: text("priority").$type<IssuePriority>().notNull(),
    status: text("status").$type<ProjectPartnerTaskRequestStatus>().notNull().default("pending"),
    decidedByUserId: text("decided_by_user_id"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    acceptedIssueId: uuid("accepted_issue_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    company: foreignKey({ columns: [table.companyId], foreignColumns: [companies.id],
      name: "project_partner_task_requests_company_fk" }).onDelete("cascade"),
    share: foreignKey({ columns: [table.shareId], foreignColumns: [projectPartnerShares.id],
      name: "project_partner_task_requests_share_fk" }).onDelete("cascade"),
    acceptedIssue: foreignKey({ columns: [table.acceptedIssueId], foreignColumns: [issues.id],
      name: "project_partner_task_requests_accepted_issue_fk" }).onDelete("set null"),
    shareStatusIdx: index("project_partner_task_requests_share_status_idx").on(table.shareId, table.status),
    statusCheck: check("project_partner_task_requests_status_check",
      sql`${table.status} IN ('pending', 'accepted', 'declined')`),
    authorCheck: check("project_partner_task_requests_author_check",
      sql`${table.authorUserId} IS NOT NULL OR ${table.authorAgentId} IS NOT NULL`),
  }),
);
