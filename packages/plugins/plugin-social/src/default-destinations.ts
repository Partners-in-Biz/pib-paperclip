/**
 * A scope's default destination set: the accounts its posts normally go to (PAR-17962, Q&A 6). `validate-post` warns
 * (never blocks) when a post names an account outside it, and when an org post names a personal account (Q&A 10).
 *
 * Storage: plugin state (company scope, namespace `social-default-destinations`, key = the scope key, like cadence).
 * No set saved: only the personal-account warning applies. No schema change.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { cadenceKey } from "./cadence.js";
import { inScope, scopeLabel, type ClientScope } from "./clients.js";
import { accountMeta, getAccountsByIds, type AccountRow } from "./db.js";
import { SocialError } from "./domain.js";
import { PLATFORM_LABELS, type SocialPlatform } from "./platforms.js";
import { readScope, type Viewer } from "./service.js";

export interface DefaultDestinations {
  accountIds: string[];
  setBy: string;
  setAt: string;
}

/** Shown when the set or an account could not be read: the post is flagged rather than passed (fail closed). */
export const DEFAULTS_UNCHECKED_WARNING = "Destination defaults could not be checked";

const STATE = (companyId: string, key: string) => ({ scopeKind: "company" as const, scopeId: companyId, namespace: "social-default-destinations", stateKey: key });

/** The scope's saved set, or null when none. Throws when the state cannot be read (callers fail closed). */
export async function getDefaultDestinations(ctx: PluginContext, companyId: string, scope: ClientScope): Promise<DefaultDestinations | null> {
  const value = (await ctx.state.get(STATE(companyId, cadenceKey(scope)))) as Partial<DefaultDestinations> | null;
  if (!value || typeof value !== "object" || !Array.isArray(value.accountIds)) return null;
  const accountIds = value.accountIds.filter((id): id is string => typeof id === "string");
  return accountIds.length ? { accountIds, setBy: typeof value.setBy === "string" ? value.setBy : "", setAt: typeof value.setAt === "string" ? value.setAt : "" } : null;
}

/** A person's own account: scope `personal`, or a member account connected in the company space (`meta.kind = person`, LinkedIn). */
export function isPersonalAccount(account: AccountRow): boolean {
  return account.scope === "personal" || accountMeta(account).kind === "person";
}

const labelOf = (a: Pick<AccountRow, "platform" | "display_name">) => `${PLATFORM_LABELS[a.platform as SocialPlatform] ?? a.platform} (${a.display_name})`;

/** The warnings for a post's accounts. `defaults` null = no set saved. Pure. */
export function destinationWarnings(accounts: AccountRow[], defaults: string[] | null, orgPost: boolean): string[] {
  const warnings: string[] = [];
  for (const a of accounts) {
    if (orgPost && isPersonalAccount(a)) warnings.push(`${labelOf(a)} is a personal account on an organisation post. Check this is meant to go out under a person's name.`);
    if (defaults && !defaults.includes(a.id)) warnings.push(`${labelOf(a)} is outside this scope's default accounts. Check it is the right destination.`);
  }
  return warnings;
}

/** `set-default-destinations` (tool and `social.set-default-destinations`): save the scope's set and return it. `accountIds: []` clears it. */
export async function setDefaultDestinationsRecord(ctx: PluginContext, viewer: Viewer, params: Record<string, unknown>) {
  const target = await readScope(ctx, viewer, params);
  const raw = params.accountIds;
  if (!Array.isArray(raw) || raw.some((id) => typeof id !== "string" || !id)) throw new SocialError("accountIds must be a list of account ids (an empty list clears the set)");
  const ids = Array.from(new Set(raw as string[]));
  const rows = await getAccountsByIds(ctx, viewer.companyId, ids);
  for (const id of ids) {
    const account = rows.find((r) => r.id === id);
    if (!account) throw new SocialError(`Account ${id} was not found`);
    if (isPersonalAccount(account)) throw new SocialError(`${labelOf(account)} is a personal account and cannot be a default destination`);
    if (!inScope(account, target.scope)) throw new SocialError(`${labelOf(account)} belongs to another scope, not ${scopeLabel(target)}`);
  }
  const by = viewer.userId ?? viewer.agentId ?? "system";
  const saved: DefaultDestinations | null = ids.length ? { accountIds: ids, setBy: by, setAt: new Date().toISOString() } : null;
  await ctx.state.set(STATE(viewer.companyId, cadenceKey(target.scope)), saved);
  ctx.logger.info("Social default destinations set", { companyId: viewer.companyId, by, count: ids.length });
  return { accountIds: ids, accounts: ids.map((id) => ({ id, name: labelOf(rows.find((r) => r.id === id)!) })), setBy: saved?.setBy ?? null, setAt: saved?.setAt ?? null };
}
