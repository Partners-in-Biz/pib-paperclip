import { sql } from "drizzle-orm";
import { check, foreignKey, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import type { ProjectPartnerShareRole, ProjectPartnerShareStatus } from "@paperclipai/shared";
import { companies } from "./companies.js";
import { projects } from "./projects.js";

/**
 * Share of one project with one linked partner company (M4, PAR-16413/PAR-16427,
 * migration 0465). A row grants nothing on its own: the partner access rule also
 * needs `status = 'active'`, the Partners plugin link `partner_link_id` active and
 * the instance switch on, read on every request. `partner_link_id` is written by
 * the server from the link reader, never taken from a request body.
 */
export const projectPartnerShares = pgTable(
  "project_partner_shares",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull(),
    projectId: uuid("project_id").notNull(),
    partnerCompanyId: uuid("partner_company_id").notNull(),
    partnerLinkId: text("partner_link_id").notNull(),
    role: text("role").$type<ProjectPartnerShareRole>().notNull().default("collaborator"),
    status: text("status").$type<ProjectPartnerShareStatus>().notNull().default("pending"),
    invitedByUserId: text("invited_by_user_id"),
    acceptedByUserId: text("accepted_by_user_id"),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    company: foreignKey({ columns: [table.companyId], foreignColumns: [companies.id],
      name: "project_partner_shares_company_fk" }).onDelete("cascade"),
    project: foreignKey({ columns: [table.companyId, table.projectId], foreignColumns: [projects.companyId, projects.id],
      name: "project_partner_shares_company_project_fk" }).onDelete("cascade"),
    partnerCompany: foreignKey({ columns: [table.partnerCompanyId], foreignColumns: [companies.id],
      name: "project_partner_shares_partner_company_fk" }).onDelete("cascade"),
    projectPartnerUq: uniqueIndex("project_partner_shares_project_partner_uq").on(table.projectId, table.partnerCompanyId),
    partnerStatusIdx: index("project_partner_shares_partner_status_idx").on(table.partnerCompanyId, table.status),
    roleCheck: check("project_partner_shares_role_check", sql`${table.role} IN ('viewer', 'collaborator')`),
    statusCheck: check("project_partner_shares_status_check", sql`${table.status} IN ('pending', 'active', 'revoked')`),
    distinctCheck: check("project_partner_shares_distinct_check", sql`${table.partnerCompanyId} <> ${table.companyId}`),
  }),
);
