/**
 * The tranche approval of an ICP campaign (W1-21, plan PAR-20807 rev 3, 5.1 and 5.2 step 4). One approval approves
 * the copy, the first tranche and the ICP criteria; the snapshot replaces ICP versioning.
 *
 * - When approval is asked for, Campaigns asks Prospecting (kit `PROSPECTING_ROUTE_EVENTS`) for the ICP criteria and
 *   the accepted tranche, writes them into the approval issue and stores them in `campaigns.icp_snapshot`.
 * - The audience hash of an ICP campaign is sha256 over the CRM audience hash, the tranche hash and the criteria hash.
 *   The page shows it and the approve action compares it.
 * - Approving (the button, or the issue marked done by hand, which goes through the launch) reads Prospecting again
 *   and is refused when the tranche or the criteria changed. A read that fails or times out refuses too (S6).
 * - Two approvals (S5-07). The first (`tranche`) approves the leads and lets a person promote them; the second (`launch`)
 *   approves enrolling and emailing exactly the contacts promoted under the first. The launch approval sits in the same
 *   column under `launch`, so the tranche approval stays and promotion can be repeated. An approval is a launch approval
 *   only when `launch` names the campaign's current approval issue; any other one, an old one with no kind too, is a
 *   tranche approval and never enrolls.
 * - Everything Prospecting returns is data: shapes are checked and text is flattened and escaped before it goes into
 *   the issue's markdown.
 */
import { createHash, randomUUID } from "node:crypto";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { PIB_PLUGINS, pluginEvent, PROSPECTING_ROUTE_EVENTS } from "@partnersinbiz/pib-plugin-kit";
import { isOwnBrandCampaign, ownBrands } from "./brands.js";
import { crmContactsByIds, trancheApprovalRows } from "./db.js";
import { ASK_LAUNCH_AGAIN } from "./detail.js";
import { campaignAddress, CampaignError, type CampaignDraft } from "./domain.js";

export const PROSPECTING_WAIT_MS = 10_000;
const HASH = /^[0-9a-f]{64}$/;

export interface TrancheSample { personName: string | null; title: string | null; orgName: string | null; orgDomain: string | null; country: string | null; basis: string; fit: number | null }

/** What Prospecting returns (`plugin-prospecting/src/tranche.ts`), after the shape check. */
export interface TrancheReading {
  icp: { id: string; name: string; scope: string; status: string; criteria: Record<string, unknown>; criteriaHash: string };
  /** `count` is the leads with a verified email. `accepted` and `awaiting` are null from a Prospecting before 0.23.0. */
  tranche: { count: number; accepted: number | null; awaiting: number | null; hash: string; byBasis: Record<string, number>; byCountry: Record<string, number>; clientsExcluded: number; samples: TrancheSample[] };
}

/** What `campaigns.icp_snapshot` holds: the reading the approver saw, and the hashes it was approved under. */
export interface IcpApprovalSnapshot extends TrancheReading {
  /** Written since S5-07; a snapshot without it is a tranche approval too. */
  kind?: "tranche";
  takenAt: string;
  crmAudienceHash: string;
  audienceHash: string;
}

export type TrancheRead = { ok: true; reading: TrancheReading } | { ok: false; reason: string };

/** The CRM audience, the tranche and the criteria in one hash: any of them changing changes it. Pure. */
export function icpAudienceHash(crmAudienceHash: string, trancheHash: string, criteriaHash: string): string {
  return createHash("sha256").update(`${crmAudienceHash}\n${trancheHash}\n${criteriaHash}`).digest("hex");
}

export function snapshotOf(reading: TrancheReading, crmAudienceHash: string, now = new Date()): IcpApprovalSnapshot {
  return { ...reading, kind: "tranche", takenAt: now.toISOString(), crmAudienceHash, audienceHash: icpAudienceHash(crmAudienceHash, reading.tranche.hash, reading.icp.criteriaHash) };
}

