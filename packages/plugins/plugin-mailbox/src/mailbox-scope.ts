/**
 * Per-mailbox visibility and management rules.
 *
 * Mailboxes have two axes of isolation:
 * 1. Personal privacy: a user's `private` mailbox is visible only to that user —
 *    neither other employees nor company owners/admins see another person's private
 *    mail in Inbox, Sent, Threads, or Search.
 * 2. Shared & client mailboxes:
 *    - `shared` with an empty `shared_with_user_ids` list: visible to anyone with Mailbox access.
 *    - `shared` with specific `shared_with_user_ids`: visible to its owner and those users
 *      (and to owners/admins if it is an unowned/agent company mailbox).
 *    - Client mailboxes (`client_ref` set): visible to owners/admins (or `all`-scoped users)
 *      and to `linked`-scoped employees who manage that CRM company.
 */
import type { AccountRow } from "./gmail/types.js";

export interface MailboxViewer {
  /** Verified Paperclip user id, or null for system/agent/unauthenticated board callers. */
  userId: string | null;
  /** True for company owners, admins, local board, or bypass callers. */
  isAdmin: boolean;
  /**
   * CRM company ids the viewer is limited to when their access scope is `linked`.
   * `null` means unrestricted (`all` scope or admin).
   */
  ownCompanyIds: ReadonlySet<string> | null;
}

export function isAgentOrUnowned(ownerUserId: string | null | undefined): boolean {
  return !ownerUserId || ownerUserId.startsWith("agent:");
}

/** Whether `viewer` can see `account` and its mail (Inbox, Sent, Threads, Drafts, Search). */
export function canSeeAccount(viewer: MailboxViewer, account: Pick<AccountRow, "owner_user_id" | "visibility" | "shared_with_user_ids" | "client_kind" | "client_ref">): boolean {
  // System / local-board / agent callers without a human userId: admins see everything, others see nothing.
  if (!viewer.userId) return viewer.isAdmin;

  // Owner always sees their own mailbox.
  if (account.owner_user_id && account.owner_user_id === viewer.userId) return true;

  // Client-bound mailbox: visible to admins / `all`-scoped viewers, or to `linked` employees managing that CRM company.
  if (account.client_ref) {
    if (viewer.isAdmin || viewer.ownCompanyIds === null) return true;
    if (account.client_kind === "company" || !account.client_kind) {
      return viewer.ownCompanyIds.has(account.client_ref);
    }
    return false;
  }

  // Shared mailbox: visible to everyone with Mailbox access if shared_with_user_ids is empty,
  // or to the explicitly selected users (and to admins for unowned/agent shared mailboxes).
  if (account.visibility === "shared") {
    const sharedWith = account.shared_with_user_ids ?? [];
    if (sharedWith.length === 0) return true;
    if (sharedWith.includes(viewer.userId)) return true;
    if (viewer.isAdmin && isAgentOrUnowned(account.owner_user_id)) return true;
    return false;
  }

  // Unowned / agent non-client mailbox (not explicitly shared): visible only to admins.
  if (isAgentOrUnowned(account.owner_user_id)) return viewer.isAdmin;

  // Another person's private mailbox: hidden from everyone else, including owners/admins.
  return false;
}

/** Whether `viewer` may change sharing/auto-task settings, disconnect, or delete `account`. */
export function canManageAccount(viewer: MailboxViewer, account: Pick<AccountRow, "owner_user_id" | "visibility" | "client_ref">): boolean {
  if (!viewer.userId) return viewer.isAdmin;
  if (account.owner_user_id && account.owner_user_id === viewer.userId) return true;
  if (viewer.isAdmin) {
    // Admins can manage company/agent/client/shared mailboxes, but not another user's private mailbox.
    if (isAgentOrUnowned(account.owner_user_id) || account.visibility === "shared" || Boolean(account.client_ref)) {
      return true;
    }
  }
  return false;
}

/** Returns the set of account ids visible to `viewer`. */
export function visibleAccountIds(viewer: MailboxViewer, accounts: readonly AccountRow[]): Set<string> {
  const ids = new Set<string>();
  for (const account of accounts) {
    if (canSeeAccount(viewer, account)) ids.add(account.id);
  }
  return ids;
}
