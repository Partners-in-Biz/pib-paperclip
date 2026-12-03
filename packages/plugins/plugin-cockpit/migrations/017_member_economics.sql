-- 0.36.0 (PAR-16299, PAR-16278 Stage 7): Member Economics data.
-- crm_companies.managers: { ownerUserId, managerUserIds }, kept by the kit CRM projection once
-- the plugin opts in with companyManagers. Account Owner = managers->>'ownerUserId'.
-- client_closers: who closed the first won deal of a client. First write wins; never changes a total.
-- Additive. Rollback: the previous version ignores the column and the table.
ALTER TABLE plugin_cockpit_b8a99e8b16.crm_companies ADD COLUMN IF NOT EXISTS managers jsonb NULL;

CREATE TABLE IF NOT EXISTS plugin_cockpit_b8a99e8b16.client_closers (
  company_id text NOT NULL,
  client_ref text NOT NULL,
  closer_user_id text NOT NULL,
  deal_id text,
  won_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, client_ref)
);
