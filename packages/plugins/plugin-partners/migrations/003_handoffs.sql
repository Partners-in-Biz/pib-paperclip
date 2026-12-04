CREATE TABLE plugin_partners_f5013a90fc.handoffs (
  id text PRIMARY KEY,
  link_id text NOT NULL REFERENCES plugin_partners_f5013a90fc.links (id),
  requester_company_id text NOT NULL,
  provider_company_id text NOT NULL,
  source_issue_id text,
  target_issue_id text,
  target_project_id text,
  target_assignee_agent_id text,
  title text NOT NULL,
  description text NOT NULL DEFAULT '',
  priority text NOT NULL DEFAULT 'medium',
  status text NOT NULL DEFAULT 'proposed',
  last_target_status text,
  created_by_agent_id text,
  accepted_by_user_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT handoffs_status CHECK (status IN ('proposed', 'active', 'completed', 'cancelled')),
  CONSTRAINT handoffs_priority CHECK (priority IN ('critical', 'high', 'medium', 'low')),
  CONSTRAINT handoffs_distinct CHECK (requester_company_id <> provider_company_id)
);

CREATE INDEX handoffs_requester_idx ON plugin_partners_f5013a90fc.handoffs (requester_company_id, status);
CREATE INDEX handoffs_provider_idx ON plugin_partners_f5013a90fc.handoffs (provider_company_id, status);
CREATE INDEX handoffs_target_issue_idx ON plugin_partners_f5013a90fc.handoffs (target_issue_id);
