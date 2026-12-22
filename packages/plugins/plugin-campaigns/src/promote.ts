/**
 * Promotion of an ICP campaign's approved tranche into the CRM (W1-22, plan PAR-20807 rev 3, 5.2 step 5 and 14 note 3;
 * B1, B6, S4). Wave 1 is promote-only: the people become CRM contacts and nobody is enrolled.
 *
 * - Only after a person approved the tranche (`icp_snapshot.approvedAt`, W1-21), only by a signed-in person, and only
 *   for our own work: a client's people never join our CRM contacts (as `audience-import.ts`).
 * - Campaigns asks Prospecting (kit `PROSPECTING_ROUTE_EVENTS.promoteRequested`) with the approval id and the approved
 *   tranche hash. Prospecting binds the tranche to the approval once (`promoting`, an idempotency key per approval and
 *   candidate), marks `promoted` whoever the CRM projection already shows with the tag, drops clients (W1-23 rules), and
 *   returns the rest.
 * - The rest go back as the CRM's own import (`crm.import-contacts`, the same call Add people makes): name, address,
 *   lifecycle `lead`, the tag `outbound:<icp short id>`, and `source`, `lawful_basis`, `country`, `entity_type`,
 *   `icp_id`. The page sends it in the person's session; no plugin worker writes the CRM.
 * - Reconcile (S4): the page asks again. A re-sent import folds into the contact the CRM already has (dedupe by
 *   address), so a run killed half way finishes with no duplicate and every candidate `promoted`.
 * - Every value from Prospecting is data: shapes are checked and text is flattened before it goes into the CSV.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { outboundTag, PROSPECTING_ROUTE_EVENTS } from "@partnersinbiz/pib-plugin-kit";
import { logCampaignActivity } from "./activity.js";
import { CRM_PLUGIN, csvCell } from "./audience-import.js";
import { isClientCampaign } from "./brands.js";
import { isColdCampaign } from "./client-exclusion.js";
import { markTranchePromoted } from "./db.js";
import { CampaignError, type CampaignDraft } from "./domain.js";
import { askProspecting, storedSnapshot } from "./tranche-approval.js";

const EMAIL = /^[^\s@<>(),;:"[\]\\]+@[^\s@<>(),;:"[\]\\]+\.[^\s@<>(),;:"[\]\\]+$/;
const TAG = /^outbound:[a-z0-9]{1,8}$/;
const ENTITY = new Set(["company", "sole_trader", "unknown"]);
/** Prospecting's proposed basis to the CRM's lawful basis. A consent request is not consent (B4): no basis is written. */
const LAWFUL_BASIS: Record<string, string> = { legitimate_interest: "legitimate_interest", existing_customer: "contract" };
export const MAX_PENDING = 500;

export interface PendingLead { candidateId: string; name: string; email: string; country: string | null; entityType: string; basis: string }
export interface Promotion { tag: string; icpName: string; total: number; promoted: number; droppedClients: number; pendingTotal: number; pending: PendingLead[] }

const count = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
/** One CSV value on one line: control characters and line breaks become spaces. */
const flat = (v: unknown, max = 200): string => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max) : "");

/** Checks Prospecting's answer. Null when it is not one, or names another ICP's tag. Pure. */
export function parsePromotion(value: unknown, icpId: string): Promotion | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const tag = typeof v.tag === "string" ? v.tag : "";
  const total = count(v.total);
  const promoted = count(v.promoted);
  const droppedClients = count(v.droppedClients);
  const pendingTotal = count(v.pendingTotal);
  if (!TAG.test(tag) || tag !== outboundTag(icpId) || total === null || promoted === null || droppedClients === null || pendingTotal === null) return null;
  if (!Array.isArray(v.pending) || v.pending.length > MAX_PENDING) return null;
  const pending: PendingLead[] = [];
  for (const raw of v.pending) {
    const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const email = flat(o.email, 320).toLowerCase();
    const candidateId = flat(o.candidateId, 100);
    if (!candidateId || !EMAIL.test(email)) return null;
    const country = typeof o.country === "string" && /^[A-Z]{2}$/.test(o.country) ? o.country : null;
    const entityType = typeof o.entityType === "string" && ENTITY.has(o.entityType) ? o.entityType : "unknown";
    pending.push({ candidateId, name: flat(o.personName) || email.split("@")[0]!, email, country, entityType, basis: flat(o.basis, 40) });
  }
  return { tag, icpName: flat(v.icpName) || icpId, total, promoted, droppedClients, pendingTotal, pending };
}

