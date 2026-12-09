import { pgTable, uuid, text, timestamp, uniqueIndex, index, boolean, jsonb } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

export const companyMemberships = pgTable(
  "company_memberships",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id),
    principalType: text("principal_type").notNull(),
    principalId: text("principal_id").notNull(),
    status: text("status").notNull().default("active"),
    membershipRole: text("membership_role"),
    // Per-person access (PAR-12608 4.2). Read only through the member-restriction resolver.
    restricted: boolean("restricted").notNull().default(false),
    restrictedPluginKeys: jsonb("restricted_plugin_keys").$type<string[]>().notNull().default([]),
    restrictedAgentIds: jsonb("restricted_agent_ids").$type<string[]>().notNull().default([]),
    restrictedAllowPersonalConnectors: boolean("restricted_allow_personal_connectors").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    companyPrincipalUniqueIdx: uniqueIndex("company_memberships_company_principal_unique_idx").on(
      table.companyId,
      table.principalType,
      table.principalId,
    ),
    principalStatusIdx: index("company_memberships_principal_status_idx").on(
      table.principalType,
      table.principalId,
      table.status,
    ),
    companyStatusIdx: index("company_memberships_company_status_idx").on(table.companyId, table.status),
  }),
);
