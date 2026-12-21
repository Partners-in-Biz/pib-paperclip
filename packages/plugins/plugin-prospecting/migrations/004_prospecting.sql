-- W2-06 (PAR-21557, plan 17.2 and 17.12): the source policy audit and the global seed rows. Additive: 0.11.1 and 0.12.0 never read either.
-- source_policy_audit: one row per source policy write by a signed-in person (who, which source, the row before and after).
-- Seed: the 17.2 table as global rows (company_id NULL). A company row can only narrow a global row (policy.ts). Every seed row (source_key is the native adapter key) has
-- terms_checked_on NULL, so every source stays refused (terms never checked) until a person confirms the terms for the company with
-- set-source-policy. Rows marked until-read in 17.2 are refused. Applying the source-policy-seed from spike N-S5 is the work of a person, not of this code.
-- Rollback: nothing reads these rows before 0.13.0; reinstall 0.12.0 and leave them. Single statements only: no WITH, no transaction.

CREATE TABLE plugin_prospecting_8ed884ee55.source_policy_audit (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  source_key text NOT NULL,
  actor text NOT NULL,
  before jsonb,
  after jsonb NOT NULL,
  at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX source_policy_audit_company ON plugin_prospecting_8ed884ee55.source_policy_audit (company_id, at);

INSERT INTO plugin_prospecting_8ed884ee55.source_policies (id, company_id, source_key, status, min_interval_ms, max_pages, may_store_fields, terms_checked_on, checked_by, notes) VALUES
  ('seed:native:companies-house', NULL, 'native:companies-house', 'allowed', 1000, NULL, '["company_name", "company_number", "sic", "office", "status", "officer_name", "officer_role"]'::jsonb, NULL, 'seed:plan-17.2', 'UK Companies House API or CSV snapshot. Free key, 600 requests per 5 minutes; we use at most 1 per second. Officer names are personal data once stored (17.5). Developer guidelines and robots.txt not read: spike N-S5.'),
  ('seed:native:sec-edgar', NULL, 'native:sec-edgar', 'allowed', 200, NULL, '["company_name", "company_number", "sic", "office", "status", "officer_name", "officer_role"]'::jsonb, NULL, 'seed:plan-17.2', 'SEC EDGAR fair access: no more than 10 requests per second; we use at most 5, with a declared User-Agent. Covers few SMEs.'),
  ('seed:native:cipc-csv', NULL, 'native:cipc-csv', 'allowed', NULL, NULL, '["company_name", "status"]'::jsonb, NULL, 'seed:plan-17.2', 'CIPC bulk extract bought by a person, loaded through the CSV adapter. No fetch.'),
  ('seed:native:cipc-api', NULL, 'native:cipc-api', 'refused', NULL, NULL, '[]'::jsonb, NULL, 'seed:plan-17.2', 'CIPC API terms bar robots (cl 5.7): refused for any automated fetch.'),
  ('seed:native:site', NULL, 'native:site', 'limited', 5000, 6, '["person_name", "job_title", "email", "page_url"]'::jsonb, NULL, 'seed:plan-17.2', 'Company own domain pages. robots.txt honoured including Crawl-delay; at most 6 pages per site; one request per 5 seconds per host; no login or paywalled pages, no forms.'),
  ('seed:native:serper', NULL, 'native:serper', 'refused', NULL, NULL, '[]'::jsonb, NULL, 'seed:plan-17.2', 'Refused until a written yes that results may be stored. No storage clause found.'),
  ('seed:native:google-places', NULL, 'native:google-places', 'limited', NULL, NULL, '["place_id"]'::jsonb, NULL, 'seed:plan-17.2', 'Place id stored; no phone or website stored (no scraping, 30-day cache).'),
  ('seed:native:osm-extract', NULL, 'native:osm-extract', 'limited', NULL, NULL, '["business_tags"]'::jsonb, NULL, 'seed:plan-17.2', 'OSM planet extract as a local file, internal use only.'),
  ('seed:native:osm-overpass', NULL, 'native:osm-overpass', 'refused', NULL, NULL, '[]'::jsonb, NULL, 'seed:plan-17.2', 'Public Overpass is refused.'),
  ('seed:native:osm-nominatim', NULL, 'native:osm-nominatim', 'refused', NULL, NULL, '[]'::jsonb, NULL, 'seed:plan-17.2', 'Public Nominatim is refused.'),
  ('seed:native:brave-search', NULL, 'native:brave-search', 'refused', NULL, NULL, '[]'::jsonb, NULL, 'seed:plan-17.2', 'Storage barred.'),
  ('seed:native:opencorporates', NULL, 'native:opencorporates', 'refused', NULL, NULL, '[]'::jsonb, NULL, 'seed:plan-17.2', 'Free tier not for companies.'),
  ('seed:native:bing', NULL, 'native:bing', 'refused', NULL, NULL, '[]'::jsonb, NULL, 'seed:plan-17.2', 'Bing search API retired 2025-08-11.'),
  ('seed:native:common-crawl', NULL, 'native:common-crawl', 'refused', NULL, NULL, '[]'::jsonb, NULL, 'seed:plan-17.2', 'Terms of use bar harvesting personal information.'),
  ('seed:native:brabys', NULL, 'native:brabys', 'refused', NULL, NULL, '[]'::jsonb, NULL, 'seed:plan-17.2', 'robots block.'),
  ('seed:native:saica-directory', NULL, 'native:saica-directory', 'refused', NULL, NULL, '[]'::jsonb, NULL, 'seed:plan-17.2', 'Dataset crawlers are disallowed.'),
  ('seed:native:yellow-pages-za', NULL, 'native:yellow-pages-za', 'refused', NULL, NULL, '[]'::jsonb, NULL, 'seed:plan-17.2', 'Refused until terms are read: spike N-S5.'),
  ('seed:native:sacci', NULL, 'native:sacci', 'refused', NULL, NULL, '[]'::jsonb, NULL, 'seed:plan-17.2', 'Refused until terms are read: spike N-S5.'),
  ('seed:native:cape-chamber', NULL, 'native:cape-chamber', 'refused', NULL, NULL, '[]'::jsonb, NULL, 'seed:plan-17.2', 'Refused until terms are read: spike N-S5.'),
  ('seed:native:ecsa', NULL, 'native:ecsa', 'refused', NULL, NULL, '[]'::jsonb, NULL, 'seed:plan-17.2', 'Refused until terms are read: spike N-S5.'),
  ('seed:native:jcci', NULL, 'native:jcci', 'refused', NULL, NULL, '[]'::jsonb, NULL, 'seed:plan-17.2', 'Refused until terms are read: spike N-S5.'),
  ('seed:native:linkedin', NULL, 'native:linkedin', 'refused', NULL, NULL, '[]'::jsonb, NULL, 'seed:plan-17.2', 'Refused permanently (plan section 10).'),
  ('seed:native:social-network', NULL, 'native:social-network', 'refused', NULL, NULL, '[]'::jsonb, NULL, 'seed:plan-17.2', 'Any social network: refused permanently (plan section 10).')
ON CONFLICT DO NOTHING;
