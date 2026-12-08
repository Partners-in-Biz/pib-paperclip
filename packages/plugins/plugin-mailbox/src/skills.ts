import type { PluginManagedSkillDeclaration } from "@paperclipai/plugin-sdk";
import { withFrontmatter } from "@partnersinbiz/pib-plugin-kit";

export const MAILBOX_DRAFT_SKILL = `# Mailbox

The company's Gmail hub, with the \`partnersinbiz.mailbox\` tools. Every plugin here sends and receives mail through it. You read, draft and (when allowed) send on the mailboxes delegated to you.

## Start here
- \`list-mailboxes\`: every account, its Gmail status, which one is the default sender, the client a mailbox belongs to (\`client\`), and your delegation on it (\`mayRead\`, \`mayDraft\`, \`maySend\`). Use its \`accountId\` in the other tools. The Operator already has read and draft on the company's own mailboxes.
- No delegation on the mailbox you need: that mailbox carries \`askToOwner\`. Pass it to \`partnersinbiz.cockpit:ask-owner\` once, unchanged. The owner's yes creates the access and checks it, and you are woken with it in place: do not ask again, and do not ask in a comment. Sending stays with a person unless they allow it. Access a person removed stays removed.

## Reading
- \`list-inbox\`: inbound mail with triage (\`category\`, \`urgency\` 0 can wait to 3 urgent, \`needs_reply\` probability, client, attachments).
- \`search-mail\` runs a Gmail query (headers and snippets only); \`get-message\` reads one message's text (truncated); \`list-threads\` groups by thread; \`mark-read\` marks read here and in Gmail.
- A client message (the CRM's signing email, report or sign-off: send context kind \`client_message\`) may carry a private link that signs for the client. The Mailbox keeps no text of it after the send, and \`get-message\` and \`search-mail\` answer \`withheld: true\` with no text or snippet. Never ask a person to paste it, forward it or open its link; if a signing email needs checking, ask the CRM's work issue, not the mailbox.
- Read only what the task needs. Never copy mailbox credentials or tokens into an issue.

## Attachments
- Inbound mail auto-attaches files to its "Reply needed" issue (up to 10 files / 10 MB each; phishing/private mail skipped), and child issues inherit ancestor task attachments automatically.
- \`attach-to-issue\` (\`messageId\`, \`issueId\`, optional \`attachmentId\`, \`account\`) copies email files straight onto any Paperclip issue (deduped). Prefer it over \`get-attachment\` when sharing files with tasks or other seats.
- \`get-message\` lists each \`attachmentId\`. \`get-attachment\` returns \`filename\`, \`mime\`, \`bytes\`, an https \`url\` (15 min), and \`text\` for statements (CSV/OFX/QIF/TXT/MT940 ≤200 KB) for \`partnersinbiz.accounting:import-statement\`. Without R2, statement text and \`attach-to-issue\` still work.
- A photo, PDF, audio or MP4 file you must hold yourself comes through the tool gateway with \`get-attachment\` \`file: true\`: recipe in \`references/attachment-file.md\`.

## Drafting and sending
- \`create-draft\` on a mailbox where \`mayDraft\` is true: \`to\` (and \`cc\`, \`bcc\`), subject, \`body\` (optional \`html\`). \`replyToMessageId\` keeps the Gmail thread. \`replyTo\` and \`fromName\` set where replies go and the name shown when it is not the mailbox's own. Always pass \`purpose\`. Only \`reply\` or \`followup\` with \`replyToMessageId\` (the stored message it answers), or \`invoice\` (mail the client asked for), may be sent by you to an existing client; a reply or followup without \`replyToMessageId\` is held. Any other purpose (upsell, proposal, offer, outreach, referral, review-ask, promotion, newsletter, idea, other), no purpose, or \`unasked: true\` holds the draft: \`send-draft\` is refused when a recipient is an existing client (CRM customer by contact, domain or billing email), and a person sends it from the Mailbox drafts. A plugin's draft is held the same way. Mail to a prospect with no customer record is not held. A newer draft of yours with the same purpose and first recipient replaces your older open one. Every draft stays in the Paperclip Mailbox drafts, never in Gmail Drafts.
- A mailbox that belongs to a client sends only that client's mail, as the client. Never draft another client's or the company's own mail on it, and never put a client's mail on the company's own mailbox to avoid that.
- A person may edit your draft, ask you for a new version, or delete it with a reason. A rewrite request arrives as an issue: save the new text over the same draft with \`update-draft\` (\`messageId\`, then \`subject\`, \`body\`, optional \`html\`; never a second draft), then say what you changed. A deleted draft arrives as an issue with the person's reason: do not draft it again; close with one **Learned:** line.
- \`send-draft\` only where \`maySend\` is true. Without a connected Gmail account it queues the draft for a person: say so; never claim it was delivered.
- Every email says who we are. Writing to or for a client: read \`partnersinbiz.crm:get-client-profile\` first (brand voice, banned words). The person you write to may work for several companies: \`partnersinbiz.crm:get-contact\` lists them all; follow the \`crm-records\` step \"A person who works for several companies\" (profile and memory for each, say which company each point is about, never leak one company's details into another's) before you draft. Replies, invoices, quotes and payslips are transactional; campaigns and sequences are marketing and never reach an address that opted out.
- \`create-email-template\` and \`list-email-templates\` keep reusable copy.

## Where inbound mail goes
New mail is triaged every 2 minutes (the sender in the CRM, a reply to mail a plugin sent, then Jev or keyword rules) and labelled \`<prefix>/<Category>\` in Gmail (the company's own label prefix; a message's \`labels\` show the exact names, e.g. \`<prefix>/Lead\`). Then:

| Mail | Who acts | What happens |
|---|---|---|
| Lead, sender not in the CRM | CRM, then its Account Manager | Handed to the CRM as a lead and re-sent until the CRM answers. The CRM opens the follow-up, so no reply issue here. |
| Lead from a known contact, client, support | Account Manager (else Operator, else owner) | One "Reply needed" issue per thread: read it, draft, send (or queue), log it on the contact (\`partnersinbiz.crm:find-records\` finds it). |
| Reply to an email we sent | The plugin that sent it | Campaigns (follow up, stop, opt-out), CRM sequences, Billing (quote or invoice replies). |
| Proof of payment | Billing | Matched to the invoice; a person confirms the payment. |
| Invoice or bill from a known supplier | Billing | Drafted as a supplier bill to complete. |
| Bank statement | Bookkeeper | Accounting opens "Bank statement received" with the message id, attachment ids and mailbox: \`get-attachment\`, then \`partnersinbiz.accounting:import-statement\`, then reconcile. |
| Newsletter, notification, personal, other | Nobody | Labelled only. |
| Spam or phishing (\`<prefix>/Suspicious\`) | Nobody | Never open its links, reply or act on it. |

Never answer a legal threat or a money question you cannot check: ask the owner.

## One issue per thread, in the client's project
A thread keeps its one "Reply needed" issue. New mail that needs a reply reopens it if it was closed, or wakes you if it was blocked, with a comment naming the new message: answer that message, not only the first one.

The issue opens in the client's own project when the sender is a reliable match: an outside sender the CRM knows, a client mail mapping, or a person's correction. When a sender contact belongs to several CRM companies, the Mailbox checks all of that contact's companies and their projects (listing them on the issue if more than one company has projects). Mail from our own staff and Jev's guesses open with no project. Work beyond a reply (a fix, a build, a change list, a publish) **must** go in a child issue in the project it belongs to: \`partnersinbiz.crm:list-client-projects\` lists a client's projects (including projects across all companies linked to a contact or sibling companies of a projectless holding company), and platform work goes in the company's own platform project. Unsure which project: still open the child issue with no project, assign it to Engineering or the Operator to route, and say so — do not guess, because the project decides the repository, and never skip creating the child issue.

## Closing a "Reply needed" issue
When you close an issue this module opened, it checks the work; if it reopens, it lists what's missing: finish those. Done means:
- The thread's newest mail that needs a reply has your reply draft (\`create-draft\` with \`replyToMessageId\`) or a sent reply after it, OR \`correct-triage\` set \`needsReply: false\`.
- If the mail asks for changes, fixes, builds, or deliverables (\`asksForWork\`), a child issue was opened after that mail arrived (or \`correct-triage\` set \`asksForWork: false\` when no work ticket is needed). Never close \`done\` with only a holding draft and a passive comment saying someone else should escalate or decide — open the child issue, call \`partnersinbiz.cockpit:ask-owner\`, or mark the issue \`blocked\` if a tool fails.

## Do-not-email list
- A message whose subject or first line is "unsubscribe" or "stop" (the unsubscribe header sends one) puts the sender on the list for marketing mail. The list is per sender: an opt-out on a client's mailbox is that client's list, the company's own mailbox has its own.
- A hard bounce puts the address on the list for all mail; a delay notice does not.
- Opt-outs from Campaigns and the CRM join the same list, and the Mailbox shares its own (\`contact.suppressed\`).
- Marketing sends leave out every listed address and carry an unsubscribe header (an https one-click link too when there is one); every send leaves out hard bounces. A send with nobody left fails for good with the reason; \`mail-status\` shows it and any recipients left out.
- Someone asks to stop in other words: record it with \`partnersinbiz.crm:set-email-status\` (unsubscribed) for a CRM contact, or \`partnersinbiz.campaigns:suppress-address\` for any address. Either tells every module.
- A person erased on request leaves only a hash behind so they are never mailed again. You never erase mail yourself: the CRM runs an approved erasure (\`references/privacy.md\`).

## Sender domains
Mail from a domain with no SPF, DKIM or DMARC bounces or lands in spam. \`check-sender-domain\` reads the DNS of a domain (SPF, DKIM, DMARC, MX; nothing is changed) and returns healthy, warn or bad with each problem and fix, plus the exact records to add for a new client domain. \`sender-domain-health\` returns the last stored check of every sending domain. Before a campaign goes out from a domain it must be healthy. Through Gmail the Mailbox itself blocks nothing; a domain at the email provider is held back when its check is bad (see Email provider). A plain check is a lookup only: it does not add the domain to the company's sender domains, so use it freely on a lead's or vendor's domain; pass \`watch: true\` (or the client it sends for) only for a domain the company or a client really sends from. DNS is edited by whoever controls the domain, so hand them the \`onboarding\` steps in one \`partnersinbiz.cockpit:ask-owner\`, then check again when they say it is done. Never call a domain healthy without a check. Details: \`references/sender-domains.md\`.

## Email provider: sending as a client's own domain
Gmail is the default sender and the only inbox. For a client's mail to go out as the client's own verified domain the Mailbox can also send through an email provider (Resend or Amazon SES): a send-only account (no inbox) on a domain the provider has verified.
- \`add-sending-domain\` (\`domain\`, \`clientKind\`/\`clientRef\`, \`replyTo\`) registers the domain and returns the EXACT DNS records and who adds them. **DNS is never yours to edit.** Put the steps in ONE \`partnersinbiz.cockpit:ask-owner\` for the owner, or the client or their web host, wait, then run \`check-sender-domain\`. If it says the provider is not ready, pass the owner steps it gives to the owner in that single ask: you cannot create the account or the key.
- \`list-sending-domains\`: status, records still to add, today's cap and warm-up day, the 7-day bounce and complaint rates. A domain is ready only when the provider verified it and \`check-sender-domain\` is not bad.
- A request names the account in \`from\` like any identity (\`list-mailboxes\` shows \`kind: email-provider\`). A client's mail goes from that client's own account and is never moved to Gmail or to another client's domain; if it cannot send it fails and says why. Marketing (Campaigns bulk, CRM sequences) goes through SES; everything else, meaning replies, client mail and invoices, stays on Gmail.
- The Mailbox enforces: nothing goes out from a domain the provider has not verified or whose check is bad; marketing needs an https one-click unsubscribe link; a new domain's marketing is capped per day (50, then 100, 200 ... up to the steady cap over 13 days; transactional is never held back); a hard bounce puts the address on the list for all mail, a complaint on that SENDER's marketing list, a soft bounce pauses marketing to it 6, 24, then 72 hours; a domain at 2% hard bounces or 0.1% complaints over 7 days is held back for marketing.
- Never send a test through the provider, and never use it to get round an approval: campaign launches, sequences and invoices keep the approval gates of the plugin that asks. \`mail-status\` shows what happened to a message the provider took (delivered, bounced, complained). Never retry a send refused because SES is in the sandbox (a person must ask AWS for production access). Never retry a send that failed with an "unknown outcome" against SES (a person checks the SES console; the later \`Send\` event reconciles it).
Details and troubleshooting: \`references/email-provider.md\`.

## Client mail sent to us
A client's website form or a BCC copy that arrives in a company mailbox is the client's, not the company's own lead. \`list-client-mail-maps\` shows the mappings and the sender domains of mail that looks like a client's but is not mapped; \`map-client-mail\` maps a domain or address to a client (find the client with \`partnersinbiz.crm:find-records\` first), and \`remove-client-mail-map\` undoes one. Mapped mail is filed under the client and its leads go to the CRM in the client's scope. Details: \`references/client-mail.md\`.

## Triage
- \`correct-triage\` fixes the category, urgency, needsReply, asksForWork or client (\`company:<id>\`, \`contact:<id>\`, \`none\`). Corrections improve the accuracy stats.

## Mail other plugins send
- Billing, Payroll, CRM, Campaigns and others send through the Mailbox with events. \`mail-status\` with the request key shows sent, retrying, or failed and why.
`;

