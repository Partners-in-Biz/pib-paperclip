/**
 * Who a launch enrolls, and who can actually be reached on each channel.
 *
 * - Email is opt-out: everyone in the audience except addresses on the sender's
 *   do-not-email list. A contact with no address stays in (they get the usual
 *   step issue), as before.
 * - SMS and WhatsApp are opt-in: a contact is enrolled in a campaign whose first
 *   step is a text only when they have a mobile number, an opt-in on record for
 *   this sender and channel, and are not on the sender's do-not-contact list. A
 *   later step on another channel is skipped for a contact it cannot reach.
 * - The email gate (W1-07, `emailBasisGate`): `off` is the answer above, exactly. `warn` keeps the same people and
 *   counts who the basis verdict (W1-06) would leave out. `enforce` leaves them out. Applied to an email-first campaign.
 * - An icp (cold) campaign: clients are out (W1-23), an address on ANY sender's list is out (B3), and a failed read of
 *   the client check, the gate, the suppressions or the rules leaves everyone out with reason `rules_unreadable`, its
 *   counts null (unknown, never 0) (S6). Launch and approval refuse it while it lasts.
 * - An icp campaign's audience is the promoted contacts of its launch plan (S5-07), never its tags: with no launch plan it
 *   reaches nobody. The lane is checked for that campaign as a whole at launch, so the approval can say who would get it.
 * - Cold enrolment (W1-27, B1): a contact tagged `outbound:*` is left out of a launch with reason `no_cold_lane` until
 *   a cold lane exists (Stage 5). Not at a step (`atStep`): a running enrollment is judged by the send gate.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { agentRecordedConsents, audienceContacts, blockedAddresses, companyDomainsByContact, consentedAddresses, crmContactsByIds, suppressedDomainRows, suppressedEmails, suppressedEmailsAnySender, type AudienceContact } from "./db.js";
import { clientExcludedIds, isColdCampaign } from "./client-exclusion.js";
import { coldEnrolmentRefusal } from "./cold-lane.js";
import type { LeftOutReason, ReasonCounts } from "./left-out.js";
import { basisVerdicts } from "./outreach-rules.js";
import { launchPlan } from "./tranche-approval.js";
import { readEmailBasisGate, type EmailBasisGate } from "./preferences.js";
import { emailDomain, matchSuppressedDomain, normalizeDomain } from "./suppress.js";
import { campaignPhone, isMessagingChannel, type Channel, type MessagingChannel } from "./channels.js";
import { campaignAddress, campaignSenderKey, stepChannel, type CampaignDraft, type CampaignStepDraft } from "./domain.js";

/** The channel of the first step (lowest position, version A). */
export function firstChannel(steps: CampaignStepDraft[]): Channel {
  const first = [...steps].filter((step) => step.variant !== "b").sort((a, b) => a.position - b.position)[0];
  return first ? stepChannel(first) : "email";
}

export function channelsUsed(steps: CampaignStepDraft[]): Channel[] {
  return [...new Set(steps.map((step) => stepChannel(step)))];
}

export interface AudienceReach {
  /** Contacts with an email address that is not on the sender's list. */
  email: number;
  /** Contacts with a mobile number, an opt-in for this sender and no block, per text channel. */
  sms: number;
  whatsapp: number;
}

export interface LeftOutPerson {
  contactId: string;
  name: string;
  email: string | null;
  reason: LeftOutReason;
  /** `warn` only: the gate would leave them out, but they still get it. */
  warnOnly: boolean;
}

export interface LaunchAudience {
  /** Everyone who matches the audience now (clients taken out). On `rulesUnreadable`, everyone who matches. */
  contacts: AudienceContact[];
  /** Who a launch enrolls. */
  eligible: AudienceContact[];
  /** Left out because they opted out (or, for a text, are blocked). Null when a read failed (unknown). */
  suppressedCount: number | null;
  /** Left out of a text campaign: no mobile number, or no opt-in on record. Null when unknown. */
  notReachable: number | null;
  /** Left out with reason `client` (W1-23): a cold (icp_id) campaign, or an `outbound:*` contact, never reaches a client. Null when unknown. */
  clientExcluded: number | null;
  reach: AudienceReach;
  /**
   * Of the contacts counted in `reach`, how many have their opt-in recorded by an agent
   * (`record-channel-consent`) instead of coming from a form, an import or the person. The
   * approver sees it: an agent's typed evidence is the weakest proof of consent.
   */
  agentRecorded: Record<MessagingChannel, number>;
  /** The email gate this answer used. Null when it could not be read (icp campaign: everyone is out). */
  gate: EmailBasisGate | null;
  /** Left out, per reason (the gate's reasons only under `enforce`). Null when a read failed: unknown, never 0 (S6). */
  reasons: ReasonCounts | null;
  /** `warn`: how many the gate would leave out, per reason; they still get it. Null when the rules could not be read. */
  gateWarnings: ReasonCounts | null;
  /** Each person left out (or, under `warn`, flagged), with the reason. Empty when the reads failed. */
  leftOut: LeftOutPerson[];
  /** An icp campaign whose rules, gate, client check or suppressions could not be read: nobody is eligible. */
  rulesUnreadable: boolean;
}

