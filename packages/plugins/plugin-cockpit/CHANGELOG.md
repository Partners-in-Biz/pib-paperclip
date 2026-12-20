# Cockpit changelog

## 0.44.0

- Memory reads for a person limited to his own companies (PAR-20716 stage 2, kit 0.51.0). `memory-recall`, `memory-search` and `memory-review` are `scoped` rows (`cockpit.dashboards:view`), and `runMemoryTool` keeps such a run to his clients (CRM "Managed by", from the guard's `listManagedCrmCompanyIds` resolver, and their contacts): recall refuses a task whose client is not his (`That was not found among your companies`) and holds only his client's facts plus company-wide ones; with no client found it is refused unless his grant holds the own-work marker (then company-wide facts only). Search and review must name one of his clients; his review covers only that client's facts (no company-wide numbers). A brief cached for the same issue and agent is served to him only when its clients are his. `memory-review` takes an optional `client` for this. Owners, admins and unlimited runs see no change; `company-brief` and the other company-wide tools stay refused to him; memory writes stay on `cockpit.settings:edit`. No migration. Rollback: revert the code (the rows go back to today's refusal).

## 0.43.2

- Gemini Decisions spend cap (PAR-17829 T2b, PAR-21287) on the memory briefs, duplicate and client checks, and the `decide` tool (one counter): USD 6 a UTC month and USD 0.30 a UTC day, kit counter `gemini-decisions-spend` in the plugin's own state, instance-wide. Every attempt reserves its worst case before the request and settles from `usage` after it. Over the cap there is no request, the caller keeps its existing fallback, and one warn line a UTC day says the cap refused a call. Caps only go down or are added; nothing here adds spend.