export const SENDER_DOMAINS_REFERENCE = `# Sender domains

## What the check reads
- **MX**: where mail to the domain goes. No MX means replies and bounces cannot arrive. Google Workspace uses the single record \`1 SMTP.GOOGLE.COM\` or the ASPMX set.
- **SPF**: one TXT record at the domain starting \`v=spf1\`. For Gmail it must include \`_spf.google.com\` and end in \`~all\` (or \`-all\`). Two SPF records break both. SPF allows 10 DNS lookups through its includes; the check counts them.
- **DKIM**: a TXT record at \`<selector>._domainkey.<domain>\`. Tried: google, default, selector1, selector2, resend, k1, s1, s2, mail, dkim, smtp, and any selector in the Mailbox settings or the \`selectors\` parameter. At least one valid key is needed. A 1024-bit key is reported as a note: 2048 is current.
- **DMARC**: a TXT record at \`_dmarc.<domain>\` (a subdomain inherits the organisational domain's). \`p=none\` only reports; it is the right first step. It becomes a warning after 30 days of sending: raise it to \`p=quarantine\`, later \`p=reject\`, when the reports (\`rua\`) show only your own mail.

## Reading the result
- \`bad\`: no SPF, two SPF records, SPF over 10 lookups, no DKIM key, or no MX for a domain with a mailbox. Fix before sending marketing mail.
- \`warn\`: no DMARC yet, \`p=none\` for over 30 days, SPF without Google's include, or DNS that could not be read this time. \`unreadable\` is never "missing": the result carries the \`dig\` commands to run by hand.
- \`healthy\`: all in place. \`sendReady\` is true when SPF, a DKIM key and DMARC exist.
- A free-mail domain (gmail.com, outlook.com) is authenticated by its provider: nothing to check.

## A new client domain
1. \`check-sender-domain\` with the domain (and \`clientKind\`/\`clientRef\`): it is watched daily from then on.
2. Its \`onboarding.steps\` are the exact records to add, in order. Put them in one \`partnersinbiz.cockpit:ask-owner\` for whoever controls the DNS (the owner, or the client or their web host). The agent cannot edit DNS.
3. When they say it is done, run \`check-sender-domain\` again. DNS can take a few hours.
4. Only then send campaigns from that domain, from a mailbox set up for that client.
`;