const str = (v: unknown, max = 200): string | null => (typeof v === "string" && v ? v.slice(0, max) : null);
const count = (v: unknown): number | null => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);
const tally = (v: unknown): Record<string, number> => {
  const out: Record<string, number> = {};
  if (!v || typeof v !== "object" || Array.isArray(v)) return out;
  for (const [k, n] of Object.entries(v as Record<string, unknown>).slice(0, 300)) if (count(n) !== null) out[k.slice(0, 40)] = n as number;
  return out;
};

/** Checks the shape of a reading (from Prospecting or from the stored column). Null when it is not one. */
export function parseReading(value: unknown, icpId?: string): TrancheReading | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const icp = v.icp as Record<string, unknown> | undefined;
  const tranche = v.tranche as Record<string, unknown> | undefined;
  if (!icp || !tranche || typeof icp !== "object" || typeof tranche !== "object") return null;
  const id = str(icp.id, 64);
  const criteriaHash = str(icp.criteriaHash, 64);
  const hash = str(tranche.hash, 64);
  const n = count(tranche.count);
  if (!id || (icpId && id !== icpId) || !criteriaHash || !HASH.test(criteriaHash) || !hash || !HASH.test(hash) || n === null) return null;
  const criteria = icp.criteria && typeof icp.criteria === "object" && !Array.isArray(icp.criteria) ? (icp.criteria as Record<string, unknown>) : {};
  const samples = (Array.isArray(tranche.samples) ? tranche.samples : []).slice(0, 10).map((s) => {
    const o = (s && typeof s === "object" ? s : {}) as Record<string, unknown>;
    return { personName: str(o.personName), title: str(o.title), orgName: str(o.orgName), orgDomain: str(o.orgDomain), country: str(o.country, 2), basis: str(o.basis, 40) ?? "none", fit: typeof o.fit === "number" ? o.fit : null };
  });
  return {
    icp: { id, name: str(icp.name) ?? id, scope: str(icp.scope, 140) ?? "own", status: str(icp.status, 20) ?? "unknown", criteria, criteriaHash },
    tranche: { count: n, accepted: count(tranche.accepted), awaiting: count(tranche.awaiting), hash, byBasis: tally(tranche.byBasis), byCountry: tally(tranche.byCountry), clientsExcluded: count(tranche.clientsExcluded) ?? 0, samples },
  };
}

/** The stored snapshot, or null when the column is empty or not one (an approval asked for before W1-21). */
export function storedSnapshot(campaign: Pick<CampaignDraft, "icpId" | "icpSnapshot">): IcpApprovalSnapshot | null {
  const raw = campaign.icpSnapshot;
  const reading = parseReading(raw, campaign.icpId ?? undefined);
  if (!reading || !raw) return null;
  const crm = str(raw.crmAudienceHash, 64);
  const audience = str(raw.audienceHash, 64);
  if (!crm || !HASH.test(crm) || !audience || !HASH.test(audience)) return null;
  return { ...reading, takenAt: str(raw.takenAt, 40) ?? "", crmAudienceHash: crm, audienceHash: audience };
}

/** Why the tranche or the criteria no longer match the approval, or null when they do. Pure. */
export function trancheChange(stored: IcpApprovalSnapshot, now: TrancheReading): string | null {
  if (now.icp.criteriaHash !== stored.icp.criteriaHash) return `The ICP criteria of ${stored.icp.name} changed since approval was asked for, so this is not what the approver saw. Ask for approval again (request-campaign-approval).`;
  if (now.tranche.hash !== stored.tranche.hash) return `The tranche changed since approval was asked for (${stored.tranche.count} leads, now ${now.tranche.count}). Ask for approval again (request-campaign-approval).`;
  return null;
}

export const NO_SNAPSHOT = "This campaign's approval has no tranche snapshot (it was asked for before tranche approvals). Ask for approval again (request-campaign-approval).";

/** Why there is nothing to approve: leads wait for their email check, or none was accepted. Pure. */
export function trancheEmpty(awaiting: number | null): string {
  if (awaiting) return `No tranche to approve yet: ${awaiting} accepted lead${awaiting === 1 ? " is" : "s are"} awaiting an email check, and only leads with a verified email are approved. Ask for approval once the check has run.`;
  return "No tranche to approve: accept leads on the campaign's Leads tab first, then ask for approval. The first approval approves the copy, the tranche and the ICP criteria together.";
}

