-- PAR-16288 (plan PAR-16281 rev 1, Stage 2): a finance event may name the member it is spent for.
-- Nullable, no default, no foreign key (user ids are text principals, as on cost_events and
-- heartbeat_runs). Existing rows stay null; the by-user read falls back to the run's person.
-- Rollback:
--   DROP INDEX IF EXISTS "finance_events_company_user_occurred_idx";
--   ALTER TABLE "finance_events" DROP COLUMN IF EXISTS "responsible_user_id";
ALTER TABLE "finance_events" ADD COLUMN IF NOT EXISTS "responsible_user_id" text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "finance_events_company_user_occurred_idx"
  ON "finance_events" ("company_id", "responsible_user_id", "occurred_at");
