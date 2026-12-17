/**
 * The fields a limited person (a `linked` decision) may set when he creates a contact, imports contacts or creates a deal
 * on his own companies (PAR-15264, plan PAR-15255 section 3.1; rule PAR-12938). Nothing here touches a caller with scope
 * `all`: the owner, an admin and every company with the switch off keep today's behaviour.
 *
 * `ALLOWED` is the allowlist, per tool: name, emails, phones, lifecycle, tags, next action, company links, stage (the
 * pipeline), amount, currency, plain `custom` keys. `REFUSED` is what he may never set: the owner, the assignee, the human-owned
 * list, anything that shares a record, and the canary / dry-run flags (they hide a company's hand-offs and revenue).
 * `tests/own-fields.spec.ts` fails when a key of these tools' schemas is in neither list, so a new field is classified on purpose.
 */
import { CrmError } from "./domain.js";

export const OWN_ALLOWED_FIELDS = Object.freeze({
  "create-contact": ["name", "emails", "phones", "lifecycle", "tags", "nextActionKind", "nextActionDueAt", "custom", "companyRecordId", "companyRecordIds"],
  "create-deal": ["title", "pipeline", "amountMinor", "currency", "companyRecordId", "contactId", "nextActionKind", "nextActionDueAt"],
  "import-contacts": ["csv"],
} as const);

/** The columns an imported CSV may carry for him (others are ignored, as today). */
export const OWN_IMPORT_COLUMNS = Object.freeze(["name", "emails", "phones", "lifecycle", "tags", "source", "lawful_basis", "country", "entity_type", "icp_id", "companies"]);

/** Compared without case, spaces, dashes or underscores: `owner_user_id`, `ownerUserId` and `Owner-User-Id` are one key. */
const squash = (key: string) => key.toLowerCase().replace(/[^a-z0-9]/g, "");
const REFUSED = new Set(
  ["ownerUserId", "assigneeAgentId", "humanOwned", "humanOwnedFields", "share", "shared", "shareWith", "sharedWith", "grants", "managerUserIds", "canary", "dryRun"].map(squash),
);

export const OWN_REFUSED_FIELDS: readonly string[] = Object.freeze([...REFUSED]);

export const isRefusedOwnField = (key: string): boolean => REFUSED.has(squash(key));

const CANARY = "The canary flag can only be set by an owner or admin.";

/** Refuses a field he may not set, at the top level of the call and inside `custom` (any value, any case). */
export function refuseOwnFields(params: Record<string, unknown>): void {
  const custom = params.custom && typeof params.custom === "object" && !Array.isArray(params.custom) ? (params.custom as Record<string, unknown>) : {};
  for (const key of [...Object.keys(params), ...Object.keys(custom)]) {
    if (!isRefusedOwnField(key)) continue;
    throw new CrmError(squash(key) === "canary" ? CANARY : `The field ${key} can only be set by an owner or admin.`);
  }
}

/** The same rule for the columns of an imported CSV (a header named like a refused field refuses the whole import). */
export function refuseOwnColumns(headers: readonly string[]): void {
  const bad = headers.find((header) => isRefusedOwnField(header));
  if (bad) throw new CrmError(`The import has a column "${bad}", which only an owner or admin can set. Nothing was imported.`);
}
