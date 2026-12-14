ALTER TABLE plugin_crm_832258244c.lead_sources DROP CONSTRAINT IF EXISTS lead_sources_intake;

ALTER TABLE plugin_crm_832258244c.lead_sources ADD CONSTRAINT lead_sources_intake CHECK (intake IN ('lead', 'issue', 'newsletter', 'signup'));