export function trancheUnreadable(reason: string): string {
  const why = reason === "no_ack" ? "Prospecting did not answer" : reason === "icp_not_found" ? "Prospecting does not know this campaign's ICP" : "Prospecting could not be read";
  return `${why}, so the tranche and the ICP criteria could not be checked. Nothing was approved or sent. Try again in a few minutes; if it keeps happening, check that Prospecting is installed.`;
}

/**
 * The approvals that freeze an ICP for Prospecting's email finder (W2-13): asked for or approved, and still to be
 * promoted. A client's tranche is never promoted (`promote.ts`), so its approval stops counting once a person approved it.
 * Throws when a read fails, the brand list included: read as "no brands", it would release an own brand's ICP too early.
 */
export async function trancheApprovals(ctx: PluginContext, companyId: string): Promise<Array<{ icpId: string; approvalId: string }>> {
  const rows = await trancheApprovalRows(ctx, companyId);
  const brands = rows.some((r) => r.approved && r.clientRef) ? await ownBrands(ctx, companyId, { strict: true }) : [];
  return rows
    .filter((r) => !(r.approved && r.clientRef && !isOwnBrandCampaign(brands, r)))
    .map((r) => ({ icpId: r.icpId, approvalId: r.approvalId }));
}

export type ApprovalKind = "tranche" | "launch";

/** What a launch approval covers (`icp_snapshot.launch`). Contact ids and hashes only: no address is stored here. */
export interface LaunchPlan {
  kind: "launch";
  /** The launch approval's issue. Absent while it is being asked for. */
  approvalIssueId?: string;
  requestedAt: string;
  criteriaHash: string;
  /** sha256 over the promoted contacts and the verified address each was promoted with. */
  promotedHash: string;
  /** Contacts promoted under the tranche approval. */
  promoted: number;
  /** The promoted contacts the CRM would email at that verified address: the audience, before opt-outs and rules. */
  contactIds: string[];
  /** Per contact, `addressHash` of its verified address: every step goes there or nowhere (S5-14). Empty on an older approval. */
  addressHashes: Record<string, string>;
  /** The cold lane was open when the approval was asked for. An approval asked for while it was closed never enrolls (S5-14). */
  laneOpen: boolean;
}

export interface PromotedContact { contactId: string; email: string }
export interface PromotedReading { reading: TrancheReading; pending: number; contacts: PromotedContact[] }

/** The approved tranche's approval issue, or null while no person approved one. Pure. */
export function trancheApprovalId(campaign: Pick<CampaignDraft, "icpId" | "icpSnapshot">): string | null {
  const raw = campaign.icpSnapshot;
  return raw?.approvedAt && typeof raw.approvalIssueId === "string" && raw.approvalIssueId && storedSnapshot(campaign) ? raw.approvalIssueId : null;
}

/** Pure. */
export function addressHash(contactId: string, email: string): string {
  return createHash("sha256").update(`${contactId}\t${email.trim().toLowerCase()}`).digest("hex");
}

function hashes(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === "string" && HASH.test(entry[1])));
}

/** The stored launch plan, or null when there is none or it is not one. Pure. */
export function launchPlan(campaign: Pick<CampaignDraft, "icpSnapshot">): LaunchPlan | null {
  const raw = campaign.icpSnapshot?.launch;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const criteriaHash = str(v.criteriaHash, 64);
  const promotedHash = str(v.promotedHash, 64);
  const promoted = count(v.promoted);
  if (v.kind !== "launch" || !criteriaHash || !HASH.test(criteriaHash) || !promotedHash || !HASH.test(promotedHash) || promoted === null || !Array.isArray(v.contactIds)) return null;
  const contactIds = v.contactIds.filter((id): id is string => typeof id === "string" && id !== "");
  if (contactIds.length !== v.contactIds.length) return null;
  const approvalIssueId = str(v.approvalIssueId, 100);
  return { kind: "launch", ...(approvalIssueId ? { approvalIssueId } : {}), requestedAt: str(v.requestedAt, 40) ?? "", criteriaHash, promotedHash, promoted, contactIds, addressHashes: hashes(v.addressHashes), laneOpen: v.laneOpen === true };
}

