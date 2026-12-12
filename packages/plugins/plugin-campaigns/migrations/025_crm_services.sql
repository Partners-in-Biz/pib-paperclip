-- Client service gating (PAR-18735): project CRM client_profiles.services onto crm_companies
-- so Campaigns refuses client work unless "campaigns" is explicitly enabled on the client profile.
-- Additive: older code ignores the column; null/empty fails closed (service off by default).
ALTER TABLE plugin_campaigns_d355219713.crm_companies ADD COLUMN IF NOT EXISTS services jsonb;
