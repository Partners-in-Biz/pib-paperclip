# Billing

Paperclip plugin `partnersinbiz.billing` (0.7). Customer-facing money for PiB: invoices, quotes, credit notes, EFT proof of payment, suppliers' bills, expenses with receipts, time, retainers and operational reports. Every financial event posts to the Accounting plugin as a journal. Money is integer minor units (cents) everywhere.

**0.26.2** (PAR-17088): **person- and run-caused wakes name their cause.** A wake a person's action causes (a payment recorded, a payment or proof of payment confirmed, a credit, a write-off, a draft deleted, a deal won in the CRM) names that person, and an agent run's tool call names the agent and its run, so the host no longer runs it as the agent service. Jobs, bank feeds, payment webhooks and client emails still name nobody. No migration, no new capability. Rollback: redeploy 0.26.1.

**0.26.0** (PAR-16412, epic PAR-16409 M3, needs plugin-partners 0.5.0): **partner invoices become received bills.** An invoice sent (emailed or marked sent) to a CRM company that the Partners plugin bound to an active Partner Link, with `autoMirrorInvoices` on, is drafted once as a bill in the partner's workspace (`source = 'partner_invoice'`, their supplier is the sender, with the partner's own CRM company when they bound one, else a text supplier; the invoice number is the supplier reference; same currency, VAT, lines, dates and a copy of the PDF in the partner's private R2). The partner's normal bill approval issue opens in their Inbox; their "done" approves it into their books. Nothing is approved or paid for them. Sync: the sender voids the invoice -> the partner's bill is cancelled while it is unpaid (an approved one gets its journal reversed; a paid one stays and its approver is told); the sender's invoice changes paid state -> `bills.partner_payment_status` follows; the partner pays the bill -> the sender gets a proof-of-payment check (`pops.source = 'partner'`), never a recorded payment. Billing knows which CRM company is which partner from its own copy of the Partners plugin's `crm_binding.updated` events (`partner_crm_bindings`), the way it keeps the CRM projection: a plugin may not read another plugin's schema. Bindings made before this version is deployed are not copied until they are saved again (re-bind on the Partners page). Links have no "ended" state yet; unbinding the CRM company stops the mirror. UI: a "Partner invoice" badge with the sender's sync state under Costs -> Bills, and "Delivered to partner workspace" on the sender's invoice. Migration `019` (additive: four `bills` columns, unique index `(company_id, partner_source_company_id, partner_invoice_id)`, table `partner_crm_bindings`, POP source `partner`): a **stop-first** deploy. No new capability. Rollback: redeploy 0.25.2; the columns and table stay unused and mirrored bills stay ordinary draft bills.

**0.24.1**: src-only (kit 0.24.2, PAR-15008 / PAR-15197): a rebuild on the current kit, whose access guard subscribes to Setup's `access.updated`, so this plugin stores its copy of the access switch and grants and confirms with `access.synced`. With the switch off nothing changes for a call. No migration, no capability change.

**0.24.0** (PAR-12675, spec PAR-12578 stage A): every page action, agent tool and API route, and the invoice card actions, goes through the kit access guard, with its permission in `src/access-table.ts`. With the company's access switch `off` the guard passes every call on unchanged. No migration, no capability change.

**0.23.0** (PAR-14420): the invoice card for Planning Canvas boards: slot `card-invoice` with `entityCard` (search and related), and the `canvas.cards.*` actions through the kit's `registerCanvasCards`. Needs the core release with the card contract; deployed first, core drops `entityCard` and no tab shows. No migration, no capability change.

**0.22.4** (PAR-14008): src-only. The hourly setup-status job acts only for companies the host lists as actionable (kit `jobCompanyIds`), so a company with no saved settings gets no host call. No migration, no capability change.

**0.21.3** (skill sync never holds a call up): src-only; a tool call, a page action or the page load waits at most 2 s for the managed-skill sync and goes on while it finishes behind it; a failed sync is tried again after 5 minutes, not on every call (kit `soon`, `createSkillSyncGuard`). Before this, each call waited for the host after every worker restart, and on a company with many skills that ran into the host's 30-second limit.

**0.21.2** (recurring revenue wording): the Overview's "MRR … from 3 retainers and repeating invoices" counted repeating-invoice schedules as retainers; `mrrMetrics` now returns `retainers` and `repeating` apart (`active` stays the sum) and the card reads "from 1 retainer and 2 repeating invoices". Reports gains a "Repeating invoices" KPI. `billing.update-recurring` accepts `templateInvoiceId` to move a schedule to another of the company's invoices (one live schedule pointed at a draft cancelled as a duplicate). No migration, no capability change: src-only.

**0.20.0** (billing send approval, step 4 of 4, PAR-6994): the send ticket freezes the recipients (`invoices.approval_recipients`) and the mail goes to exactly those; when the mail is sent, `sent_to` and `sent_message_id` are recorded and one comment is posted on the ticket. **Behaviour change:** with email on, an invoice whose customer has no email address can no longer get a send ticket; fix the CRM contact first (or pass `sendTo`).

**0.19.0** (billing send approval, step 3 of 4, PAR-6993): only a person's "done" sends an invoice (an agent, system or plugin close reopens the ticket); a failure before the mail is queued (no PDF, R2 down or unset with email on, or a permanent mail failure) reopens the ticket with the error and leaves the invoice a draft with its number. Orgs without R2 now get a failed send and a reopened ticket instead of an email without the PDF.

**0.18.0** (billing send approval, step 2 of 4, PAR-6992): an invoice draft is created with no number (`invoices.number` NULL, shown as "Draft"); the number is claimed from the org sequence by `ensureInvoiceNumber` inside the send that follows a person's "done" (and in mark-sent). Quotes and credit notes are still numbered at creation. Rollback: see "Rolling back 0.14.0" below; do not re-pin 0.13.0 or older while NULL drafts exist.

