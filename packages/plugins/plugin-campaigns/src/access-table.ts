/**
 * Campaigns' access table (PAR-12578 plan 4.4, ticket PAR-12684): which permission each page action, agent tool and
 * API route needs when a company's access switch is `report` or `enforce`. With the switch `off` (every company
 * today) the guard passes every call on unchanged. `tests/access.spec.ts` fails on a missing or stale row.
 *
 * Catalog resources: `campaigns.campaigns` (view, create, edit, delete, approve; scopable) and `campaigns.settings`
 * (view, edit). The rows only add a gate in front of the handlers; the handlers keep their own checks (only a person
 * approves a launch, only the owner decides a client's campaign).
 *
 * Stage B2 (PAR-15209): a `scoped` row is open to a person limited to his own companies, and its handler keeps him to
 * their campaigns (`own-scope.ts`, one rule per scoped key). Every other row stays closed to him: templates, sender
 * identities, the page preferences, own brands, moving a draft, the Growth Lab, canvas cards, Cockpit and Setup.
 *
 * Rule of thumb: reading is `view`; a new campaign or template is `create`; changing a draft, an enrollment or a
 * suppression is `edit`; anything that starts or restarts sending, or decides an approval, is `approve`. A tool has the
 * permission of the matching page action. The sender identities and the page preferences are `campaigns.settings`.
 */
import type { AccessTable, AccessTableEntry, PermissionAction } from "@partnersinbiz/pib-plugin-kit";

const campaigns = (action: PermissionAction): AccessTableEntry => ({ resource: "campaigns.campaigns", action });
const settings = (action: PermissionAction): AccessTableEntry => ({ resource: "campaigns.settings", action });
const VIEW = campaigns("view");
const CREATE = campaigns("create");
const EDIT = campaigns("edit");
const APPROVE = campaigns("approve");

const rows = (entry: AccessTableEntry, keys: string[]) => Object.fromEntries(keys.map((key) => [key, entry]));

/** Open to a limited person, within his own companies' campaigns (stage B2). */
const SCOPED = new Set([
  "campaigns.load", "campaigns.detail", "campaigns.results", "campaigns.changes", "campaigns.stats", "campaigns.ab-suggestion", "campaigns.create-campaign",
  "campaigns.audience-preview", "campaigns.audience-members", "campaigns.audience-import", "campaigns.audience-add",
  "campaigns.audience-leads", "campaigns.audience-pick-leads",
  "campaigns.add-step", "campaigns.request-approval", "campaigns.pause", "campaigns.complete", "campaigns.enroll", "campaigns.declare-winner",
  "campaigns.launch", "campaigns.resume", "campaigns.approve", "campaigns.send-back", "campaigns.set-mode", "campaigns.client-summary",
  "tool:list-campaigns", "tool:campaign-stats", "tool:preflight-campaign", "tool:export-person-data", "tool:campaign-funnel",
  "tool:campaign-step-analytics", "tool:campaign-results", "tool:get-campaign-steps", "tool:suggest-ab-winner", "tool:create-campaign",
  "tool:update-campaign", "tool:add-campaign-step", "tool:pause-campaign", "tool:complete-campaign", "tool:enroll-contact",
  "tool:stop-enrollment", "tool:suppress-address", "tool:suppress-phone", "tool:record-channel-consent", "tool:log-reply",
  "tool:request-campaign-approval", "tool:create-ab-variant", "tool:record-step-event", "tool:set-step-html",
  "tool:edit-campaign-step", "tool:declare-ab-winner", "tool:launch-campaign", "tool:resume-campaign",
  "tool:review-campaign-approval", "tool:set-campaign-mode", "tool:undo-ab-variant", "tool:clear-ab-winner",
  "campaigns.undo-variant", "campaigns.clear-winner", "campaigns.approve-change", "campaigns.reject-change", "tool:review-campaign-change",
  "api:client-summary",
]);

/** Marks the stage B2 rows `scoped`; every other row stays as written. */
function withScoped(table: Record<string, AccessTableEntry>): AccessTable {
  const mark = (key: string, entry: AccessTableEntry): AccessTableEntry =>
    SCOPED.has(key) && typeof entry === "object" && "resource" in entry ? { ...entry, scoped: true as const } : entry;
  return Object.freeze(Object.fromEntries(Object.entries(table).map(([key, entry]) => [key, mark(key, entry)])));
}

