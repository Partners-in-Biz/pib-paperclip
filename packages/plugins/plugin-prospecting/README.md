# Prospecting (`partnersinbiz.prospecting`)

Lead sourcing for Campaigns: ideal customer profiles (ICPs), source runs and the candidate pool. Plan: PAR-20807 (Explee-style outbound), sections 5.1 and 6 Stage 2. The plugin sends nothing, writes nothing to the CRM and buys nothing. Promotion into the CRM is a person's page action in Campaigns (W1-22).

It can be uninstalled alone: no other plugin reads its tables or waits on it. Campaigns will call it only from the Leads tab (W1-20), which must show an "ask the owner" state when the plugin is missing or the person has no grant (W1-02 finding).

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
