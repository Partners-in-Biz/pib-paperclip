-- PAR-15830 (plan PAR-15826 rev 2): campaign_merge_values, the per-contact values of a campaign own merge fields such as {{offer_code}}.
-- One row per campaign, field and email (lower-cased). A field is declared on a campaign when it has at least one row.
-- Personal data: erased and exported with the person (privacy.ts), hence the index on company and email.
-- Never edit this file once it may have run: add the next number.
-- New table and index only: nothing the previous version reads or writes changes.
-- Rollback: pause every active campaign whose steps use a field held here, then the previous version. This table stays unused.

CREATE TABLE plugin_campaigns_d355219713.campaign_merge_values (
  company_id text NOT NULL,
  campaign_id text NOT NULL REFERENCES plugin_campaigns_d355219713.campaigns (id),
  field_key text NOT NULL,
  email text NOT NULL,
  value text NOT NULL,
  set_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (campaign_id, field_key, email),
  CONSTRAINT campaign_merge_values_key CHECK (field_key ~ '^[a-z][a-z0-9_]{0,39}$'),
  CONSTRAINT campaign_merge_values_value CHECK (char_length(value) BETWEEN 1 AND 200)
);

CREATE INDEX campaign_merge_values_person ON plugin_campaigns_d355219713.campaign_merge_values (company_id, email);
