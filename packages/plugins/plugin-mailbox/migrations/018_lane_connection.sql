ALTER TABLE plugin_mailbox_319145c88b.accounts
  ADD CONSTRAINT accounts_company_id UNIQUE (company_id, id);

CREATE TABLE plugin_mailbox_319145c88b.lane_credentials (
  company_id text NOT NULL,
  account_id text NOT NULL,
  smtp_host text NOT NULL,
  smtp_port integer NOT NULL DEFAULT 587,
  imap_host text NOT NULL,
  imap_port integer NOT NULL DEFAULT 993,
  username text NOT NULL,
  secret_sealed text,
  login_stopped_at timestamptz,
  login_stop_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id),
  CONSTRAINT lane_credentials_account FOREIGN KEY (company_id, account_id) REFERENCES plugin_mailbox_319145c88b.accounts (company_id, id) ON DELETE CASCADE,
  CONSTRAINT lane_credentials_ports CHECK (smtp_port = 587 AND imap_port = 993),
  CONSTRAINT lane_credentials_filled CHECK (smtp_host <> '' AND imap_host <> '' AND username <> '' AND secret_sealed <> ''),
  CONSTRAINT lane_credentials_login_stop CHECK ((login_stopped_at IS NULL) = (login_stop_reason IS NULL) AND login_stop_reason <> '')
);

CREATE TABLE plugin_mailbox_319145c88b.lane_cursors (
  company_id text NOT NULL,
  account_id text NOT NULL,
  folder text NOT NULL,
  uid_validity bigint NOT NULL,
  last_uid bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (account_id, folder),
  CONSTRAINT lane_cursors_account FOREIGN KEY (company_id, account_id) REFERENCES plugin_mailbox_319145c88b.accounts (company_id, id) ON DELETE CASCADE,
  CONSTRAINT lane_cursors_folder CHECK (folder <> ''),
  CONSTRAINT lane_cursors_uids CHECK (uid_validity BETWEEN 1 AND 4294967295 AND last_uid BETWEEN 0 AND 4294967295)
);

ALTER TABLE plugin_mailbox_319145c88b.send_requests
  ADD COLUMN handed_over_at timestamptz;

ALTER TABLE plugin_mailbox_319145c88b.messages
  ADD COLUMN provider_message_key text,
  ADD CONSTRAINT messages_provider_key CHECK (provider_message_key IS NULL OR (provider_message_key <> '' AND gmail_message_id IS NULL));

CREATE UNIQUE INDEX messages_account_provider_key ON plugin_mailbox_319145c88b.messages (account_id, provider_message_key) WHERE provider_message_key IS NOT NULL;