/** What the campaign's current approval approves. Only `launch` may enroll; anything unclear is `tranche`. Pure. */
export function approvalKind(campaign: Pick<CampaignDraft, "icpSnapshot" | "approvalIssueId">): ApprovalKind {
  const plan = launchPlan(campaign);
  return plan?.approvalIssueId && plan.approvalIssueId === campaign.approvalIssueId ? "launch" : "tranche";
}

/** Same promoted contacts in any order give the same hash. Pure. */
export function promotedHash(contacts: PromotedContact[]): string {
  return createHash("sha256").update(contacts.map((c) => `${c.contactId}\t${c.email}`).sort().join("\n")).digest("hex");
}

/** Checks Prospecting's promoted list. Null when it is not one, or answers another approval. Pure. */
export function parsePromoted(value: unknown, approvalId: string): { pending: number; contacts: PromotedContact[] } | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  const pending = count(v.pending);
  if (v.approvalId !== approvalId || pending === null || !Array.isArray(v.contacts)) return null;
  const contacts: PromotedContact[] = [];
  for (const raw of v.contacts) {
    const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const contactId = str(o.contactId, 100);
    const email = str(o.email, 320);
    if (!contactId || !email) return null;
    contacts.push({ contactId, email: email.trim().toLowerCase() });
  }
  return { pending, contacts };
}

/** The ICP criteria now and the contacts promoted under one tranche approval. Throws when they cannot be read (S6). */
export async function readPromoted(ctx: Pick<PluginContext, "events">, companyId: string, icpId: string, approvalId: string): Promise<PromotedReading> {
  const reply = await askProspecting(ctx, PROSPECTING_ROUTE_EVENTS.trancheRequested, companyId, { icpId, approvalId });
  if (!reply.ok) throw new CampaignError(trancheUnreadable(reply.reason));
  const reading = parseReading(reply.payload.snapshot, icpId);
  if (!reading) throw new CampaignError(trancheUnreadable("bad_reply"));
  // A Prospecting before 0.24.0 answers without the list: that is unknown, never "nobody".
  const promoted = parsePromoted(reply.payload.promoted, approvalId);
  if (!promoted) throw new CampaignError("Prospecting did not say which leads were added to the CRM, so the launch could not be checked. Nothing was approved or sent. Update Prospecting to 0.24.0 or later, then try again.");
  return { reading, ...promoted };
}

/**
 * The plan for the promoted contacts as they are now. A contact the CRM would email at another address than the verified
 * one it was promoted with (PAR-21568), or that is not in the CRM copy, is left out.
 */
export async function planLaunch(ctx: PluginContext, companyId: string, now: PromotedReading, laneOpen: boolean, at = new Date()): Promise<LaunchPlan> {
  const verified = new Map<string, Set<string>>();
  for (const c of now.contacts) verified.set(c.contactId, (verified.get(c.contactId) ?? new Set<string>()).add(c.email));
  const found = verified.size > 0 ? await crmContactsByIds(ctx, companyId, [...verified.keys()]) : [];
  const addressHashes: Record<string, string> = {};
  for (const contact of found) {
    const address = campaignAddress(contact.emails);
    if (address && verified.get(contact.id)?.has(address.toLowerCase())) addressHashes[contact.id] = addressHash(contact.id, address);
  }
  const contactIds = Object.keys(addressHashes).sort();
  return { kind: "launch", requestedAt: at.toISOString(), criteriaHash: now.reading.icp.criteriaHash, promotedHash: promotedHash(now.contacts), promoted: verified.size, contactIds, addressHashes, laneOpen };
}

export function stillPending(pending: number): string {
  return `${pending} approved lead${pending === 1 ? " is" : "s are"} still on the way into the CRM, so the launch cannot be approved yet. Open the campaign's Leads tab and click Add to the CRM again until none is pending, then ask for the launch approval.`;
}

