import { and, asc, eq } from "drizzle-orm";
import { companies, companyMemberships, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { MEMBER_RESTRICTION_MODES, type IssueThreadInteractionKind } from "@paperclipai/shared";
import { HttpError, unprocessable } from "../../errors.js";
import { memberRestrictionForActor } from "./actor-memberships.js";
import {
  MemberRestrictionReadError,
  memberRestrictionKillSwitchOn,
  memberRestrictionOrUnavailable,
  memberRestrictionResolver,
  memberRestrictionUnavailable,
  type MemberRestrictionResolver,
} from "./resolver.js";

/**
 * Hard stops reach the owner (PAR-15255 3.3, G5). In a company on `enforce`, a
 * decision card that a run working for a restricted person R creates goes to
 * the company owner, and R (his session, his runs, his keys) cannot resolve or
 * close a card addressed to another user. `off`, `report` and the kill switch
 * change nothing.
 */

export const HARD_STOP_ADDRESSEE_CODE = "interaction_hard_stop_addressee";
export const HARD_STOP_NO_OWNER_CODE = "interaction_hard_stop_no_owner";
export const HARD_STOP_IN_CHAT_CODE = "interaction_hard_stop_in_chat";

/** Kinds that decide something. `ask_user_questions` (information) keeps today's default. */
const DECISION_CARD_KINDS: ReadonlySet<IssueThreadInteractionKind> = new Set([
  "request_confirmation",
  "request_checkbox_confirmation",
  "request_item_verdicts",
  "suggest_tasks",
]);

function isEnforce(mode: unknown): boolean {
  if (mode === undefined || mode === null) return false; // no company row: `off`, as the resolver answers
  if (typeof mode !== "string" || !(MEMBER_RESTRICTION_MODES as readonly string[]).includes(mode)) {
    throw memberRestrictionUnavailable(new MemberRestrictionReadError("companies.member_restriction_mode has an unknown value"));
  }
  return mode === "enforce";
}

/** Active owners of a company: the default responsible person first when he is one, then by join date. */
async function activeOwnerIds(db: Pick<Db, "select">, companyId: string): Promise<string[]> {
  const [company] = await db.select({ defaultUserId: companies.defaultResponsibleUserId })
    .from(companies).where(eq(companies.id, companyId));
  const owners = await db.select({ userId: companyMemberships.principalId })
    .from(companyMemberships)
    .where(and(
      eq(companyMemberships.companyId, companyId),
      eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.membershipRole, "owner"),
      eq(companyMemberships.status, "active"),
    ))
    .orderBy(asc(companyMemberships.createdAt), asc(companyMemberships.id));
  const ids = owners.map((row) => row.userId);
  const preferred = company?.defaultUserId;
  return preferred && ids.includes(preferred) ? [preferred, ...ids.filter((id) => id !== preferred)] : ids;
}

/**
 * The addressee a new card must carry, or `undefined` to keep the caller's
 * choice. Applies only to a decision card that an agent run (no person acting
 * directly) creates in a company on `enforce` while the run works for a flagged
 * member R: no addressee goes to the owner; R or an owner may be named; any
 * other user or an agent is 422, and so is a company with no active owner.
 * In R's chat no owner can open the card (a chat is its person's alone), so
 * there a card with no addressee is 422 too: the run raises it on a task.
 * (Naming an owner there fails the caller's mutate check, as today.)
 * `knownMode` is the company mode the caller already read (no read in
 * `off`/`report`). A failed read is 503.
 */
export async function hardStopCardAddressee(
  db: Db,
  input: {
    companyId: string;
    issueId: string;
    kind: IssueThreadInteractionKind;
    sourceRunId: string | null | undefined;
    actorUserId: string | null | undefined;
    addresseeUserId: string | null | undefined;
    addresseeAgentId: string | null | undefined;
    knownMode: unknown;
  },
): Promise<string | undefined> {
  if (!DECISION_CARD_KINDS.has(input.kind) || input.actorUserId || !input.sourceRunId) return undefined;
  if (memberRestrictionKillSwitchOn() || !isEnforce(input.knownMode)) return undefined;
  let personId: string | null;
  let owners: string[];
  try {
    const [run] = await db.select({ personId: heartbeatRuns.responsibleUserId }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, input.sourceRunId), eq(heartbeatRuns.companyId, input.companyId)));
    personId = run?.personId ?? null;
    if (!personId) return undefined;
    const restriction = await memberRestrictionOrUnavailable(memberRestrictionResolver(db), personId, input.companyId);
    if (!restriction.restricted || restriction.mode !== "enforce") return undefined;
    owners = await activeOwnerIds(db, input.companyId);
    if (!input.addresseeUserId && !input.addresseeAgentId) {
      const [issue] = await db.select({ chatAgentId: issues.conversationAgentId }).from(issues)
        .where(and(eq(issues.id, input.issueId), eq(issues.companyId, input.companyId)));
      if (issue?.chatAgentId) {
        throw unprocessable("A decision from this run goes to the owner, who cannot open this chat; raise it on a task", {
          code: HARD_STOP_IN_CHAT_CODE,
        });
      }
    }
  } catch (error) {
    throw error instanceof HttpError ? error : memberRestrictionUnavailable(error);
  }
  if (input.addresseeAgentId) {
    throw unprocessable("A decision card from a run for a restricted member is addressed to the owner or to him", {
      code: HARD_STOP_ADDRESSEE_CODE,
    });
  }
  if (input.addresseeUserId) {
    if (input.addresseeUserId === personId || owners.includes(input.addresseeUserId)) return input.addresseeUserId;
    throw unprocessable("A decision card from a run for a restricted member is addressed to the owner or to him", {
      code: HARD_STOP_ADDRESSEE_CODE,
    });
  }
  const owner = owners[0];
  if (!owner) {
    throw unprocessable("This company has no active owner to address the decision to", { code: HARD_STOP_NO_OWNER_CODE });
  }
  return owner;
}

/**
 * Withdraw, dismiss, skip and cancel (3.3): a caller working for a person who
 * is restricted here under `enforce` (his session, a run or key for him) may
 * not close a card addressed to another user. The agent that created the card
 * may still withdraw it (`creatingAgentMayClose`). 403
 * `interaction_addressee_mismatch`, as the resolver answers. The card is read
 * only for such a caller, so `off`, `report` and the kill switch read nothing
 * more than today (a membership carrying its fields answers without a read).
 * A failed read is 503.
 */
export async function assertRestrictedActorMayCloseCard(
  db: Db,
  actor: Parameters<typeof memberRestrictionForActor>[1] & { source?: string; agentId?: string | null },
  companyId: string,
  loadInteraction: () => Promise<{ addresseeUserId?: string | null; createdByAgentId?: string | null } | null | undefined>,
  options: { creatingAgentMayClose?: boolean; resolve?: MemberRestrictionResolver } = {},
): Promise<void> {
  if (actor.source === "local_implicit" || memberRestrictionKillSwitchOn()) return;
  const restriction = await memberRestrictionForActor(options.resolve ?? memberRestrictionResolver(db), actor, companyId);
  if (!restriction?.restricted || restriction.mode !== "enforce") return;
  const interaction = await loadInteraction();
  if (!interaction?.addresseeUserId || interaction.addresseeUserId === restriction.personId) return;
  if (options.creatingAgentMayClose && actor.type === "agent" && actor.agentId
    && interaction.createdByAgentId === actor.agentId) return;
  throw new HttpError(403, "Only the addressed user may resolve this issue-thread interaction", {
    code: "interaction_addressee_mismatch",
  });
}
