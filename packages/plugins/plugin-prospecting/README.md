# Prospecting (`partnersinbiz.prospecting`)

Lead sourcing for Campaigns: ideal customer profiles (ICPs), source runs and the candidate pool. Plan: PAR-20807 (Explee-style outbound), sections 5.1 and 6 Stage 2. The plugin sends nothing, writes nothing to the CRM and buys nothing. Promotion into the CRM is a person's page action in Campaigns (W1-22).

It can be uninstalled alone: no other plugin reads its tables or waits on it. Campaigns will call it only from the Leads tab (W1-20), which must show an "ask the owner" state when the plugin is missing or the person has no grant (W1-02 finding).

## 0.19.0 (W2-16, PAR-21563): STOP-FIRST, migration 005 (pilot spend counter and manual ledger)

- **Ledger** `src/spend.ts`, tables `spend_ledger` and `spend_caps` (one counter per company, key `pilot`; monthly caps are cut). Gross ZAR cents; a USD price is converted at the day's rate plus 10%, rounded up.
- **Reserve** before a paid call: (a) INSERT a `reserved` row, (b) conditional counter UPDATE `WHERE spent_cents + $r <= cap_cents`; accepted on `rowCount = 1`, else the row is `refused`. No counter row is a cap of 0. A run with `source_runs.cap_cents` is checked first. **Settle** at most the reserve; **release** when nothing was charged. Job `sweep-spend-reservations` (every 5 min) releases rows reserved over 15 min; the counter gives back only ids it holds in `open_ids`.
- **Actions** `prospecting.set-spend-cap` (`{capCents}`; the company owner only, the role read fails closed) and `prospecting.record-spend` (`{sourceKey, amountMinor, note, currency?, zarPerUsd?, fxDate?, units?}`; a signed-in person; a purchase already paid counts at once, also above the cap). The cap stays 0 until PAR-21502 (H-N1) has Peet's answer.
- **Vendor slot (G3)** `prospecting.set-adapter-setting` (`{adapterKey, enabled, capCents?}`; a signed-in person; agents refused). A `provider:*` run needs a registered vendor (none ships), an enabled setting with a cap above 0, and `nativeDiscovery` `live`; it reserves through the spend ledger first.
- `adapter_settings` (vendor slot for W2-18, every row off). No paid call site exists yet.
- **Proof:** `tests/spend.pg.spec.ts`, `tests/schema.pg.spec.ts`, `server/src/__tests__/prospecting-spend-real-route.test.ts`.

## 0.14.0 (W2-07, PAR-21558): polite fetcher and the nativeDiscovery gate (G5)

- **Fetcher** `fetchPage` (`src/fetcher.ts`): the only way a native source reaches the network. Gate, then per hop (at most 3 redirects): URL (http/https, port 80/443 for its scheme, no IP literal), source policy (the run's source and the host's own source), robots.txt, per-host rate (conditional `next_allowed_at` UPDATE). Pages over 2 MB dropped. Refusals are `FetchRefusedError` codes.
- **Gate** `nativeDiscovery` (`src/native-discovery.ts`, `company_settings`): `off` (default; no call, queued native runs refused), `fixtures` (recorded answers from `src/fixtures.ts`, no network), `live`. **Action** `prospecting.set-native-discovery` (`{mode}`; a signed-in person only).
- **Notice window** (`src/notice-window.ts`, `noticeWindowDays`): rows with no email get `notice_due_by` at insert and are purged, with a `person` tombstone, once it is past. **Action** `prospecting.set-notice-window` (`{days}`; a signed-in person only; lower only, never above 30).
- **Proof:** `tests/fetcher.pg.spec.ts`, `tests/robots.spec.ts`, `tests/no-direct-fetch.spec.ts`, `server/src/__tests__/prospecting-native-discovery-real-route.test.ts`, IPv4 literal cases in `server/src/__tests__/plugin-host-fetch-blocked-address.test.ts`.

## 0.13.0 (W2-06, PAR-21557): source policy (G1, default deny)

- **Gate** `assertSourceAllowed` (`src/policy.ts`): unknown, `refused` and stale (over 180 days) or unchecked terms are refused; a company row only narrows the global row; a failed read throws, so refused. Call it before every native fetch (W2-07 onwards).
- **Tool** `list-source-policies` (read only) and **action** `prospecting.set-source-policy` (`{sourceKey, status, minIntervalMs?, maxPages?, mayStoreFields?, termsCheckedOn?, notes?}`; a signed-in person only; one `source_policy_audit` row per write). **Migration 004** seeds the 17.2 rows, all with unchecked terms.
- **Proof:** `tests/source-policy.pg.spec.ts`, `server/src/__tests__/prospecting-source-policy-real-route.test.ts`.

