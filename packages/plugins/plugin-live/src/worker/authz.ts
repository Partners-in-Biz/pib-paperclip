/**
 * Who may open a preview or drop a pin (plan rev 5, Approach 4, `live.token` authz). Core has already checked the
 * bridge company scope (`assertPluginBridgeScope`) and the plugin person gate (`assertPluginOpenForPerson`) on the
 * real action route before the worker sees the call. Here:
 *
 * 1. The actor must be `type: "user"` with a userId. Agent keys and run JWTs reach the worker as `type: "agent"`
 *    and are refused; so is `system`.
 * 2. Core's acting person must be that same user, and not restricted. Wave 1 refuses every restricted member:
 *    the plugin SDK has no per-person project-access read, so the worker cannot prove a restricted member can read
 *    the issue (fail closed). A host that sent no restriction answer is refused too.
 * 3. The issue must exist in the scoped company and be readable through `ctx.issues.get` (which already hides
 *    chats and, under issue privacy, private issues).
 */
import type { Issue, PluginContext } from "@paperclipai/plugin-sdk";
import { hostActingPerson, MEMBER_RESTRICTED, MEMBER_RESTRICTION_UNAVAILABLE } from "@partnersinbiz/pib-plugin-kit";

export interface ActionContextLike {
  companyId?: string | null;
  actor?: {
    type?: string;
    userId?: string | null;
    companyId?: string | null;
    onBehalfOfUserId?: string | null;
    onBehalfOfRestricted?: boolean;
  } | null;
}

export type PersonCheck =
  | { ok: true; userId: string; companyId: string; issue: Issue }
  | { ok: false; code: string; error: string };

export const USER_ONLY = "LIVE_USER_ONLY";
export const NOT_READABLE = "LIVE_ISSUE_NOT_READABLE";

const refuse = (code: string, error: string): PersonCheck => ({ ok: false, code, error });

export async function checkPersonForIssue(ctx: PluginContext, context: ActionContextLike | undefined, issueId: unknown): Promise<PersonCheck> {
  const actor = context?.actor ?? null;
  if (!actor || actor.type !== "user" || typeof actor.userId !== "string" || !actor.userId) {
    return refuse(USER_ONLY, "Only a signed-in person can open a live preview or pin on it. Agent keys and run tokens cannot.");
  }
  const companyId = context?.companyId ?? actor.companyId ?? null;
  if (!companyId) return refuse(USER_ONLY, "This call has no company scope.");
  const person = hostActingPerson(actor as never);
  if (!person) return refuse(MEMBER_RESTRICTION_UNAVAILABLE, "Paperclip did not say whether you are a restricted member, so the preview stays closed.");
  if (person.restricted) {
    return refuse(MEMBER_RESTRICTED, "Live previews are not open to restricted members yet.");
  }
  if (person.userId !== actor.userId) return refuse(USER_ONLY, "This call does not work for you, so the preview stays closed.");
  if (typeof issueId !== "string" || !issueId.trim()) return refuse(NOT_READABLE, "Say which task.");
  const issue = await ctx.issues.get(issueId.trim(), companyId);
  if (!issue || issue.companyId !== companyId) return refuse(NOT_READABLE, "This task was not found, or you cannot read it.");
  return { ok: true, userId: actor.userId, companyId, issue };
}
