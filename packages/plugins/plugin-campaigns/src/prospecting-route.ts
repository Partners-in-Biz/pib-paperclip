/**
 * Campaigns answers server request/reply from an allow-listed plugin (W1-14; shape proven by the W1-02 spike,
 * PAR-20817).
 *
 * Same shape as the CRM's `registerProducerRoute`: one subscription per caller on the kit list
 * `CAMPAIGNS_ROUTE_CALLERS`, the caller read from the host-set event type (`knownProducerOf`), the company from the
 * host-set `event.companyId`, never the payload. Replies are bare names for that company. An event from a plugin that
 * is not on the list never reaches a handler.
 *
 * - `campaign.draft.requested`: one draft per ICP (Safe, never launched). A request for an ICP that already has a draft
 *   returns that draft. The draft has no owner: an agent id in a payload is not trusted (W1-02 condition 3).
 * - `suppressions.check.requested`: which of at most 200 addresses are on a sender's do-not-contact list.
 */
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { CAMPAIGNS_ROUTE_CALLERS, CAMPAIGNS_ROUTE_EVENTS, knownProducerOf, producerEventName } from "@partnersinbiz/pib-plugin-kit";

export interface ProspectingRouteDeps {
  /** Finds or creates the ICP's draft in Safe (never launched) and returns its public shape. */
  createDraft: (companyId: string, input: { name: string; description: string | null; icpId: string; client: string | null; caller: string }) => Promise<{ id: string; status: string; autopilotMode: string; icpId: string; existing: boolean }>;
  /** The addresses on this sender's do-not-contact list (db.ts `suppressedEmails`). */
  suppressed: (companyId: string, emails: string[], senderKey: string) => Promise<Set<string>>;
  /** ICP tranche approvals that still freeze an ICP (tranche-approval.ts `trancheApprovals`). */
  trancheApprovals: (companyId: string) => Promise<Array<{ icpId: string; approvalId: string }>>;
}

export const MAX_SUPPRESSION_CHECK = 200;

const str = (v: unknown, max = 200): string | null => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

type Reply = (name: string, body: Record<string, unknown>) => Promise<void>;

export function registerProspectingRoute(ctx: Pick<PluginContext, "events" | "logger">, deps: ProspectingRouteDeps, callers: readonly string[] = CAMPAIGNS_ROUTE_CALLERS): void {
  const route = (name: string, failure: string | null, handler: (caller: string, companyId: string, payload: Record<string, unknown>, reply: Reply) => Promise<void>) => {
    const handle = async (event: PluginEvent) => {
      const caller = knownProducerOf(event, name, callers);
      if (!caller || !event.companyId) return;
      const payload = (event.payload as Record<string, unknown> | undefined) ?? {};
      const requestId = str(payload.requestId, 100);
      if (!requestId) return;
      const companyId = event.companyId;
      const reply: Reply = (replyName, body) => ctx.events.emit(replyName, companyId, { ...body, requestId });
      try {
        await handler(caller, companyId, payload, reply);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        ctx.logger.info("Campaigns route failed", { name, caller, error: reason });
        if (failure) await reply(failure, { reason: reason.slice(0, 300) }).catch(() => undefined);
      }
    };
    for (const caller of callers) ctx.events.on(producerEventName(caller, name), handle);
  };

  route(CAMPAIGNS_ROUTE_EVENTS.draftRequested, CAMPAIGNS_ROUTE_EVENTS.draftFailed, async (caller, companyId, payload, reply) => {
    const name = str(payload.name);
    const icpId = str(payload.icpId, 64);
    // A brand ICP's draft belongs to that brand (`company:<CRM id>`); anything else is refused, never read as own work.
    const client = payload.client === undefined || payload.client === null ? null : str(payload.client, 140);
    if (!name || !icpId || (client !== null && !/^company:[A-Za-z0-9_-]{1,128}$/.test(client))) return reply(CAMPAIGNS_ROUTE_EVENTS.draftFailed, { reason: "invalid_input" });
    const campaign = await deps.createDraft(companyId, { name, description: str(payload.description, 2000), icpId, client, caller });
    await reply(CAMPAIGNS_ROUTE_EVENTS.draftCreated, { campaign });
  });

  route(CAMPAIGNS_ROUTE_EVENTS.suppressionsRequested, null, async (_caller, companyId, payload, reply) => {
    const emails = Array.isArray(payload.emails) ? payload.emails.map((e) => str(e, 320)).filter((e): e is string => e !== null).slice(0, MAX_SUPPRESSION_CHECK) : [];
    const senderKey = str(payload.senderKey, 128) ?? "own";
    const hit = await deps.suppressed(companyId, emails, senderKey);
    await reply(CAMPAIGNS_ROUTE_EVENTS.suppressionsRead, { suppressed: [...hit] });
  });

  // A read that fails answers `approvalsFailed`: the caller (the finder) then skips the company, never reads it as none.
  route(CAMPAIGNS_ROUTE_EVENTS.approvalsRequested, CAMPAIGNS_ROUTE_EVENTS.approvalsFailed, async (_caller, companyId, _payload, reply) => {
    await reply(CAMPAIGNS_ROUTE_EVENTS.approvalsRead, { approvals: await deps.trancheApprovals(companyId) });
  });
}
