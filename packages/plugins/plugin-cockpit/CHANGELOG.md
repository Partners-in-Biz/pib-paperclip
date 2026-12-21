# Cockpit changelog

## 0.45.1

- Src-only, UI only (PAR-21663), pib-plugin-ui 0.7.0. The Clients, Marketing and Finance sidebar groups and the live snapshot list ask the host's `ui-contributions` for the company being viewed (`?companyId=`), cached per company, so a member of several companies no longer sees only the plugins all his companies share (qa@ on PAR saw only CRM and Billing). Servers before core PR 1897 ignore the parameter. No migration, no new capability.

## 0.45.0

- Deciding-seat access grant under an operator (PAR-17855 stage 1, PAR-21476). This version ships dark: with `access.operatorUserId` empty, which is the default, every verdict is the same as today. When the setting names an active owner or admin, the deciding seat's agent run may apply an open access request with `access-grant` under `enforce`. Four conditions apply: `requestIssueId` is required; only owners and admins may be behind the request and its task (read through the new core read `ctx.issues.accessPeople`); an unproven agent write or a failed read refuses; and each record line names the operator, the deciding seat and the run. The settings form gains the field, so saving the form keeps the setting. Needs kit 0.52.0 and the core `issues.accessPeople` host method.

## 0.44.0

- Memory reads for a person limited to his own companies (PAR-20716 stage 2, kit 0.51.0). `memory-recall`, `memory-search` and `memory-review` are `scoped` rows (`cockpit.dashboards:view`), and `runMemoryTool` keeps such a run to his clients (CRM "Managed by", from the guard's `listManagedCrmCompanyIds` resolver, and their contacts): recall refuses a task whose client is not his (`That was not found among your companies`) and holds only his client's facts plus company-wide ones; with no client found it is refused unless his grant holds the own-work marker (then company-wide facts only). Search and review must name one of his clients; his review covers only that client's facts (no company-wide numbers). A brief cached for the same issue and agent is served to him only when its clients are his. `memory-review` takes an optional `client` for this. Owners, admins and unlimited runs see no change; `company-brief` and the other company-wide tools stay refused to him; memory writes stay on `cockpit.settings:edit`. No migration. Rollback: revert the code (the rows go back to today's refusal).

## 0.43.2

- Gemini Decisions spend cap (PAR-17829 T2b, PAR-21287) on the memory briefs, duplicate and client checks, and the `decide` tool (one counter): USD 6 a UTC month and USD 0.30 a UTC day, kit counter `gemini-decisions-spend` in the plugin's own state, instance-wide. Every attempt reserves its worst case before the request and settles from `usage` after it. Over the cap there is no request, the caller keeps its existing fallback, and one warn line a UTC day says the cap refused a call. Caps only go down or are added; nothing here adds spend.
