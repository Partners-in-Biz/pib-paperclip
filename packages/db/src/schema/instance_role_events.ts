import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

/**
 * Append-only durable audit log for instance-level user role changes
 * (e.g. granting/revoking `company_creator`, PAR-16382 / Plan rev 2 section 5.1).
 */
export const instanceRoleEvents = pgTable(
  "instance_role_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: text("user_id").notNull(),
    role: text("role").notNull(),
    action: text("action").notNull(),
    actorUserId: text("actor_user_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    userCreatedIdx: index("instance_role_events_user_created_idx").on(table.userId, table.createdAt),
    actionCheck: check(
      "instance_role_events_action_check",
      sql`${table.action} IN ('granted', 'revoked')`,
    ),
  }),
);
