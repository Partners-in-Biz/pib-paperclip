-- Client service gating (PAR-18735): project CRM client_profiles.services onto crm_companies
-- so SEO refuses client work unless "seo" is explicitly enabled on the client profile.
-- Additive: older code ignores the column; null/empty fails closed (service off by default).
ALTER TABLE plugin_seo_8099f8879a.crm_companies ADD COLUMN IF NOT EXISTS services jsonb;
