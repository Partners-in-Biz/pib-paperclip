-- 0.11.0: Per-mailbox visibility (private / shared), explicit shared_with_user_ids list,
-- per-mailbox auto_tasks_mode (company_default / owner / off), and crm_companies.managers
-- so users only see their own private mailboxes, mailboxes shared with them, and their
-- managed CRM companies' mailboxes (and neither owners nor employees see each other's private mail).
-- Rollback: revert plugin; old code ignores the new columns.
ALTER TABLE plugin_mailbox_319145c88b.accounts
  ADD COLUMN IF NOT EXISTS visibility text NOT NULL DEFAULT 'private',
  ADD COLUMN IF NOT EXISTS shared_with_user_ids jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS auto_tasks_mode text NOT NULL DEFAULT 'company_default';

-- Existing non-client agent/unowned company accounts (e.g. hello@) default to shared.
UPDATE plugin_mailbox_319145c88b.accounts
   SET visibility = 'shared'
 WHERE client_ref IS NULL
   AND (owner_user_id IS NULL OR owner_user_id LIKE 'agent:%')
   AND visibility = 'private';

ALTER TABLE plugin_mailbox_319145c88b.crm_companies
  ADD COLUMN IF NOT EXISTS managers jsonb;
