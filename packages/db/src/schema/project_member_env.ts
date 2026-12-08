import { index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { projects } from "./projects.js";

/**
 * PAR-17397 plan 4.5 / 5.5: one person's private env on one project ("My env").
 * Read and written only by that person (`GET`/`PUT /api/projects/:id/member-env`);
 * applied only to runs that work for him (stage 7). Never part of the shared
 * project `env`. `env` holds canonical bindings: `plain` and `user_secret_ref`.
 */
export const projectMemberEnv = pgTable(
  "project_member_env",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    env: jsonb("env").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    projectUserUq: uniqueIndex("project_member_env_project_user_uq").on(table.projectId, table.userId),
    companyUserIdx: index("project_member_env_company_user_idx").on(table.companyId, table.userId),
  }),
);
