import { sql } from "drizzle-orm";
import { boolean, check, foreignKey, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { issues } from "./issues.js";

export const ISSUE_ACCESS_PEOPLE_KINDS = ["person", "unproven_write"] as const;
export type IssueAccessPeopleKind = (typeof ISSUE_ACCESS_PEOPLE_KINDS)[number];
export const ISSUE_ACCESS_PEOPLE_SOURCES = ["user_action", "wake", "from_parent", "from_run", "backfill"] as const;
export type IssueAccessPeopleSource = (typeof ISSUE_ACCESS_PEOPLE_SOURCES)[number];

/**
 * The people of a task (PAR-16697 plan rev 4, "Target design" 1; migration 0468).
 * A `person` row names a user whose request led to the task. An
 * `unproven_write` row (no user) marks a task an agent wrote to without proving
 * which run it was. The list is the rows with `removed_at` null; one live row
 * per task and user, and one live unproven row per task. Only
 * `addTaskPeople` and the one-off backfill (`issue-access-people-backfill.ts`,
 * source `backfill`) write rows; nothing an agent does removes one (stage 2's
 * owner take-over is the only remover).
 *
 * `passes_on` (PAR-23134; migration 0478): whether a run woken for the task
 * takes the row over to the other tasks it writes on. False for a row a run
 * only copied here. A mark goes from false to true, never back; an insert that
 * names none passes on, the safe side.
 */
export const issueAccessPeople = pgTable(
  "issue_access_people",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    issueId: uuid("issue_id").notNull(),
    userId: text("user_id"),
    kind: text("kind").$type<IssueAccessPeopleKind>().notNull(),
    source: text("source").$type<IssueAccessPeopleSource>().notNull(),
    passesOn: boolean("passes_on").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    removedByUserId: text("removed_by_user_id"),
  },
  (table) => ({
    issue: foreignKey({ columns: [table.companyId, table.issueId], foreignColumns: [issues.companyId, issues.id],
      name: "issue_access_people_company_issue_fk" }).onDelete("cascade"),
    livePersonIdx: uniqueIndex("issue_access_people_live_person_uq").on(table.issueId, table.userId)
      .where(sql`${table.removedAt} IS NULL AND ${table.kind} = 'person'`),
    liveUnprovenIdx: uniqueIndex("issue_access_people_live_unproven_uq").on(table.issueId)
      .where(sql`${table.removedAt} IS NULL AND ${table.kind} = 'unproven_write'`),
    companyIssueIdx: index("issue_access_people_company_issue_idx").on(table.companyId, table.issueId),
    kindCheck: check("issue_access_people_kind_check",
      sql`(${table.kind} = 'person' AND ${table.userId} IS NOT NULL) OR (${table.kind} = 'unproven_write' AND ${table.userId} IS NULL)`),
    sourceCheck: check("issue_access_people_source_check",
      sql`${table.source} IN ('user_action', 'wake', 'from_parent', 'from_run', 'backfill')`),
  }),
);