**0.17.0** (billing send approval, step 1 of 4, PAR-6991): `invoices.number` may be null and `invoices` gains `approval_recipients`, `sent_to` and `sent_message_id` (migration 017). **No behaviour change**: every creation site still assigns a number, and the previous release runs on the migrated schema. Rollback: redeploy 0.16.0; the columns stay unused.

**0.7.1** (audit Q1b-2 / Q5-1 canary, "a rehearsal is harmless"): nothing the canary client does opens an issue or wakes anyone any more (see "The canary rehearsal", below). The Acceptance agent's quote-to-invoice journey accepts a canary quote, converts it itself and asks for the send approval; when the CRM marked the canary deal won, Billing opened "Deal won: … convert quote" and woke the Account Manager, which converted the quote at the same moment, so the journey's own `convert-quote` was refused ("Only an accepted quote can be converted") and the journey failed. A won canary deal now opens no issue and the other event and daily paths leave the canary out too. **No migration, no new capability, no new core read table**: a src-only release (rsync, then the plugin upgrade call). The skill gained one sentence (sync skills after the deploy).

**0.7.0** (audit Q1b-2 lead to cash, Q1b-11 e-sign): when a client signs a quote, proposal or agreement on the CRM's e-sign page, Billing **drafts the invoice for that signature by itself, once, and never sends it** (see "A client signed", below). It listens to the CRM's `plugin.partnersinbiz.crm.deal.accepted` and `plugin.partnersinbiz.crm.quote.accepted`, checks what the CRM cannot (the quote exists, is the same client's and equals the signed amount), and a difference means no invoice and an issue for the Account Manager that says exactly what differs. One new migration (`013`, DDL only, proven on a copy of the live data), **no new capability, no new core read table**: the deploy is stop-first only because of the migration.

**0.6.0** (audit Q5-6, Q8-11, Q10-6 money in, Q10-13, Q1b-2 canary): approvals can no longer open unassigned (kit routing), agent list tools return small paged answers, customers can pay an invoice online (PayFast ZAR / PayPal USD·EUR·GBP — see Online payments), a confirmed payment is matched and posted by itself, refunds are recorded, and a POPIA erasure request is handled. One new migration (`012`), **one new capability: `webhooks.receive` (stop-first deploy)**. A pre-existing bug is fixed too: the first send of an invoice showed "R 0.00" as the amount due in its email and PDF (the document was made while the row was still a draft); a test now holds it.

Agents draft and ask. A person approves every send, every money change and voids. Billing has no agent role of its own: the Account Manager (CRM plugin) carries the `pib-invoice-draft` skill, and Billing's work goes to it (else the Bookkeeper, the Operator, the owner).

## Rolling back 0.18.0 (numbers claimed at send)
Older versions read `invoices.number` as non-null and throw on a NULL (`documents.ts:185`, `openitems.ts:45`, `ui/series.ts:263`). With 0.14.0 still deployed:
1. List the unnumbered drafts: `SELECT id, customer_ref, created_at FROM invoices WHERE number IS NULL` (in the plugin schema).
2. Approve (send) or delete each one through the UI. Sending numbers it; deleting an unnumbered draft removes the row and its lines and burns no number.
3. Only when that query returns zero rows, re-pin the previous plugin version.
The same zero-row check must pass before any future `ALTER TABLE invoices ALTER COLUMN number SET NOT NULL`.
Known limit: `nextDocumentNumber` bumps `numbering_counters` and inserts `number_claims` before the invoice UPDATE, and the plugin db client has no transaction helper, so a crash between the two leaves one gap in the sequence, never a duplicate.

## Pages

- `/billing` is PiB's whole book, in six tabs with sections: **Overview** (money owed and overdue, drafts to send, what waits on you; Reports), **Invoices** (Invoices, Payments, Credit notes, Reminders), **Quotes**, **Recurring** (Retainers, Repeating invoices), **Costs** (Bills, Expenses) and **Time**. `?tab=` takes a tab or a section, and every pre-0.4 value (`payments`, `bills`, `retainers`, `reports`, `reminders`, …) still opens the same place.
- `/billing?client=company:<id>` or `?client=contact:<id>` is one client's workspace: their invoices, quotes, payments and credit, statement, reminder opt-out, time and retainers (no Costs, Reports or Reminders).
- `GET /api/plugins/partnersinbiz.billing/api/client-summary?companyId=&kind=&id=` returns `{ headline, stats }` for the CRM client workspace.

## Documents

- **Numbers** per client: the first three letters of the client's name (deduplicated per company), `LUM-001`, quotes `Q-LUM-001`, credit notes `CN-LUM-001`. A counter row per kind and prefix is claimed with compare-and-swap (the host's `execute` has no RETURNING) and every number is also claimed in `number_claims`, so no number is issued twice. Existing numbers never change; `numbering.mode = sequential` keeps `INV-0001`.
- **VAT per line** with the kit `TAX_CODES` (`za_std_15`, `za_zero`, `za_exempt`, `za_out_of_scope`, …), prices excluding or including VAT, totals per line and per code. Invoices without any line code keep the 0.2 rule (one rate on the subtotal, rounded once); `set-invoice-tax` switches an invoice back to that rule.
- **PDF** through the kit's `renderDocumentPdf` for invoices, quotes, credit notes and statements. Sent documents are stored in a **private** R2 bucket (own `r2` settings) under unguessable keys; the page downloads through presigned GETs, the Mailbox gets 7-day links.

## Agents ask, a person decides

