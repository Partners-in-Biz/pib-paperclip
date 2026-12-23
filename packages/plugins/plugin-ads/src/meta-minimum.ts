/**
 * A Meta daily budget under the account's minimum is refused before a proposal is saved or an approval opens (PAR-23185). Two checks:
 *
 * 1. Meta's own minimum, read live (`minimumDailyBudget` on the provider).
 * 2. Every amount Meta already refused as too small on this account, from our stored failed proposals. Meta's figure is not enough by itself:
 *    in December 2026 it said "at least ZAR16.00" and then refused 17.00 and 16.00 as "too small".
 *
 * When Meta cannot be read the stored refusals still count, and the proposal says that the minimum was not checked live.
 */
import { tokenFor } from "./connections.js";
import { getAccount, getConnection, highestBudgetRefusedAsTooSmall, type AccountRow } from "./db.js";
import { AdsError } from "./domain.js";
import { formatMoney } from "./money.js";
import type { ProposalKind } from "./platforms.js";
import { providerEnv, type AdsRuntime } from "./runtime.js";

/** Kept in the proposal's impact snapshot, so the approval card can say what was not checked. Null: nothing to say. */
export interface MinimumNote {
  minimumUnchecked: true;
  highestRefusedMinor: number | null;
}

/** The daily budget a change asks for, or null for a kind that sets none. */
function dailyBudgetAsked(kind: ProposalKind, payload: Record<string, unknown>): number | null {
  if (kind === "create_campaign" || kind === "create_campaign_set") return Number(payload.dailyBudgetMinor);
  if (kind === "change_budget") return Number(payload.newDailyBudgetMinor);
  return null;
}

async function liveMinimum(rt: AdsRuntime, account: AccountRow): Promise<number | null> {
  try {
    const conn = account.connection_id ? await getConnection(rt.ctx, rt.companyId, account.connection_id) : null;
    if (!conn) return null;
    const provider = rt.provider(conn.platform);
    if (!provider.minimumDailyBudget) return null;
    const ref = { externalId: account.external_id, currency: account.currency, loginCustomerId: account.login_customer_id };
    return await provider.minimumDailyBudget(await providerEnv(rt, conn.platform), await tokenFor(rt, conn), ref);
  } catch (error) {
    rt.ctx.logger.warn("Meta's minimum daily budget could not be read; only earlier refusals were checked", { accountId: account.id, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/** Throws (code `under_minimum`) when the daily budget is too small for Meta. Google is not checked. */
export async function assertMetaMinimum(rt: AdsRuntime, change: { kind: ProposalKind; accountId: string | null; payload: Record<string, unknown> }): Promise<MinimumNote | null> {
  const asked = dailyBudgetAsked(change.kind, change.payload);
  if (asked === null) return null;
  const account = change.accountId ? await getAccount(rt.ctx, rt.companyId, change.accountId) : null;
  // The rehearsal platform follows Meta's rules, as it does for the copy check.
  if (!account || account.platform === "google") return null;

  const [minimum, refused] = await Promise.all([liveMinimum(rt, account), highestBudgetRefusedAsTooSmall(rt.ctx, rt.companyId, account.id)]);
  const money = (minor: number) => formatMoney(minor, account.currency);
  const start = `A daily budget of ${money(asked)} is too small for this Meta ad account, so nothing was proposed.`;
  // The stricter of the two is named: the other amount would only be refused again.
  if (refused && asked <= refused.amountMinor && (minimum === null || refused.amountMinor >= minimum)) {
    throw new AdsError(`${start} It must be more than ${money(refused.amountMinor)}: Meta refused that amount on this account as too small (our failed change ${refused.proposalId}).`, "under_minimum");
  }
  if (minimum !== null && asked < minimum) {
    throw new AdsError(`${start} The minimum is ${money(minimum)} a day, read from Meta just now (the account's minimum for ads billed by impressions).`, "under_minimum");
  }
  return minimum === null ? { minimumUnchecked: true, highestRefusedMinor: refused?.amountMinor ?? null } : null;
}
