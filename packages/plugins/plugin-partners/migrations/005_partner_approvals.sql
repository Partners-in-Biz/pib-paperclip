-- Partners 0.6.0: in-Paperclip partner approvals (Cross-Org Partner Collaboration M6).
-- One row per thing a client has to approve (quote, social post, SEO report, Studio asset) that was also opened as a
-- one-click review card in the partner organization bound to the CRM company.

CREATE TABLE plugin_partners_f5013a90fc.partner_approvals (
  id text PRIMARY KEY,
  origin_company_id text NOT NULL,
  key text NOT NULL,
  kind text NOT NULL,
  origin_ref text NOT NULL,
  crm_company_id text NOT NULL,
  link_id text NOT NULL,
  partner_company_id text NOT NULL,
  title text NOT NULL,
  version text,
  issue_id text,
  interaction_id text,
  status text NOT NULL DEFAULT 'open',
  decision text,
  note text,
  decided_by_user_id text,
  decided_at timestamptz,
  applied_at timestamptz,
  outcome text,
  deliveries integer NOT NULL DEFAULT 0,
  last_delivery_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT partner_approvals_status CHECK (status IN ('creating', 'open', 'decided', 'applied', 'closed')),
  CONSTRAINT partner_approvals_decision CHECK (decision IS NULL OR decision IN ('approved', 'changes_requested'))
);

-- The same approval offered twice (an origin retry) is one review card.
CREATE UNIQUE INDEX partner_approvals_origin_key_uq ON plugin_partners_f5013a90fc.partner_approvals (origin_company_id, key);
CREATE INDEX partner_approvals_status_idx ON plugin_partners_f5013a90fc.partner_approvals (status);
CREATE INDEX partner_approvals_issue_idx ON plugin_partners_f5013a90fc.partner_approvals (issue_id);