| Agent tool | Opens | A person's "done" |
|---|---|---|
| `request-invoice-send`, `request-quote-send` | an approval issue (the Reviewer first when one is running and review-before-approval is on, then the Billing approver `reviewerUserId`, else the owner) | emails the document |
| `request-reminder-send` | an approval issue with the stage's subject and message (only when automatic reminders are off, the stage is due and the client is not opted out) | sends that reminder stage |
| `record-payment` | "Record payment of R… on LUM-001?" for a person | records it through `settle()` |
| `create-credit-note` | "Issue credit note of R… on LUM-001?" for a person | issues, applies and posts it |
| `request-payment-check` | the proof-of-payment check (source `agent`) | records the payment on the day the customer paid |

Asking twice returns the open issue; two requests at the same moment leave one approval (the other is withdrawn). An agent marking any of these done or cancelled is undone with the kit's `reopenApprovalForPerson` (reopened, given to the approver, a comment says why). A decision that fails is reopened with the reason. Money is never counted twice: a payment decision is not applied when the invoice was paid or credited since the request or its bank line is already recorded, a credit-note decision is not applied when another credit note was issued meanwhile (and a re-approved one never makes a second note), and open payment and reminder decisions are withdrawn when the invoice becomes paid. The issue says what happened. The person who closes the issue is recorded as the approver. People on the page still act directly.

## Approvals always reach someone (0.6.0, audit Q5-6)

Every approval Billing opens goes through `src/approvals.ts` `openBillingApproval`, which calls the kit's `resolveApprover` and `openApprovalIssue`. The chain is: the Reviewer (only for work that leaves the company, `outward: true`: an invoice send, a quote send, a payment reminder, and only when the roles copy has a usable Reviewer and `reviewOutward` is on), then a person: the approver named in Billing settings (`reviewerUserId`), else the owner from the roles copy, else the host's `defaultResponsibleUserId`, else whoever asked, else the last known owner; then the Operator; then loudly unassigned (the issue says "Unrouted", the worker logs a warning). Money decisions (record payment, credit note, bill approval and payment, bank match, proof-of-payment check, a gateway payment that needs a decision) are **never** the Reviewer's: they go to a person. The live failure behind Q5-6 was a roles copy frozen on its first broadcast, with no owner and no Reviewer, so approvals opened unassigned; `tests/approvals.pg.spec.ts` holds a frozen copy to prove the host default owner is used. When the host refuses the configured approver (a person who left), the kit chain is used instead of nobody.

## Nothing sits silently

- **Drafts to send** (daily 06:30 SAST): one issue per company listing invoices and quotes drafted over a day ago with no send approval (recurring and retainer drafts too) and accepted quotes not invoiced yet. Updated in place, reopened when drafts return, closed when none.
- **Overdue invoices** (Mondays 06:45 SAST, kept current daily): one issue with the next step for each overdue invoice (reminder, payment check, ask the owner).
- **Quote replies**: a reply to a quote email (the Mailbox's reply context, or a sent quote's number in the subject) opens one issue per quote with the reply and next steps.
- **Deal won** (`plugin.partnersinbiz.crm.deal.won`): one drafting issue per deal ("Deal won: … draft the quote, invoice or retainer"), idempotent by the event key; skipped when the deal is already invoiced.
- **Signed** (`plugin.partnersinbiz.crm.deal.accepted` and `quote.accepted`, 0.7.0): one issue per signed document, either "check invoice X and ask for approval to send" (Billing drafted it) or "no invoice drafted, it does not match Billing" (it lists the differences). It replaces the won-deal issue for the same deal, so nobody drafts a second invoice.
- **Never for the canary (0.7.1).** None of the issues above is opened for the canary client, and a standing issue never lists its documents: see "The canary rehearsal".

## The canary rehearsal (0.7.1, audit Q1b-2, Q5-1)

The CRM's canary client (`PiB Canary Co`, ids starting `canary-`, addresses on `canary.invalid`) is what the Acceptance agent's journeys run on. A rehearsal must create no work for a real agent or person, so Billing's own work leaves it out (`src/canary.ts`, one id rule shared by every guard: the customer's CRM id starts with `canary-`; a real client whose id merely contains the word is not matched):

| Path | What happens for the canary |
|---|---|
| CRM `deal.won` (`onDealWon` / `openDealWonIssue`) | No issue, no wake-up, no work row. The stored result of the hand-off is `{ dealId, skipped: "the canary (test) client: …" }`, so the CRM's hourly re-send is a no-op too. This was the live failure: the won-deal issue woke a real agent that converted the accepted quote at the same moment as the journey's own `convert-quote` step. |
| CRM `deal.accepted` / `quote.accepted` (`accepted.ts`) | Unchanged since 0.7.0: the canary gets its draft invoice (the journey is quote to invoice) but no issue and no wake-up. |
| A reply to a canary quote (Mailbox `mail.received`) | No issue (a quote to a `.invalid` address is never emailed, so a "reply" is not a customer). |
| "Drafts to send" (daily) and its done check | Canary drafts, draft quotes and accepted quotes are not listed, so they never open or wake the issue. Nothing of a journey is "waiting to be sent": it stops at a send approval, which the Cockpit cancels when the run ends, and the drafts stay behind in Billing. |
| "Overdue invoices" (weekly, daily refresh) and its done check | A canary invoice is never overdue work, however old. |
| Reminders (the `dunning` job, "Send now", the `billing.dunning` preview) | Never planned, queued or recorded for the canary (before, its stage was recorded as "skipped: no email address"). |
| Open items for Accounting's bank matching (`open-item.upserted`) | A canary invoice is never sent to Accounting: it is not on the books, so a real bank line must not be matchable to it (that would ask a person to settle a test invoice). |
| Cockpit snapshot (`flows`, KPIs) | A canary draft, quote or invoice is left out of Drafts to send, Open quotes and company-wide finance KPIs. It is never "stuck" or "overdue". |

