import { boolean, foreignKey, index, pgTable, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { heartbeatRuns } from "./heartbeat_runs.js";
import { issues } from "./issues.js";

/**
 * The tasks a run works on (PAR-16697 plan rev 4, "Target design" 2; migration
 * 0468). A run's people are the live people of these tasks at call time. Only
 * `linkRunToTask` and `linkRunAtClassing` write rows.
 */
export const runAccessTasks = pgTable(
  "run_access_tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    runId: uuid("run_id").notNull().references(() => heartbeatRuns.id, { onDelete: "cascade" }),
    issueId: uuid("issue_id").notNull(),
    /**
     * Whether a run this run wakes takes the link over (PAR-22315, migration
     * 0477): true for a task the run was woken for or took over, false for one
     * it only wrote on. The default is the safe side. Only ever raised.
     */
    passesOn: boolean("passes_on").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    issue: foreignKey({ columns: [table.companyId, table.issueId], foreignColumns: [issues.companyId, issues.id],
      name: "run_access_tasks_company_issue_fk" }).onDelete("cascade"),
    runIssueIdx: uniqueIndex("run_access_tasks_run_issue_uq").on(table.runId, table.issueId),
    companyRunIdx: index("run_access_tasks_company_run_idx").on(table.companyId, table.runId),
    issueIdx: index("run_access_tasks_issue_idx").on(table.issueId),
  }),
);
