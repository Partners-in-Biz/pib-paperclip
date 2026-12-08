import {
  pgTable,
  uuid,
  text,
  integer,
  timestamp,
  jsonb,
  uniqueIndex,
  index,
} from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

/** Immutable attribution records. Only acceptance state and redacted diagnostics advance. */
export const runIdentityContexts = pgTable(
  "run_identity_contexts",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    // Retain attribution after an agent and its runs are deleted: surviving tasks
    // and approvals still reference these contexts. The original run UUID is archival.
    runId: uuid("run_id").notNull(),
    revision: integer("revision").notNull(),
    responsibleUserId: text("responsible_user_id"),
    messageId: uuid("message_id"),
    parentContextId: uuid("parent_context_id"),
    cause: text("cause").notNull(),
    correlationId: text("correlation_id").notNull(),
    status: text("status").notNull().default("accepted"),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    github: jsonb("github").$type<{
      status: "available" | "absent" | "unavailable";
      login?: string;
      source?: "personal" | "dedicated";
      reason?: string;
      connectionId?: string;
      grantId?: string;
      authenticationMode?: "managed" | "host" | "anonymous";
    }>(),
    // PAR-16697 stage 1: the run's plugin caller, classed once per context
    // revision in the transaction that writes the row. Null on rows written
    // before the classification existed; a reader treats null as `none`.
    pluginCallerKind: text("plugin_caller_kind").$type<"person" | "agent_service" | "none">(),
    pluginCallerOrigin: text("plugin_caller_origin"),
    // The person of a `person` class (rules 2 to 5 may name someone other than
    // `responsible_user_id`, which stays the run's person in core).
    pluginCallerUserId: text("plugin_caller_user_id"),
    // PAR-16697 stage 1c: the classing version that wrote the row. Version 2
    // also links the run to its tasks in the same transaction (stage 1b). A
    // reader treats null (a row from before) as kind `none`.
    pluginCallerVersion: integer("plugin_caller_version"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    revisionIdx: uniqueIndex("run_identity_contexts_run_revision_idx").on(
      t.runId,
      t.revision,
    ),
    correlationIdx: uniqueIndex("run_identity_contexts_run_correlation_idx").on(
      t.runId,
      t.correlationId,
    ),
    companyRunIdx: index("run_identity_contexts_company_run_idx").on(
      t.companyId,
      t.runId,
    ),
  }),
);