What stays as it was: the journey's own explicit tool calls (`create-quote`, `set-quote-status`, `convert-quote`, `request-invoice-send`, …) work on a canary client like any other and open what they always opened; the send approval is routed to the Reviewer first, and the Cockpit cancels it at the end of the run. The existing canary rules still stop a real email (`.invalid` addresses are never queued), a real payment link (test provider only) and any posting to the books. A proof-of-payment email is not guarded separately (it takes a real email that names the canary invoice's number), and a bank match cannot arise, because a canary invoice is not offered to Accounting.

**Left behind by a journey.** The CRM's `cleanup-canary` removes the CRM's records and emits `company.deleted`. Billing listens for that event and deletes the canary client's invoices, quotes and their lines (drafts only in the sense that a rehearsal never sends them; the listener still refuses a non-canary id). Drafts to send, Open quotes and company-wide finance views also hide `@canary.invalid` and `canary-` clients, so a run that is aborted before cleanup does not show in those lists. A person can still remove one leftover draft with `delete-draft-invoice` or `delete-draft-quote` (drafts only; a numbered non-canary invoice is voided, not hard-deleted).

**Canary-company cleanup removes ALL documents regardless of status.** When the CRM deletes a canary company (emits `company.deleted` with the canary customer id), Billing's cleanup removes **all** of that canary customer's invoices, quotes, payments, credit notes and work issues, whether they are draft, sent, paid, overdue, or in any other status. This is intentional: a rehearsal company's entire booking history is wiped, not just drafts. The cleanup never touches non-canary customers. Cleanup runs once per canary company cleanup event and is idempotent by company id.

## Flows and done checks (0.5)

- **Stages.** The Cockpit snapshot (`GET /cockpit`, hourly `cockpit.snapshot`) carries `flows` for Billing's lead-to-cash stages, each from the same query as its KPI: `quote.draft` and `invoice.draft` (drafts nobody asked to send; stuck = over a day old), `quote.approval` and `invoice.approval` (a send approval is open), `quote.sent` (sent, still valid, not being re-sent; stuck = no answer after 14 days), `invoice.open` (owed as at today; stuck = overdue, with `oldestDays`). Money is given when a stage is in one currency.
- **Origin ids.** Every issue Billing opens has `billing:<kind>:<id>`: work for agents `billing:drafts-to-send:<company>`, `billing:overdue-invoices:<company>`, `billing:quote-reply:<quote>`, `billing:deal-won:<deal>`, `billing:signed:<document>` (0.7.0), `billing:bill-from-email:<bill>`; person-only decisions `billing:invoice-send:`, `quote-send:`, `invoice-pay:`, `record-payment:`, `credit-note:`, `reminder:`, `payment-check:`, `bank-match:`, `bill-approval:`. Standing issues opened before 0.5 get the new id from the daily job (migration `011` renames their keys).
- **Done checks** (kit `registerDoneChecks`): when an agent closes one of the six kinds of work, Billing checks the outcome and reopens it with what is missing (after three early closes it goes to the Operator). Drafts: no draft over a day old without a send request. Overdue: every listed invoice that needs a step has a reminder request, a payment check, a note or is paid. Quote reply: the status changed, a new quote for the deal, or a logged answer. Deal won: a quote, invoice or retainer for the deal or its client since the issue opened. Signed: the invoice Billing drafted is asked to send (or sent, cancelled, erased), or a note says why not; after a difference, an invoice exists for the quote or deal or a note says why none will. Complete the bill: lines and an approval request. Approvals are never checked.
- **`log-follow-up`** (`invoiceId` | `quoteId` | `billId` | `dealId`, `note`, `mailDraftId`): an internal note for what leaves no other trace (a reply drafted in the Mailbox, what the owner decided). The checks count it; `invoice-detail` and `quote-detail` show it as `followUps`. Migration `011_billing.sql` adds `follow_ups` and `work_issues.opened_at` / `detail`.

## A client signed (0.7.0, audit Q1b-2, Q1b-11)

The CRM's e-sign (0.14.0) records a client's signature (typed name with consent, hash-bound text, audit trail) and tells Billing twice, with the same document id: `deal.accepted` (every signature) and `quote.accepted` (when the document names a Billing quote). Billing reads both with `src/accepted.ts` and drafts **one invoice per signed document**. The two event names are local constants there (`CRM_DEAL_ACCEPTED_EVENT`, `CRM_QUOTE_ACCEPTED_EVENT`): the kit has no names for them yet and will export them, and those lines then become imports. Billing's own `quote.accepted` (sent to the CRM) is a different event under Billing's key.

**What Billing checks before it drafts anything.** The `quoteId` in the document was typed by an agent and the CRM cannot read Billing's tables, so Billing checks (`quoteDifferences`, pure and tested): the quote exists and is this company's, it is for the same client (kind and id), the signed amount and currency equal the quote's total (VAT included; the answer says so when the signed amount is the total without VAT), it belongs to the same deal (a quote with no deal takes the document's), the quote number the document names is the quote's, and the quote has an amount. A quote marked **declined** is a difference too: someone said no and the client later said yes, so a person decides. Any difference means **no invoice**, the quote is left exactly as it was, and the Account Manager (else the Bookkeeper, the Operator, the owner) gets an issue that lists every difference in words ("The client signed R 1,000.00, but quote Q-ACM-001 totals R 1,150.00 (the signed amount is the quote's total without VAT…)").

