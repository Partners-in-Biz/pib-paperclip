ALTER TABLE plugin_mailbox_319145c88b.cold_sends
  ADD COLUMN campaign_start integer,
  ADD CONSTRAINT cold_sends_campaign_start CHECK (campaign_start IS NULL OR (step_kind = 'first' AND campaign_start >= 1));

CREATE UNIQUE INDEX cold_sends_campaign_start_day ON plugin_mailbox_319145c88b.cold_sends (company_id, campaign_id, lane_day, campaign_start) WHERE campaign_start IS NOT NULL;