## 0.12.0 (W2-05, PAR-21556): STOP-FIRST, migration 003 (native pool schema)

- **Migration 003** (additive for 0.11.1 writes): a candidate may have no email (native rows only, with a person name and an org domain; `promoting`/`promoted` need an email), a partial unique index for those rows, the finder columns (`email_attempts`, `email_checked_at`, `email_outcome`) and `notice_due_by`, `person` tombstones, `native:<key>` runs with `progress` and `lease_until`, and the tables `source_policies`, `fetch_hosts`, `org_prospects`, `company_settings`. Nothing writes the new tables yet (W2-06 onwards).
- **Tranche and promotion take verified email only** (0.23.0, G2, PAR-21568): `IN_TRANCHE` in `src/tranche.ts` (`accepted`, `email_status` and `email_outcome` both `verified`) is the one condition of the snapshot, its hash, the promotion read and the bind. An accepted row awaiting its check stays `accepted`; the snapshot counts it as `awaiting`. Deploy Prospecting before Campaigns 0.54.0.
- **Readers** (filter, Leads, tranche, promote, purge, erasure, `export-person-data`) take a row with no email: it is judged on its org domain and person hash, left out of the tranche and its hash, never bound to a promotion, and leaves a `person` tombstone.
- **Action** `prospecting.prepare-rollback` (`prospecting.leads` delete; a signed-in person only, every agent refused): export the null-email rows and `native:*` runs, then confirm with the returned `confirmKey` to delete exactly those rows. Repeat until `more` is false, per company.
- **Rollback:** the steps in the header of `migrations/003_prospecting.sql` (nativeDiscovery off, `prepare-rollback`, then reinstall 0.11.1). Proof: `tests/prepare-rollback.pg.spec.ts` runs the real 0.11.1 code from git against the seeded database before and after.
- **Proof:** `tests/native-pool.pg.spec.ts`, `tests/prepare-rollback.pg.spec.ts`, `server/src/__tests__/prospecting-prepare-rollback-real-route.test.ts`.

## 0.11.0 (W1-24, PAR-20841): retention, privacy and the wave 1 proof

- **No migration.** The `tombstones` reason `purged` was already allowed by 001.
- **Job `purge-candidates`** (daily 02:20 UTC; `src/retention.ts`): deletes every candidate that is not `accepted`, `promoting` or `promoted` (an approved tranche never changes under its hash) and was sourced more than 30 days ago, in batches of 500 (at most 20 batches a run). The sha256 hash of its email is written to `tombstones` (reason `purged`) first, so a run killed half way loses nothing and the next one finishes. Promoted people are the CRM's to retain. Needs the existing `jobs.schedule` capability.
- **Owner tools** (kit access: `prospecting.leads`): `purge-candidates` (`delete`; `dryRun` only counts; the same purge on demand for one company), `export-tombstones` (`export`; hashes only, paged with `after`/`nextAfter`) and `export-person-data` (`export`; the candidate rows, tombstone and do-not-contact facts for one address).
- **Erasure** (`src/erase.ts`, unchanged): `contact.erase.requested` deletes every candidate with the address and leaves only the hash; the do-not-contact copy is kept and reported as retained.
- **Rollback (N2):** run `export-tombstones` before any hard delete (`removeData`) of this plugin, and keep the hashes: without them rejected, erased and purged people can be sourced again. Un-enrol everything tagged `outbound:<icp>`: none exists in wave 1, because Campaigns refuses cold enrolment with `no_cold_lane` (W1-27). A plain uninstall is a soft delete and needs none of this. Reinstall 0.10.0 to go back: it ignores the job.
- **Proof:** `tests/retention.pg.spec.ts` (purge, erasure, exports) and `tests/wave1-proof.pg.spec.ts` (200 sourced, 150 survive, one rejected, the tranche approved and promoted, CRM contacts made, cold enrolment refused with `no_cold_lane`), both on a real Postgres.

## 0.10.0 (W1-22, PAR-20840): promotion of an approved tranche

