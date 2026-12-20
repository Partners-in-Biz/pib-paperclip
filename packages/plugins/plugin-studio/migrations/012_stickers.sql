-- Stickers (PAR-21344): a cut-out picture with alpha is an ordinary asset tagged 'sticker'; a generation can ask for the
-- cut-out after its provider result is stored.
ALTER TABLE plugin_studio_e414325bb6.assets ADD COLUMN tags text[] NOT NULL DEFAULT '{}';
CREATE INDEX assets_tags ON plugin_studio_e414325bb6.assets USING gin (tags);
ALTER TABLE plugin_studio_e414325bb6.generations ADD COLUMN sticker boolean NOT NULL DEFAULT false;
