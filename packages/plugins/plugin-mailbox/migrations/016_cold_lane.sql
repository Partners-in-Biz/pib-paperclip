CREATE TABLE plugin_mailbox_319145c88b.cold_mailboxes (
  id text PRIMARY KEY,
  company_id text NOT NULL,
  address text NOT NULL,
  account_id text REFERENCES plugin_mailbox_319145c88b.accounts (id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'active',
  ceiling integer NOT NULL DEFAULT 25,
  pause_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cold_mailboxes_company_id UNIQUE (company_id, id),
  CONSTRAINT cold_mailboxes_company_address UNIQUE (company_id, address),
  CONSTRAINT cold_mailboxes_address CHECK (address = lower(btrim(address)) AND address <> ''),
  CONSTRAINT cold_mailboxes_status CHECK (status IN ('active', 'paused', 'removed')),
  CONSTRAINT cold_mailboxes_ceiling CHECK (ceiling BETWEEN 1 AND 25)
);

CREATE UNIQUE INDEX cold_mailboxes_account ON plugin_mailbox_319145c88b.cold_mailboxes (account_id) WHERE account_id IS NOT NULL;

CREATE TABLE plugin_mailbox_319145c88b.cold_assignments (
  company_id text NOT NULL,
  enrollment_id text NOT NULL,
  mailbox_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, enrollment_id),
  CONSTRAINT cold_assignments_mailbox FOREIGN KEY (company_id, mailbox_id) REFERENCES plugin_mailbox_319145c88b.cold_mailboxes (company_id, id)
);

CREATE TABLE plugin_mailbox_319145c88b.cold_sends (
  company_id text NOT NULL,
  mailbox_id text NOT NULL,
  lane_day text NOT NULL,
  slot integer NOT NULL,
  send_key text NOT NULL,
  enrollment_id text NOT NULL,
  campaign_id text NOT NULL,
  step_kind text NOT NULL,
  reserved_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (mailbox_id, lane_day, slot),
  CONSTRAINT cold_sends_mailbox FOREIGN KEY (company_id, mailbox_id) REFERENCES plugin_mailbox_319145c88b.cold_mailboxes (company_id, id),
  CONSTRAINT cold_sends_key_day UNIQUE (company_id, send_key, lane_day),
  CONSTRAINT cold_sends_day CHECK (lane_day ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'),
  CONSTRAINT cold_sends_slot CHECK (slot BETWEEN 1 AND 25),
  CONSTRAINT cold_sends_step CHECK (step_kind IN ('first', 'follow_up'))
);

CREATE INDEX cold_sends_campaign_day ON plugin_mailbox_319145c88b.cold_sends (company_id, campaign_id, lane_day);
