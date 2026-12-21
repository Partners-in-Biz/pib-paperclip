# Cockpit changelog

## 0.47.0

- Src and manifest, no new capability (normal release; PAR-21588, PAR-21483 T2b). New monthly job `cost-report-month` (`0 5 1 * *`, `src/cost-report-job.ts`): for the month that just ended, one Operator issue per company-month (`originId cockpit:cost-month:<companyId>:<YYYY-MM>`, no project; a rerun updates the description) and the CSV saved to the company Drive as `YYYY-MM-DD Project cost report YYYY-MM v1.csv` (kind `company`, `04 Reports`). A Drive that does not answer leaves a line in the issue; it never fails the report. Does nothing for a company without an Operator. **Rollback:** reinstall 0.46.0; opened issues stay.

## 0.46.0

- STOP-FIRST (new core reads `finance_events` and `cost_events` in `coreReadTables`; needs core PAR-21585, which lists `finance_events` for Cockpit only). New read-only tool `project-cost-report {month}` (PAR-21483 T2a): one company's cost per project for a UTC month. Columns: agent hours (run wall-clock time), runs, "notional, covered by subscription" (token cost at list price, never added to cash), cash AI and generation spend in USD from the finance ledger (another currency stays in its own column), Studio generations (distinct `generationId` with net spend above 0, so a fully refunded one counts 0) and cost events with `billing_type = 'unknown'`. Rows: each project, No project, Shared plugin AI (ledger rows with no project and a `metadata_json.plugin`; one row per plugin in the CSV) and one row per CRM client adding up its linked projects (a project on two clients is footnoted). Voice rows with only an `issueId` count on that issue's project. Left out: provider-wide cost imports (`metadata_json.source = 'provider_cost_report'`) and prepaid top-ups (`credit_purchase`, `credit_refund`). The current month gives a partial report up to now; a future month is refused. Every read filters `company_id` (also on the `issues` join) and selects no per-person column. Returns rows, markdown, CSV and `elapsedMs`. Client media spend shows "not yet attributed" until T6.

## 0.45.1

- Src-only, UI only (PAR-21663), pib-plugin-ui 0.7.0. The Clients, Marketing and Finance sidebar groups and the live snapshot list ask the host's `ui-contributions` for the company being viewed (`?companyId=`), cached per company, so a member of several companies no longer sees only the plugins all his companies share (qa@ on PAR saw only CRM and Billing). Servers before core PR 1897 ignore the parameter. No migration, no new capability.

## 0.45.0

- Deciding-seat access grant under an operator (PAR-17855 stage 1, PAR-21476). This version ships dark: with `access.operatorUserId` empty, which is the default, every verdict is the same as today. When the setting names an active owner or admin, the deciding seat's agent run may apply an open access request with `access-grant` under `enforce`. Four conditions apply: `requestIssueId` is required; only owners and admins may be behind the request and its task (read through the new core read `ctx.issues.accessPeople`); an unproven agent write or a failed read refuses; and each record line names the operator, the deciding seat and the run. The settings form gains the field, so saving the form keeps the setting. Needs kit 0.52.0 and the core `issues.accessPeople` host method.

## 0.44.0

- Memory reads for a person limited to his own companies (PAR-20716 stage 2, kit 0.51.0). `memory-recall`, `memory-search` and `memory-review` are `scoped` rows (`cockpit.dashboards:view`), and `runMemoryTool` keeps such a run to his clients (CRM "Managed by", from the guard's `listManagedCrmCompanyIds` resolver, and their contacts): recall refuses a task whose client is not his (`That was not found among your companies`) and holds only his client's facts plus company-wide ones; with no client found it is refused unless his grant holds the own-work marker (then company-wide facts only). Search and review must name one of his clients; his review covers only that client's facts (no company-wide numbers). A brief cached for the same issue and agent is served to him only when its clients are his. `memory-review` takes an optional `client` for this. Owners, admins and unlimited runs see no change; `company-brief` and the other company-wide tools stay refused to him; memory writes stay on `cockpit.settings:edit`. No migration. Rollback: revert the code (the rows go back to today's refusal).

## 0.43.2

- Gemini Decisions spend cap (PAR-17829 T2b, PAR-21287) on the memory briefs, duplicate and client checks, and the `decide` tool (one counter): USD 6 a UTC month and USD 0.30 a UTC day, kit counter `gemini-decisions-spend` in the plugin's own state, instance-wide. Every attempt reserves its worst case before the request and settles from `usage` after it. Over the cap there is no request, the caller keeps its existing fallback, and one warn line a UTC day says the cap refused a call. Caps only go down or are added; nothing here adds spend.
