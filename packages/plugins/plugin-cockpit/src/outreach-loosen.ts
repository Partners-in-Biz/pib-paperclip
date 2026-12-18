/**
 * A looser outreach rule is the owner's call (plan PAR-20807 rev 3, W1-10, S5).
 *
 * Campaigns stores the owner's loosening as `pending` and emits `outreach.loosen.requested`. This opens one owner card
 * per request (`originId` per audit id) carrying the internal effect `campaigns.outreach-loosen`: a yes or a no goes
 * back to Campaigns through `ask.answered`, which applies or declines it and reports the result (asks.ts). A request
 * that was asked once (open, answered or closed) is never asked again: Campaigns re-announces pending requests hourly,
 * and a closed card must not come back. The card text is built from the parsed enums only.
 */
import type { PluginEvent } from "@paperclipai/plugin-sdk";
import { OUTREACH_LOOSEN_EFFECT, parseOutreachLoosenRequest, type OutreachLoosenRequest } from "@partnersinbiz/pib-plugin-kit";
import { ORIGIN_ID } from "./constants.js";
import { openCockpitEffectCard, type CockpitCard, type CockpitDecisionResult } from "./effects.js";
import type { Env } from "./env.js";
import { NAMESPACE } from "./namespace.js";

const REGIME_LABEL: Record<string, string> = {
  consent_required: "only with recorded consent",
  corporate_only: "companies only (no sole traders)",
  opt_out: "anyone until they opt out",
  blocked: "nobody",
};

export const loosenOriginId = (auditId: string) => `${ORIGIN_ID.ask}outreach-loosen:${auditId}`;

/** The owner card for one request. */
export function loosenCard(request: OutreachLoosenRequest, prefix: string | null): { title: string; card: CockpitCard } {
  const subject = request.kind === "rule"
    ? `the email rule for ${request.country} from "${REGIME_LABEL[request.from]}" to "${REGIME_LABEL[request.to]}"`
    : `the email gate from ${request.from} to ${request.to}`;
  return {
    title: request.kind === "rule" ? `Allow a looser email rule for ${request.country}?` : `Turn the email gate down to ${request.to}?`,
    card: {
      kind: "decision",
      question: `Change ${subject}?`,
      why: "A looser rule lets Campaigns email people it leaves out today, so it is a legal call (POPIA s69, PECR) and only your yes applies it. It was asked for on the Campaigns page; nothing has changed yet.",
      options: ["Yes: apply it", "No: keep the current rule"],
      links: [{ label: "Campaigns preferences", href: `${prefix ? `/${prefix}` : ""}/campaigns?tab=preferences` }],
      steps: ["Read the change above.", "Reply yes to apply it, or no to keep the current rule."],
      effect: { key: OUTREACH_LOOSEN_EFFECT, params: { auditId: request.auditId } },
    },
  };
}

export type LoosenOutcome = CockpitDecisionResult | { action: "dropped" | "asked-before"; reason: string };

/** One request's events run one after another in this worker (find-then-create is not atomic). */
const chains = new Map<string, Promise<unknown>>();
function serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (chains.get(key) ?? Promise.resolve()).catch(() => undefined).then(fn);
  const tail = run.catch(() => undefined);
  chains.set(key, tail);
  void tail.then(() => {
    if (chains.get(key) === tail) chains.delete(key);
  });
  return run;
}

export async function onOutreachLoosenRequested(env: Env, event: Pick<PluginEvent, "companyId" | "payload">): Promise<LoosenOutcome> {
  const request = parseOutreachLoosenRequest(event.payload);
  if (!event.companyId || !request || request.companyId !== event.companyId) return { action: "dropped", reason: "malformed, or the payload names another company" };
  return serial(`${event.companyId}:${request.auditId}`, () => openLoosenCard(env, event.companyId!, request));
}

async function openLoosenCard(env: Env, companyId: string, request: OutreachLoosenRequest): Promise<LoosenOutcome> {
  const earlier = await env.ctx.db.query<{ id: string }>(
    `SELECT id FROM ${NAMESPACE}.asks WHERE company_id = $1 AND effect ->> 'key' = $2 AND effect -> 'params' ->> 'auditId' = $3 LIMIT 1`,
    [companyId, OUTREACH_LOOSEN_EFFECT, request.auditId],
  );
  if (earlier[0]) return { action: "asked-before", reason: "This request already has a card." };
  const company = await env.ctx.companies.get(companyId).catch(() => null);
  const { title, card } = loosenCard(request, company?.issuePrefix ?? null);
  return openCockpitEffectCard(env, companyId, { originId: loosenOriginId(request.auditId), title, card });
}
