/**
 * The one seam between an enrollment's recipient id and the person behind it
 * (plan PAR-9192 rev 2, section 5.5, alternative E2).
 *
 * An enrollment's `contact_id` holds either a CRM contact id (the CRM copy in
 * `crm_contacts`, as today) or `member:<id>` for a person on a client's list in
 * Campaigns (`audience_members`). CRM contact ids are host-made (a UUID, or
 * `canary-...` for the CRM canary) and never start with `member:`, so the
 * prefix alone says which kind an id is.
 *
 * Stage 4d: a `member:` id resolves to its list row (name, email, phone and the
 * sender its client's list belongs to), and the reverse lookups the stop,
 * reply and erase paths use (by email, by phone) find members as well as
 * contacts, so an unsubscribe, bounce, STOP or reply reaches a member's
 * enrollments exactly as it reaches a contact's.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { getCrmContact, senderKeyOf } from "@partnersinbiz/pib-plugin-kit";
import { normalizePhone } from "./channels.js";
import { audienceMemberById, audienceMembersOf, crmContactsByEmail, crmContactsByPhone, type AudienceMember } from "./db.js";

export const MEMBER_PREFIX = "member:";

export type RecipientKind = "contact" | "member";

export interface Recipient {
  /** The id as the enrollment stores it. */
  id: string;
  kind: RecipientKind;
  name: string;
  emails: string[];
  phones: string[];
  /** CRM companies the person belongs to (empty for a member). */
  account_ids: string[];
  /** CRM tags (a contact only; a member has none). `outbound:*` marks a contact sourced for cold outreach (W1-25). */
  tags?: string[];
  /** A member only: the sender whose list holds them (`senderKeyOf` its client). Suppression and opt-in are per this sender. */
  senderKey?: string;
}

export function recipientKind(recipientId: string): RecipientKind {
  return recipientId.startsWith(MEMBER_PREFIX) ? "member" : "contact";
}

/** How issues name a recipient: `contact:<id>` for a CRM contact, the `member:<id>` itself for a list member. */
export function recipientRef(recipientId: string): string {
  return recipientKind(recipientId) === "member" ? recipientId : `contact:${recipientId}`;
}

function memberRecipientId(member: Pick<AudienceMember, "id">): string {
  return `${MEMBER_PREFIX}${member.id}`;
}

function memberName(member: Pick<AudienceMember, "name" | "email" | "phone">): string {
  return member.name?.trim() || member.email || member.phone || "";
}

/** The person behind an enrollment's recipient id, or null when unknown. */
export async function resolveRecipient(ctx: PluginContext, companyId: string, recipientId: string): Promise<Recipient | null> {
  if (recipientKind(recipientId) === "member") {
    const member = await audienceMemberById(ctx, companyId, recipientId.slice(MEMBER_PREFIX.length));
    if (!member) return null;
    return {
      id: memberRecipientId(member),
      kind: "member",
      name: memberName(member),
      emails: member.email ? [member.email] : [],
      phones: member.phone ? [member.phone] : [],
      account_ids: [],
      senderKey: senderKeyOf({ clientKind: member.client.kind, clientRef: member.client.id }),
    };
  }
  const contact = await getCrmContact(ctx, ctx.db.namespace, companyId, recipientId);
  if (!contact) return null;
  return {
    id: contact.id,
    kind: "contact",
    name: contact.name,
    emails: contact.emails ?? [],
    phones: contact.phones ?? [],
    account_ids: contact.account_ids ?? [],
    tags: contact.tags ?? [],
  };
}

/** Who an address belongs to, as the stop, reply and erase paths need it. */
export interface RecipientMatch {
  id: string;
  kind: RecipientKind;
  name: string;
}

function memberMatches(members: AudienceMember[]): RecipientMatch[] {
  return members.map((member) => ({ id: memberRecipientId(member), kind: "member", name: memberName(member) }));
}

/** The people with this email address (case and spaces ignored): contacts (at most 10, oldest update first), then list members. */
export async function recipientsByEmail(ctx: PluginContext, companyId: string, email: string): Promise<RecipientMatch[]> {
  const rows = await crmContactsByEmail(ctx, companyId, email);
  const contacts: RecipientMatch[] = rows.map((row) => ({ id: row.id, kind: "contact", name: row.name }));
  return [...contacts, ...memberMatches(await audienceMembersOf(ctx, companyId, { emails: [email], phones: [] }))];
}

/** The people with this phone number (already normalized), however a contact's number was written; then list members (stored normalized). */
export async function recipientsByPhone(ctx: PluginContext, companyId: string, phone: string, country: string): Promise<RecipientMatch[]> {
  const rows = await crmContactsByPhone(ctx, companyId, phone.replace(/\D/g, "").slice(-9));
  const contacts: RecipientMatch[] = rows
    .filter((row) => (row.phones ?? []).some((raw) => normalizePhone(raw, country) === phone))
    .map((row) => ({ id: row.id, kind: "contact", name: row.name }));
  return [...contacts, ...memberMatches(await audienceMembersOf(ctx, companyId, { emails: [], phones: [phone] }))];
}
