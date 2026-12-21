-- 0.48.0 (PAR-21595, PAR-21483 T6): ad spend per Paid-ads scope per day, copied from the plugin-ads event `ads.spend.daily`
-- (a plugin cannot read the tables of another plugin). One row per scope, day and currency holding the full spend of the day, so a
-- restated day replaces the value. as_of is when Ads read it: an older event that arrives late never overwrites a newer one.
-- scope_key: own, company:<crm id> or contact:<crm id>. Client money (company:, contact:) is pass-through and never a cost.
-- Additive (stop-first: new table). Rollback: the previous version ignores the table; it can be dropped.
CREATE TABLE IF NOT EXISTS plugin_cockpit_b8a99e8b16.client_ad_spend (
  company_id text NOT NULL,
  scope_key text NOT NULL,
  day date NOT NULL,
  currency text NOT NULL,
  spend_minor bigint NOT NULL,
  as_of timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, scope_key, day, currency)
);

CREATE INDEX IF NOT EXISTS client_ad_spend_day ON plugin_cockpit_b8a99e8b16.client_ad_spend (company_id, day);
