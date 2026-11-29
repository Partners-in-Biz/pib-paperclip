-- Canvas A3 (PAR-15441, plan PAR-15423 rev 3 ticket A3, Marcus PAR-15438 Q2): board chat writes an agent
-- grant with source 'chat' on the owner's personal board. This only widens the CHECK; no row changes.
-- Undo (revoke the chat rows first; old code reads them without error, plan F17):
--   UPDATE planning_canvas_agent_grants SET revoked_at = now() WHERE source = 'chat' AND revoked_at IS NULL;
--   DELETE FROM planning_canvas_agent_grants WHERE source = 'chat';
--   ALTER TABLE planning_canvas_agent_grants DROP CONSTRAINT planning_canvas_agent_grants_source_check;
--   ALTER TABLE planning_canvas_agent_grants ADD CONSTRAINT planning_canvas_agent_grants_source_check CHECK (source IN ('mention', 'handoff'));
ALTER TABLE "planning_canvas_agent_grants" DROP CONSTRAINT IF EXISTS "planning_canvas_agent_grants_source_check";--> statement-breakpoint
ALTER TABLE "planning_canvas_agent_grants" ADD CONSTRAINT "planning_canvas_agent_grants_source_check" CHECK ("source" IN ('mention', 'handoff', 'chat'));
