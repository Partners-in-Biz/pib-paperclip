/**
 * Member Economics' project-to-client map (PAR-20114 plan rev 3, Q18). It replaces nothing: `client-cost.ts`
 * keeps its own reader. The differences from that one:
 * - the clients are Member Economics' own `crm_companies` rows (`deleted = false`), with no cap, minus canary clients;
 * - each client's links are kept for 1 h, an empty list too, and a last good list is never thrown away on an error;
 * - a `client.projects.updated` event drops that one client's entry (`registerMemberEconomicsLinkWatch`), so a new
 *   link is seen on the next load without a short empty TTL;
 * - a state read error is not "no links": the kit's `throwOnError` makes it visible, and the client then keeps its
 *   last good list (`stale`) or stays unread (`pending`). It is never counted as "No client".
 * Companies only. Contacts are not linked here (Q3).
 */
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { CLIENT_PROJECT_EVENTS, CRM_PLUGIN_ID, clientProjectLinks } from "@partnersinbiz/pib-plugin-kit";
import { isCanaryClientRef } from "./acceptance-model.js";
import { LINK_LIMITS } from "./client-cost.js";
import type { Env } from "./env.js";
import { NAMESPACE } from "./namespace.js";
import { clockMs } from "./run-record.js";

const COMPANIES = `${NAMESPACE}.crm_companies`;

export interface MemberEconomicsLinks {
  /** Project id -> `company:<id>`. A project linked to two clients goes to the first client by id. */
  map: Map<string, string>;
  /** At least one client has no list at all yet (never read, or every read failed): its projects may be missing from `map`. */
  pending: boolean;
  /** At least one client is shown from an older list (expired, failed read or not read yet this load). */
  stale: boolean;
}

interface Entry {
  ids: string[];
  at: number;
}

const caches = new WeakMap<object, Map<string, Entry>>();
const keyOf = (companyId: string, clientId: string) => `${companyId}|${clientId}`;

function cacheOf(env: Env): Map<string, Entry> {
  let cache = caches.get(env);
  if (!cache) caches.set(env, (cache = new Map()));
  return cache;
}

/** Forgets one client's list. The next load reads it again. */
export function dropClientLinks(env: Env, companyId: string, clientId: string): void {
  caches.get(env)?.delete(keyOf(companyId, clientId));
}

/** Drops a client's entry when the CRM says its project list changed (call once in `setup`, beside the kit's watch). */
export function registerMemberEconomicsLinkWatch(env: Env): void {
  env.ctx.events.on(`plugin.${CRM_PLUGIN_ID}.${CLIENT_PROJECT_EVENTS.updated}`, async (event: PluginEvent) => {
    const payload = event.payload as { clientKind?: unknown; clientRef?: unknown } | undefined;
    if (!event.companyId || payload?.clientKind !== "company" || typeof payload.clientRef !== "string" || !payload.clientRef) return;
    dropClientLinks(env, event.companyId, payload.clientRef);
  });
}

/** Every live, non-canary CRM company id of the company. No row cap. */
async function clientIds(ctx: PluginContext, companyId: string): Promise<string[]> {
  const rows = await ctx.db.query<Record<string, unknown>>(`SELECT id FROM ${COMPANIES} WHERE company_id = $1 AND deleted = false ORDER BY id`, [companyId]);
  return rows.map((r) => String(r.id)).filter((id) => !isCanaryClientRef(`company:${id}`));
}

/**
 * The project -> client map for Member Economics. Reads run in batches and stop when the time budget is used; the
 * clients not read yet keep their last good list, or stay pending, and the next load carries on from the cache.
 */
export async function readMemberEconomicsLinks(env: Env, companyId: string): Promise<MemberEconomicsLinks> {
  const cache = cacheOf(env);
  const ids = await clientIds(env.ctx, companyId);
  const live = new Set(ids);
  for (const key of [...cache.keys()]) {
    if (key.startsWith(`${companyId}|`) && !live.has(key.slice(companyId.length + 1))) cache.delete(key);
  }

  const now = env.now().getTime();
  const todo: string[] = [];
  let stale = false;
  let pending = false;
  for (const id of ids) {
    const hit = cache.get(keyOf(companyId, id));
    if (!hit || now - hit.at >= LINK_LIMITS.ttlMs) todo.push(id);
  }

  const started = clockMs();
  for (let i = 0; i < todo.length; i += LINK_LIMITS.batch) {
    if (i > 0 && clockMs() - started > LINK_LIMITS.budgetMs) {
      break;
    }
    const batch = todo.slice(i, i + LINK_LIMITS.batch);
    const results = await Promise.allSettled(batch.map((id) => clientProjectLinks(env.ctx, companyId, { kind: "company", id }, { throwOnError: true })));
    results.forEach((result, index) => {
      // A failed read changes nothing: the old entry (if any) stays and is reported as stale below.
      if (result.status === "fulfilled") cache.set(keyOf(companyId, batch[index]!), { ids: result.value.map((l) => l.projectId), at: now });
    });
  }

  const map = new Map<string, string>();
  for (const id of ids) {
    const hit = cache.get(keyOf(companyId, id));
    if (!hit) {
      pending = true;
      continue;
    }
    if (now - hit.at >= LINK_LIMITS.ttlMs) stale = true;
    for (const projectId of hit.ids) if (!map.has(projectId)) map.set(projectId, `company:${id}`);
  }
  return { map, pending, stale };
}
