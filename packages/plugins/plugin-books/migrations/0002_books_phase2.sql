-- Phase 2 schema for PiB Books: rank tracking, pib-browser KDP draft staging, and Amazon Ads bridge.
-- Keep SQL comments free of apostrophes to satisfy host migration rules.

ALTER TABLE plugin_books_f36bbbb46a.kdp_connector_config
  ADD COLUMN IF NOT EXISTS research_api_key_ref text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS amazon_ads_client_id text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS amazon_ads_refresh_token_ref text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS amazon_ads_region text NOT NULL DEFAULT 'NA',
  ADD COLUMN IF NOT EXISTS auto_rank_sync boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS plugin_books_f36bbbb46a.book_rank_snapshots (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  book_id text,
  asin text NOT NULL,
  marketplace text NOT NULL DEFAULT 'US',
  bsr integer,
  category_rank integer,
  category_name text NOT NULL DEFAULT '',
  rating numeric(3, 2),
  review_count integer NOT NULL DEFAULT 0,
  price_cents integer,
  est_daily_units numeric(8, 2) NOT NULL DEFAULT 0,
  source text NOT NULL DEFAULT 'manual',
  captured_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rank_snapshots_book_idx ON plugin_books_f36bbbb46a.book_rank_snapshots (company_id, book_id, captured_at DESC);
CREATE INDEX IF NOT EXISTS rank_snapshots_asin_idx ON plugin_books_f36bbbb46a.book_rank_snapshots (company_id, asin, captured_at DESC);

CREATE TABLE IF NOT EXISTS plugin_books_f36bbbb46a.kdp_draft_runs (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  book_id text NOT NULL,
  edition text NOT NULL DEFAULT 'paperback',
  status text NOT NULL DEFAULT 'planned',
  preflight_ready boolean NOT NULL DEFAULT false,
  stop_before_publish boolean NOT NULL DEFAULT true,
  kdp_url text NOT NULL DEFAULT '',
  runbook jsonb NOT NULL DEFAULT '{}'::jsonb,
  evidence_paths jsonb NOT NULL DEFAULT '[]'::jsonb,
  notes text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS kdp_draft_runs_company_idx ON plugin_books_f36bbbb46a.kdp_draft_runs (company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS kdp_draft_runs_book_idx ON plugin_books_f36bbbb46a.kdp_draft_runs (company_id, book_id, created_at DESC);

CREATE TABLE IF NOT EXISTS plugin_books_f36bbbb46a.amazon_ad_campaigns (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  book_id text,
  asin text NOT NULL DEFAULT '',
  profile_id text NOT NULL DEFAULT '',
  external_campaign_id text NOT NULL DEFAULT '',
  name text NOT NULL,
  ad_type text NOT NULL DEFAULT 'sponsored_products',
  targeting_type text NOT NULL DEFAULT 'auto',
  state text NOT NULL DEFAULT 'paused',
  daily_budget_cents integer NOT NULL DEFAULT 500,
  impressions integer NOT NULL DEFAULT 0,
  clicks integer NOT NULL DEFAULT 0,
  spend_cents integer NOT NULL DEFAULT 0,
  sales_cents integer NOT NULL DEFAULT 0,
  orders integer NOT NULL DEFAULT 0,
  kenp_read integer NOT NULL DEFAULT 0,
  currency text NOT NULL DEFAULT 'USD',
  source text NOT NULL DEFAULT 'csv_import',
  last_synced_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS amazon_ads_company_idx ON plugin_books_f36bbbb46a.amazon_ad_campaigns (company_id, last_synced_at DESC);
CREATE INDEX IF NOT EXISTS amazon_ads_book_idx ON plugin_books_f36bbbb46a.amazon_ad_campaigns (company_id, book_id);

CREATE TABLE IF NOT EXISTS plugin_books_f36bbbb46a.amazon_ad_proposals (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  book_id text,
  campaign_id text,
  kind text NOT NULL,
  title text NOT NULL,
  rationale text NOT NULL DEFAULT '',
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'in_review',
  decided_by text,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS amazon_ad_proposals_company_idx ON plugin_books_f36bbbb46a.amazon_ad_proposals (company_id, status, created_at DESC);
