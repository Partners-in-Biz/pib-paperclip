# Crm changelog

## 0.69.8

- Speed-to-lead draft requests now settle when the Mailbox answers (`mail.draft.result`): before, every one was re-sent 20 times and ended `failed` in the outbox (PAR-23229). The `redeliver-mail` job deletes failed `crm:stl-draft:` rows whose approval is no longer open; nothing is retried or sent. No migration, no new capability. Rollback: deploy 0.69.7.

## 0.69.7

- A call limited to a person's own companies now names that person when the run is someone else's, with the way out (take the task over, or change access in Setup under People). Who is allowed or refused is unchanged (PAR-22316, kit 0.58.1).

## 0.69.6

- Speed-to-lead drafts no longer put the writing rule "No prices here." / "Geen pryse hier." in the email body; a draft whose body carries rule text is rejected (PAR-11172). No migration, no new capability. Rollback: deploy 0.69.5.

## 0.69.5

- Src-only, skill text only (PAR-22281): `pib-crm-records` has lead signal tags (`references/lead-signals.md`), `pib-crm-outbound` a deliverability checklist, `pib-sales-lead` cadence math and stop rules.

## 0.69.3

- Fix for 0.69.2 (PAR-21941, kit 0.56.0). 0.69.2 ran the skill resets detached from the action; the host then refused them for companies with no saved CRM settings (`not allowed to perform "skills.…`), so a2378a8b, 7b7098ed and 1830e116 failed. The resets now run in parallel inside the action, which keeps the company context. The action still waits at most 20 s and answers `pending: true` with the results so far if the host is slower. Spec `tests/sync-skills-slow.spec.ts` and kit `tests/skill-force-within.spec.ts` (resets must carry the invocation). No migration, no new capability. Rollback: deploy 0.69.2.

## 0.69.2

- `crm.sync-skills` no longer times out at the 30 s plugin RPC limit (PAR-21941, kit 0.55.0). The reset of every CRM skill ran inside the action and took longer than 30 s for most companies on each deploy. It now runs detached; the action waits at most 20 s and answers `ok: true, pending: true` if the reset is still running. Read `ok` as "started, no failure yet", not "synced": a failure after the answer reaches the plugin log only. Spec `tests/sync-skills-slow.spec.ts`. No migration, no new capability. Rollback: deploy 0.69.1.

## 0.69.1

- Src-only (PAR-21847). The canary client's lead form takes an unsigned enquiry from a canary address (`@canary.invalid` or another `.invalid` name) without a Turnstile token, so the acceptance journey's `leadForm.curl` and dogfood can seed canary leads once the company has Turnstile on. Any other address on the canary form, and every address on every other form, still needs the check; rate limits, honeypot and spam checks still apply. Spec `tests/canary.spec.ts`. No migration, no new capability. Rollback: deploy 0.69.0.

## 0.69.0

- Every full share (nightly and `crm.resync`) ends with `company.present` and `contact.present`: the live company and contact ids of that Paperclip company, with `asOf` taken before the reads (PAR-21841, kit 0.54.0). Consumers on kit 0.54.0 drop the records the CRM no longer has, which heals deletes they missed (the canary stayed in Campaigns because its second `company.deleted` was deduped before PAR-20852). The 15-minute window sends no lists. Spec `tests/sync.spec.ts`. No migration, no new capability; a normal plugin reload. Rollback: deploy 0.68.1 (consumers simply get no lists).

## 0.68.1

- Src-only, UI only (PAR-21663), pib-plugin-ui 0.7.0. The client workspace tabs, the Billing and work-source checks on the client pages and the CRM sidebar row ask the host's `ui-contributions` for the company being viewed (`?companyId=`), cached per company, so a person in several companies sees the tabs of the plugins installed for this one. Servers before core PR 1897 ignore the parameter (no change there). No migration, no new capability.

## 0.68.0

- Gemini Decisions spend rollup (PAR-21483 T3a, PAR-21590), kit 0.53.0: new nightly job `decisions-spend-rollup` (`15 1 * * *`) writes the CRM's Decisions spend per company and UTC day to the finance ledger as one `inference_charge` (key `decisions:<plugin>:<company>:<day>:<seq>`, biller google, `estimated`, an upper bound). New capability `finance.events.create` (stop-first release). New company setting `decisionsRollupEnabled` (default on) stops it at once. The first run per company backfills from the 1st of the previous month. No migration.

## 0.67.5

- Gemini Decisions spend cap (PAR-17829 T2b, PAR-21287) on lead scoring, the lead spam check and the reply reader: USD 0.75 a UTC month and USD 0.10 a UTC day, kit counter `gemini-decisions-spend` in the plugin's own state, instance-wide. Every attempt reserves its worst case before the request and settles from `usage` after it. Over the cap there is no request, the caller keeps its existing fallback, and one warn line a UTC day says the cap refused a call. Caps only go down or are added; nothing here adds spend.
