SET LOCAL lock_timeout = '5s';--> statement-breakpoint
-- PAR-17410 (plan PAR-17397 rev 2, 4.5 and 5.5, stage 6): one person's private env per project ("My env").
-- One new table, written only by `PUT /api/projects/:id/member-env`; no column on an existing table. The
-- foreign key to `projects` takes a short SHARE ROW EXCLUSIVE lock; the lock timeout above makes a busy table
-- fail this migration instead of queueing every writer. Code from before this migration never reads it.
-- Forward only. Reverting the code leaves the table in place, unread. Removing it is a NEW migration
-- (DROP TABLE IF EXISTS "project_member_env"), never a hand-run script.
CREATE TABLE "project_member_env" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"env" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "project_member_env" ADD CONSTRAINT "project_member_env_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_member_env" ADD CONSTRAINT "project_member_env_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "project_member_env_project_user_uq" ON "project_member_env" USING btree ("project_id","user_id");--> statement-breakpoint
CREATE INDEX "project_member_env_company_user_idx" ON "project_member_env" USING btree ("company_id","user_id");