export const CLIENT_MAIL_REFERENCE = `# Client mail sent to a company mailbox

## Why
The company's own mailboxes are its own, so a lead from them was filed as the company's lead. A client's website form BCC'd or relayed to a company mailbox was misfiled that way (AHS Law, three times).

## Mappings
- \`sender_domain\` / \`sender_address\`: mail FROM the client's site or system (a web host sending the form). The visitor is the person in Reply-To.
- \`recipient_domain\` / \`recipient_address\`: mail TO the client's address or an alias we forward (a BCC copy, \`leads+client@ourdomain\`).
- A specific address beats a domain, the sender beats the recipient. A domain rule covers its subdomains. The company's own domain and free-mail domains are refused.

## What a mapping does
- The message is filed under the client (\`client_kind\`, \`client_ref\`, triage source \`mapping\`).
- A sender mapping with a visitor in Reply-To makes it a lead for that client: \`lead.captured\` goes to the CRM with the client's scope and the visitor as the person (no person when there is no Reply-To: the website's address is not one).
- Without a mapping nothing changes: it stays the company's own. Mail that looks like a client's (a relayed form, or a client's CRM domain) is flagged \`needs_mapping\` and listed by \`list-client-mail-maps\`.
- A mapping marked \`countOnly\` (AHS Law's rs@ahslaw.co.za) is a lead we only count: needsReply is 0, no Reply-needed issue opens, and \`create-draft\` and \`send-draft\` refuse its enquirers. Never contact them; the client answers its own leads.
- Adding a mapping files the flagged mail of the last 30 days and re-sends those leads in the client's scope under a new key (\`supersedes\` names the old one). The CRM decides how to merge.

## Doing it
1. \`list-client-mail-maps\`: read a sample with \`get-message\` (the \`sampleMessageId\`).
2. Find the client in the CRM (\`partnersinbiz.crm:find-records\`). Only a real client id is accepted.
3. \`map-client-mail\`. If you are unsure whose it is, ask the owner once rather than guessing: a wrong mapping files a lead under the wrong client (\`remove-client-mail-map\` undoes it).
`;

