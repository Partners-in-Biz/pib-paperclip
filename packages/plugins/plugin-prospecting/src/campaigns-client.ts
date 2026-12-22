/**
 * Prospecting's side of the Campaigns request/reply route (W1-14; kit `CAMPAIGNS_ROUTE_EVENTS`, shape proven by the
 * W1-02 spike). Prospecting emits a request with a `requestId`; Campaigns (which hears only the plugins on
 * `CAMPAIGNS_ROUTE_CALLERS`) answers on its own event. A reply is matched by `requestId` and the host-set company, so a
 * reply for another company never resolves a request. No answer within the wait is `no_ack`: the caller says so and
 * never guesses.
 */
import { randomUUID } from "node:crypto";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { CAMPAIGNS_ROUTE_EVENTS, PIB_PLUGINS, pluginEvent } from "@partnersinbiz/pib-plugin-kit";

export type CampaignsReply = { ok: true; payload: Record<string, unknown> } | { ok: false; payload: Record<string, unknown> };

export interface CampaignsClient {
  ask(name: string, companyId: string, body: Record<string, unknown>, timeoutMs?: number): Promise<CampaignsReply>;
}

export const CAMPAIGNS_WAIT_MS = 10_000;

let current: CampaignsClient | null = null;

/** The client `setup` registered, or null before setup (a tool then says Campaigns cannot be reached). */
export function campaignsClient(): CampaignsClient | null {
  return current;
}

/** Subscribes to Campaigns' replies once and returns the client. Called from the worker's `setup`. */
export function registerCampaignsClient(ctx: Pick<PluginContext, "events">): CampaignsClient {
  const pending = new Map<string, { companyId: string; resolve: (reply: CampaignsReply) => void }>();
  const answer = (name: string, ok: boolean) =>
    ctx.events.on(pluginEvent(PIB_PLUGINS.campaigns, name), async (event: PluginEvent) => {
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      const requestId = typeof payload.requestId === "string" ? payload.requestId : "";
      const entry = requestId ? pending.get(requestId) : undefined;
      if (!entry || entry.companyId !== event.companyId) return;
      pending.delete(requestId);
      entry.resolve(ok ? { ok: true, payload } : { ok: false, payload });
    });
  answer(CAMPAIGNS_ROUTE_EVENTS.draftCreated, true);
  answer(CAMPAIGNS_ROUTE_EVENTS.draftFailed, false);
  answer(CAMPAIGNS_ROUTE_EVENTS.suppressionsRead, true);
  // The finder freeze (W2-13): which ICPs have a tranche approval asked for and not refused.
  answer(CAMPAIGNS_ROUTE_EVENTS.approvalsRead, true);
  answer(CAMPAIGNS_ROUTE_EVENTS.approvalsFailed, false);

  const client: CampaignsClient = {
    ask: (name, companyId, body, timeoutMs = CAMPAIGNS_WAIT_MS) =>
      new Promise<CampaignsReply>((resolve) => {
        const requestId = randomUUID();
        const timer = setTimeout(() => {
          pending.delete(requestId);
          resolve({ ok: false, payload: { reason: "no_ack" } });
        }, timeoutMs);
        pending.set(requestId, { companyId, resolve: (reply) => { clearTimeout(timer); resolve(reply); } });
        ctx.events.emit(name, companyId, { ...body, requestId }).catch(() => {
          if (!pending.delete(requestId)) return;
          clearTimeout(timer);
          resolve({ ok: false, payload: { reason: "emit_failed" } });
        });
      }),
  };
  current = client;
  return client;
}
