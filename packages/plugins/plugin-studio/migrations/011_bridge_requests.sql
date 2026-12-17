ALTER TABLE plugin_studio_e414325bb6.generations
  ADD COLUMN bridge_request_id text,
  ADD COLUMN link_target_type text,
  ADD COLUMN link_target_id text;

CREATE UNIQUE INDEX generations_bridge_request ON plugin_studio_e414325bb6.generations (company_id, bridge_request_id) WHERE bridge_request_id IS NOT NULL;