export const PRIVACY_REFERENCE = `# Erasure, consent and the do-not-email list

- The CRM starts an erasure only after a person approved it. The Mailbox then erases every stored message to or from the address (headers, snippet, triage, drafts), the decisions about them, the send records' recipients and bodies (the record stays so a repeated request is still refused), a lead waiting to reach the CRM, and its copy of the CRM contact. The Reply-needed issue's title and description are replaced.
- It keeps, and says so: a do-not-email marker that holds only a hash of the address (so the person is never emailed again and their old mail is never imported again), and the Gmail copies, which the Mailbox cannot delete permanently: a person deletes them in Gmail if there is no reason to keep them.
- An address that is one of the company's own mailboxes is refused (it would erase the mailbox) and the request stays open for a person.
- A withdrawn marketing consent from another plugin puts the address on that sender's marketing list. A given consent never removes anyone from the list.
- Agents never erase mail or edit the list to undo an opt-out. If someone asks to be forgotten, say the request goes through the CRM and the owner approves it.
`;

export const ATTACHMENT_FILE_REFERENCE = `# Getting an email file with get-attachment file: true

A photo, PDF, audio or MP4 file you must hold yourself (\`attach-to-issue\` does not fit, e.g. another company's issue) comes through the tool gateway with \`file: true\`. The type is read from the bytes (HEIC, M4A, MOV and other types are refused). The gateway saves a large file as a run file. \`$API\` is the API base (ending in /api), \`$TOK\` your pcgt_ gateway session token.
1. \`curl -sS -X POST "$API/tool-gateway/tools/call" -H "x-paperclip-tool-gateway-token: $TOK" -H "Content-Type: application/json" -d '{"tool":"partnersinbiz.mailbox:get-attachment","parameters":{"messageId":"...","attachmentId":"...","file":true}}' > out.json\`
2. Stop condition. Continue only when the call is \`completed\` and \`.result.savedFiles[0].artifactId\` exists, or \`.result.result.data.file.data\` does not start with \`[Paperclip withheld\`. On \`capture is busy\` retry once, else stop and report. Never call \`/assets/null\`.
3. Get the bytes: \`curl -sS "$API/assets/$(jq -r '.result.savedFiles[0].artifactId' out.json)/content" -H "Authorization: Bearer $PAPERCLIP_API_KEY" -o "$NAME"\`, or inline \`jq -r '.result.result.data.file.data' out.json | base64 -d > "$NAME"\`. \`NAME\` is \`.result.result.data.file.filename\`, \`TYPE\` is \`.result.result.data.file.mimeType\`.
4. Upload: \`curl -sS -X POST "$API/companies/$C/issues/$I/attachments" -H "Authorization: Bearer $PAPERCLIP_API_KEY" -H "X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID" -F "file=@$NAME;type=$TYPE"\`.
Over 10 MB, or a file that belongs in Drive: \`partnersinbiz.crm:drive_file_save\` instead.
`;

