SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- M4 B5 (PAR-16434, plan PAR-16416 rev 3, sections 5.1 and 5.9 "Stage 5"): partner agents write on the
-- shared-project routes. A partner agent's comment or task proposal is stored in the same two tables as a
-- person's, with the new `author_agent_id` set and `author_user_id` the person the agent acted for, or null
-- for a run with no person. One of the two is always set (CHECK). No foreign key on the agent: deleting an
-- agent keeps the row. Both tables are new in 0465 and small: the CHECK scan is short, and the lock timeout
-- makes a busy table fail this migration instead of queueing writers.
-- Forward only. Reverting the code leaves the column in place, unread; old code reads a null author as
-- "Partner member". Removing it is a NEW migration (delete or backfill rows with a null author_user_id, then
-- drop the two CHECKs and columns and set author_user_id NOT NULL again), never a hand-run script.
ALTER TABLE "issue_partner_comments" ADD COLUMN IF NOT EXISTS "author_agent_id" uuid;--> statement-breakpoint
ALTER TABLE "issue_partner_comments" ALTER COLUMN "author_user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "issue_partner_comments" DROP CONSTRAINT IF EXISTS "issue_partner_comments_author_check";--> statement-breakpoint
ALTER TABLE "issue_partner_comments" ADD CONSTRAINT "issue_partner_comments_author_check"
  CHECK ("author_user_id" IS NOT NULL OR "author_agent_id" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "project_partner_task_requests" ADD COLUMN IF NOT EXISTS "author_agent_id" uuid;--> statement-breakpoint
ALTER TABLE "project_partner_task_requests" ALTER COLUMN "author_user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "project_partner_task_requests" DROP CONSTRAINT IF EXISTS "project_partner_task_requests_author_check";--> statement-breakpoint
ALTER TABLE "project_partner_task_requests" ADD CONSTRAINT "project_partner_task_requests_author_check"
  CHECK ("author_user_id" IS NOT NULL OR "author_agent_id" IS NOT NULL);
