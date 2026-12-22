SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- PAR-22420 (plan PAR-22315 rev 6, stage 1): whether a run woken by the linked run takes the link over.
-- Existing rows, and rows written by code from before this migration, get true: they pass on as they did.
-- A constant default needs no table rewrite; the column takes a short ACCESS EXCLUSIVE lock, and the lock
-- timeout above makes a busy table fail this migration instead of queueing every writer.
-- Forward only. Reverting the code leaves the column in place, unread. Removing it is a NEW migration
-- (ALTER TABLE "run_access_tasks" DROP COLUMN IF EXISTS "passes_on"), never a hand-run script.
ALTER TABLE "run_access_tasks" ADD COLUMN "passes_on" boolean DEFAULT true NOT NULL;
