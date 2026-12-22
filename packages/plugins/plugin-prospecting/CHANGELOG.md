# Prospecting changelog

## 0.25.0 (W2-19, PAR-21570: data for the owner settings panel)

- New read action `prospecting.settings-view` (access: `prospecting.settings` view): source policies with the age of `terms_checked_on`, native discovery, the notice window, vendor settings and the pilot spend counter. It writes nothing. Each part fails closed on its own. An agent gets `canEdit: false`; every write action still refuses agents.
- A source policy now also carries `globalStatus`, the widest status a company row may choose.
- No migration, no new capability. Deploy Prospecting first, then Campaigns 0.59.0. Rollback: deploy the previous version (the panel says it cannot be read).

## 0.24.0 (S5-07, PAR-22266: the promoted contacts of one approval)

- A tranche request from Campaigns may name an `approvalId`. The answer then adds `promoted`: the CRM contacts added under that approval, each with its verified email, and how many are still pending. A promoted row with no contact id counts as pending. It reads only: nothing is bound or changed.
- Deploy Prospecting first, then Campaigns 0.56.0. No migration, no new capability. Rollback: deploy 0.23.0 (Campaigns 0.56.0 then refuses the launch approval).

## 0.23.0 (W2-14, PAR-21568: G2, only verified email reaches the tranche and promotion)

- A tranche is now the ICP's `accepted` rows whose email is verified (`email_status` and `email_outcome` both `verified`). One condition, `IN_TRANCHE` (`src/tranche.ts`), is used by the snapshot, its hash, the promotion read and the promotion bind.
- An accepted row awaiting its email check is skipped: it stays `accepted` and is not excluded. Only the finder's terminal outcome excludes a row (`email_not_sendable`, now in `FILTER_REASONS`).
- The snapshot adds `tranche.accepted` and `tranche.awaiting`; `tranche.count` is the verified rows. Campaigns 0.50.x ignores the new fields.
- An approval asked for before this release and not yet promoted answers `tranche_changed` when it covered unverified rows: ask for approval again. Rows already `promoting` under an approval are finished as before.
- Deploy Prospecting first, then Campaigns 0.54.0. No migration, no new capability. Rollback: deploy 0.22.0 (it promotes unverified rows again).

## 0.22.0 (W2-13, PAR-21567: the email finder after acceptance, D12, G4)

- New job `find-emails` (every 10 minutes, `src/email/finder.ts`). It works only on `accepted` candidates whose address is not verified yet. It checks the address listed beside the person first. With no listed address it tries at most 3 patterns at the organisation domain (`first.last`, `first`, `flast`), one per attempt. Each check is written to `provenance.email_check`: method, page or pattern, verifier, probe time and the verifier's fields.
- Attempts: every answer that counts adds 1 to `email_attempts` and sets `email_checked_at`. After 3 attempts, a `catch_all`, an invalid listed address, or no pattern left, `email_outcome` is `not_sendable` and the row is excluded `email_not_sendable`. A verifier `error` is not an attempt. A row waits 60 minutes between checks.
- Freeze: the finder skips every ICP with a tranche approval that was asked for and not refused, until promotion has bound rows to it. It asks Campaigns over the new kit route `CAMPAIGNS_ROUTE_EVENTS.approvalsRequested` (Campaigns 0.53.0). No answer, or a failed read, skips the company.
- Re-judge: the whole filter chain runs on the address before the paid call, and for a no-email row the person's tombstone is checked first (a failed read calls nothing). An excluded address or person is never sent to the verifier; that exclusion is not an attempt. On `verified`, `writeRejudged` (`filter.ts`) writes the outcome as one conditional UPDATE `WHERE status = 'accepted' AND email_attempts = $n`. A tombstoned, suppressed or client address is excluded. A tombstoned no-email row is deleted. A `candidates_icp_email` conflict excludes the row as `duplicate` and does not throw.
- Verify client `src/email/verify-client.ts`: MillionVerifier single-email API (decision PAR-21574 Option 2; the self-hosted probe, W2-11 and W2-12, is cancelled). `ok` maps to verified, `catch_all` to catch_all, `unknown` to unknown, `invalid` and `disposable` to invalid; an `error` field or a non-200 is not charged. G5: `nativeDiscovery` `off` calls nothing; `fixtures` answers per fixture domain (`verified.test`, `catchall.test`, `unknown.test`, else invalid) with no network and no spend, and works only on `.test` addresses: every other row is left untouched. G4 (replaces the HELO check): `live` is refused without the key, when the config, secret or credits read fails, or at 0 credits.
- Spend: every live check reserves one credit through `spend.ts` (source key `service:millionverifier`), then settles, or releases when not charged. A transport that throws is settled, which over-counts and never under-counts. The credit is priced in gross ZAR cents: 0.37 US cents x the day's rate x 1.1, rounded up.
- New settings `millionVerifier.apiKey` (a secret ref only), `millionVerifier.zarPerUsd` and `millionVerifier.fxDate`. The only new network door is `serviceGet` in `fetcher.ts`: https to `api.millionverifier.com` only. The key is in the query string, so the URL is never logged or put in an error.
- No migration (the 003 columns are used). No new capability. Rollback: deploy 0.21.0. The job stops, and the rows it wrote stay valid for 0.21.0.