**A match.** The quote becomes accepted (the client's signature is the acceptance, with the signing time as `accepted_at`; the CRM already knows, so Billing does **not** send it its own `quote.accepted` back) and is converted into a draft invoice with the same client, lines, VAT codes and deal (`convertQuoteRow`, the same code as `convert-quote`). A quote that was never sent from Billing, is `sent`, `expired` or already `accepted` is invoiced the same way. A quote that already has an invoice (converted by hand, or a second document for it) is not invoiced again.

**A signed deal with no Billing quote.** When the deal has no invoice and no live quote, one line is drafted for the signed amount with the document's title, **prices including VAT**, so the invoice total is exactly what the client signed (checked before anything is made). A deal that has a quote the document does not name is not guessed at (an issue lists the quotes); a deal that already has an invoice is left alone; a document with no amount and no deal or quote has nothing to invoice; one with an amount but neither a deal nor a quote is an issue.

**Never sent.** The draft is a draft: the issue tells the agent to check it and `request-invoice-send`, which goes through the existing approval (the Reviewer first, then a person). No tool, event or job here emails, posts or approves anything. The invoice is not on the books until it is sent.

**Once per signature.** `signed_acceptances` (migration `013`) holds one row per signed document, claimed before any work: the two events, the CRM's hourly re-send (each hand-off goes out again for a day), concurrent deliveries and a retry after a crash all meet on that key (`accepted-store.ts`). The row also holds the id the invoice will have, chosen at the claim, and every step can be repeated: a first try that stopped half way (the invoice row made, its lines not yet) is finished by the retry, the same invoice, its lines copied once (their ids come from the quote line's). A claim nobody finished is taken over after 10 minutes; a failed attempt leaves the claim with its reason and the next hourly re-send retries it. A decision is final: `drafted`, `already_invoiced`, `needs_attention` and `skipped` are never decided again, so a quote fixed afterwards is not invoiced behind the Account Manager's back. Only ids, amounts and fingerprints are stored (no name), so an erased person leaves nothing in this table; an erased draft invoice simply is not there when its issue is checked.

**The canary.** The CRM's canary client (id `canary-…`) gets its draft (the canary journey is quote to invoice) but no issue is opened and nobody is woken; the existing canary rules still stop a real send, a real payment link and any posting to the books. Its mismatches are recorded the same way.

