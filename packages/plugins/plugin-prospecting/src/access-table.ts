/**
 * Who may do what in Prospecting (kit access guard; keys: action key, `tool:<name>`, `api:<routeKey>`). Owners and
 * admins always pass; a limited person needs the permission named here. With the company switch `off` the guard passes
 * every call on unchanged. `tests/access.spec.ts` fails on a missing or stale row.
 *
 * - `prospecting.leads`: ICPs, source runs and candidates. `approve` (accept a tranche, W1-21), `delete` (purge) and
 *   `export` (tombstones, person data) from W1-24.
 * - `prospecting.settings`: owner settings (W1-24 onwards).
 *
 * No row is `scoped` and none changes access. This file takes nothing from the kit but types.
 */
import type { AccessTable, AccessTableEntry, PermissionAction } from "@partnersinbiz/pib-plugin-kit";

const settings = (action: PermissionAction): AccessTableEntry => ({ resource: "prospecting.settings", action });
const leads = (action: PermissionAction): AccessTableEntry => ({ resource: "prospecting.leads", action });

export const PROSPECTING_ACCESS_TABLE: AccessTable = Object.freeze({
  "prospecting.status": leads("view"),
  // ICPs (W1-12). Not scoped: a limited person has no Prospecting access in wave 1.
  "tool:list-icps": leads("view"),
  "tool:get-icp": leads("view"),
  "tool:create-icp": leads("edit"),
  "tool:update-icp": leads("edit"),
  // Source runs (W1-16): they write candidates into the pool, so edit.
  "tool:run-source": leads("edit"),
  "tool:add-candidates": leads("edit"),
  // Attaching a domain to an organisation (W2-10): it writes the domain and queues a site run, so edit. Agent or person; the source policy decides.
  "tool:attach-org-domain": leads("edit"),
  // A queued native run read back (W2-08): read only.
  "tool:get-source-run": leads("view"),
  // The filter chain (W1-18): it moves candidates between new and excluded, so edit.
  "tool:filter-candidates": leads("edit"),
  // The scorer (W1-19): it moves new candidates to scored, so edit. It never accepts one.
  "tool:score-candidates": leads("edit"),
  // Asks Campaigns for the ICP's draft campaign (W1-14): it creates a draft, so edit. It never launches.
  "tool:propose-campaign": leads("edit"),
  // Retention and privacy (W1-24): the purge deletes rows (delete); the two exports hand data out (export).
  "tool:purge-candidates": leads("delete"),
  "tool:export-tombstones": leads("export"),
  "tool:export-person-data": leads("export"),
  // The Campaigns Leads tab (W1-20): reading is view; rejecting changes a row (and tombstones the address), so edit;
  // accepting a tranche is the person's approval, so approve.
  "prospecting.leads-list": leads("view"),
  "prospecting.leads-reject": leads("edit"),
  "prospecting.leads-accept": leads("approve"),
  // The migration 003 rollback executor (W2-05): it hands rows out, then deletes them; the worker also refuses every agent.
  "prospecting.prepare-rollback": leads("delete"),
  // The owner settings panel (W2-19): one read of the wave 2 settings.
  "prospecting.settings-view": settings("view"),
  // Source policy (W2-06): reading is view; the write is a signed-in person only (the worker refuses every agent as well).
  "tool:list-source-policies": settings("view"),
  "prospecting.set-source-policy": settings("edit"),
  // The nativeDiscovery gate (W2-07): a signed-in person only (the worker refuses every agent as well).
  "prospecting.set-native-discovery": settings("edit"),
  // The s18 notice window (W2-15): a signed-in person only, and only lower (the worker refuses every agent as well).
  "prospecting.set-notice-window": settings("edit"),
  // The pilot spend cap (W2-16): the company owner only (the worker reads the role and refuses everyone else, every agent too).
  "prospecting.set-spend-cap": settings("edit"),
  // The vendor slot (W2-18): a signed-in person only (the worker refuses every agent as well).
  "prospecting.set-adapter-setting": settings("edit"),
  // A person's manual ledger entry, a purchase already paid (W2-16): a signed-in person only (the worker refuses every agent as well).
  "prospecting.record-spend": settings("edit"),
});