## 0.21.0 (W2-18, PAR-21564: the vendor slot, G3)

- Vendors are an optional extra, per company, off by default (D13, PiB: slot only). No vendor adapter ships: `src/vendors/registry.ts` is empty in production, so every `provider:*` run is refused as unknown and nothing can be enabled. A later ticket registers an adapter there.
- `run-source` accepts a `provider:<key>` adapter. A run is written `refused` (no call, no spend) when the vendor is not registered, when the company's `adapter_settings` row is missing or off, when its cap is 0, or when `nativeDiscovery` is not `live` (G5: `off` and `fixtures` never reach a vendor). Every read on this path fails closed: a read that throws refuses.
- A vendor run reserves `limit` rows of the vendor's unit price through `spend.ts` (run cap = the setting's `cap_cents`, then the pilot counter) before the call, and settles on the rows returned. The vendor reaches the network only through a transport that reads the gate again on every call; a call that never left is released, one that failed after it left is settled at the full reserve. Rows are stored with `source_kind: vendor`, `method: vendor` (the vendor's own claim is overwritten) and go through `normalizeCandidate` and the filter chain like every other adapter.
- Page action `prospecting.set-adapter-setting` (`{adapterKey, enabled, capCents?}`, cap 0 to R100,000 per run): a signed-in person only; agents (key or run JWT) are refused. Turning on needs a registered vendor.
- The `run-source` tool schema still offers only csv, agent, mock and the native adapters. The default stays native/free.
- Tests: `tests/vendors/fake.ts` (tests only) and `tests/vendors/conformance.spec.ts`; the real route test is `server/src/__tests__/prospecting-adapter-setting-real-route.test.ts`.
- No migration (`adapter_settings` is in 005). Rollback: reinstall 0.20.0; settings rows stay and are never read.

## 0.20.0

- Gemini Decisions spend rollup (PAR-21483 T3b, PAR-21597), kit 0.53.0: new nightly job `decisions-spend-rollup` (`15 1 * * *`) writes this plugin's Decisions spend per company and UTC day to the finance ledger as one `inference_charge` (key `decisions:<plugin>:<company>:<day>:<seq>`, `estimated`, an upper bound). New capability `finance.events.create` (stop-first release). New company setting `decisionsRollupEnabled` (default on) stops it at once. The first run per company backfills from the 1st of the previous month. No migration. Rollback: deploy 0.19.0.

## 0.19.0 (W2-16, PAR-21563: STOP-FIRST, migration 005, pilot spend counter, manual ledger, owner-only cap)

- Migration `005_prospecting.sql` (004 was taken by W2-06): `spend_caps` (one counter per company, cap key `pilot`, `open_ids`), `spend_ledger` (kind `call` or `manual`, gross ZAR cents, USD amount with rate and date, a CHECK keeps a settled amount at or below the reserve), `source_runs.cost_cents` and `cap_cents`, `adapter_settings` (vendor slot, off). Additive: the 0.18.0 inserts run unchanged (`tests/spend.pg.spec.ts`). Rollback: reinstall 0.18.0 and leave the schema; 0.18.0 reads none of it.
- `src/spend.ts`: reserve is two statements in this order, (a) INSERT the `reserved` row, (b) `UPDATE spend_caps ... WHERE spent_cents + $r <= cap_cents`; accepted on `rowCount = 1`, else the row is marked `refused`. No counter row reads as cap 0, so every paid call is refused until the owner sets one. A run cap (`source_runs.cap_cents`) is read first; a failed read throws and nothing is reserved. Settle is clipped to the reserve. Release gives a reservation back.
- Job `sweep-spend-reservations` (every 5 minutes): releases `reserved` rows older than 15 minutes; the counter gives back only the ids it holds in `open_ids`, so a process killed between (a) and (b) never lowers it. It also brings the counter in line after a settle or release that died between its two statements. Every crash window over-counts.
- Page action `prospecting.set-spend-cap` (`{capCents}`, 0 to R100,000): the company owner only; the role read fails closed; agents (key or run JWT) are refused. Page action `prospecting.record-spend`: a signed-in person records a purchase already paid (a CIPC extract); it counts on the counter at once, also above the cap. Monthly caps are cut (PAR-21470 17.12 item 15).
- No paid call site exists yet (W2-18 vendor slot and W2-13 use `reserveSpend`). The cap stays 0 until PAR-21502 (H-N1) records Peet's answer.

## 0.18.0 (W2-10, PAR-21562: attach-org-domain and the company-site connector)

- Tool `attach-org-domain` (`prospecting.leads` edit; an agent or a person): `{orgProspectId, domain, url}`. The URL the domain was found at is required. The source policy is read first and fails closed: a domain or URL host on a listed source that is refused, unknown, unchecked or stale is refused, a domain that is itself a listed source's host is refused, and `native:site` must be allowed. It stores the domain with its URL and the actor on the `org_prospects` row (one domain per row) and queues one `native:site` run (the same run again returns it). Nothing is fetched in the call.
- `src/adapters/native/site.ts` and `native-runs.ts`: the queued job reads the site through the polite fetcher (gate, policy, robots.txt, the policy interval): at most 6 pages (home, the first about, team and contact page, two more links; the policy's `max_pages` can only lower it), GET only, same-site http(s) links with no query, no login, file or admin path, a page asking for a password or subscription is read for nothing, a page that redirects to another site is skipped. A 4xx or robots.txt refusal skips that page; 429, 5xx and our own limits put the run back.
- `src/extract.ts`: plain string rules, no model reads page text. Script, style, comment, template, noscript, form and similar blocks are dropped first; a line over 300 characters is not read. A name is two to four capitalised words (no role or navigation word, 60 characters at most), a title must hold a role word, an address must be a valid address at the organisation's own domain and listed beside the person. Every field is rebuilt from a pattern, then `normalizeCandidate`.
- Rows: a listed address is stored with its page URL (`source_kind: site`, `method: listed`); a person without an address is stored with name and domain (null email) and the s18 notice date of W2-15 (the window is read before anything is stored; a failed read stores nothing). The entity type comes from our own register facts (a UK limited company or any SEC filer is `company`), never from the page, so the GB corporate-only rule can pass. Rows go through the filter chain; if it fails they stay `excluded` (unfiltered) and never `new`.
- For a Companies House organisation, its current individual officers are read by company number (`/company/{number}/officers`) when the policy lets us store `officer_name`: name and role only, provenance the register's officers page. A resigned or corporate officer, an address, a date of birth are never read.
- `run-source.ts`: the candidate insert moved into one exported `insertCandidate` (same SQL).
- Titles are rebuilt from a strict pattern (at most 6 words and 60 characters; role words, connectors or capitalised words; no instruction words), so a hostile sentence in the title position is dropped. A shared mailbox (info@, sales@, ...) is never filed as a named person's address.
- No migration, no new action (the new tool is not person-only). Rollback: reinstall 0.17.0; queued `native:site` runs stay queued and are not read, domains stay on the rows until retention purges them.

## 0.17.0 (W2-09, PAR-21561: SEC EDGAR connector into org_prospects)

- `src/adapters/native/edgar.ts` and `native:sec-edgar` as a `run-source` adapter (queued, like Companies House; `terms` or the ICP keywords, optional 4-digit `sicCodes`; an ICP whose markets leave out US is refused). One tickers file read per run, matched on company names, then one `data.sec.gov` submissions file per match. No key.
- Company facts only (name, CIK as `register_id`, SIC and its text, state of incorporation, entity type, tickers, business city/region/postcode). No officer or other person name is read; fields not on that list are never read. Every row's provenance holds the filing URL (latest 10-K, else latest filing; accession and document pass a strict pattern; no filing, no row). Text goes through `cleanText`.
- Every request goes through `fetchPage`: `USER_AGENT` now carries the contact page (`PartnersInBizBot/1.0 (+https://partnersinbiz.online/book-a-call)`), the policy interval (seed 200 ms, so at most 5 a second; the fetcher keeps at least 1 s per host), robots.txt, the `nativeDiscovery` gate and `assertSourceAllowed` (refused, unknown, terms unchecked or older than 180 days: the run is refused before any call).
- `native-runs.ts`: the page fetch and its refusal handling moved into one `get` shared by both connectors.
- No migration, no new action. Rollback: reinstall 0.16.0; `native:sec-edgar` rows in `org_prospects` stay until retention purges them.

## 0.16.0 (W2-08, PAR-21560: queued native runs with a lease; Companies House into `org_prospects`)

- `run-source` takes `adapter: native:companies-house` (with optional `terms` and `sicCodes`; default terms are the ICP keywords). It only writes the run `queued` with its query and returns: nothing is fetched in the 30 s tool call. A limit outside 1 to `MAX_RUN_ROWS`, an ICP whose markets leave out GB, or nothing to search is written `refused`. New read-only tool `get-source-run` (leads view).
- `src/native-runs.ts` and job `run-native-sources` (every minute): claims a queued run, or a running one whose lease ran out, with one `UPDATE ... SET status = 'running', lease_until = now() + interval '5 minutes' WHERE id = $1 AND (status = 'queued' OR (status = 'running' AND lease_until < now()))`. The lease value is the holder's token on every later write, so a tick that lost its lease writes nothing. After each page the `progress` cursor is written and the lease renewed. A tick stops taking pages at 4 min (`TICK_BUDGET_MS`; the host job timeout is 5 min) and puts an unfinished run back `queued`. A run stops at `requested` (never over `MAX_RUN_ROWS`).
- Gate: `off` refuses the company's queued native runs; `fixtures` reads recorded answers from `api.companies-house.fixture.test` and never resolves the key; a gate that cannot be read puts the run back untouched.
- `src/adapters/native/companies-house.ts`: advanced company search, active companies. Company facts only into `org_prospects` (name, number, status, type, created on, SIC, office locality, region, postcode, country), provenance `source_kind: register` with the register page URL, kept `RETENTION_DAYS`. No person name is read. Every text is `cleanText`ed (S7). A company another run stored is a duplicate (a repeat run stores 0); a page redone after a kill counts the run's own rows once.
- API key: plugin config `companiesHouse.apiKey`, a secret ref only (text there is refused), resolved per run in `live`, sent as HTTP Basic. `fetcher.ts` gains `authorization`: live only, https only, never to robots.txt, never across a redirect to another host or to http on the same host.
- Retries: 429, 5xx, a network error and our own `rate_limited` put the page back for a later tick; the third such try in a row fails the run (intended: a source busy for three ticks is reported, not retried forever).
- No migration (003 has `progress`, `lease_until` and `org_prospects`). Rollback: reinstall 0.15.0; queued native runs stay queued and are not read, `org_prospects` rows stay until `prepare-rollback` or retention.

## 0.15.0 (W2-15, PAR-21559: person-keyed rights for rows with no email, s18 notice window)

- `src/notice-window.ts`: `noticeWindowDays` in `company_settings` (default and cap `RETENTION_DAYS`, 30). `run-source.ts` sets `notice_due_by` at insert for a row with no email (now plus the window); a failed read of the window stops the run before that row is stored.
- Person-only page action `prospecting.set-notice-window` (`{days}`, 1 to 30, `prospecting.settings` edit): lowers the window and shortens the waiting rows with no email (`LEAST` of their date and `created_at` plus the window). A raise above 30 or a non-integer is refused; every agent is refused.
- Purge: a row with no email past `notice_due_by` goes in any status short of `promoting` and `promoted` (before: `accepted` only), with a `person` tombstone. Reject and erase already tombstoned by person (0.12.0).
- Erasure by email now also deletes any row that holds the address as a whole token in any column (provenance included; `raj@x.test` is not `j@x.test`). Rows with no email at the address domain still go whether or not the request names the person, because the CRM erase event carries no name yet; with a name the person also gets a `person` tombstone. The export stays name-gated (it hands out data).
- No migration. Rollback: reinstall 0.14.0; `noticeWindowDays` rows stay and are not read, and dates already set stay.

## 0.14.0 (W2-07, PAR-21558: polite fetcher and the nativeDiscovery gate, G5)

- `src/fetcher.ts` `fetchPage`: the only outbound HTTP path for native sources, over `ctx.http.fetch` with its own redirect loop (no kit change). Order: the `nativeDiscovery` gate; then on every hop (at most 3 redirects) the URL (http/https, the scheme's own port only, no credentials, no IP literal), the source policy of the run's source and of the hop host's own source (`SOURCE_HOSTS`, so a redirect to LinkedIn or a refused directory is refused), robots.txt and the per-host rate. Pages over 2 MB are dropped: a `Content-Length` pre-check and a post-check on the body (the host reads the body first). Every refusal is a `FetchRefusedError` with a code; every database read or write it depends on refuses when it throws.
- Per-host rate: one conditional `UPDATE fetch_hosts SET next_allowed_at = now() + interval ... WHERE host = $1 AND next_allowed_at <= now()`, database clock, at least 1 s, the policy interval or robots `Crawl-delay` when longer. Two workers and a restart cannot beat it.
- `src/robots.ts` (RFC 9309): our token group over `*`, longest match, `allow` wins a tie, `*` and `$`, `Crawl-delay`. 4xx allows; 5xx, 429 and a network error disallow. Cached in `fetch_hosts` a day (an hour after an error).
- `src/native-discovery.ts`: the per-company gate in `company_settings` (`off | fixtures | live`, default `off`). `off` makes no call and marks queued native runs `refused`; `fixtures` answers from `src/fixtures.ts` and never calls the network, in production too.
- Person-only page action `prospecting.set-native-discovery` (`{mode}`; `prospecting.settings` edit; every agent refused). No migration: 003 has both tables.
- Rollback: reinstall 0.13.0. Nothing called the fetcher before 0.14.0; the `company_settings` and `fetch_hosts` rows stay and are not read.

## 0.13.0 (W2-06, PAR-21557: source policy, G1)

- Migration 004: `source_policy_audit` and the global seed rows of plan 17.2 (`native:companies-house`, `native:sec-edgar`, `native:site`, and the refused ones; sources marked "until read" are `refused`). Every seed row has `terms_checked_on` empty, so nothing is usable until a person confirms the terms. Nia's `source-policy-seed` (W2-04) is applied later by a person, not by this code.
- `src/policy.ts`: `assertSourceAllowed` is the one gate every native fetch passes. Default deny: unknown source, `refused` source, terms missing or older than 180 days. A company row only narrows a global row. A failed read throws `SourceRefusedError` (`policy_unreadable`), so refused.
- Agent tool `list-source-policies` (read only) and person-only page action `prospecting.set-source-policy` (`prospecting.settings` edit; every agent refused; one `source_policy_audit` row per write).
- Rollback: reinstall 0.12.0; the new rows stay and are not read.

## 0.12.0 (stop-first: migration 003)

- Migration 003 (W2-05, PAR-21556): `candidates.email` nullable for native rows (CHECKs: an address has an `@`; no email needs a person name and an org domain; `promoting`/`promoted` need an email), partial unique index on `(icp_id, org_domain, lower(person_name)) WHERE email IS NULL`, `notice_due_by`, `email_attempts`, `email_checked_at`, `email_outcome`; `tombstones.kind` adds `person`; `source_runs` takes `native:<key>` and gains `progress` and `lease_until`; new tables `source_policies`, `fetch_hosts`, `org_prospects`, `company_settings`. Additive for 0.11.1 writes.
- `native:*` adapter keys; the normaliser stores a null email only for them, and keeps provenance `source_kind`, `method`, `collected_at`.
- Null-safe readers: filter (domain and person tombstone, dedupe by person), Leads list/accept/reject (person tombstone), tranche (rows with no email are left out of the count and hash), promote (binds only rows with an email), purge (person tombstone; accepted rows with no email go once past `notice_due_by`), erasure (null-email rows at the email's domain, never free mail) and `export-person-data` (optional `name`).
- `run-source` inserts with `ON CONFLICT DO NOTHING` (every unique index).
- New person-only page action `prospecting.prepare-rollback`: export the null-email rows and `native:*` runs, then confirm with the returned key to delete exactly those. Run it before any reinstall of 0.11.x (see the 003 header).

## 0.11.1

- Gemini Decisions spend cap (PAR-17829 T2b, PAR-21287) on lead scoring (not in the plan table; the smallest cap, because the compile forces one): USD 0.25 a UTC month and USD 0.05 a UTC day, kit counter `gemini-decisions-spend` in the plugin's own state, instance-wide. Every attempt reserves its worst case before the request and settles from `usage` after it. Over the cap there is no request, the caller keeps its existing fallback, and one warn line a UTC day says the cap refused a call. Caps only go down or are added; nothing here adds spend.
