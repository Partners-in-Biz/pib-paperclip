-- Campaigns wave 1 of the outbound plan (PAR-20807 plan section 5.1 and Stage 1, ticket W1-04, PAR-20819). Never edit this file once it may have run: add the next number.
-- Number 028: 026 is held by the rollback patch branch, 027 is the B version on a running campaign.
-- Additive only. New tables, and nullable columns with no default on campaigns and crm_contacts. Campaigns 0.35.2 and kit 0.40.1 neither name nor read them, so their campaign, step and suppression inserts and the CRM projection upsert run unchanged (tests/wave1-schema.pg.spec.ts).
-- outreach_rules holds only the owner overrides per country; the default rules live in code (plan note 6). outreach_audit records each rule change. suppressed_domains blocks a whole email domain, per sender like suppressions.
-- Rollback: reinstall the previous version (0.35.2). It ignores the new tables and columns, so no SQL runs and no data is touched. Nothing here needs undoing before that; the rows stay for the next forward release.

CREATE TABLE plugin_campaigns_d355219713.outreach_rules (
  company_id text NOT NULL,
  country text NOT NULL,
  regime text NOT NULL,
  notes text,
  updated_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, country),
  CONSTRAINT outreach_rules_country CHECK (country ~ '^[A-Z]{2}$'),
  CONSTRAINT outreach_rules_regime CHECK (regime IN ('consent_required', 'corporate_only', 'opt_out', 'blocked'))
);

CREATE TABLE plugin_campaigns_d355219713.outreach_audit (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  actor text NOT NULL,
  change jsonb NOT NULL,
  direction text NOT NULL,
  ask_ref text,
  status text NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT outreach_audit_direction CHECK (direction IN ('tighten', 'loosen'))
);

CREATE INDEX outreach_audit_company_at ON plugin_campaigns_d355219713.outreach_audit (company_id, at);

CREATE TABLE plugin_campaigns_d355219713.suppressed_domains (
  company_id text NOT NULL,
  domain text NOT NULL,
  sender_key text NOT NULL DEFAULT '',
  reason text NOT NULL,
  source text NOT NULL,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, domain, sender_key),
  CONSTRAINT suppressed_domains_lower CHECK (domain = lower(domain) AND domain <> '')
);

ALTER TABLE plugin_campaigns_d355219713.campaigns
  ADD COLUMN icp_id text,
  ADD COLUMN pool_policy jsonb,
  ADD COLUMN li_assessment text,
  ADD COLUMN icp_snapshot jsonb;

ALTER TABLE plugin_campaigns_d355219713.crm_contacts
  ADD COLUMN country text,
  ADD COLUMN entity_type text,
  ADD COLUMN lawful_basis text,
  ADD COLUMN basis_source text,
  ADD COLUMN icp_id text;
