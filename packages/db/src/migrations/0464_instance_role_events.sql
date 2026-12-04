-- PAR-16382 / PAR-16383 (Plan rev 2, Stage S4): durable append-only audit trail
-- for instance-level user role grants and revocations (e.g. `company_creator`).
-- Rollback (old code never reads this table):
--   DROP TABLE IF EXISTS "instance_role_events";
CREATE TABLE IF NOT EXISTS "instance_role_events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" text NOT NULL,
  "role" text NOT NULL,
  "action" text NOT NULL,
  "actor_user_id" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "instance_role_events_action_check" CHECK ("action" IN ('granted', 'revoked'))
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "instance_role_events_user_created_idx"
  ON "instance_role_events" ("user_id", "created_at");