/** Why a launch approval no longer matches, or null when it does. Pure. */
export function launchChange(stored: LaunchPlan, now: LaunchPlan): string | null {
  if (now.laneOpen && !stored.laneOpen) return `This launch approval was asked for while the cold sending lane was closed (no_cold_lane), so it enrolls nobody. ${ASK_LAUNCH_AGAIN}`;
  if (now.criteriaHash !== stored.criteriaHash) return `The ICP criteria changed since the launch approval was asked for, so this is not what the approver saw. ${ASK_LAUNCH_AGAIN}`;
  if (now.promotedHash !== stored.promotedHash || now.contactIds.join("\n") !== [...stored.contactIds].sort().join("\n")) return `The leads added to the CRM changed since the launch approval was asked for (${stored.contactIds.length}, now ${now.contactIds.length}). ${ASK_LAUNCH_AGAIN}`;
  if (stored.contactIds.some((id) => stored.addressHashes[id] !== now.addressHashes[id])) return `The verified address of a lead changed since the launch approval was asked for. ${ASK_LAUNCH_AGAIN}`;
  return null;
}

export const NO_LAUNCH_APPROVAL = "Nobody was enrolled: the approval so far covers the leads, not the launch. Add the leads to the CRM (Leads tab), then ask for the launch approval (request-campaign-approval). Only that second approval enrolls.";

/** The current approval is a launch approval and what it covers did not change. Throws the reason otherwise. */
export async function assertLaunchUnchanged(ctx: PluginContext, companyId: string, campaign: Pick<CampaignDraft, "icpId" | "icpSnapshot" | "approvalIssueId">): Promise<LaunchPlan> {
  const stored = launchPlan(campaign);
  const trancheId = trancheApprovalId(campaign);
  if (!campaign.icpId || !stored || !trancheId || approvalKind(campaign) !== "launch") throw new CampaignError(NO_LAUNCH_APPROVAL);
  const now = await readPromoted(ctx, companyId, campaign.icpId, trancheId);
  if (now.pending > 0) throw new CampaignError(stillPending(now.pending));
  const change = launchChange(stored, await planLaunch(ctx, companyId, now, true));
  if (change) throw new CampaignError(change);
  return stored;
}

/** The audience hash the page shows and Approve sends back, by what the current approval covers. Pure. */
export function shownAudienceHash(campaign: Pick<CampaignDraft, "icpId" | "icpSnapshot" | "approvalIssueId">, crmHash: string): string {
  if (approvalKind(campaign) === "launch") {
    const plan = launchPlan(campaign)!;
    return icpAudienceHash(crmHash, plan.promotedHash, plan.criteriaHash);
  }
  const stored = storedSnapshot(campaign);
  return stored ? icpAudienceHash(crmHash, stored.tranche.hash, stored.icp.criteriaHash) : crmHash;
}

type Ask = (companyId: string, icpId: string, timeoutMs?: number) => Promise<TrancheRead>;
/** A raw request/reply on the Prospecting route: the reply's payload, or the failure reason. */
export type RouteReply = { ok: true; payload: Record<string, unknown> } | { ok: false; reason: string };
type Request = (name: string, companyId: string, body: Record<string, unknown>, timeoutMs?: number) => Promise<RouteReply>;
const clients = new WeakMap<object, Ask>();
const requesters = new WeakMap<object, Request>();