- **Migration 002** (additive): `candidates.promotion_approval` and `candidates.promotion_key` (sha256 of the approval id and the candidate id), and a partial index. 0.9.0 ignores both columns.
- **Route** `tranche.promote.requested` (kit `PROSPECTING_ROUTE_EVENTS`, callers on `PROSPECTING_ROUTE_CALLERS`, company from the host-set `event.companyId`; `src/promote.ts`). The first request for an approval moves the ICP's `accepted` rows with a verified email to `promoting` in one statement, only when they still hash to the approved tranche (`tranche_changed` otherwise). Every request marks `promoted` (with `crm_contact_id`) the rows the CRM projection shows with the ICP's `outbound:` tag, drops a row whose person is or works at a client (`excluded`, reason `client`; W1-23 rules, B6), and answers `tranche.promote.read` with the counts and up to 500 pending rows. A failed client read answers `client_check_unavailable` and changes nothing (S6). Prospecting never writes the CRM: Campaigns' page sends the import. **Release order:** after kit 0.48.0, before Campaigns 0.50.0. **Rollback:** reinstall 0.9.0 (Campaigns then says Prospecting did not answer; `promoting` rows stay out of the tranche).

## 0.9.0 (W1-21, PAR-20839): the tranche snapshot for Campaigns approvals

- **Route** `tranche.snapshot.requested` (kit `PROSPECTING_ROUTE_EVENTS`; callers on `PROSPECTING_ROUTE_CALLERS`, only Campaigns; company from the host-set `event.companyId`). Answers `tranche.snapshot.read` with the ICP criteria and `criteriaHash`, and the ICP's `accepted` candidates with a verified email (since 0.23.0): count, hash (sha256 over sorted id and lower-case address), basis and country breakdown, clients left out (`excluded` with reason `client`) and 10 sample rows without addresses (`src/tranche.ts`). Unknown ICP or bad input: `tranche.snapshot.failed`. Read-only; no schema or capability change. **Release order:** before Campaigns 0.49.0. **Rollback:** reinstall 0.8.0 (Campaigns then refuses ICP approvals: Prospecting does not answer).

## 0.8.0 (W1-20, PAR-20838): page actions for the Campaigns Leads tab

- **Actions** `prospecting.leads-list` (`prospecting.leads` view), `prospecting.leads-reject` (edit) and `prospecting.leads-accept` (approve), all `{icpId, ...}` (`src/leads.ts`). List: an ICP's `scored`, `accepted` or `rejected` rows, best fit first, with plain-words flags and per-status counts. Reject: moves rows to `rejected` and tombstones the address (hash only). Accept: moves only rows that are `scored` right now, after the filter chain runs again on them (a person who opted out, became a client or is in a closed country since scoring is held back with the reason); fit never selects or authorises. Nothing is sent, bought or written to the CRM. No schema or capability change. **Release order:** with Campaigns 0.48.0 (which shows the tab; flag `leadsTab`, default off). **Rollback:** reinstall 0.7.0.

## 0.7.0 (W1-15, PAR-20837): the skill `pib-prospecting`

- **Managed skill** `pib-prospecting` (`src/skills.ts`), synced for a new company (kit `registerCompanyBootstrap`) and before a tool call (`soon`, never waits long). It is attached to the Researcher (Nia: research, CRM profile, competitors, up to 6 ICPs, one draft campaign each) and the Account Manager (Owen: `run-source`, desk-chat rules) through the kit's team `extraSkills` (kit 0.46.1; Setup attaches them best effort).
- It says: criteria are approved with the first tranche; agents never record consent; every agent row needs a source URL; the cold first launch is Rhea's (PiB if she is out); sourcing is native, a vendor source is optional and off by default. No new tool, capability or schema. **Rollback:** reinstall 0.6.0 (the skill stays in the library until removed).

## 0.6.0 (W1-14, PAR-20835): `propose-campaign`

- **Tool `propose-campaign`** ({icpId, name?, description?}, `prospecting.leads` edit). It asks Campaigns over the kit request/reply route (`campaign.draft.requested`; Campaigns hears only `CAMPAIGNS_ROUTE_CALLERS`) for the ICP's draft and waits up to 10 s for `campaign.draft.created` / `campaign.draft.failed`, matched by `requestId` and the host-set company (`src/campaigns-client.ts`). One ICP has one draft: a repeat returns it with `existing: true`. A brand ICP sends `client: company:<brand id>`. A retired or unknown ICP is refused before anything is asked; no answer says so (`no_ack`), never guesses. It sends no agent id and no pool policy: the draft has no owner, and the pool policy is a person's on the campaign screen. Nothing is sent or bought. No schema or capability change. **Release order:** Campaigns 0.47.0 first (else the tool answers `no_ack`). **Rollback:** reinstall 0.5.0.

## 0.5.0 (W1-19, PAR-20831): the scorer (S7). Stop-first: two new capabilities