**Billing off, or a client Billing does not know.** A company with Billing switched off is skipped (the CRM's re-send gives it a day to be switched on). A client Billing does not know yet (the CRM projection syncs within 15 minutes) makes the attempt fail, and the retry finishes it. Cockpit health `signed:stuck` (warn) names a signature that has had no draft for two hours and why.

## Hand-offs

- `quote.accepted` (kit `QuoteAccepted`, key `billing:quote:<id>:accepted`, with `dealId`) when a quote becomes accepted by any path, except a client's e-signature: the CRM told Billing that one (see "A client signed"), so Billing does not tell it back.
- `invoice.paid` (kit `InvoicePaid`, key `billing:invoice:<id>:paid`, with `dealId`) when an invoice becomes paid in full by any path.
- Each is sent once and again hourly (same key) up to six times within a day; receivers dedupe by key. Quotes and invoices carry `deal_id` (`dealId` on create-quote, create-invoice, update-quote, update-invoice; copied by convert-quote).

## Sending

`request-send` (tool `request-invoice-send`) opens an approval issue. When a person marks it done, the invoice's sender/customer details freeze, the PDF is stored and `mail.send.requested` is enqueued in the outbox (key `billing:mail:invoice:<id>:<n>`, labels `PiB/Invoices`, context `{plugin, kind, id, clientKind, clientRef}`) with EFT details and "reply with proof of payment". The invoice becomes `sent` when `plugin.partnersinbiz.mailbox.mail.send.result` says sent; a permanent failure shows on the invoice with **Retry email** (next `<n>`). Email off, or no address: marked sent as before. The `redeliver` job (5 min) re-sends unanswered requests.

## Money in

EFT stays the default. Online payment (next section) is optional and off until the owner sets it up.

Statuses: `draft → sent → payment_pending_verification → partially_paid → paid`, plus `overdue`, `cancelled`, `written_off`.

- **One `settle()`** for every payment path (record-payment, POP confirmation, payment approval, bank match). Idempotent by `source_key` (`manual:<key>`, `pop:<id>`, `approval:<issue>`, `bank:<tx>`). The allocation is computed inside the INSERT: partial payments, top-ups, overpayments (the rest becomes customer credit). The invoice's own credit notes are applied. A bank line equal to a payment a person already recorded reconciles that payment (its journal is reversed and re-posted on the matched bank account) instead of counting the money twice.
- **Proof of payment** from `plugin.partnersinbiz.mailbox.mail.received` (category `proof_of_payment`, an open invoice number in the subject/snippet/file names, or a reply with attachments on our invoice thread) or an upload. Matched deterministically (thread → invoice number → the sender's only open invoice), stored with the Gmail message, the invoice moves to "payment pending verification" and a **verification issue** opens. Done = confirm (settle), cancelled = reject. Never settled from an email alone.
- **Bank matches** from `plugin.partnersinbiz.accounting.bank.matched` (`receiveOnce`): `exact` and not more than owed → settled; otherwise a review issue and `needs_review`. `bank.match.result` is emitted on every delivery (and again as `settled`/`rejected` when a person decides).
- Supplier invoices by email (`invoice_or_bill`) from a known CRM supplier become draft bills.
- **Credit notes** are applied to what the invoice owes; the rest is the customer's credit, usable on their other invoices. **Write-off** books bad debt (net + the VAT share on output VAT).

## Online payments (0.6.0, audit Q10-6)

Customers can pay an invoice from a link in the invoice email, the reminder email and the PDF. **Nothing is on by default**: a provider is on only when its switch is on **and** every secret it needs is saved. With no provider on, invoices go out EFT only.

**Providers to enable**

| Provider | Currencies | What you turn on |
|---|---|---|
| **PayFast** | ZAR | Merchant ID, Merchant Key, passphrase (if used); public Paperclip address; switch on. ITN form posts are accepted (`ITN_VIA_HOST = true`). |
| **PayPal** | USD, EUR, GBP (not ZAR) | Client ID, Client Secret, webhook id; public address; switch on. Webhook events: `PAYMENT.CAPTURE.COMPLETED`, `DENIED`, `REFUNDED` (and order approval, which we capture). |

**Code layout** (`src/pay/`): `types.ts`, `payfast.ts`, `paypal.ts`, `stripe.ts` (legacy verifier for in-flight Stripe links only — not in Setup), `mock.ts` (test/canary; links on `https://pay.invalid/...`, never on a real customer's email/PDF), `settings.ts`, `links.ts`, `webhook.ts`, `confirm.ts`, `actions.ts`, `setup-items.ts`, `store.ts`.

**The link.** One row in `payment_links` per invoice, provider and amount; its id is the provider reference (`m_payment_id` for PayFast, `custom_id` / order for PayPal). Only invoice number and amount go out — no customer PII. Made on send and each reminder for the amount owed; withdrawn when the amount changes or the invoice is paid/cancelled/written off. A refused provider never blocks send (EFT only; link row `failed`).

**Webhooks.** `POST /api/plugins/partnersinbiz.billing/webhooks/<endpointKey>` (`payfast`, `paypal`; legacy `stripe` still accepted for old links). Public, needs `webhooks.receive`. Flow: locate link from body → company from **our** link row → that company's secrets → verify → apply once. Secrets remembered one minute per company/ref (`webhookSecretFor`) so unsigned floods cannot starve secret reads. Failures answer error (host 502 → retry); unknown link → 200 ignore. `payment_events` keyed `<provider>:<eventId>`.

**What a confirmed payment does.** `settle()` with source `gateway` / key `gateway:<provider>:<providerPaymentId>`: payment row, invoice status, POP issues closed, `invoice.paid` to CRM, and books:

| Event | Key | Lines |
|---|---|---|
| Payment | `billing:payment:<id>` | Dr clearing account (default `1020`) / Cr ar, gross |
| Provider fee | `billing:payment:<id>:fee` | Dr `expense:bank_charges` / Cr clearing account |
| Refund | `billing:refund:<id>` | Dr ar / Cr clearing account |

Payouts land as bank lines net of fee on `1020` (`payments.clearingAccountCode`). **Accounting 0.4.0 first** so `1020` exists. Fee posted only when the notification carries it (PayFast ITN `amount_fee`); PayPal does not, so Billing posts no PayPal fee — Bookkeeper journals the fee from the payout.

**Never settled by itself.** Amount/currency mismatch, cancelled/draft/missing invoice → person decision (kind `gateway`) and link `needs_attention`. Stale link after EFT part payment still records; remainder is customer credit.

**Refunds.** PayPal webhook refunds: negative `payments` row, `payment_refunds`, journal, invoice owes again. PayFast dashboard refunds are not notified — use **Record refund** on the invoice (`billing.record-refund`, person only). Agents never record refunds. A refund before its payment fails until the payment is recorded (provider retries); refund with nothing to reverse is ignored.

**PayFast.** Signed checkout (MD5, PHP-style encoding, passphrase); ITN checks (signature, PayFast hosts, merchant id, `m_payment_id`, validate POST → `VALID`). Form-urlencoded ITN via host. Needs live merchant credentials for production; sandbox proof still pending.

**Setup.** Checklist items `pay_payfast` and `pay_paypal` (`src/pay/setup-items.ts`). Owner creates the provider account and pastes secrets; Billing stores secret-refs only.

**Agent tools.** `create-payment-link` (makes or returns the link for a sent invoice; sends nothing; refuses with the reason when no provider is on) and `list-payment-links`. **Page actions**: `billing.create-payment-link`, `billing.payment-links`, `billing.cancel-payment-link`, `billing.record-refund`, `billing.simulate-payment` (the test provider only, a person only), `billing.payments` (providers, items needing a person, the last deliveries). The invoice drawer has an **Online payment** card (links, copy link, withdraw, make one, record refund) and the Payments tab an **Online payments** card (providers and blockers, the confirmation address to copy, links needing a person).

**Cockpit.** Health `payments:notifications` (a delivery that could not be applied), `payments:attention` (money waiting on a person) and `payments:links` (links that failed to be made), shown only when a provider is on or something needs a person.

**Canary (Q1b-2).** Billing honours the CRM canary contract: a customer whose id starts `canary-` or whose address ends `.invalid` never gets a real link (only the test provider's), never gets a real email (`.invalid` recipients are filtered, so a send becomes a manual dry run) and nothing posts to the books for its invoices, payments or credit notes (`src/canary.ts`). Cleaning the canary's documents up afterwards is not done here (see follow-ups). The test provider is the mirror image: it is for canary invoices, so sending or reminding a real customer never makes a test link, and a test link made by hand on a real invoice is never put on its email, reminder or PDF.

## Personal data: erasure and retention (0.6.0, audit Q10-13)

Billing registers the kit's erasure receiver (`src/privacy.ts`). It acts only on an approved `contact.erase.requested` from the CRM and answers what it dropped and what it kept, with the reason.

- **Erased now**: drafts never issued (with their payment links), the CRM projection row, proof-of-payment text (sender, subject, snippet), email delivery records (recipients, subject), follow-up notes, unbilled time, the reason on a reminder opt-out; the person's email and phone wherever they sit on someone else's documents; subscriptions are cancelled and lose the name.
- **Kept as a minimal record**: issued invoices, credit notes and their payments are tax records (Tax Administration Act s29 and VAT Act s55: five years; Companies Act s24: seven). The frozen customer details are cut to what a tax invoice must show (name, address, VAT and registration numbers); email, phone and contact name go. `privacy_holds` records when the period ends (invoice date plus `privacy.retentionYears`, default 7, between 5 and 15), and the nightly `privacy-retention` job then replaces the name and address with `[erased]`. Stored PDFs and proof-of-payment files stay in the private bucket for the same period: Billing does not delete objects (the kit has no delete yet). **The retention period needs review by an accountant or lawyer** before it is relied on. **A gap Billing cannot close:** the host stores every webhook delivery it receives (payload and headers) in its own `plugin_webhook_deliveries` table with no retention the plugin controls. A Stripe session payload carries the payer's name, email and billing address, so those copies sit outside Billing's erasure. The erasure answer says so under `retained`; removing them is a host-operator job (purge old delivery rows) and needs the owner's decision.
- `erasures` keeps proof it happened without the person: a SHA-256 of the subject key, the counts and the retained list. Every step is idempotent. A marketing-only request has nothing here.

## Small tool results (0.6.0, audit Q8-11)

Only the agent tool results are shaped (`src/tool-results.ts`); the page's actions are unchanged. Every `list-*` tool takes `limit` (default 50, at most 200), `offset` and `compact` (default true) and answers `{ mode, total, count, offset, items, more, next }`. A compact row has the fields a decision needs (the client as one `company:<id>` text); `compact: false` gives the full row. `invoice-detail` is compact by default (the invoice, its lines, payments, payment links and recipients, and a count of credits, credit notes, proofs, deliveries, reminders, follow-ups and refunds), with `sections` to ask for those parts in full and `compact: false` for everything. Full detail is always reachable by id.

## Books (Accounting)

Every event enqueues `ledger.post.requested` (kit `LedgerPostRequested`, account roles only, checked with `isBalanced`), answered by `plugin.partnersinbiz.accounting.ledger.post.result` (journal number stored on the document; a later `posted` wins over an earlier rejection):

| Event | Key | Lines |
|---|---|---|
| Invoice sent | `billing:invoice:<id>:issue` | Dr ar / Cr revenue + vat_output per VAT code (taxCode, taxBaseMinor) |
| Invoice voided | `billing:invoice:<id>:void` | mirror, `reverseKey` = issue |
| Payment | `billing:payment:<id>` (`…:bank:<tx>` when re-posted on a bank line) | Dr bank (bank account code + `bankTxId` from a bank match) / Cr ar |
| Realised FX | `billing:payment:<id>:fx` | ar vs fx_gain / fx_loss, book currency |
| Credit note | `billing:credit_note:<id>:issue` | Dr revenue + vat_output (proportional) / Cr ar |
| Write-off | `billing:invoice:<id>:write_off` | Dr bad_debts + vat_output / Cr ar |
| Bill approved | `billing:bill:<id>:approve` | Dr expense:<category> + vat_input / Cr ap |
| Bill paid | `billing:bill_payment:<id>` | Dr ap / Cr bank |
| Expense | `billing:expense:<id>:v<n>` (`…:reverse` on change) | Dr expense:<category> + vat_input / Cr bank, cash or owner_equity |
| Online payment | `billing:payment:<id>` | Dr clearing account (`1020`) / Cr ar (see Online payments) |
| Provider fee | `billing:payment:<id>:fee` | Dr bank charges / Cr clearing account |
| Refund through a provider | `billing:refund:<id>` | Dr ar / Cr clearing account |

Open invoices and bills are shared as `open-item.upserted` after each change, every 15 minutes for recent changes and nightly in full.

Journals skipped while Accounting was switched off (or `ledger.enabled` was off) are posted later under the same keys: when Setup says Accounting is on (`modules.updated`) and from the nightly `post-missing-journals` job. A repeat changes nothing.

## Money out, time and retainers

- **Bills**: supplier (CRM company/contact or text), lines with VAT codes and categories, due date, attach the supplier's PDF; approve (a person, or `request-bill-approval` for agents) → journal; pay → `settleBill`.
- **Expenses**: record directly (journal) or upload a receipt; with an Anthropic key Claude (`claude-haiku-4-5-20251001`, JSON schema output) reads vendor, date, total, VAT and currency; Jev picks the category and whether VAT is claimable (minimal fields, amount bucketed). Drafts post when a person saves them.
- **Time**: one running timer per person or agent, or log minutes; billable entries go onto a draft invoice (hours × rate, claimed once).
- **Retainers**: plans and subscriptions draft an invoice each period (idempotent per period), sending themselves only when set by a person. **Recurring** schedules copy every field and line.

## Reports and reminders

- Revenue by month (invoiced excl. VAT and collected), per client, aged debtors and creditors (0-30 / 31-60 / 61-90 / 90+ days past due, on what is still owed), client value, expenses by category, MRR/ARR/churn. Foreign documents convert at their own rate or the latest daily rate (`fx-rates` job: frankfurter.app, fallback exchangerate.host).
- **Reminders**: stages 1/7/14 days after due by default, templated, one per stage per invoice (latest due stage only), per-client opt-out, none while a POP is being checked. None for the canary client (0.7.1). With `dunning.enabled` they go out by themselves each morning (07:00 UTC); otherwise the Account Manager asks for each with `request-reminder-send` and a person approves it.

## Settings

Business, EFT, VAT defaults, numbering, email (`from`, cc, sign-off), `r2` (private bucket; secret-ref), `anthropic.apiKey` (secret-ref), `jev` (kit schema), `ledger.enabled`, `dunning`, expense categories, reviewer user id, book currency, `payments` (public address of Paperclip, clearing account, PayFast (ZAR), PayPal (USD/EUR/GBP) and the test provider, each off by default; keys and signing secrets are secret-refs), `privacy.retentionYears`. Save once per company: jobs only act for companies with saved settings.

## Jobs

All times UTC. `mark-overdue` (hourly; also re-sends recent hand-offs), `run-recurring` (00:00: schedules + retainers), `redeliver` (5 min), `emit-open-items` (15 min), `emit-open-items-all` (01:40), `post-missing-journals` (01:55), `drafts-to-send` (04:30), `overdue-invoices` (Mondays 04:45), `fx-rates` (06:15), `dunning` (07:00), `privacy-retention` (02:20: finishes erasures when the retention period ends), `sync-skills-all` (kit `SKILL_SYNC_JOB`, `41 */6 * * *`: keeps the skill current in every company). `mark-overdue` also runs the payment-link housekeeping (withdrawn links switched off at the provider, stale links retired).

## Deploy notes (0.7.1)

- **Src-only: no migration, no new capability, no new core read table.** The usual recipe for a src-only release applies (rsync `dist` and `package.json` into the running server, then `POST /api/plugins/partnersinbiz.billing/upgrade` so the registry shows 0.7.1); a stop-first deploy is not needed. A restart kills in-flight agent runs, so prefer the hot path.
- The skill gained one sentence ("None of these is opened for the canary (test) client"): run `billing.sync-skills` for every company after the deploy (the six-hourly sweep does it too).
- Nothing is switched on or off, and there is no new setting. Live rows are not touched: a deal-won issue opened for the canary before this release stays as it is (the Cockpit cancels a run's own work issues at the end of the run).

## Deploy notes (0.7.0)

- **Stop-first, because of migration `013_billing.sql`** (the one new table, `signed_acceptances`; DDL only, proven with `migration-dryrun.sh` on a copy of the live data). No new capability and no new core read table: the plugin already subscribes to events. Order: back up, stop, rsync `dist`, `migrations` and `package.json`, chown, start, check `loadAll`, then `billing.sync-skills` for every company (the skill gained the "Signed: …" row; the six-hourly sweep does it too).
- **Deploy order with the CRM.** Billing can go before or after CRM 0.14.0: until the CRM sends `deal.accepted` and `quote.accepted` (which it does only when a client signs, and e-sign is off for every client but the canary until the owner turns it on) nothing here runs. CRM 0.14.0 says in its README that Billing does not subscribe yet; this release does.
- Nothing is switched on or off by the deploy and there is no new setting or Setup item: an invoice is drafted by itself, and sending it is still the existing approval.

## Deploy notes (0.6.0)

- **Stop-first.** `webhooks.receive` is a new capability, and the migration must run before the new worker does, so the service is stopped before the files are replaced and started again afterwards (the rule for every deploy that adds a capability or a migration: back up, stop, rsync `dist`, `migrations` and `package.json`, chown, start, check `loadAll`, run the sync-skills actions).
- Migration `012_billing.sql` adds `payment_links`, `payment_events`, `payment_refunds`, `erasures` and `privacy_holds` (DDL only).
- **Deploy Accounting 0.4.0 first (or in the same window)**, so account `1020` exists before any provider is switched on. Nothing posts to `1020` until a provider is on, so the order costs nothing.
- Nothing is switched on by the deploy: every provider is off until the owner follows its Setup item. After the deploy run `billing.sync-skills` (the kit sweep also does it every six hours) so agents get the new skill and its reference.

## Housekeeping (0.6.0)

`company.created` uses the kit's `registerCompanyBootstrap`; the Cockpit snapshot adds `rolesCopyHealth` (the roles copy is missing or stale). The skill's online-payment detail lives in `references/online-payments.md`, so the skill stays within the 18,000 character budget.

## Tests

`npx vitest run --config ./vitest.config.ts`. 0.7.1 adds `tests/canary.spec.ts` (the id rule, the SQL fragment, the reminder plan, the skill sentence and its size) and `tests/canary-rehearsal.pg.spec.ts` (on the embedded Postgres, each with its real-client control: a won canary deal opens no issue and wakes nobody and says why; the whole quote-to-invoice journey on the canary with a woken Account Manager modelled, which reproduces the live failure when the guard is removed; the drafts, overdue, reminder, quote-reply and Cockpit "stuck" paths; a real client whose id merely contains the word still gets its issue; the tests were checked to fail when each guard is removed, one at a time). 0.7.0 adds `tests/accepted.spec.ts` (how a hand-off is read, every difference between a signed document and its quote, the words of both issues, the migration and the skill) and `tests/accepted.pg.spec.ts` (on the embedded Postgres: a signed quote in each status, one signature through two events and concurrent deliveries, every kind of difference with nothing drafted, the deal-only draft with and without VAT, the won-deal issue, the canary, a crash half way and its retry, the claim and its lease, the done check and the Cockpit health; the tests were checked to fail when the claim, the client check, the canary rule, the VAT-inclusive total or the done check is removed). 0.6.0 adds `tests/pay-providers.spec.ts` (Stripe and PayFast signing, verification and adapters against fake APIs), `tests/pay.pg.spec.ts` (the whole money-in path on the embedded Postgres: links, forged and repeated deliveries, a flood of unsigned deliveries and the secret budget, mismatches, refunds including one before its payment, the books and the Stripe fee that is not posted, the test provider kept off real customers' documents, the canary, Setup, the first-send amount), `tests/approvals.pg.spec.ts`, `tests/tool-results.spec.ts`, `tests/privacy.pg.spec.ts` and `tests/ui-actions.pg.spec.ts` (every action the page lists is registered). All provider tests use fake data and fake endpoints: nothing here talks to Stripe or PayFast. The Stripe adapter is therefore **not yet proven against live Stripe**, and PayFast not against its sandbox.
