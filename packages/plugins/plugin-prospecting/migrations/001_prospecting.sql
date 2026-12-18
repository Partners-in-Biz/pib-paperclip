-- Prospecting schema 001 (plan PAR-20807 section 5.1 and Stage 2, ticket W1-11, PAR-20827). Never edit this file once it may have run: add the next number.
-- New plugin, new namespace: no other plugin reads or writes these tables, so installing it changes nothing elsewhere.
-- No cost columns and no spend_ledger: nothing spends in wave 1 (Stage 4 adds them with its own stop-first migration).
-- Lists (criteria, keywords, markets) are jsonb arrays: the host passes params as JSON.
-- crm_companies and crm_contacts are the kit CRM projection (registerCrmProjection, with the outreach columns).
-- suppressed_addresses is a local copy of contact.suppressed from Campaigns, the CRM and the Mailbox, for every sender key;
-- suppressed_domains holds the whole-domain rows of the same event (kit 0.42.2, Campaigns W1-09).
-- Rollback: uninstall Prospecting. A plain uninstall is a soft delete (plugin-registry.ts `uninstall`): the worker stops,
-- this namespace and its rows stay, and a reinstall reuses them. Campaigns, the CRM and the Mailbox read nothing here.
-- Before a hard delete (`removeData`), export the tombstone hashes (`export-tombstones`, W1-24): without them rejected or
-- erased people become re-sourceable (plan N2).

CREATE TABLE plugin_prospecting_8ed884ee55.icps (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  scope text NOT NULL DEFAULT 'own',
  name text NOT NULL,
  status text NOT NULL DEFAULT 'draft',
  use_case text,
  pain text,
  decision_maker text,
  positive jsonb NOT NULL DEFAULT '[]'::jsonb,
  negative jsonb NOT NULL DEFAULT '[]'::jsonb,
  example_clients jsonb NOT NULL DEFAULT '[]'::jsonb,
  keywords jsonb NOT NULL DEFAULT '[]'::jsonb,
  markets jsonb NOT NULL DEFAULT '[]'::jsonb,
  excluded_countries jsonb NOT NULL DEFAULT '[]'::jsonb,
  size_bands jsonb NOT NULL DEFAULT '[]'::jsonb,
  criteria_hash text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT icps_status CHECK (status IN ('draft', 'active', 'retired')),
  CONSTRAINT icps_scope CHECK (scope = 'own' OR scope ~ '^company:.+$'),
  CONSTRAINT icps_name CHECK (length(btrim(name)) > 0)
);

CREATE INDEX icps_company ON plugin_prospecting_8ed884ee55.icps (company_id, scope, status);

CREATE TABLE plugin_prospecting_8ed884ee55.source_runs (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  icp_id text NOT NULL REFERENCES plugin_prospecting_8ed884ee55.icps (id) ON DELETE CASCADE,
  adapter text NOT NULL,
  query jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'queued',
  requested integer NOT NULL DEFAULT 0,
  found integer NOT NULL DEFAULT 0,
  error text,
  created_by text,
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT source_runs_adapter CHECK (adapter IN ('csv', 'agent', 'mock') OR adapter ~ '^provider:[a-z0-9_-]+$'),
  CONSTRAINT source_runs_status CHECK (status IN ('queued', 'running', 'done', 'failed', 'refused')),
  CONSTRAINT source_runs_counts CHECK (requested >= 0 AND found >= 0)
);

CREATE INDEX source_runs_icp ON plugin_prospecting_8ed884ee55.source_runs (company_id, icp_id, created_at);

