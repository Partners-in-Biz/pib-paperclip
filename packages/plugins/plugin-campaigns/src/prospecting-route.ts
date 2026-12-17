/**
 * SPIKE W1-02 (PAR-20817, never merged): Campaigns answers server request/reply from an allow-listed plugin.
 *
 * Same shape as the CRM's `registerProducerRoute` (plugin-crm `drive/producer-route.ts`): one subscription per caller
 * on the kit list `CAMPAIGNS_ROUTE_CALLERS`, the caller read from the host-set event type (`knownProducerOf`), the
 * company from the host-set `event.companyId`, never the payload. Replies are bare names for that company.
 * An event from a plugin that is not on the list never reaches a handler.
 */
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { CAMPAIGNS_ROUTE_CALLERS, CAMPAIGNS_ROUTE_EVENTS, knownProducerOf, producerEventName } from "@partnersinbiz/pib-plugin-kit";

export interface ProspectingRouteDeps {
  /** Creates a draft campaign in Safe (never launched) and returns its public shape. */
  createDraft: (companyId: string, input: { name: string; description: string | null; icpId: string | null; caller: string }) => Promise<{ id: string; status: string; autopilotMode: string }>;
  /** The addresses on this sender's do-not-contact list (db.ts `suppressedEmails`). */
  suppressed: (companyId: string, emails: string[], senderKey: string) => Promise<Set<string>>;
}

const str = (v: unknown, max = 200): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

export function registerProspectingRoute(ctx: Pick<PluginContext, "events" | "logger">, deps: ProspectingRouteDeps, callers: readonly string[] = CAMPAIGNS_ROUTE_CALLERS): void {
  const route = (name: string, handler: (caller: string, companyId: string, payload: Record<string, unknown>, reply: (n: string, body: Record<string, unknown>) => Promise<void>) => Promise<void>) => {
    const handle = async (event: PluginEvent) => {
      const caller = knownProducerOf(event, name, callers);
      if (!caller || !event.companyId) return;
      const payload = (event.payload as Record<string, unknown> | undefined) ?? {};
      const requestId = str(payload.requestId);
      if (!requestId) return;
      const companyId = event.companyId;
      const reply = (replyName: string, body: Record<string, unknown>) => ctx.events.emit(replyName, companyId, { ...body, requestId });
      try {
        await handler(caller, companyId, payload, reply);
      } catch (error) {
        ctx.logger.info("Campaigns route failed", { name, caller, error: error instanceof Error ? error.message : String(error) });
        if (name === CAMPAIGNS_ROUTE_EVENTS.draftRequested) await reply(CAMPAIGNS_ROUTE_EVENTS.draftFailed, { reason: "failed" });
      }
    };
    for (const caller of callers) ctx.events.on(producerEventName(caller, name), handle);
  };

  route(CAMPAIGNS_ROUTE_EVENTS.draftRequested, async (caller, companyId, payload, reply) => {
    const name = str(payload.name);
    if (!name) return reply(CAMPAIGNS_ROUTE_EVENTS.draftFailed, { reason: "invalid_input" });
    const campaign = await deps.createDraft(companyId, { name, description: str(payload.description, 2000), icpId: str(payload.icpId, 64), caller });
    await reply(CAMPAIGNS_ROUTE_EVENTS.draftCreated, { campaign });
  });

  route(CAMPAIGNS_ROUTE_EVENTS.suppressionsRequested, async (_caller, companyId, payload, reply) => {
    const emails = Array.isArray(payload.emails) ? payload.emails.map((e) => str(e, 320)).filter((e): e is string => e !== null).slice(0, 200) : [];
    const senderKey = str(payload.senderKey, 128) ?? "own";
    const hit = await deps.suppressed(companyId, emails, senderKey);
    await reply(CAMPAIGNS_ROUTE_EVENTS.suppressionsRead, { suppressed: [...hit] });
  });
}