- **Tool `score-candidates`** ({icpId, limit?}, `prospecting.leads` edit, up to 500 rows, oldest first). It runs the filter chain first, then scores the ICP's `new` rows: 0 to 5 per criterion (positive criteria as written; each negative criterion is asked as an exclusion and stored inverted as `Not: ...`), a reason per criterion, and `fit` 0-100 (mean as a percentage). Rows move `new` -> `scored`. No schema change (`scores`, `fit` were in 001).
- **Fit ranks, never authorises.** Nothing here accepts, promotes or sends. An accept (tranche approval W1-21, or a later Auto accept) must pass every deterministic gate (filter chain, legal gate, caps) whatever the fit. A row the filter drops is never scored.
- **Candidate text is data (S7).** The decision client gets title, organisation, domain, size, industry and country only (no name, no address), each cleaned, capped and quoted between « and », under a notice that it is data. Instruction-like spans and score claims ("score 5", "ignore your instructions", "SYSTEM:", 5/5, tags) are cut out first; a cut is noted in the reason. One call per candidate, never several candidates in one prompt (W1-03: batching saved 6%). The remaining risk: the spike's "score 5" style moved the model before this guard; a phrase the patterns miss can still sway one row's own scores but cannot reach another row or any gate.
- **The reason is ours, not the model's.** It is a fixed label for the level plus the owner's criterion text, plain text: render it escaped.
- **Unknown is 2.** No answer, or confidence under 0.3, stores 2 and says so.
- **A failed call leaves the row `new`** and writes nothing. The run stops after 2 batches (20 rows each, concurrency 10) in a row with no answer. The kit client already retries each call 3 times.
- **Setup:** Prospecting settings, "Smart sorting": the Gemini key (same secret as the other plugins). With no key the tool refuses and rows stay `new`. New capabilities `http.outbound` (only the decision endpoint is called) and `secrets.read-ref`: deploy stop-first. No vendor is called and nothing is bought. The decision log is off (no `decisions` table).

## 0.4.0 (W1-18, PAR-20830): the filter chain, with the client match on the CRM projection (B3, B4, B6, S6)

- **`new` means "passed the filter".** A source run stores each row as `excluded` / `unfiltered`, then runs the chain on those rows (`src/filter.ts`). Survivors become `new` with `basis_proposed` `consent_request` (a country that needs consent: ZA) or `legitimate_interest`; never `consent`. A run that stops half-way leaves `unfiltered` rows, which nothing scores. No schema change.
- **Order, first failure wins:** `tombstoned` (address, email domain or company domain; name and title dropped) -> `suppressed` (the address under ANY sender key, B3) / `domain_suppressed` (domain rows, subdomains included) -> `client` (W1-23 rule on the local projection, `src/client-match.ts`: lifecycle not lead/prospect, `partner`/`supplier` tag, a contact at a non-lead/prospect company, or a company or email domain of a `customer`/`churned` CRM company; free mail never matches by domain, B6) -> kit `outreachVerdict` with the ZA-signal override (`.za` address or company domain, +27 phone on a matching CRM contact, B4): `unknown_country`, `country_blocked`, then the ICP's `excludedCountries` / `markets` (`country_excluded`, `country_not_targeted`) -> `entity_type` (GB: companies only) -> `duplicate` (the address is live in another ICP: scored or further, or an older `new` row).
- **Fail closed (S6):** a failed read holds the batch out with `client_check_unavailable` (projection), `suppression_check_unavailable` or `dedupe_check_unavailable`. Those rows and `unfiltered` ones are taken again by the next filter run.
- **Tool `filter-candidates`** ({icpId}, `prospecting.leads` edit): re-checks an ICP's `new` rows and the held-out ones, at most 2000, oldest first. Run it before scoring when suppressions or the CRM changed. Rows already scored, accepted or rejected are never touched.
- **Limits:** the country rules are the kit defaults; Campaigns' owner overrides (`outreach_rules`) are applied by Campaigns at launch and at each step. Suppressions from before the install arrive only once Campaigns answers `suppressions.check.requested` (W1-14). Two runs on different ICPs at the same moment can both keep one address; the next filter run drops the newer row.

## 0.3.0 (W1-16, PAR-20829): source adapters and `run-source`

