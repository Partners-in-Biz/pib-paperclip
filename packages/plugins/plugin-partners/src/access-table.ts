/**
 * Who may do what in Partners (access stage A, spec PAR-12578 sections 4.4 and 4.6; PAR-12681). Keys: action key,
 * `tool:<name>`, `api:<routeKey>`. Owners and admins always pass; a limited person needs the permission named here.
 * With the company switch `off` (every company today) the guard passes every call on unchanged.
 * `tests/access.spec.ts` fails on a missing or stale row.
 *
 * - `partners.grants`: partner links and the named records shared through them. `view` reads them, `create`
 *   proposes a link or a grant, `edit` accepts one (an accepted grant opens the record to the partner), `delete`
 *   revokes a grant.
 * - `ADMIN_ONLY`: the skill sync.
 *
 * A tool has the permission of the page action that does the same. No entry is `scoped`: a link or grant belongs to
 * the whole company, not to one client, so an own-companies grant opens nothing here in stage A.
 *
 * `flagged` rows change access (PAR-16697 stage 3b, D1): accepting a link, grant or invite, revoking a grant or invite,
 * creating an invite. A proposal stays pending until a person accepts it, so it is not flagged.
 *
 * This file takes nothing from the kit but types and `CHANGES_ACCESS`.
 */
import { CHANGES_ACCESS } from "@partnersinbiz/pib-plugin-kit";
import type { AccessTable, AccessTableEntry, ADMIN_ONLY as KIT_ADMIN_ONLY, PermissionAction, PermissionEntry } from "@partnersinbiz/pib-plugin-kit";

const ADMIN_ONLY: typeof KIT_ADMIN_ONLY = "ADMIN_ONLY";
const flagged = (entry: AccessTableEntry): AccessTableEntry => CHANGES_ACCESS(entry as PermissionEntry);
const grants = (action: PermissionAction): AccessTableEntry => ({ resource: "partners.grants", action });

export const ACCESS_TABLE: AccessTable = Object.freeze({
  // ── page actions ──
  "partners.load": grants("view"),
  "partners.propose-link": grants("create"),
  "partners.accept-link": flagged(grants("edit")),
  "partners.propose-grant": grants("create"),
  "partners.accept-grant": flagged(grants("edit")),
  "partners.revoke-grant": flagged(grants("delete")),
  "partners.propose-handoff": grants("create"),
  "partners.accept-handoff": grants("edit"),
  "partners.post-handoff-update": grants("edit"),
  "partners.cancel-handoff": grants("delete"),
  "partners.create-invite": flagged(grants("create")),
  "partners.preview-invite": grants("view"),
  "partners.accept-invite": flagged(grants("edit")),
  "partners.revoke-invite": flagged(grants("delete")),
  "partners.bind-crm-company": grants("edit"),
  "partners.unbind-crm-company": grants("delete"),
  "partners.sync-skills": ADMIN_ONLY,

  // ── agent tools: the same permission as the page action ──
  "tool:list-links": grants("view"),
  "tool:list-grants": grants("view"),
  "tool:propose-link": grants("create"),
  "tool:propose-grant": grants("create"),
  "tool:revoke-grant": flagged(grants("delete")),
  "tool:list-handoffs": grants("view"),
  "tool:propose-handoff": grants("create"),
  "tool:post-handoff-update": grants("edit"),
  "tool:cancel-handoff": grants("delete"),
  "tool:list-invites": grants("view"),
  "tool:create-invite": flagged(grants("create")),
  "tool:revoke-invite": flagged(grants("delete")),
  "tool:list-crm-bindings": grants("view"),
  "tool:bind-crm-company": grants("edit"),
  "tool:unbind-crm-company": grants("delete"),

  // ── API routes (kit SETUP_STATUS_ROUTE, COCKPIT_ROUTE, and partner CRM lookup) ──
  "api:setup-status": grants("view"),
  "api:cockpit": grants("view"),
  "api:resolve-crm-partner": grants("view"),
});