export const CAMPAIGNS_ACCESS_TABLE: AccessTable = withScoped({
  // Page actions.
  ...rows(VIEW, ["campaigns.load", "campaigns.detail", "campaigns.results", "campaigns.changes", "campaigns.stats", "campaigns.ab-suggestion", "campaigns.growth-load"]),
  // Planning Canvas entity cards (PAR-14423): reading, so `view`, as the page's detail and list.
  ...rows(VIEW, ["canvas.cards.resolve", "canvas.cards.search", "canvas.cards.related"]),
  "campaigns.create-campaign": CREATE,
  // Adding people (Stage 4c): the preview and a list's reach are reading; adding or tagging people changes the audience.
  ...rows(VIEW, ["campaigns.audience-preview", "campaigns.audience-members", "campaigns.audience-contacts", "campaigns.audience-leads"]),
  ...rows(EDIT, ["campaigns.audience-import", "campaigns.audience-add", "campaigns.audience-tick", "campaigns.audience-pick-leads"]),
  // W1-22: an approved tranche into the CRM adds people, like an import (the CRM checks its own grant on the import).
  "campaigns.promote-tranche": EDIT,
  ...rows(EDIT, ["campaigns.add-step", "campaigns.request-approval", "campaigns.pause", "campaigns.complete", "campaigns.enroll", "campaigns.declare-winner", "campaigns.move"]),
  // Stage 5b: undoing a live B version only narrows what is sent; clearing a winner re-splits between approved versions.
  ...rows(EDIT, ["campaigns.undo-variant", "campaigns.clear-winner"]),
  // Launching or resuming sends to people; approving, sending back, a campaign's mode and the Growth Lab decisions are decisions.
  ...rows(APPROVE, [
    "campaigns.launch", "campaigns.resume", "campaigns.approve", "campaigns.send-back", "campaigns.set-mode",
    "campaigns.approve-change", "campaigns.reject-change",
    "campaigns.growth-approve-experiment", "campaigns.growth-reject-experiment", "campaigns.growth-decide-change",
  ]),
  "campaigns.preferences-load": settings("view"),
  "campaigns.client-summary": campaigns("view"),
  "campaigns.preferences-save": settings("edit"),
  "campaigns.sync-skills": settings("edit"),
  // Marking a brand writes the page preference and changes whether a client's yes is needed: a settings change.
  "campaigns.set-own-brand": settings("edit"),
  // Domain suppression (W1-09): the list is settings; adding and releasing are `edit`, and releasing also needs the company owner (handler).
  "campaigns.suppressed-domains": settings("view"),
  "campaigns.suppress-domain": settings("edit"),
  "campaigns.unsuppress-domain": settings("edit"),
  "tool:list-suppressed-domains": settings("view"),
  // The rules editor (W1-10): reading is settings; a change is `edit` and also needs the company owner (handler).
  "campaigns.outreach-rules": settings("view"),
  "campaigns.outreach-rules-change": settings("edit"),
  // An ICP campaign's lead pool policy (W1-14, S3): caps and countries are a decision, so `approve`; the handler also
  // refuses every agent. Not scoped: a limited person does not set it.
  "campaigns.pool-policy-save": APPROVE,
  // The UK legitimate-interest assessment (S5-13): saving it approves the text; the handler also needs the company owner.
  "campaigns.set-li-assessment": APPROVE,

  // Agent tools.
  ...rows(VIEW, [
    "tool:list-campaigns", "tool:campaign-stats", "tool:preflight-campaign", "tool:export-person-data", "tool:campaign-funnel", "tool:campaign-step-analytics", "tool:campaign-results", "tool:get-campaign-steps",
    "tool:list-campaign-templates", "tool:suggest-ab-winner", "tool:performance-review", "tool:get-playbook", "tool:list-experiments",
  ]),
  ...rows(CREATE, ["tool:create-campaign", "tool:seed-canary-results-fixture", "tool:create-campaign-template", "tool:create-campaign-from-template", "tool:create-feed-digest", "tool:propose-experiment"]),
  ...rows(EDIT, [
    "tool:update-campaign", "tool:add-campaign-step", "tool:pause-campaign", "tool:complete-campaign", "tool:enroll-contact",
    "tool:stop-enrollment", "tool:suppress-address", "tool:suppress-phone", "tool:record-channel-consent", "tool:log-reply",
    // Domain suppression (W1-09): an agent adds a row; releasing one is a page action for the owner. Not scoped: a domain is company-wide.
    "tool:suppress-domain",
    "tool:request-campaign-approval", "tool:create-ab-variant", "tool:record-step-event", "tool:set-step-html",
    "tool:edit-campaign-step", "tool:declare-ab-winner", "tool:propose-playbook-change", "tool:undo-ab-variant", "tool:clear-ab-winner",
    // A campaign's own merge fields (PAR-15826): the values tie a code to a person, so reading them is `edit` too. Not scoped.
    "tool:set-campaign-merge-values", "tool:list-campaign-merge-values",
  ]),
  ...rows(APPROVE, [
    "tool:launch-campaign", "tool:resume-campaign", "tool:review-campaign-approval", "tool:review-campaign-change", "tool:set-campaign-mode",
    "tool:decide-playbook-change", "tool:approve-experiment", "tool:reject-experiment",
  ]),
  "tool:list-sender-identities": settings("view"),
  ...rows(settings("edit"), ["tool:set-sender-identity", "tool:remove-sender-identity"]),

  // API routes: the CRM client workspace's campaign counts, Setup's checklist and the Cockpit's Campaigns numbers.
  "api:client-summary": VIEW,
  "api:setup-status": settings("view"),
  "api:cockpit": VIEW,
});
