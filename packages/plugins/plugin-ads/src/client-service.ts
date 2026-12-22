/**
 * The gate every new piece of client ads work passes: the "ads" service must be switched on for that client in the CRM. A CRM read that fails is
 * thrown on, so nothing is made (fail closed).
 * A draft brief made while the service was on stays editable after it is switched off, sources included: nothing in it reaches a platform without a
 * proposal, and a proposal passes this gate again.
 */
import { clientServiceRefusal, hasCrmClientService, parseClientParam } from "@partnersinbiz/pib-plugin-kit";
import { clientName } from "./db.js";
import { AdsError } from "./domain.js";
import { OWN_SCOPE, type ScopeKey } from "./platforms.js";
import type { AdsRuntime } from "./runtime.js";

export async function assertClientAdsService(rt: AdsRuntime, scopeKey: ScopeKey): Promise<void> {
  if (scopeKey === OWN_SCOPE) return;
  const ref = parseClientParam(scopeKey);
  if (!ref || ref.id.startsWith("canary-")) return;
  if (await hasCrmClientService(rt.ctx, rt.ctx.db.namespace, rt.companyId, ref, "ads")) return;
  throw new AdsError(clientServiceRefusal(await clientName(rt.ctx, rt.companyId, scopeKey).catch(() => null), ref, "ads", "Paid ads"));
}