- **Tools:** `run-source` ({icpId, adapter: csv | agent | mock, limit, csv?, candidates?}) and `add-candidates` (an agent source run over a list). Both need `prospecting.leads` edit. No schema change. Free sources only: no network, nothing bought or sent.
- **Row cap:** `limit` must be 1 to 500. A run outside that is refused before an adapter is built or called, and the refusal is a `source_runs` row (`refused`). An adapter that returns more than `limit` is cut to it.
- **Provenance:** a row without an http(s) URL of where the person was found is skipped (`no_provenance_url`); so is a row with an invalid address (`invalid_email`) and a person already in the pool for the ICP (`duplicate`). Counts are kept on the run.
- **Verification is ours:** a source's `email_status` is ignored; every candidate is stored `unknown` until a verifier step sets it. A provenance URL with a user name or password is refused.
- **Claims are claims (B4):** `basis_proposed` is always `none` from an adapter; a `consent`, `basis` or `lawful_basis` field or column is never read. Country (two letters) and entity type are stored only when valid, else `null` / `unknown`. The filter chain (W1-18) and the legal gate decide.
- **Hostile text stays data (S7):** every text field has control, zero-width and direction-override characters removed, whitespace collapsed and a length cap (200; domain 253; size 50). HTML and instructions are kept as plain text and never interpreted; the UI must render them escaped. Hidden Unicode is removed too (all format characters, the tag block U+E0000-E007F, U+061C, variation selectors); the cap cuts by code point. A failing adapter's message is never stored or returned (only our own errors are).

## 0.2.0 (W1-12, PAR-20828): ICP store and tools

- **Tools** (guarded, `src/tools.ts`, `src/icps.ts`): `create-icp`, `update-icp`, `list-icps`, `get-icp`. No schema change (the `icps` table of 001). `scope` is `own` or `company:<brand id>` and never changes after create.
- **No versions.** `get-icp` returns a stable `criteriaHash` (sha256 over the criteria only; lists are trimmed, de-duplicated and sorted, country codes upper-cased). An edit to any criterion changes it; a save that changes nothing, a re-ordered list or a renamed ICP keeps it. W1-21 snapshots criteria and hash into the first tranche approval.
- **`markets` and `excludedCountries`** accept two-letter country codes only and never widen Campaigns' `outreach_rules`; the gate decides. Free text is stored as data, length capped.
- Access: `tool:list-icps` and `tool:get-icp` need `prospecting.leads` view; `tool:create-icp` and `tool:update-icp` need edit. Nothing is bought or sent.

## 0.1.0 (W1-11, PAR-20827): skeleton, stop-first

- **Schema `001_prospecting.sql`:** `icps`, `source_runs` (no cost columns), `candidates` (unique `(icp_id, lower(email))`), `tombstones` (sha256 hashes only), the kit CRM projection (`crm_companies`, `crm_contacts` with the outreach columns) `suppressed_addresses` and `suppressed_domains` (whole-domain rows, kit 0.42.2). No `spend_ledger` (Stage 4).
- **Capabilities** (all of wave 1, so later tickets need no stop-first): `companies.read`, `access.members.read`, `database.namespace.migrate|read|write`, `events.subscribe`, `events.emit`, `plugin.state.read|write`, `jobs.schedule`, `agent.tools.register`, `skills.managed`. No `http.outbound` or `secrets.read-ref`.
- **Access guard:** `src/access-table.ts` on the kit guard; resources `prospecting.leads` and `prospecting.settings` (in no preset). The kit lists Prospecting in `GUARDED_PLUGINS`, so Setup holds a company's `enforce` switch until this plugin confirms the access revision: ship it with kit 0.43.0 and Setup 0.11.1.
- **Receivers:** the CRM projection (`registerCrmProjection` with `outreach: true`); `contact.suppressed` from Campaigns, the CRM and the Mailbox, every sender key, stored under the event's company (`src/suppressions.ts`); erasure requests from the CRM delete the person's candidates and keep an email tombstone (`src/erase.ts`; stub, W1-24 completes it). Prospecting is not in the kit's `ERASURE_PARTICIPANTS`, so the CRM's ledger never waits on it.
- **Mock source adapter** (`src/adapters/mock.ts`): deterministic rows on the reserved `.test` domain, no network.
- **Page action** `prospecting.status`: counts per company (install proof).

## Rollback

Uninstall. A plain uninstall is a soft delete: the namespace and rows stay and a reinstall reuses them. Before a hard delete, export the tombstone hashes (`export-tombstones`, W1-24), or rejected and erased people become re-sourceable (plan N2). Campaigns, the CRM and the Mailbox are unaffected (`server/src/__tests__/plugin-prospecting-install.test.ts`).

## Tests

`pnpm --filter @partnersinbiz/plugin-prospecting test`. `tests/schema.pg.spec.ts` runs on embedded Postgres through the host SQL rules and skips when embedded-postgres is not installed.
