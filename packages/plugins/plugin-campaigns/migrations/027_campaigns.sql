-- Campaigns Stage 5b (rework plan PAR-9192 revision 2, section 4 C2 and 5.3): a B version on a running campaign. Never edit this file once it may have run: add the next number.
-- Number 027: 026 is taken by the rollback patch branch (rollback/PAR-9245-campaigns-0.31.1), so this file never meets that one on a host.
-- live_from: set when a B version is added to a running campaign; it reaches only people enrolled from that moment. NULL is a B version from the draft, for everyone, as before.
-- retired_at: set by the undo; people enrolled from then on get A again, people already on B finish on B.
-- Two nullable columns only: the previous version neither names nor reads them, so its step inserts and updates run unchanged.
-- Rollback: undo every live B version added while running, then the previous version. That version treats the undone rows as live B versions again, so new people split again; to stop that first remove rows with retired_at set (people on B then get A at those steps).

ALTER TABLE plugin_campaigns_d355219713.campaign_steps
  ADD COLUMN live_from timestamptz;

ALTER TABLE plugin_campaigns_d355219713.campaign_steps
  ADD COLUMN retired_at timestamptz;
