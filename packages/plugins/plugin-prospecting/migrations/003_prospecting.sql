-- Prospecting schema 003 (plan PAR-20807 rev 4 section 17, PAR-21470 sections 17.11 and 17.12, ticket W2-05, PAR-21556). Never edit this file once it may have run: add the next number.
-- Additive for 0.11.1: its candidate, run and tombstone inserts name none of the new columns and still pass every check (tests/schema.pg.spec.ts runs them).
-- What it adds: the native pool (candidates with no email yet, D12 and decision PAR-21551), native adapter keys, a run cursor and lease,
-- person tombstones, and four new tables: source_policies (G1), fetch_hosts (rate limit and robots cache), org_prospects (company facts only)
-- and company_settings (nativeDiscovery and later owner settings). Single statements only: no WITH, no transaction.
-- A candidate with no email always has a person name and an org domain, so the domain steps of the filter and the partial unique index work.
-- promoting and promoted rows need an email: nothing without an address reaches the CRM import.
-- Rollback (before any reinstall of 0.11.x, from the release ticket):
--   1. Set nativeDiscovery to off for every company (company_settings), so no new native rows arrive.
--   2. A signed-in person runs the page action prospecting.prepare-rollback until it answers more false. It hands the
--      null-email candidates and the native runs to the caller first, then deletes exactly those rows. They are unpromoted pool rows.
--   3. git revert the merge and redeploy the pre-release live copy kept in the release ticket.
-- The schema stays: 0.11.1 never reads the new columns or tables. Its read paths break only on null-email rows, which step 2 removes.

ALTER TABLE plugin_prospecting_8ed884ee55.candidates
  ALTER COLUMN email DROP NOT NULL,
  DROP CONSTRAINT candidates_email,
  ADD CONSTRAINT candidates_email CHECK (email IS NULL OR position('@' in email) > 1),
  ADD CONSTRAINT candidates_person_key CHECK (email IS NOT NULL OR (person_name IS NOT NULL AND org_domain IS NOT NULL)),
  ADD CONSTRAINT candidates_promote_email CHECK (email IS NOT NULL OR status NOT IN ('promoting', 'promoted'));

ALTER TABLE plugin_prospecting_8ed884ee55.candidates
  ADD COLUMN notice_due_by timestamptz,
  ADD COLUMN email_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN email_checked_at timestamptz,
  ADD COLUMN email_outcome text,
  ADD CONSTRAINT candidates_email_attempts CHECK (email_attempts >= 0),
  ADD CONSTRAINT candidates_email_outcome CHECK (email_outcome IS NULL OR email_outcome IN ('pending', 'verified', 'not_sendable'));

-- One person with no email once per ICP: the org domain and the lower-case name stand in for the address.
CREATE UNIQUE INDEX candidates_icp_person ON plugin_prospecting_8ed884ee55.candidates (icp_id, org_domain, lower(person_name)) WHERE email IS NULL;

CREATE INDEX candidates_no_email ON plugin_prospecting_8ed884ee55.candidates (company_id, org_domain) WHERE email IS NULL;

-- person: sha256 hex of the lower-case name, a tab and the domain (a null-email row has no address to hash).
ALTER TABLE plugin_prospecting_8ed884ee55.tombstones
  DROP CONSTRAINT tombstones_kind,
  ADD CONSTRAINT tombstones_kind CHECK (kind IN ('email', 'domain', 'person'));

-- native:<key> are our own connectors (17.11 V1); provider:<key> stays the vendor form. progress is the resume cursor of a queued run, lease_until its claim.
ALTER TABLE plugin_prospecting_8ed884ee55.source_runs
  DROP CONSTRAINT source_runs_adapter,
  ADD CONSTRAINT source_runs_adapter CHECK (adapter IN ('csv', 'agent', 'mock') OR adapter ~ '^provider:[a-z0-9_-]+$' OR adapter ~ '^native:[a-z0-9_-]+$'),
  ADD COLUMN progress jsonb,
  ADD COLUMN lease_until timestamptz;

-- G1 default-deny: an unknown source is refused. company_id NULL is the global row; a company row may only narrow it (policy.ts, W2-06).
CREATE TABLE plugin_prospecting_8ed884ee55.source_policies (
  id text PRIMARY KEY,
  company_id text,
  source_key text NOT NULL,
  status text NOT NULL DEFAULT 'refused',
  min_interval_ms integer,
  max_pages integer,
  may_store_fields jsonb NOT NULL DEFAULT '[]'::jsonb,
  terms_checked_on date,
  checked_by text,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT source_policies_status CHECK (status IN ('allowed', 'limited', 'refused')),
  CONSTRAINT source_policies_key CHECK (source_key ~ '^[a-z0-9_:-]{1,80}$'),
  CONSTRAINT source_policies_limits CHECK ((min_interval_ms IS NULL OR min_interval_ms >= 0) AND (max_pages IS NULL OR max_pages >= 0))
);

CREATE UNIQUE INDEX source_policies_scope_key ON plugin_prospecting_8ed884ee55.source_policies (coalesce(company_id, ''), source_key);

-- Per host, for every company: politeness is owed to the site, not to one tenant. No personal data here.
CREATE TABLE plugin_prospecting_8ed884ee55.fetch_hosts (
  host text PRIMARY KEY,
  next_allowed_at timestamptz NOT NULL DEFAULT now(),
  robots_txt text,
  robots_status integer,
  robots_fetched_at timestamptz,
  crawl_delay_ms integer,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fetch_hosts_lower CHECK (host = lower(host) AND host <> ''),
  CONSTRAINT fetch_hosts_delay CHECK (crawl_delay_ms IS NULL OR crawl_delay_ms >= 0)
);

-- Company facts from a register (name, number, SIC, office, status): no person names. A domain enters only with the URL it was found at.
CREATE TABLE plugin_prospecting_8ed884ee55.org_prospects (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  icp_id text REFERENCES plugin_prospecting_8ed884ee55.icps (id) ON DELETE CASCADE,
  run_id text REFERENCES plugin_prospecting_8ed884ee55.source_runs (id) ON DELETE SET NULL,
  source_key text NOT NULL,
  register_id text,
  name text NOT NULL,
  country text,
  facts jsonb NOT NULL DEFAULT '{}'::jsonb,
  domain text,
  domain_url text,
  domain_set_by text,
  domain_set_at timestamptz,
  provenance jsonb NOT NULL DEFAULT '{}'::jsonb,
  retain_until timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT org_prospects_name CHECK (length(btrim(name)) > 0),
  CONSTRAINT org_prospects_country CHECK (country IS NULL OR country ~ '^[A-Z]{2}$'),
  CONSTRAINT org_prospects_domain CHECK (domain IS NULL OR (domain = lower(domain) AND domain <> '' AND domain_url IS NOT NULL))
);

CREATE UNIQUE INDEX org_prospects_register ON plugin_prospecting_8ed884ee55.org_prospects (company_id, source_key, register_id) WHERE register_id IS NOT NULL;

CREATE INDEX org_prospects_retention ON plugin_prospecting_8ed884ee55.org_prospects (company_id, retain_until);

-- Owner settings per company (nativeDiscovery first). A person sets them; set_by is user:<id>.
CREATE TABLE plugin_prospecting_8ed884ee55.company_settings (
  company_id text NOT NULL,
  key text NOT NULL,
  value jsonb NOT NULL,
  set_by text NOT NULL,
  set_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, key),
  CONSTRAINT company_settings_key CHECK (key ~ '^[A-Za-z][A-Za-z0-9_.-]{0,63}$')
);
