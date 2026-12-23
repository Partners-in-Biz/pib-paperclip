# Mailbox

Paperclip plugin `partnersinbiz.mailbox`. Accounts keep credential secret refs. A delegation lets an agent read or draft. Sending stays off unless that delegation says send. Since 0.6.0 a second, send-only kind of account sends through an email provider (Resend or Amazon SES, 0.7.0) as a client's own verified domain; Gmail stays the default. 0.6.1 keeps the private link in a client's signing email out of every table, keeps tracking off for such mail, and gives a person the way to lift a reputation hold. 0.7.1 lets a person work on a draft before it goes out: edit To/Cc/Bcc (searching CRM contacts), subject and text, add files, tick the Gmail signature, ask the drafting agent for a rewrite, or delete the draft with a reason the agent learns from (no migration; agents get an `update-draft` tool).

## Gmail hub (0.2.0)

The Mailbox is the company's Gmail. Every PiB plugin sends and receives mail through it: invoices, reminders and payslips go out from the connected Gmail account.

### Settings (Settings → Plugins → Mailbox, save once per company)

| Setting | Notes |
|---|---|
| `publicBaseUrl` | e.g. `https://paperclip.partnersinbiz.online`; builds the OAuth redirect URI |
| `encryptionKey` | secret ref, 16+ characters; seals the Gmail tokens (AES-256-GCM, kit crypto) |
| `google.clientId` / `google.clientSecret` | the Google Web client shared with SEO and YouTube (Gmail API enabled); secret is a secret ref |
| `jev` | TypeSafe (Jev) key for triage; empty = built-in rules |
| `labelPrefix` | default `PiB` → labels `PiB/Lead`, `PiB/POP`, `PiB/Needs reply`, … |
| `fromName` | optional display name on sent mail |
| `replyIssues` | default on: one "Reply needed" issue per thread for a known lead, client or support mail that needs a reply |
| `triageIssueAssignee` | optional agent id (or `user:<id>`) for reply issues; empty = the Account Manager, else the Operator, else the owner |
| `r2` | optional private R2 bucket for `get-attachment` links (15 minutes) |
| `sendRatePerMinute` | default 20 per Gmail account |
| `autoDelegate` | who gets read and draft (never send) on the company's own Gmail mailboxes without being asked: `operator` (default), `operator+roles` (also the Account Manager read and draft, the Bookkeeper read) or `off` |
| `domainChecks` | default on: the daily SPF, DKIM, DMARC and MX check of every sending domain |
| `dkimSelectors` | extra DKIM selectors to look for, comma separated (the usual ones are always tried) |
| `unsubscribe.secret` | secret ref, 16+ characters: with it, and once the Mailbox has proved the proxy rule works (see One-click unsubscribe), marketing mail to one recipient carries an https one-click unsubscribe link of the Mailbox's own |
| `esp.provider` | `resend` (default) or `ses` (0.7.0); the email provider to use for send-only accounts |
| `esp.enabled` | off by default; switch the email provider on (requires credentials and configuration) |
| `esp.prefer` | `gmail` (default) or `marketing`; which kinds of mail go through the provider (0.7.0: SES only; `marketing` routes Campaigns bulk and CRM sequences through SES, everything else stays on Gmail) |
| `esp.ratePerSecond` | default 4; request rate limit for the provider |
| `esp.steadyDailyCap` | default 10,000; daily recipient limit for marketing mail on a new domain after warm-up |
| `esp.defaultFrom` | default sending account address for transactional mail through the provider |
| `esp.batch` | opt-in micro-batcher (Resend only; SES has no batch) |
| `esp.apiKey` | Resend: secret ref, the API key (see 0.6.0) |
| `esp.webhookSecret` | Resend: secret ref, the webhook signing secret (see 0.6.0) |
| `esp.ses.accessKeyId` | SES: secret ref, AWS IAM access key id (0.7.0) |
| `esp.ses.secretAccessKey` | SES: secret ref, AWS IAM secret access key (0.7.0) |
| `esp.ses.region` | SES: default `eu-north-1`; AWS region for the SES account (0.7.0) |
| `esp.ses.configurationSet` | SES: configuration set name for event publishing (0.7.0) |
| `esp.ses.snsTopicArn` | SES: SNS topic ARN (`arn:aws:sns:<region>:<account>:<name>`) for bounce and complaint events (0.7.0) |

### Connect Gmail

Mailbox page → **Connect Gmail**. Scopes: `gmail.modify` (covers read and send), `openid`, `email` (`access_type=offline`, `prompt=consent`). The callback is the kit OAuth bridge page; register this redirect URI on the Google Web client (shown on the page):

`<publicBaseUrl>/_plugins/<installation uuid>/ui/oauth-callback.html`

Tokens are refreshed and re-sealed. When Google refuses the refresh the account moves to **needs reconnect** and one "Reconnect Gmail" issue opens for the person who connected it; reconnecting closes it and keeps the sync cursor.

### Sync (`sync-mailbox`, every 2 minutes)