export const EMAIL_PROVIDER_REFERENCE = `# The email provider (Resend or Amazon SES)

## What it is for
Everything sent through the Mailbox used to leave from one Gmail account. The provider is a second kind of account, **send-only**: a From address on a domain the client owns, signed with that domain's own DKIM key, so the client's reputation is the client's, an opt-out or complaint lands on the client's list, and volume is not limited by one Gmail account. Gmail is still the default and the only way to read mail.

## Who does what
| Step | Who | How |
|---|---|---|
| Provider account (Resend, or AWS SES with IAM access keys), plus configuration (Resend webhook or SES configuration set with SNS topic) | the owner, once | the Setup items "Email provider": each has its link and steps |
| Register a client's domain | an agent | \`add-sending-domain\` |
| Add the DNS records | the owner, or the client or their web host | the steps \`add-sending-domain\` returns, handed over in one \`partnersinbiz.cockpit:ask-owner\` |
| Verification | the provider, then the Mailbox | the Mailbox asks every hour (Resend) or reads it from the provider's status (SES); \`check-sender-domain\` asks now |
| Sending | the plugin that asks (Campaigns, CRM, Billing, Payroll...) | a \`mail.send.requested\` with \`from\` set to the account's address, or none |

## The records
**Resend** asks for an MX and a TXT (SPF) on its return-path host \`send.<domain>\`, a TXT (DKIM) at \`resend._domainkey.<domain>\`, and you add a DMARC TXT at \`_dmarc.<domain>\` (start at \`p=none\`) when the domain has none. **Amazon SES** has three DKIM CNAME records (one for each token) at \`<selector>._domainkey.<domain>\` pointing to Amazon's domain, and when a custom MAIL FROM is set, an MX and TXT (SPF) at that host. A subdomain such as \`updates.client.co.za\` keeps the client's reputation apart from their main mail and does not touch their existing records. The records are added in the DNS zone of the registered domain; the result lists both the full host and the host to type in that zone.

## Statuses (provider-specific)
**Resend statuses:**
| \`status\` | Meaning | What to do |
|---|---|---|
| \`not_started\`, \`pending\` | the provider has not seen the records yet | wait (hours), or ask who adds DNS whether they did; nothing is sent |
| \`temporary_failure\` | the provider could not read the DNS this time | it retries; ask again later |
| \`failed\` | a record is missing or wrong | compare the DNS host with the records in \`list-sending-domains\`; the person fixes it |
| \`verified\` | ready: the account is connected | the daily check watches it |

**Amazon SES:** reads the identity and DKIM status from the AWS console (Identities tab) directly. When the identity is verified for sending and DKIM succeeds, the domain is ready to send.

## Caps and reputation
Day 1 is the UTC day of the first send. Caps for marketing: 50, 100, 200, 400, 700, 1000, 1500, 2000, 3000, 4000, 5000, 6000, 8000, then the steady cap (default 10,000). A domain idle for 30 days starts again. Only a person can mark a domain as already established or give it its own cap. Over the cap marketing is deferred and tried again (the sender retries for about three days). Over any 7 days, 2% hard bounces (judged from 100 recipients) or 0.1% complaints (judged from 1,000 recipients; under those, three hard bounces or two complaints) hold the domain's marketing back until the window clears, and Campaigns will not launch from it. Fix the cause (where the list came from, who it was sent to), do not wait it out and repeat it.

**Lifting a hold sooner is for a person only.** On the Mailboxes tab the domain's card has Lift the hold: the person writes what was fixed, it is recorded with their name, and only bounces and complaints from then on are counted (a new one can hold the domain again). You have no tool for it and must not look for a way round it: put the domain and what was fixed in one \`partnersinbiz.cockpit:ask-owner\` and wait. Setup shows the item "marketing is held for ..." to the owner.

## Tracking (Resend only)
Open and click tracking are a setting of the DOMAIN at Resend, never of one message. The Mailbox registers a domain with both off and never switches them on; a person may in the Resend dashboard (\`list-sending-domains\` shows \`tracking\`). A client message (kind \`client_message\`: a signing email, a report) is refused for good through a domain with either on, or when the provider does not say, because click tracking rewrites links through Resend's own address and would break the private link (it lives in the URL fragment) and show it to Resend. The answer says how: switch tracking off at resend.com/domains (Domains, the domain, Configuration), or send that message from the client's Gmail mailbox. Do not retry it in a loop. (Amazon SES does not track opens or clicks.)

## What a delivery event does
Delivered: counted. Delayed: noted, nothing suppressed. Hard bounce (Permanent): the address is suppressed for ALL mail. Soft bounce (Transient or Undetermined): marketing to the address waits 6, 24, then 72 hours; the third in 14 days suppresses its marketing. Complaint: suppressed for marketing on the sender's list (a client's, or the company's own). A message to several recipients does not say which one an event is about, so it suppresses nobody (marketing is one recipient per message). Events about a domain the company did not register, or a message the Mailbox did not send (another app on the same provider team), are ignored. The Mailbox announces each result as \`mail.delivery\` for any plugin that records it; the send's own \`mail.send.result\` stays the one answer the sender settles on.

## When something does not send
- "not verified" / "not ready": the Setup items or the DNS are not done: say so, do not retry in a loop.
- "refused the Mailbox's API key": the owner makes a new full-access key (Resend) or creates new IAM credentials (SES); sends wait and are tried again.
- "marketing needs an https one-click unsubscribe link": the unsubscribe secret and the reverse-proxy rule are not set up, and the request carried no link of its own.
- "SES is in the sandbox": the person must ask AWS for production access; it is not retried in a loop. Until then, marketing is refused and transactional mail is sent only to verified recipients.
- "The provider did not answer" (Resend) or "unknown outcome" (SES): the provider never answered and it is unknown whether the message was delivered. Look in the Resend dashboard (Emails) or the SES console (Configuration sets, then the domain, then Sending metrics) before sending it again, because it may have been delivered. Do not retry it in a loop; a person checks the provider's log and reconciles it.
- Never send from Gmail as the client to get round any of these: the client's mail does not leave as the company.
`;

