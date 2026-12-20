/**
 * Record scoping for a limited person (stages B and B2, PAR-12581 / PAR-12582). The guard hands a handler
 * a `linked` decision only under `enforce`; its `companyIds` are the CRM companies the person manages
 * (owner or "Managed by", from the plugin's resolver). A record is his when its client is one of them:
 *
 * - `company:<id>`: the id is in the list;
 * - `contact:<id>`: the contact belongs to one of them in the plugin's CRM copy (`crm_contacts.account_ids`);
 *   a contact that is not in the copy is not his (fail closed);
 * - no client (the company's own work): his only when the plugin opens own work (`ownWork: true`, SEO and Cockpit
 *   memory) and his grant holds the own-work marker `OWN_WORK` (PAR-20716). Every other plugin passes `false`.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import type { ClientScope } from "../client-ref.js";
import { OWN_WORK } from "../permissions.js";
import type { AccessCheck } from "./guard.js";

/** One answer for a guessed id and another company's record, so a refusal never tells which it was. */
export const NOT_AMONG_YOUR_COMPANIES = "That was not found among your companies";
/** A limited person always names one of his clients; there is no "every client" or "own work" for him. */
export const NAME_YOUR_COMPANY = "Your access is limited to your own companies: name one of them as the client";

/**
 * The companies a call is limited to, or null for no limit (scope `all`; every call under `off` and `report`).
 * A missing check (an internal call that never went through the guard, such as a job) is not limited.
 * `ownWork: true` (SEO and Cockpit memory only) adds `OWN_WORK` to the set when his grant holds the own-work
 * marker; without it the set holds CRM company ids only.
 */
export function ownCompaniesOf(check: AccessCheck | null | undefined, options: { ownWork?: boolean } = {}): ReadonlySet<string> | null {
  const decision = check?.decision;
  if (!decision || decision.scope !== "linked") return null;
  const ids = new Set(decision.companyIds.filter((id) => id !== OWN_WORK));
  if (options.ownWork === true && decision.ownWork === true) ids.add(OWN_WORK);
  return ids;
}

/**
 * Whether `client` is one of `companies`. `namespace` is the plugin's schema, which holds the CRM copy
 * (`registerCrmProjection` with contacts). `ownWork` is required, with no default (PAR-10990), so each caller says
 * whether own work can be his: with `true`, a `null` client is his when `companies` holds `OWN_WORK`. Pass `null`
 * only for real own work: a record that names a client with no CRM link (a legacy name, no ref) is never own work.
 * A client id equal to `OWN_WORK` is never his.
 */
export async function isOwnClient(
  ctx: PluginContext,
  namespace: string,
  companyId: string,
  companies: ReadonlySet<string>,
  client: ClientScope,
  options: { ownWork: boolean },
): Promise<boolean> {
  if (!client) return options.ownWork === true && companies.has(OWN_WORK);
  if (companies.size === 0 || client.id === OWN_WORK) return false;
  if (client.kind === "company") return companies.has(client.id);
  const rows = await ctx.db.query<{ account_ids: string[] | null }>(
    `SELECT account_ids FROM ${namespace}.crm_contacts WHERE company_id = $1 AND id = $2 AND deleted = false LIMIT 1`,
    [companyId, client.id],
  );
  return (rows[0]?.account_ids ?? []).some((id) => id !== OWN_WORK && companies.has(id));
}