/** Subscribes to Prospecting's replies once per worker. Called from `setup`. */
export function registerProspectingClient(ctx: Pick<PluginContext, "events">): Ask {
  const pending = new Map<string, { companyId: string; resolve: (r: RouteReply) => void }>();
  const answer = (name: string, ok: boolean) =>
    ctx.events.on(pluginEvent(PIB_PLUGINS.prospecting, name), async (event: PluginEvent) => {
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      const requestId = typeof payload.requestId === "string" ? payload.requestId : "";
      const entry = requestId ? pending.get(requestId) : undefined;
      // A reply for another company never resolves a request.
      if (!entry || entry.companyId !== event.companyId) return;
      pending.delete(requestId);
      entry.resolve(ok ? { ok: true, payload } : { ok: false, reason: str(payload.reason, 300) ?? "failed" });
    });
  answer(PROSPECTING_ROUTE_EVENTS.trancheRead, true);
  answer(PROSPECTING_ROUTE_EVENTS.trancheFailed, false);
  // Promotion into the CRM (W1-22, `promote.ts`).
  answer(PROSPECTING_ROUTE_EVENTS.promoteRead, true);
  answer(PROSPECTING_ROUTE_EVENTS.promoteFailed, false);
  const request: Request = (name, companyId, body, timeoutMs = PROSPECTING_WAIT_MS) =>
    new Promise<RouteReply>((resolve) => {
      const requestId = randomUUID();
      const timer = setTimeout(() => {
        pending.delete(requestId);
        resolve({ ok: false, reason: "no_ack" });
      }, timeoutMs);
      pending.set(requestId, { companyId, resolve: (r) => { clearTimeout(timer); resolve(r); } });
      ctx.events.emit(name, companyId, { ...body, requestId }).catch(() => {
        if (!pending.delete(requestId)) return;
        clearTimeout(timer);
        resolve({ ok: false, reason: "emit_failed" });
      });
    });
  const ask: Ask = async (companyId, icpId, timeoutMs) => {
    const reply = await request(PROSPECTING_ROUTE_EVENTS.trancheRequested, companyId, { icpId }, timeoutMs);
    if (!reply.ok) return reply;
    const reading = parseReading(reply.payload.snapshot, icpId);
    return reading ? { ok: true, reading } : { ok: false, reason: "bad_reply" };
  };
  clients.set(ctx.events, ask);
  requesters.set(ctx.events, request);
  return ask;
}

/** One request on the Prospecting route (W1-22 promotion). Not registered (no setup) reads as a failure, never as empty. */
export async function askProspecting(ctx: Pick<PluginContext, "events">, name: string, companyId: string, body: Record<string, unknown>, timeoutMs?: number): Promise<RouteReply> {
  const request = requesters.get(ctx.events);
  return request ? request(name, companyId, body, timeoutMs) : { ok: false, reason: "not_registered" };
}

/** The ICP criteria and accepted tranche now. Not registered (no setup) reads as a failure, never as empty. */
export async function readTranche(ctx: Pick<PluginContext, "events">, companyId: string, icpId: string): Promise<TrancheRead> {
  const ask = clients.get(ctx.events);
  return ask ? ask(companyId, icpId) : { ok: false, reason: "not_registered" };
}

/**
 * An ICP campaign's approval still stands: its snapshot is stored, Prospecting answers, and neither the tranche nor
 * the criteria changed. Throws the reason otherwise. Used by the approve action and by the first launch.
 */
export async function assertTrancheUnchanged(ctx: Pick<PluginContext, "events">, companyId: string, campaign: Pick<CampaignDraft, "icpId" | "icpSnapshot">): Promise<IcpApprovalSnapshot> {
  const stored = storedSnapshot(campaign);
  if (!campaign.icpId || !stored) throw new CampaignError(NO_SNAPSHOT);
  const read = await readTranche(ctx, companyId, campaign.icpId);
  if (!read.ok) throw new CampaignError(trancheUnreadable(read.reason));
  const change = trancheChange(stored, read.reading);
  if (change) throw new CampaignError(change);
  return stored;
}

