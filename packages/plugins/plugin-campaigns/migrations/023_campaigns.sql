-- Campaigns Stage 5a (rework plan PAR-9192 revision 2, 5.3): campaign_changes, one record of the changes made to a campaign. Never edit this file once it may have run: add the next number.
-- One row per pause, resume, complete, mode change and declared winner, later also per B version. In Safe it will hold the proposals a person decides; in Auto it is the log.
-- proposed_by and decided_by are agent:<id>, user:<id> or auto. reason is one sentence. evidence holds the numbers the change rested on. detail says what changed, such as from and to.
-- New table and index only: nothing the previous version reads or writes changes. Its campaign deletes run only right after a failed insert, before any change exists.
-- Rollback: set every campaign in full to safe, then the previous version. This table stays unused.

CREATE TABLE plugin_campaigns_d355219713.campaign_changes (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  campaign_id text NOT NULL REFERENCES plugin_campaigns_d355219713.campaigns (id),
  kind text NOT NULL,
  state text NOT NULL,
  proposed_by text NOT NULL,
  decided_by text,
  reason text,
  evidence jsonb,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT campaign_changes_kind CHECK (kind IN ('b_version', 'winner', 'pause', 'resume', 'complete', 'mode')),
  CONSTRAINT campaign_changes_state CHECK (state IN ('proposed', 'applied', 'rejected', 'undone'))
);

CREATE INDEX campaign_changes_campaign ON plugin_campaigns_d355219713.campaign_changes (company_id, campaign_id, created_at);
