SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- PAR-16711 (plan PAR-16697 rev 11b59a5d, stage 1): the plugin caller class of a run identity context.
-- Additive only: three nullable columns, no default, no rewrite, no index, no CHECK. Rows written before
-- this migration keep null, which every reader treats as kind `none`. Values are checked in the application.
-- Rollback: revert the deploy; the columns stay in place, unread. Removing them is a NEW migration
-- (ALTER TABLE "run_identity_contexts" DROP COLUMN IF EXISTS ... for the three columns), never a hand-run script.
ALTER TABLE "run_identity_contexts" ADD COLUMN IF NOT EXISTS "plugin_caller_kind" text;--> statement-breakpoint
ALTER TABLE "run_identity_contexts" ADD COLUMN IF NOT EXISTS "plugin_caller_origin" text;--> statement-breakpoint
ALTER TABLE "run_identity_contexts" ADD COLUMN IF NOT EXISTS "plugin_caller_user_id" text;