/** Scraped or typed text on one markdown line: no line breaks, markup characters escaped. */
export function plain(value: unknown, max = 160): string {
  const text = typeof value === "string" ? value : value == null ? "" : String(value);
  return text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max).replace(/([\\`*_{}\[\]()<>#+!|~])/g, "\\$1");
}

const BASIS: Record<string, string> = { legitimate_interest: "fair business reason", consent_request: "consent request first", existing_customer: "existing customer", none: "no basis" };
const breakdown = (t: Record<string, number>, label: (k: string) => string = (k) => k) =>
  Object.entries(t).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, n]) => `${plain(label(k), 40)} ${n}`).join(", ") || "none";
const CRITERIA_LABELS: Array<[string, string]> = [
  ["useCase", "Use case"], ["pain", "Pain"], ["decisionMaker", "Decision maker"], ["positive", "Fits"], ["negative", "Does not fit"], ["exampleClients", "Example clients"],
  ["keywords", "Keywords"], ["markets", "Markets"], ["excludedCountries", "Countries left out"], ["sizeBands", "Size bands"],
];

/** The tranche line: accepted, verified and awaiting counts, or the plain count from a Prospecting that sends no others. */
function trancheCounts(t: TrancheReading["tranche"]): string {
  const leads = (n: number) => `${n} accepted lead${n === 1 ? "" : "s"}`;
  if (t.accepted === null || t.awaiting === null) return `${leads(t.count)}.`;
  return `${leads(t.accepted)}: ${t.count} with a verified email (this approval covers these), ${t.awaiting} awaiting an email check (left out, not in this approval).`;
}

const criteriaLines = (icp: TrancheReading["icp"]): string[] =>
  CRITERIA_LABELS.map(([key, label]) => {
    const v = icp.criteria[key];
    const text = Array.isArray(v) ? v.slice(0, 50).map((x) => plain(x, 120)).filter(Boolean).join("; ") : plain(v, 600);
    return `  - ${label}: ${text || "(none)"}`;
  });

/** The launch approval's section (markdown): how many leads are enrolled and emailed, and what was left out. */
export function launchApprovalLines(plan: LaunchPlan, icp: TrancheReading["icp"], willGet: number): string[] {
  const left = plan.promoted - willGet;
  const people = `${willGet} lead${willGet === 1 ? "" : "s"}`;
  return [
    "",
    `**Launch.** Approving this enrolls ${people} and starts emailing ${willGet === 1 ? "that person" : "them"}. The leads themselves were approved before. If the ICP criteria, the leads added to the CRM or the copy change first, this approval no longer counts and has to be asked for again.`,
    "",
    `- **Will be enrolled and emailed:** ${people}`,
    `- **Added to the CRM under the approved tranche:** ${plan.promoted}. Nobody else in the CRM is enrolled, whatever their tags.`,
    ...(left > 0 ? [`- **Left out of the launch:** ${left} (opted out, a client, an email rule, not in the CRM copy, or the CRM would email another address than the verified one)`] : []),
    `- **ICP:** ${plain(icp.name, 200)} (\`${icp.id}\`)`,
    `- **ICP criteria hash:** \`${plan.criteriaHash}\``,
    ...criteriaLines(icp),
    `- **Promoted leads hash:** \`${plan.promotedHash}\``,
  ];
}

/** The approval issue's tranche section (markdown). */
export function trancheApprovalLines(s: IcpApprovalSnapshot): string[] {
  const criteria = criteriaLines(s.icp);
  const samples = s.tranche.samples.map((r, i) => {
    const who = [plain(r.personName, 80) || "(no name)", plain(r.title, 80), [plain(r.orgName, 80), plain(r.orgDomain, 80)].filter(Boolean).join(" · ")].filter(Boolean).join(", ");
    return `${i + 1}. ${who}. Country ${plain(r.country, 2) || "unknown"}, ${plain(BASIS[r.basis] ?? r.basis, 40)}, fit ${r.fit ?? "none"}`;
  });
  return [
    "",
    `**Tranche and ICP criteria.** Approving this also approves the ICP criteria below and this tranche of leads. If either changes before a person approves, the approval is refused and has to be asked for again.`,
    "",
    // The counts come first: a long body is cut in the issue, and long criteria must not push them out.
    `- **Tranche:** ${trancheCounts(s.tranche)} Nothing goes to the CRM and nobody is enrolled before this approval.`,
    `- **By basis:** ${breakdown(s.tranche.byBasis, (k) => BASIS[k] ?? k)}`,
    `- **By country:** ${breakdown(s.tranche.byCountry)}`,
    `- **Clients left out:** ${s.tranche.clientsExcluded}`,
    `- **ICP:** ${plain(s.icp.name, 200)} (\`${s.icp.id}\`, ${s.icp.scope === "own" ? "our own work" : `brand \`${plain(s.icp.scope, 140)}\``})`,
    `- **ICP criteria hash:** \`${s.icp.criteriaHash}\``,
    ...criteria,
    `- **Tranche hash:** \`${s.tranche.hash}\``,
    `- **Audience hash** (CRM audience, tranche and criteria): \`${s.audienceHash}\``,
    "",
    `**${samples.length} sample lead${samples.length === 1 ? "" : "s"}** (best fit first; addresses are on the Leads tab):`,
    "",
    ...samples,
  ];
}
