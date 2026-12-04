-- Partners 0.5.0: shareable invite links and per-company CRM company bindings
-- (Cross-Org Partner Collaboration Milestone 2).
-- Invites are single use: the worker consumes one with a conditional
-- UPDATE ... WHERE status = 'open' AND expires_at > now() (row count must be 1)
-- before it creates the link, so two concurrent accepts cannot both win.

CREATE TABLE plugin_partners_f5013a90fc.invites (
  id text PRIMARY KEY,
  token text NOT NULL UNIQUE,
  inviter_company_id text NOT NULL,
  inviter_crm_company_id text,
  inviter_crm_company_name text,
  invitee_label text,
  auto_mirror_invoices boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'open',
  accepted_by_company_id text,
  accepted_by_user_id text,
  link_id text REFERENCES plugin_partners_f5013a90fc.links (id),
  created_by_user_id text,
  inviter_binding_note text,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT invites_status CHECK (status IN ('open', 'accepted', 'revoked'))
);

CREATE INDEX invites_inviter_idx ON plugin_partners_f5013a90fc.invites (inviter_company_id, status);

CREATE TABLE plugin_partners_f5013a90fc.link_crm_bindings (
  id text PRIMARY KEY,
  link_id text NOT NULL REFERENCES plugin_partners_f5013a90fc.links (id) ON DELETE CASCADE,
  company_id text NOT NULL,
  crm_company_id text NOT NULL,
  crm_company_name text,
  auto_mirror_invoices boolean NOT NULL DEFAULT true,
  bound_by_user_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX link_crm_bindings_link_company_uq ON plugin_partners_f5013a90fc.link_crm_bindings (link_id, company_id);
CREATE UNIQUE INDEX link_crm_bindings_company_crm_uq ON plugin_partners_f5013a90fc.link_crm_bindings (company_id, crm_company_id);