CREATE TABLE plugin_prospecting_8ed884ee55.candidates (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  icp_id text NOT NULL REFERENCES plugin_prospecting_8ed884ee55.icps (id) ON DELETE CASCADE,
  run_id text REFERENCES plugin_prospecting_8ed884ee55.source_runs (id) ON DELETE SET NULL,
  person_name text,
  title text,
  email text NOT NULL,
  email_status text NOT NULL DEFAULT 'unknown',
  org_name text,
  org_domain text,
  org_size text,
  industry text,
  country text,
  entity_type text NOT NULL DEFAULT 'unknown',
  basis_proposed text NOT NULL DEFAULT 'none',
  provenance jsonb NOT NULL DEFAULT '{}'::jsonb,
  scores jsonb NOT NULL DEFAULT '[]'::jsonb,
  fit integer,
  status text NOT NULL DEFAULT 'new',
  excluded_reason text,
  crm_contact_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT candidates_email CHECK (position('@' in email) > 1),
  CONSTRAINT candidates_email_status CHECK (email_status IN ('verified', 'catch_all', 'unknown')),
  CONSTRAINT candidates_country CHECK (country IS NULL OR country ~ '^[A-Z]{2}$'),
  CONSTRAINT candidates_entity_type CHECK (entity_type IN ('company', 'sole_trader', 'unknown')),
  CONSTRAINT candidates_basis CHECK (basis_proposed IN ('consent_request', 'legitimate_interest', 'existing_customer', 'none')),
  CONSTRAINT candidates_fit CHECK (fit IS NULL OR (fit >= 0 AND fit <= 100)),
  CONSTRAINT candidates_status CHECK (status IN ('new', 'scored', 'accepted', 'rejected', 'excluded', 'promoting', 'promoted'))
);

-- One person once per ICP, whatever the case of the address (plan 5.1).
CREATE UNIQUE INDEX candidates_icp_email ON plugin_prospecting_8ed884ee55.candidates (icp_id, lower(email));
CREATE INDEX candidates_review ON plugin_prospecting_8ed884ee55.candidates (company_id, icp_id, status, fit);
CREATE INDEX candidates_age ON plugin_prospecting_8ed884ee55.candidates (company_id, status, created_at);
CREATE INDEX candidates_email ON plugin_prospecting_8ed884ee55.candidates (company_id, lower(email));

-- A hash only (sha256 hex of the lower-case email or domain): never the address itself.
CREATE TABLE plugin_prospecting_8ed884ee55.tombstones (
  company_id text NOT NULL,
  kind text NOT NULL,
  hash text NOT NULL,
  reason text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, kind, hash),
  CONSTRAINT tombstones_kind CHECK (kind IN ('email', 'domain')),
  CONSTRAINT tombstones_hash CHECK (hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT tombstones_reason CHECK (reason IN ('rejected', 'erased', 'deleted', 'purged'))
);

-- Kit CRM projection (companies + contacts, outreach facts on contacts).
CREATE TABLE plugin_prospecting_8ed884ee55.crm_companies (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  name text NOT NULL,
  domain text,
  lifecycle text,
  updated_at timestamptz NOT NULL,
  deleted boolean NOT NULL DEFAULT false
);

CREATE INDEX crm_companies_company ON plugin_prospecting_8ed884ee55.crm_companies (company_id, name);
CREATE INDEX crm_companies_domain ON plugin_prospecting_8ed884ee55.crm_companies (company_id, lower(domain));

CREATE TABLE plugin_prospecting_8ed884ee55.crm_contacts (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  name text NOT NULL,
  emails text[] NOT NULL DEFAULT '{}',
  phones text[] NOT NULL DEFAULT '{}',
  lifecycle text,
  tags text[] NOT NULL DEFAULT '{}',
  account_ids text[] NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL,
  deleted boolean NOT NULL DEFAULT false,
  country text,
  entity_type text,
  lawful_basis text,
  basis_source text,
  icp_id text
);

CREATE INDEX crm_contacts_company ON plugin_prospecting_8ed884ee55.crm_contacts (company_id, name);

-- Local copy of contact.suppressed (any sender key; '' = a row from before sender keys, company-wide).
CREATE TABLE plugin_prospecting_8ed884ee55.suppressed_addresses (
  company_id text NOT NULL,
  email text NOT NULL,
  sender_key text NOT NULL DEFAULT '',
  scope text NOT NULL DEFAULT 'marketing',
  reason text NOT NULL,
  source text NOT NULL,
  suppressed_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, email, sender_key),
  CONSTRAINT suppressed_addresses_scope CHECK (scope IN ('marketing', 'all'))
);

-- Local copy of whole-domain suppressions (contact.suppressed with `domain` and an empty `email`).
CREATE TABLE plugin_prospecting_8ed884ee55.suppressed_domains (
  company_id text NOT NULL,
  domain text NOT NULL,
  sender_key text NOT NULL DEFAULT '',
  reason text NOT NULL,
  source text NOT NULL,
  suppressed_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, domain, sender_key),
  CONSTRAINT suppressed_domains_lower CHECK (domain = lower(domain) AND domain <> '')
);
