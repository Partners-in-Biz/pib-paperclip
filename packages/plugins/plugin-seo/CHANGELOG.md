# SEO changelog

## 0.65.4

- One "Repurpose for social" hand-off per live URL per sprint (PAR-23415). `complete-task` on a publish task with no linked content row now uses the key of the row that has the same URL, and a page already sent is not sent again under another key. Scheme, `www.`, host case and a trailing slash do not make a new page. Keys already sent are unchanged. No migration. Rollback: deploy 0.65.3.

## 0.65.3

- A call limited to a person's own companies now names that person when the run is someone else's, with the way out (take the task over, or change access in Setup under People). Who is allowed or refused is unchanged (PAR-22316, kit 0.58.1).

## 0.65.2

- Src-only, skill text only (PAR-22281): `pib-seo-sprint` has a new reference, `references/prospect-audit.md`: the outside-in prospect website audit.

## 0.65.1

- The Cockpit summary (`GET /cockpit`) reads its independent sections, job checks and sign-off checks side by side instead of one after another, so it answers faster when the host is busy. Same numbers.

## 0.65.0

- Gemini Decisions spend rollup (PAR-21483 T3b, PAR-21597), kit 0.53.0: new nightly job `decisions-spend-rollup` (`15 1 * * *`) writes this plugin's Decisions spend per company and UTC day to the finance ledger as one `inference_charge` (key `decisions:<plugin>:<company>:<day>:<seq>`, `estimated`, an upper bound). Capability `finance.events.create` was already declared here: no new capability. New company setting `decisionsRollupEnabled` (default on) stops it at once. The first run per company backfills from the 1st of the previous month. No migration. Rollback: deploy 0.64.1.

## 0.64.1

- The sidebar row now calls `useGroupedNav(key, context.companyId)`, so it reads `ui-contributions` for the viewed company like the Cockpit group (PAR-21665, follows PAR-21663). It no longer double-shows next to the group when Cockpit is restricted in another company. Source-guard spec `tests/ui-contributions-company.spec.ts`. UI-only; no migration. Rollback: deploy 0.64.0.

## 0.64.0

- AI-visibility probes (`probe-ai-visibility`) write one finance event per Gemini or OpenAI response that reports usage (PAR-21592, plan PAR-21483 T4): biller `google`/`openai`, estimated USD from usage times the probe's rates (OpenAI tokens only, no web-search fee), `projectId` from the client's CRM project link else null, key `seo-probe:<probeRunId>:<engine>`, one fixed `occurredAt` per call. An error with no usage writes nothing; a failed write never fails the probe. Amounts under 0.0001 cent round to zero (`amountCents` has 4 decimals). New capability `finance.events.create`: stop-first deploy. Rollback: revert the PR; written rows stay and are correct receipts.

## 0.63.0

- Own work for a person limited to his own companies (PAR-20716 stage 1, kit 0.51.0). A record with no client (Partners in Biz's own sprints and their children) and a call that names own work (`client: "own"` / null, Growth scope `own`) are his only when his grant holds the own-work marker (`own` in his linked companies; `ownCompaniesOf(check, { ownWork: true })`). A sprint that names a client with no CRM link (`client_name` set, `client_ref` null) is never own work: refused by id and left out of `list-sprints` / `today` for him. "Every client" and `company:own` stay refused; the page load still refuses own work (no own-work picker yet). Nobody holds the marker until an owner adds it in Setup, so behaviour is unchanged on deploy. Agent tools now apply the own-scope `after` step, as page actions already did. No migration, no capability change. Rollback: revert the code.

## 0.62.11

- Gemini Decisions spend cap (PAR-17829 T2b, PAR-21287) on keyword intent (the AI-visibility probe keeps its own `gemini-probe-spend` cap): USD 0.25 a UTC month and USD 0.05 a UTC day, kit counter `gemini-decisions-spend` in the plugin's own state, instance-wide. Every attempt reserves its worst case before the request and settles from `usage` after it. Over the cap there is no request, the caller keeps its existing fallback, and one warn line a UTC day says the cap refused a call. Caps only go down or are added; nothing here adds spend.

## 0.62.10

- The Gemini AI-visibility probe (`probe-ai-visibility`) gets a spend cap: USD 1 a UTC month and USD 0.40 a UTC day (plugin state `gemini-probe-spend`, kit counter). Each Gemini query reserves its worst case (about USD 0.2, gemini-2.5-flash rates plus the grounding fee) before the request and settles from `usageMetadata` after it. Over a cap the Gemini rows come back as `status: "error"` with `error: "Gemini probe budget used up (day|month)"`, with no request to Google; the rest of that run's Gemini queries are refused the same way. OpenAI and Perplexity are untouched (PAR-17829 T3, PAR-21286).
