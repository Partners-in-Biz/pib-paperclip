-- 0.56.0: AI-traffic growth engine (weekly GEO cadence, Growth Scout, video repurpose hint,
-- ongoing listicle/citation outreach ledger, and daily trend/tool scout ideas).
-- Additive: older code ignores the new columns and tables. Rollback: leave them in place.

ALTER TABLE plugin_seo_8099f8879a.sprints
  ADD COLUMN IF NOT EXISTS geo_weekly_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS growth_scout_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS video_repurpose_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS competitor_urls jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS outreach_max_auto_usd integer NOT NULL DEFAULT 0;

ALTER TABLE plugin_seo_8099f8879a.company_switches
  ADD COLUMN IF NOT EXISTS geo_weekly_default boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS growth_scout_default boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS video_repurpose_default boolean NOT NULL DEFAULT false;

CREATE TABLE plugin_seo_8099f8879a.outreach_targets (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  sprint_id text NOT NULL REFERENCES plugin_seo_8099f8879a.sprints(id) ON DELETE CASCADE,
  client_kind text,
  client_ref text,
  target_url text NOT NULL,
  host_domain text NOT NULL,
  query_source text,
  current_position integer,
  target_position integer NOT NULL DEFAULT 1,
  domain_rating integer,
  contact_email text,
  contact_name text,
  offer_type text NOT NULL DEFAULT 'editorial',
  status text NOT NULL DEFAULT 'found',
  quoted_amount_minor integer,
  quoted_currency text,
  campaign_id text,
  mailbox_thread_id text,
  decide_ask_id text,
  verified_live_at timestamptz,
  verified_anchor_url text,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS outreach_targets_sprint_url_uq
  ON plugin_seo_8099f8879a.outreach_targets (company_id, sprint_id, target_url);

CREATE INDEX IF NOT EXISTS outreach_targets_sprint_status_idx
  ON plugin_seo_8099f8879a.outreach_targets (company_id, sprint_id, status);

CREATE TABLE plugin_seo_8099f8879a.scout_ideas (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  sprint_id text NOT NULL REFERENCES plugin_seo_8099f8879a.sprints(id) ON DELETE CASCADE,
  client_kind text,
  client_ref text,
  batch_date date NOT NULL,
  kind text NOT NULL,
  title text NOT NULL,
  target_keyword text,
  rationale text NOT NULL,
  source_urls jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'proposed',
  decide_ask_id text,
  build_issue_id text,
  live_url text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS scout_ideas_sprint_date_idx
  ON plugin_seo_8099f8879a.scout_ideas (company_id, sprint_id, batch_date DESC);