export const SKILLS: PluginManagedSkillDeclaration[] = [
  {
    skillKey: "mailbox-draft",
    displayName: "Mailbox",
    slug: "pib-mailbox-draft",
    description: "Read, draft, send and route company mail on delegated Gmail mailboxes; attachments, the do-not-email list, sender domain checks, client mail, and sending as a client's own domain through the email provider.",
    markdown: withFrontmatter(
      { name: "pib-mailbox-draft", description: "Read, draft and send email on delegated Gmail mailboxes, fetch attachments, know where each kind of inbound mail goes, respect the do-not-email list, check a sender domain's SPF, DKIM and DMARC, file client mail under its client, and register a client's sending domain at the email provider (the DNS records go to the owner or the client; DNS is never edited by an agent). Send only when the delegation allows it." },
      MAILBOX_DRAFT_SKILL,
    ),
    files: [
      { path: "references/sender-domains.md", content: SENDER_DOMAINS_REFERENCE },
      { path: "references/client-mail.md", content: CLIENT_MAIL_REFERENCE },
      { path: "references/privacy.md", content: PRIVACY_REFERENCE },
      { path: "references/email-provider.md", content: EMAIL_PROVIDER_REFERENCE },
      { path: "references/attachment-file.md", content: ATTACHMENT_FILE_REFERENCE },
    ],
  },
];
