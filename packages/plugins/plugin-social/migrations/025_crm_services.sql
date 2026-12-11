-- Client service gating (PAR-18735): project CRM client_profiles.services onto crm_companies
-- so Social refuses client work unless "social" is explicitly enabled on the client profile.
-- Additive: older code ignores the column; null/empty fails closed (service off by default).
ALTER TABLE plugin_social_e70c4e79f2.crm_companies ADD COLUMN IF NOT EXISTS services jsonb;
