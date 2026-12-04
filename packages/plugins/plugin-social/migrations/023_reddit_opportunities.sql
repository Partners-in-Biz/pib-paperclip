-- 0.21.0: Per-scope Reddit watch rules and discovered thread opportunities (own org or CRM client).
-- Additive: older code ignores these tables. Rollback: leave them in place.

CREATE TABLE plugin_social_e70c4e79f2.reddit_watch_rules (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  client_kind text,
  client_ref text,
  scope_key text NOT NULL,
  enabled boolean NOT NULL DEFAULT false,
  account_id text,
  subreddits jsonb NOT NULL DEFAULT '[]'::jsonb,
  keywords jsonb NOT NULL DEFAULT '[]'::jsonb,
  product_pitch text,
  max_drafts_per_day integer NOT NULL DEFAULT 3,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS reddit_watch_rules_scope_uq
  ON plugin_social_e70c4e79f2.reddit_watch_rules (company_id, scope_key);

CREATE TABLE plugin_social_e70c4e79f2.reddit_opportunities (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  client_kind text,
  client_ref text,
  scope_key text NOT NULL,
  thing_id text NOT NULL,
  subreddit text NOT NULL,
  thread_url text NOT NULL,
  title text NOT NULL,
  snippet text,
  source text NOT NULL DEFAULT 'reddit_search',
  google_query text,
  google_position integer,
  match_score integer NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'new',
  post_id text,
  discovered_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS reddit_opportunities_scope_thing_uq
  ON plugin_social_e70c4e79f2.reddit_opportunities (company_id, scope_key, thing_id);

CREATE INDEX IF NOT EXISTS reddit_opportunities_scope_status_idx
  ON plugin_social_e70c4e79f2.reddit_opportunities (company_id, scope_key, status, match_score DESC);
