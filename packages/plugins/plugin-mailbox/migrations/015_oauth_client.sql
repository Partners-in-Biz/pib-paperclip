-- 0.14.0 (PAR-20329 T1): the Google OAuth client each Gmail mailbox was connected with.
-- oauth_client NULL is the legacy shared client; internal is the internal-use project; agent is the agent-marked client.
-- last_good_sync_at is written after each complete sync (the MCP sync gap alarm reads it).
-- The message status list gains handed_to_gmail: a draft handed to Gmail on an agent-client mailbox.
-- The status list is replaced by dropping and re-adding the constraint, never by editing 001.
-- The connect session remembers the client chosen for the address, so the callback uses the same one.
-- Additive only. Rollback: revert the plugin. Old code ignores the new columns and refreshes every row on the legacy client,
-- so a mailbox already reconnected on a new client must reconnect again.
ALTER TABLE plugin_mailbox_319145c88b.accounts
  ADD COLUMN oauth_client text,
  ADD COLUMN last_good_sync_at timestamptz,
  ADD CONSTRAINT accounts_oauth_client CHECK (oauth_client IN ('internal', 'agent'));

ALTER TABLE plugin_mailbox_319145c88b.oauth_sessions
  ADD COLUMN oauth_client text,
  ADD CONSTRAINT oauth_sessions_oauth_client CHECK (oauth_client IN ('internal', 'agent'));

ALTER TABLE plugin_mailbox_319145c88b.messages DROP CONSTRAINT messages_status;

ALTER TABLE plugin_mailbox_319145c88b.messages
  ADD CONSTRAINT messages_status CHECK (status IN ('synced', 'draft', 'queued', 'sent', 'handed_to_gmail'));