/** The CRM import for the pending leads (plugin-crm `import-contacts` columns). Pure. */
export function promotionCsv(promotion: Promotion, icpId: string, source: string): string {
  const header = "name,emails,lifecycle,tags,source,lawful_basis,country,entity_type,icp_id";
  const lines = promotion.pending.map((p) =>
    [p.name, p.email, "lead", promotion.tag, source, LAWFUL_BASIS[p.basis] ?? "", p.country ?? "", p.entityType, icpId].map(csvCell).join(","));
  return [header, ...lines].join("\n");
}

export function promotionFailureText(reason: string): string {
  if (reason === "tranche_changed") return "The accepted leads are no longer the tranche that was approved, so nobody was added. Ask for approval again (request-campaign-approval).";
  if (reason === "client_check_unavailable") return "The client check could not read the CRM copy, so nobody was added (a client must never get cold mail). Try again in a few minutes.";
  if (reason === "icp_not_found") return "Prospecting does not know this campaign's ICP, so nobody was added.";
  const why = reason === "no_ack" ? "Prospecting did not answer" : "Prospecting could not be read";
  return `${why}, so nobody was added to the CRM. Try again in a few minutes; if it keeps happening, check that Prospecting is installed.`;
}

/**
 * One promotion round (see the file header). Returns the counts and, while leads are pending, the CRM import the page
 * sends next. Never enrolls or sends (B1).
 */
export async function promoteTranche(ctx: PluginContext, companyId: string, campaign: CampaignDraft, userId: string | null) {
  if (!userId) throw new CampaignError("A person adds an approved tranche to the CRM: open the campaign's Leads tab and click Add to the CRM.");
  if (!isColdCampaign(campaign)) throw new CampaignError("Only a campaign built from an ICP has a tranche to add to the CRM.");
  if (await isClientCampaign(ctx, companyId, campaign)) throw new CampaignError("This is a client's campaign: a client's people never join our CRM contacts, so its tranche is not added there.");
  const raw = campaign.icpSnapshot ?? {};
  const stored = storedSnapshot(campaign);
  const approvalId = typeof raw.approvalIssueId === "string" ? raw.approvalIssueId : "";
  if (!stored || !raw.approvedAt || !approvalId) throw new CampaignError("Approve the tranche first: ask for approval, and a person approves it. Then add it to the CRM.");
  const icpId = campaign.icpId!;
  const reply = await askProspecting(ctx, PROSPECTING_ROUTE_EVENTS.promoteRequested, companyId, { icpId, approvalId, trancheHash: stored.tranche.hash });
  if (!reply.ok) throw new CampaignError(promotionFailureText(reply.reason));
  const promotion = parsePromotion(reply.payload.promotion, icpId);
  if (!promotion) throw new CampaignError(promotionFailureText("bad_reply"));
  await markTranchePromoted(ctx, campaign.id, approvalId);
  const source = flat(`Prospecting: ICP ${promotion.icpName}, campaign ${campaign.name}`);
  const crm = promotion.pending.length ? { plugin: CRM_PLUGIN, action: "crm.import-contacts", params: { csv: promotionCsv(promotion, icpId, source) } } : null;
  if (crm) {
    await logCampaignActivity(ctx, {
      companyId, actor: { kind: "user", id: userId }, action: "promote-tranche", summary: "sent the approved tranche to the CRM for", campaign,
      details: { approvalIssueId: approvalId, tag: promotion.tag, sending: promotion.pending.length, promoted: promotion.promoted, droppedClients: promotion.droppedClients, total: promotion.total },
    });
  }
  const { pending: _rows, ...counts } = promotion;
  return { campaignId: campaign.id, ...counts, sending: promotion.pending.length, enrolled: 0, crm };
}