- `users.history.list` from the stored `historyId`; without a cursor, or when Gmail says it expired (404), a resync of the last 7 days (up to 300 messages).
- Headers only (`format=metadata`); attachment names come from a parts-only partial response. Bodies and attachments are never downloaded by the job. Drafts, spam, trash and chats are skipped.
- Triage: CRM contact by sender address (the contact's CRM company when linked), CRM company by sender domain, reply to mail a plugin sent (In-Reply-To/References, then thread). Then one Jev call per new message with sender domain, subject, snippet (≤500), attachment names/types and three flags: `category` (kit `MAIL_CATEGORIES`), `urgency` (0–3), `needs_reply`, `phishing`, plus a CRM client choice when a plausible client name appears. Decisions are logged (`decisions` table) and can be corrected.
- Delivery failure notices (bounces) are linked to the send they bounced: the bounced Message-ID from the notice's part headers, the thread, then `X-Failed-Recipients`. The event's `replyTo` is that send's context and an extra `bounce: {recipients, rfcIds}` field is added.
- Emits `mail.received` (kit `MailReceived`, key `mail:<gmail id>`) for newly triaged mail and re-emits the last 30 minutes every run; consumers dedupe by key.

### Sending for other plugins

Listens to `plugin.<sender>.mail.send.requested` for every kit `MAIL_SENDERS` plugin and answers with `mail.send.result` (kit `MailSendResult`).

- `receiveOnce` by request key, plus a claim on `send_requests`, so one request is sent once; a repeat delivery re-emits the stored result.
- MIME: multipart/mixed → multipart/alternative (text + html); attachments downloaded from the given (presigned) URLs; UTF-8 headers encoded. `inReplyToMessageId` (Gmail id, Mailbox id or `<Message-ID>`) sets `threadId`, In-Reply-To and References; `threadId` alone answers the thread's newest message. Requested labels (e.g. `PiB/Invoices`, `PiB/Sequences`, `PiB/Campaigns`) are created and added.
- A retry first looks the message up by its Message-ID, so an attempt Gmail accepted is not sent twice.
- Over the rate, Gmail down or the account needs reconnecting: nothing is stored and the sender's outbox retries. No connected account, a bad address, an expired attachment link or a message Gmail refuses: `failed` with `permanent: true`. The Sent tab retries by hand.

## 0.19.0: Gemini Decisions spend in the finance ledger (PAR-21590, PAR-21483 T3a)

- New nightly job `decisions-spend-rollup` (`15 1 * * *`): the Mailbox's Gemini Decisions spend counter for each company and UTC day goes to the finance ledger as one `inference_charge` per change (key `decisions:partnersinbiz.mailbox:<company>:<day>:<seq>`, biller google, `estimated`). The amount is an upper bound: a call Google reports no usage for counts at its worst case.
- Days are reported after 01:00 UTC the next day, for the last 3 days; the first run per company backfills from the 1st of the previous month.
- New capability `finance.events.create` (stop-first release). New setting `decisionsRollupEnabled` (default on): off stops it at once. No migration.
- Rollback: switch the setting off, then revert. Rows already written stay and are correct receipts.

## 0.18.0: a Google OAuth client per mailbox (PAR-21281, PAR-20329 T1)

- Migration 015: `accounts.oauth_client` (`internal`, `agent`, or NULL = the legacy shared client), `accounts.last_good_sync_at`, `oauth_sessions.oauth_client`, and `handed_to_gmail` added to the message status list. Additive only.
- Settings: `google.internal` and `google.agent` (client id plus client secret ref each) and `google.internalDomains`. While neither new client id is saved, every connect stays on the legacy client as before.
- Once one is saved, connecting asks for the address first: a domain in `internalDomains` uses the internal client, any other address the agent client (a class whose client is not saved yet keeps the legacy client). Fail closed: an empty, missing or unreadable `internalDomains` refuses every connect, and nothing ever defaults to the agent client.
- The callback refuses a Google account whose verified `email` claim is in the other class, or differs from the Gmail profile. Token refresh uses the row's own client.
- Rollback: revert the plugin. Old code ignores the new columns and refreshes every row on the legacy client, so a mailbox already reconnected on a new client must reconnect again (only works before 1 Feb 2027).

## 0.17.0: mail text is removed after 30 days (PAR-20329 T2)

- A daily step in the hourly housekeeping blanks Google-derived text of mail older than 30 days (body, snippet, triage, category, scores, attachment list; the stored draft of settled sends) and deletes old message decisions. Ids, addresses, subject, labels, dates, client refs and send records stay.
- Reply-needed issue text older than 30 days loses its quoted snippet ("Mail text removed after 30 days..."); new issues and follow-up comments never quote it.
- Setting `retention.dryRun` is on by default: the step only logs what it would change. It writes only when the company's settings say `retention.dryRun: false`.

## 0.16.0: an agent's send-draft refuses cold contacts (PAR-20842, W1-28)

- `send-draft` by an agent is refused when any recipient is a CRM contact tagged `outbound:*`, whatever the draft's purpose (D9: drafts only for cold mail). It fails closed when the CRM check fails. A person's send from the Mailbox drafts is unchanged.

## 0.15.0: cold mail never takes Resend, SES or the default account (PAR-20832, W1-25)

- A send request with `cold: true` (kit 0.44.0: an ICP campaign's step, or a contact tagged `outbound:*`) is refused in `pickSender` before any sender is chosen: never the email provider (Resend, Amazon SES: their terms forbid cold mail), never the default Gmail account, never a named account, under every `prefer`, and never a fallback. There is no cold sending lane yet, so it fails for good (`permanent: true`) with the reason, and nothing is sent.
- A company in dry run: the cold send goes to the mock outbox as any dry-run send does (since 0.23.0 only through the cold lane, see below).
- `cold: true` also makes the request marketing, and is kept on the stored row, so a retry by hand is refused the same way. Non-cold picks are unchanged (`tests/cold.spec.ts` keeps the table).
- No migration, no capability change. **Release order:** kit 0.44.0, this, then Campaigns 0.43.0. **Rollback:** reinstall 0.14.0 (it ignores `cold`; keep Campaigns on 0.42.0 or a company in dry run until then).

## 0.14.0: per-company dry run (PAR-10592, W1-26)

A canary company can run every outbound email flow while nothing leaves.

- Setting `dryRun`, per company, default off, kept in company plugin state (`mailbox-dry-run/setting`; no table, no migration). Switched with the action `mailbox.dry-run-save` `{ dryRun: true | false }` and read with `mailbox.dry-run-load`.
- Owner only. Refused: an agent key and a run token (actor `agent`), a person's session used inside a run (actor carries a run id), a member who is not the owner (an admin too), and the system actor.
- While on, every send of the company (send requests from other plugins, draft sends, manual retries) goes through the same checks as a real send (problem, client scope, do-not-email list, the idempotent claim) and is then recorded by an in-memory mock outbox (`esp/mock.ts`): no Gmail, no email provider, no attachment download, no network. The send row is stored as sent with provider `mock`; the result says `dryRun: true`.
- `mail-status` answers `companyDryRun` on every call (the key is now optional: without one it answers only that) and `dryRun: true` on a send the mock recorded.
- Email only: SMS and WhatsApp do not go through the Mailbox and are not touched. Drafts are made as usual (a draft never sends).

## 0.13.4: an email card follows the mailbox's visibility (PAR-14421)

- `canvas.cards.resolve` and `canvas.cards.related` show a mail only when the same person can open it through `mailbox.get-message`: the mailboxes `canSeeAccount` gives him (`mailbox-scope.ts`). Another person's private mailbox answers `{ hidden: true }` and stays out of Related, for admins too; a shared mailbox still shows.
- `mailForClient` takes the readable mailbox ids (`seen`), so Related still fills up to 50 from the mailboxes he can read.

## 0.13.0: sent and deleted drafts update their task and support case (PAR-17319)

- `create-draft` takes `issueId` (the issue it is for; must be this company's) and `supportCaseId`. A draft is linked to those, the drafting run's task (`sourceIssueId`) and its thread's Reply-needed issue (`src/draft-outcome.ts`).
- On send (page or `send-draft`): each linked issue gets "Sent by <who> at <time>, message <id>"; the thread's Reply-needed issue closes when the thread is answered and it has no open subtask.
- On delete: a linked draft needs a one-line reason (the page asks, the action refuses without it); each linked issue gets "Draft deleted by <who>: <reason>", a Reply-needed issue closed on that draft opens again when the thread has no answer, and the assignee is woken with the person as the cause.
- Both emit `mail.draft.outcome` (kit 0.38.0 `MailDraftOutcome`) for the CRM. No agent run is needed.
- Team mail (every sender, To and Cc on partnersinbiz.online, the company's mailbox addresses or their own non-free-mail domains, `src/internal-mail.ts`) opens no Reply-needed issue and carries `internal: true` on `mail.received`. It still shows in the inbox. Exception: a staff answer on a thread an agent sent mail on still opens one, because the agent's task waits on it (0.11.2 project hand-down). The CRM never opens a support case for team mail.

## 0.12.0: auto-attach inbound email files to Reply-needed tasks and `attach-to-issue` tool

- Inbound emails that open a "Reply needed" issue (or arrive as a follow-up on that thread) now automatically download their attachments from Gmail and upload them as native Paperclip issue attachments before waking the assignee (up to 10 files / 10 MB per file / 25 MB total; private client messages and suspected phishing are skipped; duplicates are skipped on follow-ups).
- New agent tool `attach-to-issue` (`messageId`, `issueId`, optional `attachmentId`, optional `account`) copies one or all email attachments straight onto any Paperclip issue, avoiding presigned R2 links and letting downstream seats without mailbox read access inspect the files via Paperclip's normal attachment API.
- **Deploy: stop-first** (adds `issue.attachments.read` and `issue.attachments.write` capabilities; no DB migration).

## 0.10.1: rebuilt on kit 0.24.2 (PAR-15197)

Src-only (kit 0.24.2, PAR-15008 / PAR-15197): a rebuild on the current kit, whose access guard subscribes to Setup's `access.updated`, so this plugin stores its copy of the access switch and grants and confirms with `access.synced`. With the switch off nothing changes for a call. No migration, no capability change.

## 0.10.0: the access guard (PAR-12682, spec PAR-12578 stage A)

- Every page action, agent tool and API route is registered through the kit access guard, with one row each in `src/access-table.ts`: `mailbox.mail` (view, create, edit, delete), `mailbox.accounts` (connect, disconnect, delete, default, client, delegations) and `mailbox.settings` (sending domains, holds, client mail maps, the unsubscribe check). Preferences and the skill sync are owner or admin only. A tool needs the same permission as its page action.
- The page and the sidebar entry ask `access.me` first; every page action goes through `withRefusal` (`src/ui/actions.ts`), so a refusal shows as an error, never as success.
- With the company's access switch `off` (every company today) the guard passes every call on unchanged.

## 0.9.20: plugin drafts in the Mailbox drafts; agents cannot send unasked mail to clients (PAR-12249, PAR-14558)

- **Plugin drafts** (`mail.draft.requested`) are saved in the Paperclip Mailbox drafts (table `messages`, status `draft`), never in Gmail Drafts. The result carries `mailboxDraftId`; `gmailDraftId`, `gmailMessageId` and `draftUrl` are null. A plugin's draft is held for a person: an agent's `send-draft` of it is refused when a recipient is an existing client.
- **One open draft per plugin, kind, subject and client**: key `<plugin>:<kind>:<clientRef or first recipient>:<context.id>`. `context.id` is the subject (an SEO sprint, a CRM approval), so two sprints of one client never replace each other's draft. A newer request replaces the older open draft unless a person edited it.
- **Events back to the plugin**: `mail.draft.closed` with status `sent`, `deleted` or `replaced` (with `replacedBy`, the newer request key), and `mail.draft.kept` when a person edits the draft (it is theirs; nothing replaces it). The SEO plugin uses them to keep each preview in the one draft that really holds it.
- **Agent drafts**: `create-draft` takes `purpose` (and `unasked`, `purposeKey`). Held unless the purpose is `reply` or `followup` on a draft that answers a stored message (`replyToMessageId`), or `invoice`. A held draft is refused to an agent's `send-draft` when a recipient is an existing client (CRM customer by contact, domain or billing email; fail closed when the CRM check fails). Mail to a prospect with no customer record is not held. Residual limit: `invoice` has no message to point at, so the label is trusted; it is on the draft for a person to check.
- `draftByRequestKey` is scoped to the requesting plugin.
- **Migration 013** adds `crm_companies.billing` and two partial indexes on `messages` (plugin migrations run in one transaction, so not `CONCURRENTLY`; the indexes cover outbound drafts only). **Deploy note:** existing CRM companies have no billing email in the Mailbox until the CRM sends them again: the nightly full share does it within a day, or run the CRM action **Send clients to the other plugins** (`crm.resync`) right after the deploy. Until then the billing-email rule matches nothing; the contact and domain rules still hold.

## 0.9.19: email cards on a planning canvas

An email can sit on a planning canvas as a card (`canvasNode` slot `card-mail`, `entityCard` `{ kind: "mail", search: false, related: true }`; PAR-14389 C.2, PAR-14421). The card shows the subject, the other party's address (subtitle), the date and sent or received, never the body or the snippet; a client message (`private-mail.ts`) shows its subject only. "Open" goes to `/mailbox?tab=inbox&mail=<id>`.

- `canvas.cards.resolve`: the messages of this company among the ids (`messagesByIds`). Who sees a card is who can open the mail through `mailbox.get-message` on the page (per mailbox since 0.13.4); another company's id, an unknown id and a deleted mail are `{ hidden: true }`.
- `canvas.cards.related` for a CRM company or contact (`of` `partnersinbiz.crm` `card-company` / `card-contact`): `mailForClient`, the mail tagged with the client, or with one of its addresses (a contact's emails; a company's domain, not a free-mail one, on the part after `@`) in from, reply-to, to, cc or bcc. Drafts and Trash are left out; newest first, at most 50. A client this company's CRM projection does not know answers nothing.
- No `canvas.cards.search`: the Mailbox adds no new way to list mail (plan Risk 2).
- Registered through the kit's `registerCanvasCards` with `ctx.actions.register`: agents are refused, a restricted member gets hidden cards and no groups. Deployed before the core release with the `entityCard` field, core strips the field and no picker tab appears: expected.

No migration, no capability change.

## 0.9.15: a picked contact stays in To, Cc and Bcc

UI-only: in the draft editor the To, Cc and Bcc fields were a `<label>`, and a click on a label goes to the first control inside it. Once an address was in the box, that control was its remove button, so a click on the field's name or on the empty part of the box took the first address away again. The field is now a plain block (the box keeps its `aria-label`); a click on the empty part of the box puts the cursor in it. A pick also drops a contact search that is still on its way and the pending check of the typed text, so the list does not open again and the search text is not flagged as a bad address. No migration, no capability change.

## 0.9.13: the skill sweep skips companies with no saved settings

src-only (kit 0.14.0): the daily skill sweep skips a company with no saved settings without calling the host for it (needs_settings), when the host lists the companies a job may act for. No migration, no capability change.

## 0.9.12: the skill sync never holds a call up

- src-only: a tool call, a page action or the page load waits at most 2 s for the managed-skill sync and goes on while it finishes behind it; a failed sync is tried again after 5 minutes, not on every call (kit `soon`, `createSkillSyncGuard`). Before this, each call waited for the host after every worker restart, and on a company with many skills that ran into the host's 30-second limit (13 Nov 2026: a CRM and Mailbox release rolled back at its smoke test for this).

## 0.9.11: newsletter send records are blanked after 30 days

- The hourly private-mail job also blanks recipients, subject and request of every send record whose key starts `crm:nl:` and is older than 30 days (the same statement erasure uses). The record stays, so a repeated key is still refused. No migration.

## 0.9.10: client asks open a task; Give to agent on every row

- **Who gets a Reply needed task.** One rule (`opensReplyTask`, shared by sync and the done-check): lead, client or support mail at needs-reply 0.7, as before. A **known client** (a client mail mapping or a person's correction) now also opens one when answering mail we sent (category `reply`: a go-ahead, "it errors when I approve") and from 0.5. Replies from anyone else stay with the plugin that sent the mail. Bulk and likely phishing never open one.
- **Jev's needs-reply question asks about action too**: a problem or bug report, a change or fix request, or approving something we proposed counts, also inside a thank-you. Only a bare thank-you scores low.
- **Inbox rows have Give to agent** next to Fix sorting (the same hand-off as the open mail).
- Mail sorted before the update is not re-scored. No migration.

## 0.9.9: delete a mailbox

Mailboxes → More → **Delete** on a disconnected (or never connected) mailbox removes it for good: the account, its synced mail and drafts in Paperclip (and their sorting decisions), agent access, Reply-needed thread links and its place on CRM contacts. Unsent sends from it end as failed; sent records stay. Gmail itself is not touched. A connected mailbox is refused: disconnect it first. Action `mailbox.delete-account` (a signed-in person only). No migration.

## 0.9.8: open a new draft from a link

`/mailbox?compose=1&to=<address>[&subject=<text>]` opens the New draft dialog with the recipient (and subject) filled in and the first Gmail mailbox chosen, then takes the ask off the address. The CRM's Email buttons (0.37.0) use it. Nothing is sent: the draft still goes through the editor and a person's Send.

## 0.9.2: follow-ups on closed threads; reply issues in the client's project

A thread keeps one "Reply needed" issue. New mail that needs a reply and has no answer yet now reopens a done or cancelled issue and wakes the assignee, wakes a blocked one, or comments on one already being worked on. Mail older than 7 days (a backlog after a reconnect) reopens nothing. A thread whose issue was never created or is gone gets a new one.

A new reply issue opens in the client's `website` project (kit `resolveClientProjectId`, then `platform`, then a link with no kind) when the client match is reliable: a person's correction, a mail mapping, or the CRM's match on an outside sender. Our own staff (same domain as a connected mailbox, free-mail domains excepted) and Jev's guesses open with no project, and the issue tells the agent how to route further work. Existing issues do not move.

## 0.9.0: read, reply, forward and delete on the page; draft editor

Opening a mail shows its whole text. **Reply**, **Reply all** and **Forward** save a draft (`mailbox.start-reply`: quoted text, right thread, a forward carries the original's files up to the draft limits) and open the draft editor, where To, Cc, Bcc, text and files can be changed; nothing goes out until someone clicks Send. **Delete** (one mail, or several ticked in the list; `mailbox.delete-mail`) moves the mail to the Bin in Gmail (`users.messages.trash`, recoverable for 30 days) and removes the row from the hub. Mail trashed in Gmail itself also leaves the inbox list. People only: no agent tool deletes mail. Sent records stay: they are the send log.

### Gmail drafts for other plugins (0.6.4)

Since 0.9.20 (PAR-12249) the draft is saved in the Paperclip Mailbox drafts, not in Gmail: see 0.9.20 above. What follows is the 0.6.4 behaviour.

Listens to `plugin.<sender>.mail.draft.requested` for every kit `MAIL_SENDERS` plugin (event-only: no agent tool) and answers with `mail.draft.result` (kit `MailDraftRequested` / `MailDraftResult`). The message lands in the **Drafts folder** of the Gmail account `from` names, else the company's default Gmail account (`users.drafts.create`). A person reads it, edits it and sends it from Gmail, or deletes it. The Mailbox never sends a draft: no send claim, no `messages.send`, no email-provider path, and no suppression or marketing rule (those guard a send). An empty recipient list, a missing subject or a bad address is still refused.

- Request: `key` (idempotency), `to` / `cc` / `bcc` (at least one valid address), `subject`, `html` and/or `text`, optional `from`, `fromName`, `replyTo`, and the usual `context`. No attachments, no threading.
- Result (`status: "drafted"`): `gmailDraftId`, `gmailMessageId`, `threadId`, `account` (the address) and `draftUrl` = `https://mail.google.com/mail/?authuser=<account>#drafts?compose=<gmailMessageId>` (the `u/<account>/` form shows a Gmail 404 in a browser profile where the account is not the first one signed in; `authuser` opens the right account). `status: "failed"` carries `error` and `permanent: true` for: no connected Gmail account (or none for `from`), a bad address, a `from` that is a send-only email-provider account (no Drafts folder), a client's own mailbox asked to hold another party's mail, the Mailbox switched off in Setup, or a message Gmail refuses.
- Idempotent: `receiveOnce` keyed `draft:<key>` on the existing `inbox` table (no migration); a repeat delivery re-emits the stored result and creates no second draft. A draft that was created but whose answer was lost is found again by its Message-ID before another is created.
- Rate limit, Gmail down or an account that must be reconnected: nothing is stored or emitted, so the sender's outbox retries (the same split as a send).

### Tools

Existing: `create-draft` (now takes `to`, `cc`, `bcc`, `html`, `replyToMessageId`), `send-draft` (sends through Gmail when the delegation allows it; queued for a person without a connected account), `list-inbox` (with triage), `mark-read` (also in Gmail), `list-threads`, `create-email-template`, `list-email-templates`.
New: `search-mail`, `get-message`, `correct-triage`, `mail-status`.

### Do-not-email list, leads and attachments (0.3.0)

- **Suppression.** `suppressions` (per company, address and, from 0.5.0, sender; scope `marketing` or `all`). Marketing sends (`marketing: true`) leave out every listed address and carry `List-Unsubscribe: <mailto:{from}?subject=unsubscribe>` (0.5.0: with an https one-click link first when there is one, plus `List-Unsubscribe-Post`); every send leaves out hard bounces. With nobody left the result is `failed`, `permanent: true`, with the reason and `suppressed: [{email, scope, reason}]`; recipients left out of a sent mail are kept in `send_requests.skipped`. An inbound message whose subject or first line is "unsubscribe" or "stop" suppresses the sender for marketing; a hard bounce for an address we emailed in the last 30 days suppresses it for all mail (delay and full-inbox notices do not). Both emit `contact.suppressed`; `contact.suppressed` from the CRM and Campaigns joins the list. The hourly job announces the Mailbox's own finds from the last 3 days again.
- **Leads.** A lead from a sender who is not a CRM contact goes out as `lead.captured` through the kit outbox (re-sent with backoff until the CRM answers `lead.captured.result`), with `messageId`, `accountId`, `threadId`, a Gmail `url`, and the client triage matched as `mentionsClient*` (the lead's own `clientKind`/`clientRef` stay empty: our mailboxes are our own, unless a client mail mapping files the mail under a client, 0.5.0). No reply issue opens for it; with the CRM switched off the reply issue covers it.
- **Reply issues** default to the Account Manager (kit `routeWork`). Without Jev, known leads, clients and support mail score 0.75 needs-reply, so reply issues open on the rules too.
- **Tools:** `list-mailboxes` (accounts, default sender, your delegation) and `get-attachment` (`messageId`, `attachmentId`, optional `account`): `filename`, `mime`, `bytes`, an https `url` (private R2, 15 minutes) and `text` for CSV, OFX, QIF, TXT and MT940 up to 200 KB, ready for `partnersinbiz.accounting:import-statement`. Attachment ids now show in `get-message` and `list-inbox`.
- **Setup:** one-click grants for the Account Manager (read and draft) and the Bookkeeper (read) on the default mailbox, and optional private R2.

### Tables (migrations 003–007)

`accounts` + Gmail columns (status, sealed token, `history_id`, label cache), `messages` + Gmail ids, headers, triage and send context, `send_requests`, `oauth_sessions`, `thread_issues`, the kit CRM projection, `decisions` and `inbox`; 006 adds `messages.bounce`; 007 adds `suppressions`, `send_requests.skipped` and the kit `outbox`.

### Done-check (0.4.0)

- "Reply needed" issues now use origin `mailbox:reply:<accountId>:<threadId>` (the reconnect issue `mailbox:reconnect:<accountId>`). When an agent closes a reply issue, the Mailbox checks the thread (kit `registerDoneChecks`): the newest mail that still needs a reply must have a reply draft (`create-draft` with `replyToMessageId`, also queued or sent) or a sent reply after it, or be triaged as needing none (`correct-triage` needsReply false or another category). Otherwise the issue is reopened with what is missing. A person's close is never checked; the reconnect issue has no check.
- New capability `issue.comments.create` (the reopen comment). The Mailbox owns no stage in the kit `FLOWS`, so its snapshot reports no `flows`.

## 0.5.0: closing the loops (audit 2026-10-03: RC5, Q10-7, Q1a-3, Q1a-9b, Q10-13)

Deploy: **stop-first** (migration `008` and two new capabilities: `agents.read`, `webhooks.receive`). After the deploy run the plugin's skill sync for every company (the hourly job also does it). Nothing else is required; the Mailbox's own one-click link switches on by itself once the proxy rule below exists and the check passes.

### Access that does not need asking (RC5)

The Operator's "read and draft on the mailbox" was asked five times in five days and answered each time; nothing turned the answer into a delegation.

- **A default.** When the company has an Operator (the Cockpit's roles copy) and a Gmail mailbox of its own, the Operator gets read and draft, never send, without anyone being asked. It runs when Gmail is connected, when the Cockpit announces the roles, and from the sync job (a few queries, at most every ten minutes per company). Idempotent. It never widens a delegation that exists (the live one was applied by hand) and never creates one a person removed (`delegation_removals`): only an explicit grant by a person (a click on the page, a Setup action, an answered ask) does. A mailbox that belongs to a client is never given away this way. `autoDelegate` switches it off or adds the Account Manager and Bookkeeper.
- **Removing access.** Mailboxes tab, Agents with access, Remove. The action `mailbox.remove-delegation` deletes the delegation and remembers the removal and who did it. Granting (`mailbox.create-delegation`) and removing are for a signed-in person only: the host lets any agent with company access call an action, so an agent could otherwise give itself send access or undo a person's removal.
- **An ask that does something.** The kit ask effect `mailbox.delegate` (registered in `setup`, `installAskEffects`). `list-mailboxes` gives a mailbox the agent cannot read an `askToOwner` card (question, deep link to Mailboxes, steps, `effect: { key: "mailbox.delegate", params: { accountId, agentId, scope } }`). The agent passes it to `partnersinbiz.cockpit:ask-owner` unchanged. When a person says yes the Mailbox creates the delegation, **reads it back** (a failed read-back is `failed`, never `applied`) and answers `ask.effect.result`; the Cockpit posts the comment and wakes the agent. `scope` is `read` or `read+draft` (default); **sending is never granted by an ask**. The params come from the agent that asked, so `validate` whitelists them (`accountId` an id or the address, `agentId`, `scope`; any other key is refused), the mailbox must be this company's and not disconnected, and the agent an active agent of this company (`agents.read`). A grant by an ask clears an earlier removal: the owner said yes.

### Sender domain health (Q10-7, the SPF/DKIM/DMARC finding)

`partnersinbiz.online` had no SPF record, DMARC `p=none` with no report address, a DKIM key at `default` and `resend` but none at `google`, and the first 12 sends already produced a hard bounce. Nothing checked it.

- **What is read.** Through the host's guarded `ctx.http.fetch` (capability `http.outbound`, public DNS over HTTPS: Google, then Cloudflare). Nothing writes DNS. MX; SPF with the include tree walked to count the 10 lookups SPF allows; DKIM at `google, default, selector1, selector2, resend, k1, s1, s2, mail, dkim, smtp` plus the company's `dkimSelectors`; DMARC (a subdomain falls back to the organisational domain). A lookup that fails is `unreadable`, never "missing", and the report carries the `dig` commands for the manual route. That includes a DKIM selector that could not be read when no key was found at the others, and a subdomain whose organisational domain's DMARC could not be read: either could be the very record, so neither raises a `bad`.
- **What is judged.** `bad`: no SPF, two SPF records, `+all`, SPF over 10 lookups, no DKIM key, no MX for a domain with a mailbox. `warn`: no DMARC yet, DMARC `p=none` for 30 days (counted from the older of when we first saw it and when sending began; `p=none` is the right first step), SPF without Google's include for a Gmail domain, unreadable DNS. `healthy` otherwise. `sendReady` is SPF ok, a DKIM key and a DMARC record.
- **When.** Daily job `check-domain-health` (05:17 UTC) for every sending domain: the domains of the company's mailboxes (never a free-mail domain) plus domains an agent asked to watch. Results are in `domain_checks`; the Cockpit gets one health check per domain (`mailbox:domain:<domain>`) and the Setup page an optional item.
- **Tools.** `check-sender-domain` (read DNS now, keep it, return the problems with their fixes and the **onboarding** steps: the exact records to add for a new client's domain, in order, and what is already right; DNS is edited by whoever controls the domain, so the agent hands the steps over in one ask and re-checks) and `sender-domain-health` (the last stored check, no lookup). At most 25 domains are watched on purpose.
- **The predicate other modules use.** `senderDomainHealth(store, companyId, addressOrDomain)` returns `{ domain, known, status, healthy, sendReady, reasons[], checkedAt, stale }` and **blocks nothing**: the Mailbox still sends. A marketing send from a `bad` or `warn` domain still goes out and its `mail.send.result` carries `warnings[]`. Plugins cannot call each other, so the same fact travels as the event `mail.domain.health` (`plugin.partnersinbiz.mailbox.mail.domain.health`), emitted after each check and again hourly:
  `{ key: "domain:<domain>:<checkedAt>", domain, status: "healthy"|"warn"|"bad"|"unknown", healthy, sendReady, problems: [{ code, severity, message }], checkedAt, mailboxes: [address], clientKind?, clientRef? }`. Campaigns projects it (upsert by `domain`, newest `checkedAt` wins) and refuses to launch a campaign from a domain that is not `healthy` (or not `sendReady` while the first DMARC month runs).

### Who a send is from (Q1a-3)

The Mailbox honours these `MailSendRequested` fields (kit 0.2.1) and keeps the default behaviour for a request that has none:

| Field | What the Mailbox does |
|---|---|
| `from` | the mailbox to send from (its address); the company's default account when omitted. An unknown or disconnected address is a permanent failure, never a fall back to the default |
| `fromName` | display name; wins over the mailbox's own name, which wins over the company `fromName` setting |
| `replyTo` | `Reply-To` header; dropped when it is the sending address; an unusable address is a permanent failure before anything is sent |
| `unsubscribeUrl` | https only (anything else is a permanent failure: the sender believes one-click works); see One-click unsubscribe |
| `context.clientKind/clientRef` | the client the mail is for; checked against the mailbox (below) |

A mailbox can **belong to a client** (Mailboxes tab, the account's menu: Give it to a client, or `accounts.client_kind/client_ref`). Then it sends only that client's mail, as the client (its own name), with that client's do-not-email list; a request whose context names another client, a contact where a company is expected, or none is refused for good and nothing leaves. It is never the default sender and no agent gets access to it automatically (binding a mailbox drops the access the defaults gave while it was the company's; a person's own grant stays). The leads it receives go to the CRM in the client's scope with the sender as the person. Its other mail, such as a support question, still opens a Reply-needed issue in the company's own flow: routing that into the client's own Paperclip project needs the kit's client-project routing, which the Mailbox has not adopted yet. A client's marketing sent from one of the company's own (unbound) mailboxes still goes (the Mailbox blocks nothing), but the result carries a warning: the opt-out would be recorded on the company's list, not the client's. Campaigns must send a client's marketing from the client's mailbox (kit `resolveSender` refuses otherwise). The company's own mailboxes behave as before: any sender may use them, including mail about a client (the invoiced customer in an invoice's context is not a sender scope). A draft on a client's mailbox is sent in the client's context. Binding the company's only Gmail mailbox is refused.

**The do-not-email list is per sender** (`suppressions.sender_key`: `own`, `company:<id>`, `contact:<id>`; empty for rows from before 0.5.0, which still silence everyone's marketing). An unsubscribe reply is on the list of the mailbox it arrived on (the client's, or `own`); a hard bounce (`scope all`) is per address and stops every send from every sender. `contact.suppressed` from the CRM and Campaigns keeps its `senderKey` (none: every sender, as before). The Mailbox announces its own with `senderKey` (key `suppress:<email>:<reason>`, with `:<senderKey>` appended for a client) and as `consent.recorded` (`granted: false`, source `reply` or `unsubscribe_link`).

`create-draft` takes `replyTo` and `fromName`, kept on the draft and used when it is sent.

### One-click unsubscribe (RFC 8058, Q10-7)

- **Headers.** Marketing mail with an https address carries `List-Unsubscribe: <https://...>, <mailto:...?subject=unsubscribe>` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`. Without an https address it is the mailto form only and no Post header (one-click needs both). Transactional mail carries neither. The address is the caller's `unsubscribeUrl`, or, with `unsubscribe.secret` set and exactly one recipient, a signed link the Mailbox makes, **only while the proxy rule is proved (below)** (kit `signUnsubscribeToken`: company, address, whose list): `<publicBaseUrl>/api/plugins/partnersinbiz.mailbox/webhooks/unsubscribe?token=<token>`.
- **The address.** The Mailbox declares the public webhook `unsubscribe`. A mail client's one-click POST (`List-Unsubscribe=One-Click`) puts the address on that sender's marketing list and announces it. A bad, missing or foreign token changes nothing and says nothing; a repeat is a no-op.
- **What the host allows.** A plugin webhook gets the request headers and body, **not the address it was posted to**, so a `?token=` query never reaches the plugin by itself (host `routes/plugins.ts`; only the `endpointKey` path segment is matched, so a token cannot live in the path either). The reverse proxy must pass the request address on as a header. The live Caddy block for `paperclip.partnersinbiz.online` becomes (the unsubscribe path gets the extra header; everything else stays as it is today):

  ```
  paperclip.partnersinbiz.online {
  	encode zstd gzip
  	@mailbox_unsub path /api/plugins/partnersinbiz.mailbox/webhooks/unsubscribe
  	handle @mailbox_unsub {
  		reverse_proxy 127.0.0.1:3100 {
  			header_up X-Forwarded-Proto {scheme}
  			header_up X-Real-IP {remote_host}
  			header_up X-Original-Uri {uri}
  		}
  	}
  	handle {
  		reverse_proxy 127.0.0.1:3100 {
  			header_up X-Forwarded-Proto {scheme}
  			header_up X-Real-IP {remote_host}
  		}
  	}
  }
  ```

  `header_up` sets the header, so a caller cannot forge it. Validate and reload Caddy (`caddy validate`, then `systemctl reload caddy`); no Paperclip restart.

  The token is read from `X-Pib-Unsubscribe-Token`, then the query of `X-Original-Uri` / `X-Forwarded-Uri`, then a `token` field in the body. Until the rule exists the endpoint finds no token and does nothing.
- **The gate (why the Mailbox does not trust the rule is there).** Without the proxy rule a one-click link is worse than none: the mail client posts, the host answers 200, the recipient is told they are unsubscribed, and nothing is recorded. So the Mailbox makes its own https link only while it has proved the rule works, and keeps proving it. The hourly job (and the Setup button **Check now**, action `mailbox.check-unsubscribe-proxy`) posts a probe to the Mailbox's own public address the way a mail client does (form body, no special headers). The probe token is signed with the company's unsubscribe secret for a reserved sender (`probe:<one-off id>`, address `proxy-check@unsubscribe-probe.invalid`), so it unsubscribes nobody and only the Mailbox, or a person handed its link, can make one. When it reaches the webhook through a header the proxy set (not the body), the webhook records the proof in company state (`mailbox-unsubscribe/proxy-proof`). The link is made only while the last proof passed and is under six hours old; a failed probe closes the gate at once. Until then marketing mail carries the mailto form only, which always works, and the Setup item reads "Not active yet" with what the check found. If the Mailbox cannot reach its own address, the action returns `probeUrl` for a person to post by hand (`curl -s -X POST -d 'List-Unsubscribe=One-Click' '<probeUrl>'`), which records the same proof. A caller's own `unsubscribeUrl` is the caller's responsibility and is not gated. The header is one unfolded line: an address over 690 characters is refused, and a link that would push the line past 998 characters is dropped for the mailto form.
- **Order of work.** (1) Add the proxy rule. (2) Set the secret and save. (3) The Mailbox tests the rule within the hour and switches the link on. The public webhook has no throttle of its own (the host records every delivery); a bad token is a constant-time HMAC check that changes nothing.

### Client mail sent to a company mailbox (Q1a-9 part b)

A client's website form BCC'd or relayed to a company mailbox was filed as the company's own lead (`clientKind` is hard-coded empty for our mailboxes), three times for AHS Law. A **mapping** (`client_mail_maps`) says whose mail it is: `sender_domain` / `sender_address` (mail FROM the client's site or system) or `recipient_domain` / `recipient_address` (mail TO the client's address or an alias we forward). A specific address beats a domain, the sender beats the recipient, a domain rule covers its subdomains; the company's own domain and free-mail domains are refused, and the client must exist in the CRM copy.

- **A match** files the message under the client (`client_kind/client_ref`, triage source `mapping`, `map_state = mapped`). A sender mapping with a visitor in `Reply-To` (the Reply-To header is now stored) makes it a **lead for that client**: `lead.captured` with `clientKind/clientRef`, `source: "form"`, the visitor as the person (no person without a Reply-To: the website's address is not one). A client's lead always goes to the CRM in the client's scope (even when the visitor is already one of our contacts) and opens no reply issue: the company does not answer a visitor of its client's website as itself. A recipient mapping keeps the sender as the person and the words decide the category. A mapping says whose mail it is, not that the sender is our client.
- **No match** changes nothing: it stays the company's own. Mail that looks like a client's (a relayed form from an automated sender, or a lead from a client's CRM domain) is flagged `needs_mapping`; `list-client-mail-maps` and the Mailboxes tab list the sender domains, the Cockpit shows a warning.
- **Adding a mapping** (`map-client-mail`, or the page) files the flagged mail of the last 30 days and re-sends those leads in the client's scope under a new outbox key `mail:<gmailId>:client:<kind>:<ref>` with `supersedes: "mail:<gmailId>"` (the CRM already stored the first as the company's own lead and decides how to merge).

### Erasure and consent (Q10-13, POPIA)

The Mailbox is a participant of the kit's erasure contract (`registerEraseReceiver`, default sender: the CRM, after one person approved). It erases every stored message to or from the address, or whose Reply-To is the address (a relayed website form holds the visitor there, with the website as sender), including headers, snippet, triage and drafts, the logged decisions, the send records' recipients, subject and body (the record itself stays, status included, so a repeated send request is still refused as a duplicate), a lead waiting in the outbox, and its copy of the CRM contact (also the contact's other addresses). The Reply-needed issue's title and description are replaced (the issue stays). It answers with counts and `retained`: a **do-not-email marker holding only a SHA-256 of the address** (the hash the CRM ledger keeps; no address, name or text) so the person is never emailed again and the sync never imports their old mail again (mail from, to, cc or Reply-To the person received before the erasure is skipped; mail they send afterwards is new), the Gmail copies (the Mailbox cannot delete Gmail mail permanently), and agents' comments on the issue. An address that is one of the company's own mailboxes is refused (it would erase the mailbox) and reported `failed`, so it stays visible on the stale-erasure check. `scope: marketing_only` erases nothing: it puts the address on the marketing list. A withdrawn marketing consent from another plugin (`consent.recorded`, `granted: false`) puts the address on that sender's marketing list; a given consent never removes anyone.

### Tools (0.5.0)

New: `check-sender-domain`, `sender-domain-health`, `map-client-mail`, `list-client-mail-maps`, `remove-client-mail-map`. Changed: `list-mailboxes` (client binding, domain health, `askToOwner`), `create-draft` (`replyTo`, `fromName`). Board actions for the page (all for a signed-in person only, because the host lets any agent with company access call an action and an action has no delegation check; agents use the tools of the same names): `mailbox.create-delegation`, `mailbox.create-account`, `mailbox.list-inbox`, `mailbox.list-threads`, `mailbox.mark-read`, `mailbox.check-unsubscribe-proxy`, `mailbox.remove-delegation`, `mailbox.set-account-client`, `mailbox.check-domain`, `mailbox.client-maps`, `mailbox.add-client-map`, `mailbox.remove-client-map`, `mailbox.crm-clients`.

### Tables (migration 008)

`delegations` + `source`, `granted_by`; `delegation_removals`; `accounts` + `client_kind`, `client_ref`, `from_name`; `suppressions` + `sender_key`, `email_hash`, `erased_at` and the primary key `(company_id, email, sender_key)` (replaces `(company_id, email)`); `messages` + `reply_to_addr`, `map_state`, `map_id`; `client_mail_maps`; `domain_checks`. 007 is untouched.

### Housekeeping

`company.created` goes through the kit's `registerCompanyBootstrap` (one handler; it also catches up a company that missed the event). The hourly job first checks the one-click unsubscribe proxy rule for every company that has the settings (see the gate), then runs `syncAllCompanies` (managed skills for every known company) and announces the domain results again. Skill text is in `skills.ts`; the sender-domain, client-mail and privacy references are the skill's files (`references/`), so the skill itself stays small.

Tests: `pnpm test` (316), `pnpm typecheck`, `pnpm build`. Mutations of the new rules (default access, removals, ask validation, per-sender suppression, scope refusal, headers, erasure including the Reply-To of a relayed form, mapping precedence, DMARC age, unreadable DNS and DKIM, token verification, the person-only actions, the unsubscribe proxy gate, header length, client-mailbox leads) were applied one by one and caught.

## 0.6.0: an email provider beside Gmail (audit Q10-7, Q1a-3, the SPF/DKIM/DMARC finding, Q10-13, Q1a-6 context)

Everything the plugins send used to leave from one Gmail account at about 20 messages a minute, with no per-client sending domain, no bounce or complaint feedback and no warm-up. 0.6.0 adds a **send-only account kind** that sends through an email provider, written against Resend's published REST API and **off until the owner switches it on and the secrets exist**. Gmail is unchanged and is still the default sender and the only inbox.

Deploy: **stop-first** (migration `009`, a second public webhook `resend`). No new capability (`http.outbound`, `webhooks.receive` and `secrets.read-ref` were already declared). After the deploy run the plugin's skill sync for every company (the hourly job also does it). Nothing changes for a company that never switches the provider on.

### What was built

| Piece | Where | What it does |
|---|---|---|
| Provider interface | `esp/types.ts` | `EmailProvider` (send, send batch, add, get, verify and list domains), the outcomes a send can have, the DNS record shape |
| Resend adapter | `esp/resend.ts` | `POST /emails` with an `Idempotency-Key`, `POST /emails/batch` (up to 100, no attachments), `POST /domains`, `GET /domains[/id]`, `POST /domains/{id}/verify`; every documented error mapped to what the sender does about it; the webhook event reader |
| Mock provider | `esp/mock.ts` | records sends, honours idempotency keys, registers domains and returns records, scripted failures. No network, no account |
| Signatures | `esp/svix.ts` | Svix `v1` verification (HMAC-SHA256 of `id.timestamp.body`, base64 key after `whsec_`, 5 minute window, constant time) |
| Rate limit and batching | `esp/limiter.ts` | a token bucket per company (Resend counts a team's requests together), `retry-after` pauses it, and an opt-in micro-batcher |
| Sending domains | `esp/domains.ts` | `add-sending-domain`, hourly verification, the exact DNS records for the owner or the client |
| The send path | `esp/send.ts`, `pick-sender.ts` | picks the account, applies the rules below, calls the provider, answers with the same `mail.send.result` |
| Webhook | `esp/webhook.ts`, `esp/events.ts` | verifies a delivery, finds its company, applies it once |
| Warm-up and reputation | `esp/warmup.ts` | the daily cap schedule, the 7-day bounce and complaint rates, the soft-bounce back-off |
| Domain health | `domain-health.ts` | a provider domain is judged on the provider's records, and the reputation problems are merged in |

### Switching it on (all one-time, all in the Setup checklist with links)

1. A Resend account (https://resend.com/signup) and an API key with **Full access** (https://resend.com/api-keys): the Mailbox adds domains as well as sending, and a sending-only key is refused for domains (401 `restricted_api_key`). Save it as a Paperclip secret and pick it under Mailbox settings, **Email provider, Resend API key**. Tick **Switch the email provider on**.
2. The webhook (https://resend.com/webhooks, Add Webhook): Endpoint URL `<publicBaseUrl>/api/plugins/partnersinbiz.mailbox/webhooks/resend`; events `email.delivered`, `email.bounced`, `email.complained`, `email.delivery_delayed`, `email.failed`, `email.opened`, `email.clicked`, `email.suppressed`, `domain.updated`. Copy its **Signing Secret** (`whsec_...`), save it as a Paperclip secret and pick it under **Resend webhook signing secret**. **Nothing is sent through the provider until this secret is saved**: without it a bounce or a complaint would be missed.
3. A sending domain. An agent (the Account Manager) runs `add-sending-domain` for a client; the result carries the exact records and who adds them. DNS is edited by the owner, or the client or their web host, never by an agent. The Setup item lists the records while a domain waits.

What the agent does after each is in each item's `agentNext`. The three items are optional: Gmail keeps working without them.

### A per-client sending domain

`add-sending-domain` (the tool, or **Add a sending domain** on the Mailboxes tab, action `mailbox.add-sending-domain`) takes `domain` (a subdomain such as `updates.client.co.za` keeps the client's reputation apart from their main mail), `fromAddress` (default `hello@<domain>`), `fromName`, `replyTo` (a send-only address has no inbox: replies go to an address somebody reads, usually the client's), `clientKind`/`clientRef`, and `region`. It:

- registers the domain at the provider (a domain the owner already added in the dashboard is adopted, never registered twice), at most 25 per company;
- creates a **send-only account** (`accounts.provider = resend`, status `pending`; `connected` once the provider verifies the domain), bound to the client when `clientRef` is given (it then sends only that client's mail, like a client's Gmail mailbox, and the opt-outs are that client's list);
- reads the DNS now and watches the domain every day from then on, judged on what the provider needs: SPF on the return-path host `send.<domain>` (an MX and a TXT), DKIM at `resend._domainkey.<domain>`, DMARC as usual. A domain no Gmail mailbox is on is not asked for an MX or an SPF of its own;
- returns `dns`: the records (type, full host, the host to type in the zone, value, priority), a DMARC record to add when the domain has none, `steps`, `whoAddsIt` and `afterwards`. **DNS is never agent-editable**: the agent puts the steps in one ask for the owner, then re-checks with `check-sender-domain`, which also asks the provider to look at the DNS again (at most every 6 hours per domain; the hourly job does it too) and marks the account `connected` when the provider says `verified`.

`list-sending-domains` shows each domain's status, whether it is ready, the records still to add, today's cap and warm-up day, and the 7-day rates. Only a person (the Mailboxes tab, action `mailbox.set-sending-domain`) can mark a domain as already established or give it a cap of its own: an agent must not lift its own limit.

### How a request reaches the provider

The contract is unchanged: `mail.send.requested` in, `mail.send.result` out, for every plugin in `MAIL_SENDERS`. Which account takes a request (`pick-sender.ts`):

| Request | Sender |
|---|---|
| names a sender (`from`) | that account, Gmail or provider. An address that is neither connected nor a provider account fails for good: it never falls back to the default |
| no `from`, nothing set up | the default Gmail account, as always |
| no `from`, **marketing for a client** that has a provider account | that account. It is never moved to another sender if it cannot send: the send fails with the reason, because a client's mail must not go out as somebody else |
| no `from`, **transactional**, `esp.prefer = transactional` | the company's own provider account (`esp.defaultFrom`, else the oldest ready one), only while it is verified, the provider answers, and its DNS is not failing. Otherwise Gmail takes it: the preference never holds an invoice back |

The provider path (`esp/send.ts`), in this order, the first rule that applies decides:

1. **Allowed to send at all**: the provider is on with the API key AND the webhook signing secret; the account is connected and its domain is `verified` at the provider; the request is for the account's client; the domain's check is not `bad` (a bad SPF or DKIM record at the provider's host holds every send back; a bad bounce or complaint record holds only marketing back). Each is a permanent failure that says what to fix; the plugin that asked hands the mail to a person. It is **never re-routed to Gmail**. Nothing here sends anything that needs approval: the Mailbox sends only what another plugin asked for after its own approval gate, or a draft whose delegation says send, and `add-sending-domain` sends nothing.
2. **The do-not-email list**, per sender, same code as Gmail.
3. **Soft-bounce back-off** (marketing): an address that soft bounced waits 6, then 24, then 72 hours. With nobody else to send to the message is deferred (the sender retries); otherwise the address is left out and the result carries a warning.
4. **An unsubscribe link** (marketing): nobody reads the inbox of a send-only address, so a `mailto` opt-out would be lost. Marketing needs an https one-click link (RFC 8058: `List-Unsubscribe` and `List-Unsubscribe-Post`): the request's `unsubscribeUrl`, or the Mailbox's own once its proxy rule is proved (see One-click unsubscribe). Without one it fails for good and says how to get one.
5. **A blind retry is bounded** (below, "Not accepted is not the same as no answer").
6. **The daily cap** (below), reserved in one SQL statement so two sends at once cannot both pass it. A marketing message with more recipients than the domain is ever handed in a day (the steady cap, or the person's own cap) can never reserve, so it fails for good and says so instead of waiting for days.
7. **The request rate** (`esp.ratePerSecond`), then the call, with a hash of the request key as the `Idempotency-Key`. After an answer that ended an attempt for good (a refused message, a domain the provider said was not verified) a retry by hand gets a new key (a generation counter kept in the send's `delivery` detail), because the provider may have kept the first key together with its answer. Attachments travel base64 inside the request across the host's worker channel, so a message through the provider carries at most 15 MB of them (Gmail allows 25): larger is refused for good with the way out (a download link, or Gmail by hand).

Provider answers: a refused message or a 422 is a permanent failure; a 403 "domain not verified" is a permanent failure and puts the domain back to `pending`; a 429 rate limit or 503 defers the send (`SendThrottled`, nothing stored, the sender's outbox retries for about three days); a refused API key or a used-up quota defers it too and shows on the Cockpit and in Setup (`EspUnavailable`); an idempotency conflict is a permanent failure.

**Not accepted is not the same as no answer.** Two kinds of "not yet" are kept apart, because only one of them can mean a message is already out:

- *Not accepted* (the API key refused, the quota used up, a rate limit, the provider not ready): the provider took nothing and holds no key for the message. It waits as long as the cause lasts, for the sender's whole retry period (about three days), and goes out when the cause is fixed. Nothing about it is "unknown".
- *No answer* (a timeout, a 5xx): the provider MAY have taken it. The send is marked (`delivery.maybeAcceptedAt`, the time of that first unanswered attempt) and retried with the same key, which the provider answers with the first result. The provider remembers a key for 24 hours, so a retry more than 20 hours after that first unanswered attempt fails for good and says to look in the provider's log (resend.com, Emails): sending it again could deliver it twice. A later refusal or deferral says nothing about the unanswered attempt, so the mark stays until the key changes (a retry by hand after a definitive answer). A claim that never settled (the worker died around the call) counts as unanswered too. A send that failed for another reason in between (the domain stopped being verified, say) keeps its mark, so a retry by hand after the window is held to it once: the person is told to look in the provider's log, the mark is cleared as they are told, and their next retry is their decision and goes. After a batch whose outcome is unknown, each message fails for good, because sending them one by one could deliver them twice.

The result is the same `mail.send.result` with `messageId` `resend:<id>` (never mistakable for a Gmail id), `provider: "resend"`, `suppressed[]` and `warnings[]` (no Reply-To, a domain warning). Replies to provider mail go to the Reply-To (the account's, or the request's `replyTo`, which wins); the Mailbox does not read them.

### The daily cap and warm-up (enforced in code)

A new domain has no reputation, and a sudden volume from one is treated as spam, so its daily cap ramps up. Day 1 is the UTC day of its first send:

| day | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14+ |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| recipients | 50 | 100 | 200 | 400 | 700 | 1,000 | 1,500 | 2,000 | 3,000 | 4,000 | 5,000 | 6,000 | 8,000 | the steady cap |

The steady cap is `esp.steadyDailyCap` (default 10,000). These are deliberately below Resend's own guide for a new domain (150 to 400 a day for days 1 to 3, 700 to 2,000 for days 4 to 7): a client's list is small and a damaged domain is expensive. A domain idle for 30 days starts again at day 1. The cap counts every recipient handed to the provider that UTC day and is **enforced for marketing**: over it the send is deferred and retried, so it goes the next day. Transactional mail is counted and never held back. The Cockpit warns when a domain has used its cap.

### Bounces, complaints and reputation

Resend's webhook (`esp/webhook.ts`, `esp/events.ts`):

| Event | What the Mailbox does |
|---|---|
| `email.delivered` | counts it, forgets earlier soft bounces of the address, marks the send delivered |
| `email.delivery_delayed` | marks the send delayed (a delay is not a bounce) |
| `email.bounced`, Permanent | the address goes on the do-not-email list for **all** mail (per address, every sender) and is announced as `contact.suppressed`; counted toward the domain's bounce rate |
| `email.bounced`, Transient or Undetermined | marketing to the address waits 6, 24, then 72 hours; the third in 14 days puts it on the marketing list |
| `email.complained` | the address goes on the do-not-email list for marketing, **on the sender's list** (the client's, or the company's own, as Wave 3 built), announced as `contact.suppressed` and as a withdrawn consent; counted toward the complaint rate |
| `email.suppressed` | the provider refused an address on its own list: treated as a hard bounce |
| `email.failed` | marks the send failed; a quota reason is shown on the provider's state |
| `email.opened`, `email.clicked` | counted, noted on the send and (0.6.1) announced as `mail.delivery` (they arrive only when somebody switched tracking on for the domain; opens are unreliable: mail clients preload them) |
| `domain.*` | the provider's status of the domain is read again |

Rules for every event: it is **applied once** (the delivery id `svix-id` and the message, kind and recipient are both recorded, so a replay and a second copy under another id change nothing; an event that fails to apply is taken back out so the provider's retry applies it); it must be about a **domain the company registered** AND **a message this Mailbox sent** (a send it recorded, or, for an event that beats the database write by a few milliseconds, the `pib_company` tag the Mailbox puts on everything it sends). The webhook is team-wide, so when the PiB web app or another app shares the provider team and a domain, its bounces and complaints arrive here too: they are acknowledged and ignored, so they cannot inflate the domain's rates, hold a client's marketing, or fill the do-not-email list with addresses that are not this company's. The day counters move last, after everything that can fail, so an event that fails halfway and is delivered again does not count twice; a message with several recipients says nothing about which one an event is about, so it suppresses nobody (marketing is one recipient per message). The webhook address is public: the Svix headers are checked for shape and age before any secret is read; the company is the one whose saved signing secret verifies (the `pib_company` tag on each message only says which to try first); a delivery that verifies for none is refused with an error (the host answers 502, records the failure, and the provider retries); the signing secret is read from the host at most once a minute per company (and a secret that could not be read at all, a dangling reference or a host error, is remembered as missing for 30 seconds, so a flood of forged deliveries or a stream of sends cannot spend the host's 30 reads a minute, which Gmail's token decryption shares). A refusal is logged at info, once a minute per reason with a count of the others.

**Reputation.** Over the last 7 UTC days, of the recipients handed to the provider, a hard bounce rate of **2%** or more and a complaint rate of **0.1%** or more are health problems on the domain (`esp_bounce_rate`, `esp_complaint_rate`): on the Cockpit, in `mail.domain.health` (so Campaigns will not launch from it), and they **hold the domain's marketing back** (transactional mail still goes) until the window clears. A rate is judged only on a sample that means something: the bounce rate from 100 recipients in the window, the complaint rate from 1,000 (on a new domain's first day, 50 recipients, one bounce would be 2% and holding a client's marketing for a week over one address would punish the client for a typo); under those samples, three hard bounces or two complaints are a problem on their own. A bounce or complaint re-judges the domain at once, not at tomorrow's check. Resend acts on its own limits (under 4% bounces and 0.08% complaints), so a domain near ours is already near its.

**Delivery results.** The send's `mail.send.result` is the single answer the senders settle on (Campaigns, CRM and Billing ignore a second result for the same key), so a later bounce is **not** sent as a second result. It is announced as `mail.delivery` (`plugin.partnersinbiz.mailbox.mail.delivery`): `{ key: "esp:<delivery id>", type: delivered | delayed | bounced | soft_bounced | complained | failed | suppressed | clicked, provider, sendKey, recipient?, at, context, bounce?: { kind, subType } }`, no message content and no link. A hard bounce or complaint reaches Campaigns and the CRM through `contact.suppressed`, as before. `mail-status` shows the delivery status and its history for a send. Since kit 0.2.2 the event is `MAIL_EVENTS.delivery` with the type `MailDelivery` (the send's key, the client scope, the provider, the time), and `opened` and `clicked` are announced too. Campaigns 0.7.0 records delivered, bounce, soft bounce, complaint, open and click step events from it; nothing else needs to.

### Tools, actions, tables

New tools: `add-sending-domain`, `list-sending-domains`. Changed: `check-sender-domain` (a provider domain is judged on the provider's records and asked to verify), `list-mailboxes` (`kind`, `replyTo`, a send-only account's `problem`), `mail-status` (`provider`, `deliveryStatus`, `delivery`). Board actions: `mailbox.add-sending-domain`, `mailbox.sending-domains`, `mailbox.refresh-sending-domain`, `mailbox.set-sending-domain` (signed-in person only). `mailbox.create-account` refuses provider `resend`: a send-only account is made by adding its domain. `mailbox.set-default` refuses a send-only account too: the default mailbox is a Gmail account (invoices go through the provider with the `prefer` setting, not by making it the default). `add-sending-domain` for a domain that is the company's own refuses a client for it, instead of ignoring the client.

Migration `009`: `accounts` + `reply_to`, status `pending`, and a unique index on a company's `resend` addresses (two add-sending-domain calls for one domain at once cannot both make the account; the second is told so); `send_requests` + `provider`, `provider_message_id`, `delivery_status`, `delivery`; `esp_domains`, `esp_domain_days` (UTC day text, recipients sent and what came back), `esp_events` (deliveries seen; kept 90 days), `esp_recipient_health` (soft bounces and the back-off). Erasure removes a person's provider events and soft-bounce rows and wipes the delivery detail of their sends.

Health on the Cockpit: `mailbox:esp` (the API key refused, quota used up, the webhook secret missing, or sends out and no delivery event back in 3 days), `mailbox:esp-cap:<domain>`, and each domain's own check. Setup: three optional items (`esp_account`, `esp_webhook`, `esp_domain`).

### Limits and what is not done

- DNS is never edited by the Mailbox. A client who cannot or will not add records cannot be sent as; their mail goes from the Gmail mailbox the client has given, or by a person.
- Open and click tracking are never switched on by the Mailbox (0.6.1: a domain is registered with both off, and a client message is refused through a domain that has either on, see below), so `opened` and `clicked` events only arrive if somebody enabled tracking for a domain in the Resend dashboard (Resend needs a tracking subdomain verified first).
- `esp.batch` is off by default. A batch has one idempotency key; one the provider did not answer is retried once as the same batch and never message by message.
- A message to several recipients is sent as one provider message; the provider's events then name no single recipient (see above). Marketing is one recipient.
- Campaigns, CRM, Billing and Payroll need no change for the provider to work. (Campaigns 0.7.0 records `mail.delivery`; the kit names it since 0.2.2.)
- The provider's own limits apply: 10 requests per second per team by default, and the free plan's daily quota.
- **A Resend team shared with another app.** The Mailbox acts only on messages it sent (above), but the team's 10 requests per second and its webhook list are shared, and a domain registered here and sent from by the other app too has a reputation neither side alone controls. A separate team for Paperclip keeps all of it apart (an owner decision). If two companies share one webhook signing secret, an untagged `domain.*` event is applied to only the first company whose secret verifies; the hourly refresh of pending domains covers the rest.
- **A reputation hold** is judged on the last 7 days and clears itself as the bad days leave the window; the sample sizes above keep one stray bounce or complaint from tripping it. Since 0.6.1 a person can also lift it sooner (below); an agent cannot.
- **A soft bounce counted by a delivery that then fails halfway** is counted again when the provider delivers it again (the day counters are not; the per-address soft-bounce count is, and the third in 14 days would come one early). Rare, and it only affects marketing to that address.
- Replies to provider mail go to the Reply-To mailbox, and a provider send carries no `threadId` or `rfc_message_id`, so a plugin that attributes replies by thread or Message-ID cannot link them. The result now says where a reply arrives (`MailSendResult.replyTo`, 0.6.1) and Campaigns 0.7.0 matches a reply to its step by that mailbox plus the send.

Tests: `pnpm test` (the provider's are in `tests/esp/`), `pnpm typecheck`, `pnpm build`. The provider code is tested against the mock provider and a fake HTTP layer (every documented error answer, idempotent retry, the batch, the domain calls), the Svix scheme against an independent computation, the sender with every rule above (a replayed webhook, a bad or stale signature, a duplicate event, an unverified domain, the cap, the back-off, a bounce rate crossing 2%), and, on a real Postgres with all nine migrations (embedded-postgres; the suite skips where it is not installed), the SQL statement by statement and the worker end to end against an in-memory Resend behind the host's `ctx.http.fetch`: the owner's whole journey from nothing to mail going out as a client's own domain, five sends arriving together against a 50-recipient cap, concurrent and replayed webhook deliveries, and a check that no secret is stored, emitted or logged. Migration `009` was also applied to a restored copy of the live data with `migration-dryrun.sh`, together with an assertion file (the new tables and columns, the account status check, the one-address-per-company index and that a Gmail address is outside it, the delivery detail merging, the per-company retention delete; the same file fails when the index is taken out), and `--pending` lists only `009` as not yet applied live. 42 mutations of the new rules (the cap and its SQL, the signature check and its replay window, v0 signatures, per-sender complaints, the hard-bounce scope, the multi-recipient rule, the reputation thresholds, the unverified-domain refusal, the no-reroute rule, the retry window and idempotency key, the unsubscribe requirement, the soft-bounce back-off, the company a signature belongs to, the do-not-email erasure, the warm-up numbers) were applied one by one and each was caught by a failing test. After the independent review a second pass re-checked what changed: 47 mutations (the blind-retry window and its mark, counted from the first unanswered attempt and not from the first try; a refusal, quota or rate limit leaving no mark and not clearing one; the claim that never settled; the retry by hand; the cap ceiling; the reputation samples and floors; foreign events; the log and secret cache; the default mailbox; the own-domain refusal; the unique address index; the per-company retention and the scope of the delivery notes) were each caught, and 17 mutations of the event rules, which were reordered (the counters last), were re-run: 16 caught, and the 17th (the sender key's fall back from the account's client to the domain's) is an equivalent mutant, because a provider account and its domain are always bound to the same client.

## 0.6.1: a signing link that does not stay, tracking that stays off, and a way to lift a hold (Wave 5, audit Q10-7, Q1a-3, Q10-13)

Deploy: **stop-first** (migration `010`). No new capability. After the deploy run the plugin's skill sync for every company (the hourly job also does it). Nothing changes for mail that is not a client message, and nothing changes at all while the provider is off, except the hourly sweep below.

### A client message keeps no text once its send has ended (`private-mail.ts`)

The CRM's signing email carries a link with a bearer token in the URL fragment: whoever holds it can sign for the client. The CRM sends it (and its reports, feedback requests and sign-offs) with `context.kind = "client_message"` and blanks its own outbox copy when the Mailbox answers. This is the Mailbox's half. For mail of that kind, and only that kind:

- **`send_requests.request` loses `text`, `html` and `attachments`** (the attachment links are presigned) in the same statement that settles the send: sent (Gmail or provider), or failed for good (a refused address, an unverified domain, a tracked domain, an attachment that cannot be fetched). The record itself stays, with the subject, recipients, key and context, so a repeated request is still refused as a duplicate. **A send still waiting for a retry keeps its text**: the retry needs it, and the same whole-store scan finds it in the test, on purpose.
- **The stored sent copy has no preview.** `messages.snippet` of the Mailbox's copy is empty (the send path stores it empty; the sync that finds the Gmail copy first looks the send up by its Message-ID and stores it empty too). `get-message`, `search-mail` (snippet), the page's `mailbox.get-message`, the inbox lists and `mail-status` hand the text of such a message to nobody, a mailbox delegate included: they answer `withheld: true` (and `private: true`, `textKept` for a send) with a note. What Gmail keeps in its own Sent folder is Google's and cannot be edited from here, which is why the Mailbox never lets an agent read it.
- **A retry by hand of a settled client message is refused** with the way out (send it again from the CRM, which issues a new message and, for a signing email, a new link).
- **Hourly backstop** (`scrubPrivateMail`, in the hourly job): drops the text of any settled client send an older version stored, empties the preview of a sent copy stored before the send was known, and drops the text of a send that never settled after 4 days (the senders' outbox gives up after about three days and cannot tell the Mailbox; a send the sender cancelled is the same case, because the Mailbox has no cancelled state). Migration `010` adds the partial index `send_requests_client_message` it uses. This also removes the text from rows an older version stored.
- **Proof.** `tests/private-mail.pg.spec.ts` runs the real worker on a real Postgres with all ten migrations and, after the send settles, scans **every row of every table of the plugin's schema**, every event emitted, every log line and every tool answer for the token, the page address and the text, for Gmail and for the provider, for success, a permanent refusal, and the sweep. It also checks that a pending retry still holds the text (so the scan can find it) and that an ordinary invoice email is kept exactly as before.
- **What the Mailbox cannot reach:** the host's own webhook and event logs, the sender's outbox (the CRM blanks its own), Gmail's own Sent folder, and a client's reply that quotes the signing email (it is the client's own mail in the company's Gmail; the token in it stops working once the document is signed or withdrawn, and the Mailbox cannot tell a quote from the rest of a reply).

### Tracking stays off for a client message (`esp/resend.ts`, `esp/send.ts`)

Open and click tracking at Resend is a setting of the **domain** (Create and Update Domain take `open_tracking` and `click_tracking`, Get Domain returns them; the Send Email call has no such parameter: checked against Resend's API reference on 2026-10-04). With click tracking on, Resend rewrites every link through its own tracking address, which would break a signing link (the token is in the fragment) and show it to the provider, and an open pixel reports who read a private message. So:

- The adapter hands the provider the html and text **exactly as given**: no pixel, no rewritten link, no tracking field, no `headers` on a transactional message (tested on what the provider is handed, byte for byte).
- A domain is **registered with both flags off**, said out loud (`open_tracking: false, click_tracking: false`), and the two flags are read back on every domain check (`esp_domains.open_tracking`, `click_tracking`; `list-sending-domains` shows `tracking`; the Mailboxes tab says when one is on).
- Before a client message is handed to the provider the Mailbox **asks the provider** whether the domain tracks (`GET /domains/{id}`). Anything but both confirmed off (on, or an answer that does not say) is a permanent failure that says how to switch it off at resend.com/domains, or to send it from the client's Gmail mailbox; it is never re-routed on its own. A provider that cannot be asked defers the send (nothing was handed over). Other mail (campaigns, invoices) is not asked and is not held up by tracking.
- If a live Resend answer ever omits the two fields, every client message through that domain fails with "did not say whether open and click tracking are off" until it does: the safe side, and visible on the page.

### A person lifts a reputation hold (`esp/hold.ts`)

A provider domain whose hard bounce rate reached 2% or whose complaint rate reached 0.1% over 7 days has its marketing held back. Until now the hold cleared only as the bad days left the window.

- **Where.** The Mailboxes tab, Email provider, the domain's card, **Lift the hold** (action `mailbox.clear-reputation-hold`, `{ domain, reason }`), next to the problem it lifts; and the Setup item "Email provider: marketing is held for ..." (`esp_hold`, optional) shows where the hold is reported and points there.
- **Person only.** The signed-in user comes from the host's actor, never from the request (a `userId`, `by` or `actor` in the parameters is ignored). An agent calling the action is refused ("This action is for board users"), and no tool can do it: the skill tells an agent to put the domain and what was fixed in one `partnersinbiz.cockpit:ask-owner`.
- **With a reason** (10 to 500 characters, kept) and **only while there is a hold**: lifting nothing, a domain that is not the company's, or without a reason is refused.
- **Audited.** One row in `esp_domain_audit` (`clear_reputation_hold`, `actor` `user:<id>`, the reason, what the window said, the day it counts from and the baseline). If the audit row cannot be written the clearance is taken back: no audit row, no lifted hold. A person's change of a domain's cap or warm-up (`mailbox.set-sending-domain`) is audited the same way (`set_limits`).
- **It lifts, it does not forget.** From that moment only what happens afterwards is judged: the days before are left out and the clearing day's counts at that moment (the baseline) are taken off that day's row, in every place that judges reputation (the send rule, the daily check, the page, `mail.domain.health`). A new bounce or complaint counts, and a domain that goes bad again is held again. Transactional mail was never held and the daily cap is untouched. The domain is re-judged and `mail.domain.health` announced at once, so Campaigns stops refusing a launch from it now, not at tomorrow's check.

### Smaller changes

- `MailSendResult.provider` (already set) and the new `replyTo` (the Reply-To the message went out with: the request's, else the account's own; null for a Gmail send to nobody else): where a reply arrives, for the sender that attributes replies (Campaigns does).
- `mail.delivery` carries `clientKind` and `clientRef` (the send's own scope, else the sending domain's client) and `opened` and `clicked` are announced; both are kit 0.2.2 types.
- `mail.domain.health` carries `provider: "resend"` for a domain only the provider sends from (every problem on it holds a send back), `null` for a domain with a Gmail mailbox on it (the Mailbox still sends there, so a problem is a warning). Campaigns uses it to decide whether a bad domain blocks a launch.

### Migration 010

`esp_domains` + `open_tracking`, `click_tracking`, `reputation_cleared_at`, `reputation_cleared_by`, `reputation_cleared_day`, `reputation_cleared_baseline`; the table `esp_domain_audit` (`id`, `company_id`, `domain`, `action` in `clear_reputation_hold` / `set_limits`, `actor`, `detail`, `created_at`); the partial index `send_requests_client_message`. 001 to 009 are untouched (009 is applied live). It was applied to a restored copy of the live data with `migration-dryrun.sh`.

### Tests (0.6.1)

`tests/private-mail.spec.ts`, `tests/private-mail.pg.spec.ts`, `tests/esp/client-message.spec.ts` (the tracking guard, the answers that do not say, a provider that cannot be asked, the Reply-To in the result), and in `tests/esp/pg.spec.ts` the hold: lifted once and on record, a bounce after it counts again, never by an agent, never without a reason, never when nothing is held, the audit-or-nothing rule, the Setup item and the card. `pnpm test` runs 626 tests in 40 files (the SQL and worker ones on a real Postgres where embedded-postgres is installed), `pnpm typecheck` and `pnpm build` pass. 42 mutations of the new rules (the scrub in each settle statement and in the conflict path, the stale sweep and the hourly call, the withheld reads, the sent-copy preview on both paths, the retry refusal, the tracking guard and its unknown answer, a provider that cannot be asked, the flags registered and read back, the Reply-To in the result, the person-only check, the actor taken from the request, the audit row and its rollback, the baseline arithmetic, the re-judging after a lift, the Setup item, the announced opens and clicks, the migration's check) were applied one by one and each was caught by a failing test.

## 0.7.0: Amazon SES for marketing (PAR-1857, audit PAR-1848)

Deploy: **stop-first** (migration `011` and one new public webhook `ses`). No new capability. After the deploy run the plugin's skill sync for every company (the hourly job also does it). Nothing changes for a company without SES switched on.

### Amazon SES instead of Resend (the flip that sends marketing only)

From 0.6.0, Resend was the only email provider. 0.7.0 adds Amazon SES (the SESv2 REST API) as an alternative. Like Resend, SES is a **send-only account kind** (off until the owner switches it on) and is separate from Gmail. Unlike Resend, SES has no batch, no idempotency key (a send whose outcome is unknown may have been accepted), and bounces, complaints and delivery confirmations arrive via SNS (not webhooks). A configuration set publishes the events; the Mailbox listens on a public SNS webhook.

### Switching it on (all one-time, in the Setup checklist with links)

1. An AWS account with SES (https://console.aws.amazon.com/ses/). An IAM user or role with `ses:SendEmail`, `ses:GetAccount` and the identity calls. Save the access key and secret access key as Paperclip secrets and pick them under Mailbox settings, **Email provider, Amazon SES, AWS access key id** and **AWS secret access key**. Tick **Switch the email provider on** and **set the provider to ses**.
2. The region (`Mailbox settings, Email provider, Amazon SES, AWS region`, default `eu-north-1`). The Mailbox sends through the SES account in that region.
3. A configuration set (created in the SES console; the Mailbox does not create it): name it under **Configuration set**. SES publishes bounce, complaint, delivery, delivery delay and reject events from this set (not open or click tracking).
4. An SNS topic in the **same region as the SES account** (created in the SNS console; the Mailbox does not create it): save its ARN as `arn:aws:sns:<region>:<account>:<name>` under **SNS topic ARN**. The configuration set publishes to it.
5. An SNS subscription on the topic to the Mailbox's public webhook: ARN → **Create subscription** → HTTPS, endpoint `<publicBaseUrl>/api/plugins/partnersinbiz.mailbox/webhooks/ses` → Create. Leave the subscription **Pending Confirmation** for now.
6. **Request confirmation** (SNS console, the topic, the subscription, **Confirm subscription**). When the first message arrives (in the test below), the Mailbox's webhook answers the confirmation and marks the topic confirmed in company state.
7. Test it: In Mailbox settings, click the link to **Check SES account**, which asks SES for its quota and state. It also verifies the configuration set and the SNS topic (existence and the topic's region). Until the SNS subscription confirms, a test badge shows that and says to "Request confirmation" in the SNS console.

All three items (SES account, configuration set, SNS topic) are optional. SES is not switched on until the access keys and configuration set are named, the SNS topic ARN is named, the subscription endpoint is confirmed, and `prefer` is not `gmail`.

### A sending domain for a client's own domain (like 0.6.0)

`add-sending-domain` with `provider: ses` takes the same fields as for Resend and:

- registers the domain at SES (Easy DKIM, no custom MAIL FROM yet), adopting one the owner already verified in the console;
- creates a **send-only account** (`accounts.provider = ses`, status `pending`; `connected` once SES verifies the domain), bound to the client when `clientRef` is given;
- reads the DNS now and watches the domain every day, judged on what SES needs: three DKIM CNAMEs; MX and TXT for the custom MAIL FROM host only when the Mailbox set one (the Mailbox never changes MAIL FROM on an identity it did not create, and a domain it did not register never gets a custom MAIL FROM). A domain no Gmail mailbox is on is not asked for an MX or an SPF of its own;
- returns `dns` with the records and the **onboarding steps**, same contract as Resend.

`list-sending-domains` shows each domain's status and the 7-day bounce and complaint rates (like Resend, but not the daily cap numbers, which SES does not publish).

### How SES takes a request

The contract is unchanged: `mail.send.requested` in, `mail.send.result` out. Which account sends a request (pick-sender.ts):

| Request | Sender |
|---|---|
| names a sender (`from`) | that account, Gmail or SES. An address that is neither connected nor a SES account fails for good |
| no `from`, nothing set up | the default Gmail account, as always |
| no `from`, **marketing for a client** that has a SES account | that account. It is never moved to another sender if it cannot send: the send fails with the reason |
| no `from`, **transactional**, `esp.prefer = transactional` | the company's own SES account (`esp.defaultFrom`, else the oldest ready one), only while it is verified. Otherwise Gmail takes it: the preference never holds an invoice back |

The SES send path, in this order:

1. **Allowed to send at all**: the provider is on with both access keys AND the configuration set AND the SNS topic is confirmed; the account is connected and its domain is `verified` at SES; the request is for the account's client; the domain's check is not `bad`. Each is a permanent failure that says what to fix; the mail is never re-routed to Gmail.
2. **The do-not-email list**, per sender, same code as Gmail and Resend.
3. **Soft-bounce back-off** (marketing): same as Resend.
4. **An unsubscribe link** (marketing): same as Resend.
5. **A blind retry is bounded** (the send may have been accepted when no answer came back).
6. **The SES quota** (below): not a daily cap (SES does not publish daily totals), but the account's 24-hour limit.
7. **The request rate** (`esp.ratePerSecond`), then the call. **SES has no idempotency key**, so a send whose outcome is unknown (5xx, no answer) fails for good and tells the sender to look in the provider's log.
8. Attachments (same size limit as Resend, 15 MB).

SES answers: refused message or 400 is permanent; a 429 rate limit or 503 defers (nothing stored, the sender retries); a 401 API key refused, an account suspended, or quota used up defers and shows on the Cockpit; a 5xx or no answer is unknown (permanent; the send fails and the name of the log is given).

**Not accepted is not the same as no answer.** SES never confirms sending; only a `Delivery` event says a message went out. A `Send` event says SES took it. A send that gets no answer at all and whose message may have been accepted fails for good: nothing is stored, and the sender is told to look in the provider's log. A delivery event with an unknown message (a tag mismatch) is ignored.

The result is the same `mail.send.result` with `messageId` `ses:<id>` (never mistakable for a Gmail id), `provider: "ses"`, `suppressed[]` and `warnings[]`. Replies go to the Reply-To (the account's, or the request's `replyTo`); the Mailbox does not read them.

### Bounces, complaints and reputation (SES events via SNS)

SES's configuration set publishes events to SNS; the Mailbox's public webhook parses and applies them (`esp/sns.ts`, `esp/ses.ts`):

| Event | What the Mailbox does |
|---|---|
| `Send` | logs for later (the first Delivery or bounce for that message counts) |
| `Delivery` | counts it, forgets earlier soft bounces of the address, marks the send delivered |
| `DeliveryDelay` | marks the send delayed |
| `Bounce`, Permanent | the address goes on the do-not-email list for **all** mail and is announced as `contact.suppressed`; counted toward the domain's bounce rate |
| `Bounce`, Transient or Undetermined | marketing to the address waits 6, 24, then 72 hours; the third in 14 days puts it on the marketing list |
| `Complaint` | the address goes on the do-not-email list for marketing, **on the sender's list**, announced as `contact.suppressed` and as a withdrawn consent; counted toward the complaint rate |
| `Bounce`, OnAccountSuppressionList | treated as a hard bounce (SES's account-level suppression list) |
| `Reject` | marks the send rejected (identity not verified, message refused); a reason is logged |

Rules for every event: it is **applied once** (the delivery id + type + recipients + company tag are both recorded, so a replay and a second copy under another id change nothing); it must be about a **domain the company registered** AND **a message this Mailbox sent** (a send it recorded, or the `pib_company` tag the Mailbox puts on every SES send). The webhook is SNS (topic-wide), so when the PiB web app or another app shares the SES account and a domain, its bounces and complaints arrive here too: they are acknowledged and ignored when the company is not the sender. The day counters move last, so an event that fails halfway and is re-applied does not count twice.

**SNS prerequisites.** The host's route `POST /api/plugins/partnersinbiz.mailbox/webhooks/ses` (public) hands the plugin the raw body and headers. An SNS message is JSON with `Type`, `MessageId`, `Message`, `Timestamp`, `TopicArn`, `Signature`, `SignatureVersion`, `SigningCertURL`. The signature is verified against the AWS public key at `SigningCertURL` (same `Region.amazonaws.com` as the topic, cached 24 hours, budget 10 fetches per minute per topic ARN). On a SubscriptionConfirmation the webhook fetches the `SubscribeURL` and marks the topic confirmed in company state; on a Notification it parses the inner SES event and applies it; unsubscribe confirmations are logged and ignored. **The host must pass the raw body for text/plain webhook posts** (SNS posts `Content-Type: text/plain`); without it no SNS message is read, and Setup will tell the owner so.

**Reputation.** Same thresholds as Resend: hard bounce rate 2% or more, complaint rate 0.1% or more over 7 days hold marketing back (transactional still goes) until the window clears. Sample sizes: bounce rate from 100 recipients, complaint rate from 1,000 (under the samples, three hard bounces or two complaints are a problem on their own). A bounce or complaint re-judges the domain at once. Reputation is per company and domain.

### Differences from Resend

- **No batch** (`batching: false`). Resend supports batch; SES does not. Marketing is always one recipient per message.
- **No idempotency key.** SES never confirms sending. A send without an answer is unknown and fails for good, because it cannot be repeated without risking delivery twice.
- **Send is not `Sent`.** Resend's webhook says a message reached the provider; SES's `Send` event is log-only. A `Delivery` event or a `Reject`/`Bounce` event is what Resend's `sent` is. Until then nothing is known.
- **Per-recipient events.** SES's `Delivery` and `Bounce` events name the recipients (usually one per message).
- **No tracking domains.** SES configuration sets have no tracking settings (only by a mail client turning it on in the SES console). Campaigns publishes to the same `mail.delivery` so the records are there.
- **No daily cap.** SES publishes a 24-hour limit from the console, not a daily envelope the Mailbox controls. The quota check asks SES at the start, and every send checks it. Over quota the send is deferred.
- **On rollback to 0.6.6** the `ses` endpoint disappears while SNS keeps posting to it (if the subscription is not switched off first). Switch off the SNS subscription before rolling back, or accept that bounce and complaint events stay unprocessed that window.

### Migration 011

`accounts` adds a unique index on (company_id, provider, address), replacing the one per provider. No change to the send or other tables.

### Tools, actions, tables

No new tool. Changed: `list-sending-domains` shows `provider` (resend or ses). The SES webhook is public like the Resend one.

Health on the Cockpit: `mailbox:esp-*` (same format for both providers). Setup: three optional items (SES account, configuration set, SNS topic), one per provider.

Tests: the provider code is tested against mock SES (every documented error answer, quota check), SNS signature verification against independent computation, the sender with every rule above (a replayed webhook, a bad or stale signature, a duplicate event, a domain not yet verified, a message without SES sending it, a soft bounce back-off, a bounce or complaint re-judging the domain). Migration 011 was applied to a restored copy of the live data with `migration-dryrun.sh`.

## 0.8.0: company preferences (PAR-5183, plan PAR-5163)

Deploy: **stop-first** (capability change: adds `access.members.read`; no migration). Skill text changes for every company's agents: the Gmail label is now written `<prefix>/<Category>` (and `<prefix>/Suspicious`) instead of `PiB/...`; PAR's real labels are unchanged because PAR's prefix stays `PiB`. No tool is renamed or removed.

A company owner or admin edits five settings on the **Preferences** tab of the Mailbox page, with no instance admin: sender name (`fromName`), Gmail label prefix (`labelPrefix`), open reply issues (`replyIssues`), assign reply issues to (`triageIssueAssignee`) and mailbox access given without asking (`autoDelegate`). The actions are `mailbox.preferences-load` and `mailbox.preferences-save`; saving checks the person's role with `ctx.access.members.list` (the new capability) and refuses when it cannot.

- Precedence: the company's saved preference, then a value explicitly saved in the host form (the old place), then a neutral default. The label prefix defaults to the company's short name (never `PiB`); the sender name defaults to empty (just the address).
- The instance's own company (PAR) is seeded once with `labelPrefix: "PiB"` plus its saved host values, so its labels, sender name and routing do not change.
- `loadMailboxConfig` reads the five through `mailboxPrefs()` (`src/preferences.ts`), so every reader keeps using `loaded.config`.
- Still in the host form: publicBaseUrl, encryptionKey, google.*, jev, r2, sendRatePerMinute, domainChecks, dkimSelectors, unsubscribe.secret, esp.*, `defaultDelegation` (unused).
- Rollback to 0.7.1 removes the capability and is itself stop-first; the old code ignores the preferences row and reads the host form as before.

## 0.11.0: per-mailbox visibility, sharing and auto-task controls

Deploy: **stop-first** (additive migration `014_mailbox_visibility.sql`).

Each mailbox can now be **Private** (visible only to its owner — hidden from both other employees and company owners/admins in Inbox, Sent, Drafts, and Threads) or **Shared** (visible to everyone with Mailbox access or to specific chosen team members). Client-bound mailboxes remain visible to owners/admins and to `linked`-scoped employees who manage that CRM company.

- **Auto-start tasks per mailbox (`auto_tasks_mode`)**: `company_default` (existing behavior for owner/shared/client mailboxes), `owner` (creates reply tasks assigned to the mailbox owner), or `off` (syncs mail without auto-creating reply tasks or leads; default for new personal employee mailboxes).
- **Employee self-connect**: Employees with Mailbox access can connect their own Gmail account; it defaults to `private`, `auto_tasks_mode: "off"`, and never overrides the company default sender or auto-delegates to company agents.
- **Migration 014**: adds `visibility`, `shared_with_user_ids`, and `auto_tasks_mode` to `accounts`, backfills existing unowned/agent company accounts to `shared`, and adds `managers` to `crm_companies`.

## 0.20.0: cold lane tables (schema only)

Deploy: **stop-first** (additive migration `016_cold_lane.sql`). No code uses the tables yet; a live cold send is still refused.

- `cold_mailboxes`: a lane mailbox with its own id and address, an optional `account_id`, a status (`active`, `paused`, `removed`), a ceiling of at most 25 a day and a pause reason.
- `cold_assignments`: the one mailbox of an enrollment (key: company and enrollment).
- `cold_sends`: one row per reserved slot, unique on mailbox, lane day and slot. The lane day is the calendar day in Africa/Johannesburg. Send-request retention does not touch these rows.
- Rollback: reinstall 0.19.1; the tables stay unused.

## 0.21.0: cold lane mailboxes and send slots

Deploy: **stop-first** (new capability `activity.log.write`). No migration. Nothing sends cold email yet.

- A signed-in person adds, pauses, resumes, removes a lane mailbox or sets its ceiling (1 to 25). Agents and run tokens are refused. Every change is in the activity log.
- `src/cold-lane.ts` reserves slots. The cap follows days with a send: 5 days at 10, 5 at 15, 5 at 20, then 25. 14 days without a send start it again. Sends on one mailbox are at least 5 minutes apart. No slot is given in the first 5 minutes of a lane day (00:00 to 00:05 in Johannesburg), which keeps the spacing across midnight.
- Three hard bounces in 7 days pause the mailbox. After a person resumes it, only newer bounces count.
- A lane mailbox is never the default account or an ordinary sender. Once it has sent cold mail it stays out of ordinary mail, even after removal.
- A reply to a lane mailbox opens a "Reply needed" task that tells the agent to open a child issue for a person, who answers from Gmail. The done check accepts that child issue, a sent reply, or a corrected triage; a draft does not count.
- Only Gmail accounts may join: a Resend or SES account is refused.
- Rollback: reinstall 0.20.1. Pause or disconnect lane accounts first: 0.20.1 treats them as ordinary accounts.

## 0.22.0: cold lane panel

Deploy: hot. No migration, no new capability or action.

- Mailboxes tab: each lane mailbox with its status, sent today against today's cap, ramp day and pause reason, with Pause and Resume.
- A lane mailbox is no longer offered in New draft, in the agent access pickers, or for all module mail or a client. Its mail has no Reply, Reply all or Forward, and a draft on it says why it cannot be sent.
- Rollback: reinstall 0.21.0.

## 0.23.0: cold send path (dry run only)

Deploy: **stop-first** (additive migration `017_cold_campaign_start.sql`). A live cold send is still refused: only the mock outbox of a dry-run company is a cold transport.

- `src/cold-send.ts` handles every `cold: true` request before another sender is chosen. The request must carry `coldSend` (kit): time zones, `checkedAt`, campaign, enrollment, first step or follow-up, `poolDailyCap` and the follow-ups due that day. Without it the send is refused, in dry run too.
- It answers `failed`, `permanent: false`, with `retryAt` inside the next window when it is outside sending hours, over a cap, within 5 minutes of the mailbox's last email, or when the mailbox is paused. No slot is taken and no answer is stored. Checks older than 15 minutes get `retryAt` now, so Campaigns checks the lead again.
- First steps go to the active mailbox with the fewest sends that day. Later steps stay on it: they wait while it is paused and stop when it is removed.
- `dailyCap` counts first steps per campaign and lane day. `cold_sends.campaign_start` is unique per campaign and day, so parallel requests on different mailboxes cannot pass it. Follow-ups due that day keep their room.
- From is the lane mailbox and a Reply-To is dropped. The Retry button is refused for cold mail.
- The lane is the company's own: a cold request whose context names a client is refused for good, before anything is reserved.
- Rollback: reinstall 0.22.0. The new column stays and is empty for the rows that version writes.

## 0.24.0: cold lane state

- `src/cold-lane-state.ts` announces `mail.cold-lane.state` (kit `ColdLaneState`): `open` is true only with a transport for the company (today: the dry-run mock) and at least one active lane mailbox. `domains` holds the last check of each lane domain.
- Sent on every lane change, dry-run switch and domain check, and hourly. Campaigns treats a state older than 24 hours, or none, as closed.
- The event opens nothing in the Mailbox: `src/cold-send.ts` reads the transport and the mailbox again for each email.
- Rollback: reinstall 0.23.1.

## 0.25.0: lane connection tables (schema only)

Deploy: **stop-first** (additive migration `018_lane_connection.sql`). No code uses the tables or columns yet; a live cold send is still refused.

- `lane_credentials`: one row per account with the SMTP and IMAP server, the username and the sealed password, never in `accounts.token_sealed`. `login_stopped_at` and `login_stop_reason` are set together: no login until a person enters the password again. Only ports 587 and 993 are accepted.
- `lane_cursors`: per account and folder, `uid_validity` and `last_uid`. Both are `bigint`, so a query may return them as text.
- `send_requests.handed_over_at`: when an email was handed to the mail server.
- `messages.provider_message_key`: the message id of a provider other than Gmail, unique per account. `gmail_message_id` must be empty on such a row. An `ON CONFLICT (account_id, provider_message_key)` must repeat `WHERE provider_message_key IS NOT NULL`.
- Both tables are removed with their account by a cascade, so the account removal of 0.24.0 also deletes the password.
- Rollback: reinstall 0.24.0; the tables and columns stay unused.

## 0.26.0: lane mailbox connection

Deploy: no migration; needs 0.25.0's tables. The Mailbox settings must hold the token encryption key.

- `src/lane-connection.ts` holds connect, edit, disconnect and delete; `src/lane-net.ts` the address check and one sign-in to SMTP (587, STARTTLS required) and IMAP (993). The host name is resolved once and TLS verifies the name on the checked address.
- Actions `mailbox.lane-connections`, `mailbox.lane-connect` and `mailbox.lane-edit`, and `mailbox.disconnect` and `mailbox.delete-account` on such a mailbox, are for a company owner or admin signed in to Paperclip (`requireLaneAdmin`).
- The password travels under `params.credentials`, which the host's log redactor covers. It is sealed with key purpose `mailbox-lane` together with the account id, both hosts and the username, all checked on opening (`openLanePassword`).
- An account with provider `imap` is always a lane mailbox: never the default, never an ordinary sender.
- The worker build has a `createRequire` banner, which `imapflow` needs. Check a build with `node dist/worker.js`. Keep `logger: false` on `imapflow`: its log goes to stdout, the worker's channel to Paperclip.
- Rollback: disconnect the lane mailboxes, then reinstall 0.25.0.
