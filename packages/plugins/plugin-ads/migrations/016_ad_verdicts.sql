-- The seven-day verdict per ad (PAR-22254, spec PAR-22197 section 4).
-- ad_verdicts: one row per ad and window, written once and never changed. cost_per_lead_minor is empty without leads; leads is empty when the
-- answer from Meta has no mapping for the event of the campaign.
-- ad_verdict_runs: where the campaign of each brief is (one run per brief), so a retry finishes the same run, and how many days its ad read has failed.
-- Additive: older code ignores these tables. Undo: revert the code, the tables stay unused (drop them once no newer code runs).
CREATE TABLE plugin_ads_caac8387d2.ad_verdict_runs (
  brief_id text PRIMARY KEY,
  company_id text NOT NULL,
  scope_key text NOT NULL,
  account_id text NOT NULL REFERENCES plugin_ads_caac8387d2.ad_accounts (id),
  campaign_external_id text NOT NULL,
  status text NOT NULL DEFAULT 'open',
  claimed_at timestamptz,
  failed_since date,
  failed_on date,
  failed_days integer NOT NULL DEFAULT 0,
  last_error text,
  issue_id text,
  learning_id text,
  finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ad_verdict_runs_brief FOREIGN KEY (company_id, scope_key, brief_id) REFERENCES plugin_ads_caac8387d2.ad_briefs (company_id, scope_key, id),
  CONSTRAINT ad_verdict_runs_status CHECK (status IN ('open', 'judging', 'done'))
);

CREATE TABLE plugin_ads_caac8387d2.ad_verdicts (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  scope_key text NOT NULL,
  brief_id text NOT NULL,
  account_id text NOT NULL REFERENCES plugin_ads_caac8387d2.ad_accounts (id),
  campaign_external_id text NOT NULL,
  ad_external_id text NOT NULL,
  ad_name text NOT NULL,
  window_start date NOT NULL,
  window_end date NOT NULL,
  event text NOT NULL,
  verdict text NOT NULL,
  winner boolean NOT NULL DEFAULT false,
  reason text NOT NULL,
  spend_minor bigint NOT NULL,
  impressions bigint NOT NULL,
  clicks bigint NOT NULL,
  leads numeric(14, 2),
  cost_per_lead_minor bigint,
  frequency numeric(8, 3) NOT NULL,
  currency text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ad_verdicts_brief FOREIGN KEY (company_id, scope_key, brief_id) REFERENCES plugin_ads_caac8387d2.ad_briefs (company_id, scope_key, id),
  CONSTRAINT ad_verdicts_verdict CHECK (verdict IN ('too_little_data', 'remake', 'pause', 'keep')),
  CONSTRAINT ad_verdicts_winner CHECK (NOT winner OR verdict = 'keep'),
  CONSTRAINT ad_verdicts_once UNIQUE (account_id, ad_external_id, window_start)
);

CREATE INDEX ad_verdicts_of_brief ON plugin_ads_caac8387d2.ad_verdicts (company_id, scope_key, brief_id);