/** A read the email gate needs failed; the audience fails closed. */
class GateReadError extends Error {}

export async function launchAudience(
  ctx: PluginContext,
  companyId: string,
  campaign: CampaignDraft,
  steps: CampaignStepDraft[],
  contactIds: string[] = [],
  defaultCountry = "+27",
  options: { atStep?: boolean } = {},
): Promise<LaunchAudience> {
  const cold = isColdCampaign(campaign);
  const wanted = contactIds.length > 0 ? contactIds : cold ? launchPlan(campaign)?.contactIds ?? [] : null;
  const matched: AudienceContact[] = wanted ? (wanted.length > 0 ? await crmContactsByIds(ctx, companyId, wanted) : []) : await audienceContacts(ctx, companyId, campaign);
  try {
    return await resolveAudience(ctx, companyId, campaign, steps, matched, cold, defaultCountry, options.atStep === true || (cold && contactIds.length === 0));
  } catch (error) {
    // An icp campaign fails closed on any read (S6); a manual one keeps today's behaviour (the error reaches the caller),
    // except a failed rules read under `enforce`, which also leaves everyone out.
    if (!cold && !(error instanceof GateReadError)) throw error;
    ctx.logger.warn("Email gate: a read failed, so nobody in the audience is eligible", { companyId, campaignId: campaign.id, error: error instanceof Error ? error.message : String(error) });
    return {
      contacts: matched,
      eligible: [],
      suppressedCount: null,
      notReachable: null,
      clientExcluded: null,
      reach: { email: 0, sms: 0, whatsapp: 0 },
      agentRecorded: { sms: 0, whatsapp: 0 },
      gate: null,
      reasons: null,
      gateWarnings: null,
      leftOut: [],
      rulesUnreadable: true,
    };
  }
}

