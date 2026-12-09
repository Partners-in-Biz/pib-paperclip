/**
 * Team mail (PAR-17319): a message where every sender and recipient is on our own side never opens a support case or a
 * Reply-needed issue. It still shows in the inbox.
 *
 * Our side is partnersinbiz.online, the company's own mailbox addresses, and the domains of those mailboxes. A free-mail
 * domain (gmail.com) is never a whole side: one mailbox on gmail.com does not make every gmail.com sender our staff.
 */
import { isFreeMailDomain } from "./free-mail.js";
import type { MessageRow } from "./gmail/types.js";

/** Always our own side, whatever company the mailbox belongs to. */
export const OWN_DOMAINS = ["partnersinbiz.online"];

const domainOf = (email: string) => email.slice(email.lastIndexOf("@") + 1);

/** True when every address in `emails` is ours. No address at all is not team mail (nothing to judge). */
export function allOwnSide(emails: string[], ownAddresses: string[]): boolean {
  const own = new Set(ownAddresses.map((address) => address.trim().toLowerCase()).filter(Boolean));
  const domains = new Set([...OWN_DOMAINS, ...[...own].map(domainOf).filter((domain) => domain && !isFreeMailDomain(domain))]);
  const list = emails.map((email) => email.trim().toLowerCase()).filter((email) => email.includes("@"));
  if (list.length === 0) return false;
  return list.every((email) => own.has(email) || domains.has(domainOf(email)));
}

/** The message's sender, To and Cc are all ours. */
export function isInternalMail(row: Pick<MessageRow, "from_addr" | "to_addrs" | "cc_addrs">, ownAddresses: string[]): boolean {
  const from = row.from_addr?.email;
  if (!from) return false;
  return allOwnSide([from, ...(row.to_addrs ?? []).map((a) => a.email), ...(row.cc_addrs ?? []).map((a) => a.email)], ownAddresses);
}
