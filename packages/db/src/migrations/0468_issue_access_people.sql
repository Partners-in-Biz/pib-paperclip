SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- PAR-17366 (plan PAR-16697 rev 4, "Target design" 1 and 2, stage 1a): the people of a task and the tasks
-- of a run. Two new tables, empty until the stage 1a write functions run; no column on an existing table.
-- The foreign keys to `issues` and `heartbeat_runs` take a short SHARE ROW EXCLUSIVE lock on those hot
-- tables; the lock timeout above makes a busy table fail this migration instead of queueing every writer.
-- Code from before this migration never reads or writes the tables; its inserts and deletes on `issues`
-- and `heartbeat_runs` still pass (the foreign keys cascade).
-- Forward only. Reverting the code leaves both tables in place, unread. Removing them is a NEW migration
-- (DROP TABLE IF EXISTS "run_access_tasks"; DROP TABLE IF EXISTS "issue_access_people"), never a hand-run
-- script; export `issue_access_people` first, it holds the people of every task.
CREATE TABLE "issue_access_people" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"user_id" text,
	"kind" text NOT NULL,
	"source" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"removed_at" timestamp with time zone,
	"removed_by_user_id" text,
	CONSTRAINT "issue_access_people_kind_check" CHECK (("issue_access_people"."kind" = 'person' AND "issue_access_people"."user_id" IS NOT NULL) OR ("issue_access_people"."kind" = 'unproven_write' AND "issue_access_people"."user_id" IS NULL)),
	CONSTRAINT "issue_access_people_source_check" CHECK ("issue_access_people"."source" IN ('user_action', 'wake', 'from_parent', 'from_run', 'backfill'))
);
--> statement-breakpoint
CREATE TABLE "run_access_tasks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "issue_access_people" ADD CONSTRAINT "issue_access_people_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "issue_access_people" ADD CONSTRAINT "issue_access_people_company_issue_fk" FOREIGN KEY ("company_id","issue_id") REFERENCES "public"."issues"("company_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_access_tasks" ADD CONSTRAINT "run_access_tasks_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_access_tasks" ADD CONSTRAINT "run_access_tasks_run_id_heartbeat_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."heartbeat_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_access_tasks" ADD CONSTRAINT "run_access_tasks_company_issue_fk" FOREIGN KEY ("company_id","issue_id") REFERENCES "public"."issues"("company_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "issue_access_people_live_person_uq" ON "issue_access_people" USING btree ("issue_id","user_id") WHERE "issue_access_people"."removed_at" IS NULL AND "issue_access_people"."kind" = 'person';--> statement-breakpoint
CREATE UNIQUE INDEX "issue_access_people_live_unproven_uq" ON "issue_access_people" USING btree ("issue_id") WHERE "issue_access_people"."removed_at" IS NULL AND "issue_access_people"."kind" = 'unproven_write';--> statement-breakpoint
CREATE INDEX "issue_access_people_company_issue_idx" ON "issue_access_people" USING btree ("company_id","issue_id");--> statement-breakpoint
CREATE UNIQUE INDEX "run_access_tasks_run_issue_uq" ON "run_access_tasks" USING btree ("run_id","issue_id");--> statement-breakpoint
CREATE INDEX "run_access_tasks_company_run_idx" ON "run_access_tasks" USING btree ("company_id","run_id");--> statement-breakpoint
CREATE INDEX "run_access_tasks_issue_idx" ON "run_access_tasks" USING btree ("issue_id");