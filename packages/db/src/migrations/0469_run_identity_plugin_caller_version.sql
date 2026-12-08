SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- PAR-17368 (plan PAR-16697 rev 4, "Target design" 3, stage 1c): the classing version of a run identity context.
-- Additive only: one nullable column, no default, no rewrite, no index, no CHECK. Rows written before this
-- migration keep null, which the one reader treats as kind `none` (the row predates this release).
-- Rollback: revert the deploy; the column stays in place, unread. Removing it is a NEW migration
-- (ALTER TABLE "run_identity_contexts" DROP COLUMN IF EXISTS "plugin_caller_version"), never a hand-run script.
ALTER TABLE "run_identity_contexts" ADD COLUMN IF NOT EXISTS "plugin_caller_version" integer;