async function resolveAudience(
  ctx: PluginContext,
  companyId: string,
  campaign: CampaignDraft,
  steps: CampaignStepDraft[],
  matched: AudienceContact[],
  cold: boolean,
  defaultCountry: string,
  skipLane: boolean,
): Promise<LaunchAudience> {
  const leftOut: LeftOutPerson[] = [];
  const out = (contact: AudienceContact, reason: LeftOutReason, warnOnly = false) =>
    leftOut.push({ contactId: contact.id, name: contact.name, email: campaignAddress(contact.emails) ?? null, reason, warnOnly });
  // W1-09: a suppressed domain (their email's, or the CRM company they are linked to) is out first, on every channel, so a client's
  // firm (AHS Law) shows as `domain_suppressed`. icp: a row under any sender (B3). A failed read throws (fail closed for icp).
  const domainRows = await suppressedDomainRows(ctx, companyId, cold ? null : campaignSenderKey(campaign));
  const linked = domainRows.length > 0 ? await companyDomainsByContact(ctx, companyId, matched.map((contact) => contact.id)) : new Map<string, string[]>();
  const domainBlocked = (contact: AudienceContact): boolean => {
    if (domainRows.length === 0) return false;
    const hosts = [...contact.emails.map((email) => emailDomain(email.trim())), ...(linked.get(contact.id) ?? []).map((domain) => normalizeDomain(domain))].filter((host): host is string => Boolean(host));
    return matchSuppressedDomain(domainRows, hosts) !== null;
  };
  const blockedByDomain = new Set(matched.filter(domainBlocked).map((contact) => contact.id));
  for (const contact of matched) if (blockedByDomain.has(contact.id)) out(contact, "domain_suppressed");
  const afterDomains = blockedByDomain.size === 0 ? matched : matched.filter((contact) => !blockedByDomain.has(contact.id));
  // Clients are out before anything is counted; a failed CRM read fails the launch (fail closed).
  const clients = await clientExcludedIds(ctx, companyId, campaign, afterDomains);
  for (const contact of afterDomains) if (clients.has(contact.id)) out(contact, "client");
  const inAudience = clients.size === 0 ? afterDomains : afterDomains.filter((contact) => !clients.has(contact.id));
  const senderKey = campaignSenderKey(campaign);
  // icp: a failed read throws (fail closed); manual: a failed read is `off`, today's answer.
  const gate = cold ? await readEmailBasisGate(ctx, companyId, { strict: true }) : await readEmailBasisGate(ctx, companyId).catch(() => "off" as const);
  // B1 (W1-27): an `outbound:*` contact is not enrolled before a cold lane exists. (An icp campaign's launch is refused whole.)
  const coldRefused = new Set<string>();
  if (!skipLane) {
    for (const contact of inAudience) {
      const refusal = coldEnrolmentRefusal({ id: campaign.id, icpId: null }, contact.tags, gate);
      if (refusal) {
        coldRefused.add(contact.id);
        out(contact, refusal);
      }
    }
  }
  const contacts = coldRefused.size === 0 ? inAudience : inAudience.filter((contact) => !coldRefused.has(contact.id));
  const addresses = contacts.map((contact) => campaignAddress(contact.emails) ?? "").filter(Boolean);
  // icp (B3): an opt-out under any sender, a CRM opt-out or an erasure; a CRM contact tagged `unsubscribed` too.
  const suppressed = cold ? await suppressedEmailsAnySender(ctx, companyId, addresses) : await suppressedEmails(ctx, companyId, addresses, senderKey);
  const optedOut = (contact: AudienceContact): boolean => {
    const address = campaignAddress(contact.emails);
    if (address && suppressed.has(address)) return true;
    return cold && contact.tags.some((tag) => tag.trim().toLowerCase() === "unsubscribed");
  };
  const phones = new Map<string, string>();
  for (const contact of contacts) {
    const phone = campaignPhone(contact.phones, defaultCountry);
    if (phone) phones.set(contact.id, phone);
  }
  const reach: AudienceReach = { email: contacts.filter((contact) => Boolean(campaignAddress(contact.emails)) && !optedOut(contact)).length, sms: 0, whatsapp: 0 };
  const textOk: Record<MessagingChannel, Set<string>> = { sms: new Set(), whatsapp: new Set() };
  const agentRecorded: Record<MessagingChannel, number> = { sms: 0, whatsapp: 0 };
  for (const channel of channelsUsed(steps)) {
    if (!isMessagingChannel(channel)) continue;
    const numbers = [...phones.values()];
    const blocked = await blockedAddresses(ctx, companyId, channel, numbers, senderKey);
    const consented = await consentedAddresses(ctx, companyId, channel, numbers, senderKey);
    for (const contact of contacts) {
      const phone = phones.get(contact.id);
      if (phone && !blocked.has(phone) && consented.has(phone)) textOk[channel].add(contact.id);
    }
    reach[channel] = textOk[channel].size;
    agentRecorded[channel] = await agentRecordedConsents(ctx, companyId, channel, contacts.filter((contact) => textOk[channel].has(contact.id)).map((contact) => phones.get(contact.id)!), senderKey);
  }
  const first = firstChannel(steps);
  let eligible: AudienceContact[];
  let gateWarnings: ReasonCounts | null = {};
  if (isMessagingChannel(first)) {
    eligible = contacts.filter((contact) => textOk[first].has(contact.id));
    const blocked = await blockedAddresses(ctx, companyId, first, [...phones.values()], senderKey);
    for (const contact of contacts) {
      if (textOk[first].has(contact.id)) continue;
      const phone = phones.get(contact.id);
      out(contact, phone && blocked.has(phone) ? "suppressed" : "not_reachable");
    }
  } else {
    const notSuppressed: AudienceContact[] = [];
    for (const contact of contacts) {
      if (optedOut(contact)) out(contact, "suppressed");
      else notSuppressed.push(contact);
    }
    eligible = notSuppressed;
    if (gate !== "off" && notSuppressed.length > 0) {
      const verdicts = await basisVerdicts(ctx, companyId, notSuppressed.map((contact) => contact.id), senderKey).catch((error: unknown) => {
        // `enforce` (or any icp campaign) cannot go on without the rules; `warn` keeps the set and shows the counts as unknown.
        if (gate === "enforce" || cold) throw new GateReadError(error instanceof Error ? error.message : String(error));
        return null;
      });
      if (!verdicts) gateWarnings = null;
      else {
        const warnOnly = gate === "warn";
        const failing = new Set<string>();
        for (const contact of notSuppressed) {
          const verdict = verdicts.get(contact.id);
          if (verdict?.allowed) continue;
          const reason = verdict?.reason ?? "no_basis";
          failing.add(contact.id);
          out(contact, reason, warnOnly);
          if (warnOnly) gateWarnings![reason] = (gateWarnings![reason] ?? 0) + 1;
        }
        if (!warnOnly) eligible = notSuppressed.filter((contact) => !failing.has(contact.id));
      }
    }
  }
  const reasons: ReasonCounts = {};
  for (const person of leftOut) if (!person.warnOnly) reasons[person.reason] = (reasons[person.reason] ?? 0) + 1;
  return {
    contacts: inAudience,
    eligible,
    suppressedCount: reasons.suppressed ?? 0,
    notReachable: reasons.not_reachable ?? 0,
    clientExcluded: reasons.client ?? 0,
    reach,
    agentRecorded,
    gate,
    reasons,
    gateWarnings,
    leftOut,
    rulesUnreadable: false,
  };
}
