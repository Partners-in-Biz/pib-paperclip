# Mailbox changelog

## 0.26.0

- Lane mailbox connection (PAR-22544): on the Mailboxes tab, under Cold sending lane, a company owner or admin connects, edits and disconnects a mailbox on its own SMTP and IMAP server. Agents, run tokens and other members are refused. Both servers are signed in to before anything is saved; only ports 587 and 993, never a private address, and the connection goes to the address that was checked. The password is asked again for every change, sealed in `lane_credentials` with its own key purpose, and removed on disconnect and on delete. New libraries: `nodemailer` and `imapflow`. **Every new lane mailbox now starts paused** (also with `mailbox.cold-lane-add`); only a person resumes it. No migration, no new capability. No mail is sent or read over these connections yet, and a live cold send is still refused. Rollback: disconnect the lane mailboxes first, then reinstall 0.25.0, which does not know the `imap` provider.

## 0.25.0

- Lane connection, schema only (PAR-22543): migration `018_lane_connection.sql` adds `lane_credentials` (server, username, sealed password and a login stop with time and reason) and `lane_cursors` (`UIDVALIDITY` and last UID per account and folder), plus `send_requests.handed_over_at` and `messages.provider_message_key`, unique per account. No code reads or writes them yet, so nothing changes in behaviour and live cold email stays refused. **Stop-first** release (new migration). The database refuses any port but 587 and 993, a row that points to another company's account, and a provider key beside a Gmail id. Removing an account removes its credentials and cursors, also in 0.24.0. Rollback: reinstall 0.24.0; the tables and columns stay unused.

## 0.24.0

- Cold lane state (PAR-22271, kit 0.59.0): new event `mail.cold-lane.state` says whether the lane can take an email now, what sends it, and the health of each lane domain. Sent when a lane mailbox is added, paused, resumed or removed, when dry run is switched, after a stored domain check (the daily job, `check-sender-domain` or the Check button) and every hour; only for a company with a lane mailbox. A lane that cannot be read is announced closed. The domain of a lane mailbox is now checked daily even when the mailbox has no account yet. No migration, no new capability. A live cold send is still refused: nothing registers a live transport. Rollback: reinstall 0.23.1; Campaigns closes the lane by itself 24 hours after the last event.

## 0.23.1

- A sent cold email now records its Message-ID and answers with the lane mailbox as `replyTo` (PAR-22270). A reply is linked to its send by In-Reply-To even from another address, and Campaigns can match it by the mailbox it arrived at. Live cold mail is still refused. No migration, no new capability: hot deploy. Rollback: reinstall 0.23.0.

## 0.23.0

- Cold send path (PAR-22268). A request with `cold: true` is handled by `src/cold-send.ts` before any other sender is chosen. It goes out only from a lane mailbox, while the window is open in all of the lead's zones, under the mailbox's cap and the campaign's `dailyCap` (first steps only). First steps go to the active mailbox with the fewest sends that day; every later step stays on that mailbox. Follow-ups due that day are held back from first steps. When it cannot go yet the answer is `failed`, `permanent: false`, with `retryAt`, and nothing is reserved or stored. **Only the mock outbox of a dry-run company is a transport: a live cold email is still refused (`COLD_REFUSED`).** A dry-run cold request without `coldSend` is now refused too. The board's Retry is refused for cold mail. The lane is the company's own, so a cold request for a client is refused for good.
- Migration `017_cold_campaign_start.sql`: `cold_sends.campaign_start`, unique per company, campaign and lane day, so parallel first steps on different mailboxes cannot pass `dailyCap`. **Stop-first** release (new migration). Rollback: reinstall 0.22.0; the column stays, empty for its rows.

## 0.22.0

- Cold lane panel on the Mailboxes tab (PAR-22269): each lane mailbox with status, sent today against today's cap, ramp day and pause reason, with Pause and Resume. A lane mailbox is no longer offered in New draft, in the agent access pickers, or for all module mail or a client; lane mail has no Reply, Reply all or Forward, and a lane draft cannot be sent. The account view returns `cold_lane`. No migration, no new action or capability: hot deploy. Rollback: reinstall 0.21.0.

## 0.21.0

- Cold sending lane, mailboxes and slots (PAR-22264). New person-only actions `mailbox.cold-lane-add`, `-pause`, `-resume`, `-remove` and `-ceiling`, each written to the activity log, and the read `mailbox.cold-lane`. `reserveColdSlot` gives a send slot: 10 a day for the first 5 sending days, then 15, 20 and 25, never above the mailbox's ceiling; the ramp starts again after 14 days without a send; sends on one mailbox are at least 5 minutes apart. Three hard bounces in 7 days pause the mailbox. **Nothing calls `reserveColdSlot` yet and nothing here sends: live cold email stays refused.** A lane mailbox is never the default account, a normal campaign's sender, a draft sender or a delegated mailbox. A reply to one opens a task that hands it to a person, who answers from Gmail. New capability `activity.log.write`: **stop-first** release. No migration. Rollback: reinstall 0.20.1; pause or disconnect lane accounts first, because 0.20.1 treats them as ordinary accounts.

## 0.20.0

- Cold sending lane, schema only (PAR-22263): migration `016_cold_lane.sql` adds `cold_mailboxes`, `cold_assignments` and `cold_sends`. No code reads or writes them yet, so nothing changes in behaviour and live cold email stays refused. **Stop-first** release (new migration). `lane_day` is text, `YYYY-MM-DD`, the calendar day in Africa/Johannesburg. The database refuses a slot or ceiling above 25, a second lane mailbox for the same address or account, one send key taking two slots on one day, and an assignment or send that points to another company's mailbox. Removing a Gmail account clears `account_id` and keeps the lane rows. Rollback: reinstall 0.19.1; the tables stay unused.

## 0.19.1

- The sidebar row now calls `useGroupedNav(key, context.companyId)`, so it reads `ui-contributions` for the viewed company like the Cockpit group (PAR-21665, follows PAR-21663). It no longer double-shows next to the group when Cockpit is restricted in another company. Source-guard spec `tests/ui-contributions-company.spec.ts`. UI-only; no migration. Rollback: deploy 0.19.0.

## 0.19.0

- Gemini Decisions spend rollup (PAR-21483 T3a, PAR-21590), kit 0.53.0: new nightly job `decisions-spend-rollup` (`15 1 * * *`) writes the Mailbox's Decisions spend per company and UTC day to the finance ledger as one `inference_charge` (key `decisions:<plugin>:<company>:<day>:<seq>`, biller google, `estimated`, an upper bound). New capability `finance.events.create` (stop-first release). New company setting `decisionsRollupEnabled` (default on) stops it at once. The first run per company backfills from the 1st of the previous month. No migration.

## 0.18.1

- Gemini Decisions spend cap (PAR-17829 T2b, PAR-21287) on mail triage: USD 1.50 a UTC month and USD 0.15 a UTC day, kit counter `gemini-decisions-spend` in the plugin's own state, instance-wide. Every attempt reserves its worst case before the request and settles from `usage` after it. Over the cap there is no request, the caller keeps its existing fallback, and one warn line a UTC day says the cap refused a call. Caps only go down or are added; nothing here adds spend.
