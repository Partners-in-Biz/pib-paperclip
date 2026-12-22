-- Ad briefs, their sources, and what each client taught us (PAR-22251, spec PAR-22197 section 2).
-- Every row carries company_id and scope_key (own, company:<id> or contact:<id>). A source points at its brief by
-- (company, scope, brief), so a source can never sit under the brief of another client.
-- Additive: older code ignores these tables. Undo: revert the code, the tables stay unused (drop them once no newer code runs).
CREATE TABLE plugin_ads_caac8387d2.ad_briefs (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  scope_key text NOT NULL,
  title text NOT NULL,
  goal text NOT NULL,
  account_id text REFERENCES plugin_ads_caac8387d2.ad_accounts (id),
  inputs jsonb NOT NULL DEFAULT '{}',
  angles jsonb NOT NULL DEFAULT '[]',
  draft_ads jsonb NOT NULL DEFAULT '[]',
  learnings jsonb NOT NULL DEFAULT '[]',
  status text NOT NULL DEFAULT 'draft',
  proposal_id text,
  campaign_external_id text,
  revision integer NOT NULL DEFAULT 1,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ad_briefs_status CHECK (status IN ('draft', 'proposed', 'built', 'archived')),
  CONSTRAINT ad_briefs_scope UNIQUE (company_id, scope_key, id)
);

CREATE INDEX ad_briefs_recent ON plugin_ads_caac8387d2.ad_briefs (company_id, scope_key, created_at DESC);

CREATE TABLE plugin_ads_caac8387d2.brief_sources (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  scope_key text NOT NULL,
  brief_id text NOT NULL,
  type text NOT NULL,
  state text NOT NULL,
  claim text,
  note text,
  link text,
  seen_on date,
  reason text,
  added_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT brief_sources_brief FOREIGN KEY (company_id, scope_key, brief_id) REFERENCES plugin_ads_caac8387d2.ad_briefs (company_id, scope_key, id),
  CONSTRAINT brief_sources_type CHECK (type IN ('buyer_question', 'competitor_ad', 'own_material')),
  CONSTRAINT brief_sources_state CHECK (
    (state = 'checked' AND link IS NOT NULL AND link LIKE 'https://%' AND seen_on IS NOT NULL AND reason IS NULL AND (claim IS NOT NULL OR note IS NOT NULL))
    OR (state = 'not_checked' AND reason IS NOT NULL AND claim IS NULL AND note IS NULL AND seen_on IS NULL)
  ),
  CONSTRAINT brief_sources_competitor CHECK (type <> 'competitor_ad' OR claim IS NULL),
  CONSTRAINT brief_sources_note CHECK (note IS NULL OR char_length(note) <= 500)
);

CREATE INDEX brief_sources_of_brief ON plugin_ads_caac8387d2.brief_sources (company_id, scope_key, brief_id);

CREATE TABLE plugin_ads_caac8387d2.ad_learnings (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  scope_key text NOT NULL,
  kind text NOT NULL,
  text text NOT NULL,
  evidence jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'active',
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  removed_by text,
  removed_at timestamptz,
  CONSTRAINT ad_learnings_kind CHECK (kind IN ('winner', 'preference')),
  CONSTRAINT ad_learnings_status CHECK (status IN ('active', 'removed'))
);

CREATE INDEX ad_learnings_active ON plugin_ads_caac8387d2.ad_learnings (company_id, scope_key) WHERE status = 'active';

-- The same preference said twice for one client is kept once.
CREATE UNIQUE INDEX ad_learnings_one_preference ON plugin_ads_caac8387d2.ad_learnings (company_id, scope_key, md5(lower(text))) WHERE status = 'active' AND kind = 'preference';
