SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- PAR-23134 (plan PAR-23102 rev 5, stage 1): whether a run woken for the task takes this person (or unproven
-- write) to the tasks it writes on. Existing rows, and rows written by code from before this migration, get
-- true: they pass on as they did.
-- A constant default needs no table rewrite; the column takes a short ACCESS EXCLUSIVE lock, and the lock
-- timeout above makes a busy table fail this migration instead of queueing every writer.
-- Forward only. Reverting the code leaves the column in place, unread. Removing it is a NEW migration
-- (ALTER TABLE "issue_access_people" DROP COLUMN IF EXISTS "passes_on"), never a hand-run script.
ALTER TABLE "issue_access_people" ADD COLUMN "passes_on" boolean DEFAULT true NOT NULL;
