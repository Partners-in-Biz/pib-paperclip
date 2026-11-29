/**
 * The monthly focus of one scope (own work, or one client): one theme, one audience, one ask and one number for the
 * month, with the real material the posts are built from. Every plan, hook and post of that month serves it, and at
 * the end of the month it is closed with what was learned. It lives in the scope's Growth program (`constraints.focus`,
 * history in `constraints.focusLog`), so `get-playbook`, `performance-review` and the Growth tab all carry it.
 *
 * Ads, Campaigns and SEO read the same canonical monthly focus over the plugin event bus (`registerMonthlyFocusProvider`).
 */
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import {
  GROWTH_CHANNEL,
  GrowthError,
  MONTHLY_FOCUS_CONSUMER_PLUGINS,
  MONTHLY_FOCUS_EVENTS,
  MONTHLY_FOCUS_LOG_MAX,
  focusLogOf,
  focusOf,
  focusOut,
  isClientKind,
  monthIn,
  parseMonthlyFocusParams,
  type ClientScope,
  type ClosedFocus,
  type MonthlyFocus,
  type MonthlyFocusState,
  type MonthlyFocusView,
} from "@partnersinbiz/pib-plugin-kit";
import { loadSocialConfig } from "./config.js";
import type { GrowthActor, GrowthEnv } from "./growth/host.js";
import { sqlCoreStore } from "./growth/sql.js";
import type { CoreGrowthStore, Program } from "./growth/store.js";

export type { ClosedFocus, MonthlyFocus, MonthlyFocusState, MonthlyFocusView };
export { focusLogOf, focusOf, focusOut, monthIn };

/**
 * Set a scope's focus for the current month. A focus of another month is closed first: `learned` (what worked and what
 * did not, from the hook board) is required and goes into the log. Setting the same month again replaces it. There is
 * one focus per scope at a time, so next month's is set when that month starts.
 */
export async function setFocusRecord(env: GrowthEnv, actor: GrowthActor, program: Program, timezone: string, params: Record<string, unknown>) {
  const thisMonth = monthIn(timezone);
  const setBy = actor.isAgent ? `agent:${actor.agentId ?? "?"}` : `user:${actor.userId ?? "?"}`;
  const { focus, learned } = parseMonthlyFocusParams(params, thisMonth, setBy);
  const current = focusOf(program);
  const log = focusLogOf(program);
  const constraints: Record<string, unknown> = { ...(program.constraints as Record<string, unknown>) };
  if (current && current.month !== focus.month) {
    if (!learned) {
      throw new GrowthError(
        `The focus of ${current.month} ("${current.theme}") is still open. Pass learned: what that month taught (hooks and formats to keep, and to drop), from hook-board.`,
      );
    }
    constraints.focusLog = [{ ...current, learned, closedAt: new Date().toISOString() }, ...log].slice(0, MONTHLY_FOCUS_LOG_MAX);
  }
  constraints.focus = focus;
  await env.store.updateProgram(actor.companyId, program.id, { constraints });
  const updated = (await env.store.getProgram(actor.companyId, program.id))!;
  return { programId: program.id, ...focusOut(updated, thisMonth), replaced: Boolean(current && current.month === focus.month) };
}

function parseRequestedScope(raw: unknown): { ok: true; scope: ClientScope } | { ok: false; reason: string } {
  if (raw == null) return { ok: true, scope: null };
  if (typeof raw !== "object") return { ok: false, reason: "Invalid client scope in monthly focus request" };
  const r = raw as Record<string, unknown>;
  const kind = typeof r.kind === "string" ? r.kind.trim() : "";
  const ref = typeof r.ref === "string" ? r.ref.trim() : typeof r.id === "string" ? r.id.trim() : "";
  if (!isClientKind(kind) || !ref || ref.length > 128) {
    return { ok: false, reason: "Client scope must have kind company|contact and a valid ref" };
  }
  return { ok: true, scope: { kind, id: ref } };
}

export interface MonthlyFocusProviderDeps {
  store?: Pick<CoreGrowthStore, "findProgram">;
  loadConfig?: typeof loadSocialConfig;
  now?: () => Date;
}

/**
 * Answer monthly-focus requests from Ads, Campaigns and SEO over the plugin event bus.
 * Reads Social's canonical Growth program for `(event.companyId, scope)` without creating a new program on read.
 */
export function registerMonthlyFocusProvider(ctx: PluginContext, deps: MonthlyFocusProviderDeps = {}): void {
  if (!ctx?.events) return;
  const store = deps.store ?? sqlCoreStore(ctx);
  const loadConfig = deps.loadConfig ?? loadSocialConfig;
  const now = deps.now ?? (() => new Date());

  const handleRequest = async (event: PluginEvent) => {
    const companyId = event.companyId;
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    const requestId = typeof payload.requestId === "string" ? payload.requestId.trim() : "";
    if (!companyId || !requestId) return;

    const parsed = parseRequestedScope(payload.client);
    if (!parsed.ok) {
      await ctx.events.emit(MONTHLY_FOCUS_EVENTS.failed, companyId, { requestId, reason: parsed.reason }).catch(() => undefined);
      return;
    }

    try {
      const requestedTz = typeof payload.timezone === "string" && payload.timezone.trim() ? payload.timezone.trim() : null;
      const timezone = requestedTz ?? (await loadConfig(ctx, companyId).then((c) => c.timezone).catch(() => "UTC"));
      const thisMonth = monthIn(timezone, now());
      const program = await store.findProgram(companyId, GROWTH_CHANNEL, parsed.scope);
      const view = focusOut(program ?? { constraints: {} }, thisMonth);
      await ctx.events.emit(MONTHLY_FOCUS_EVENTS.read, companyId, {
        requestId,
        client: parsed.scope ? { kind: parsed.scope.kind, ref: parsed.scope.id } : null,
        ...view,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      ctx.logger.info("Social monthly focus provider failed", { companyId, requestId, error: reason });
      await ctx.events.emit(MONTHLY_FOCUS_EVENTS.failed, companyId, { requestId, reason: reason.slice(0, 300) }).catch(() => undefined);
    }
  };

  for (const consumer of MONTHLY_FOCUS_CONSUMER_PLUGINS) {
    ctx.events.on(`plugin.${consumer}.${MONTHLY_FOCUS_EVENTS.requested}` as never, handleRequest);
  }
}
