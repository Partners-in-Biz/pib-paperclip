import type { Request } from "express";
import type { Db } from "@paperclipai/db";
import { MEMBER_RESTRICTED_CODE } from "@paperclipai/shared";
import { forbidden } from "../../errors.js";
import { recordMemberRestrictionDenial } from "./admin.js";
import { memberRestrictionForActor } from "./actor-memberships.js";
import { memberRestrictionOrUnavailable, memberRestrictionResolver } from "./resolver.js";
import { MEMBER_RESTRICTED_MESSAGE } from "./route-middleware.js";

/**
 * PAR-17397 plan 5.0: the one seam through which a restricted member's own
 * project configuration doors open (repositories, background GitHub
 * authorization, his env, his personal secrets). Every new door is
 * session-only: a run, an agent or board key, or an assistant connection
 * working for him gets the closed answer. Unrestricted callers, mode `off`
 * and the kill switch run today's code untouched.
 *
 * The release switch `PAPERCLIP_MEMBER_OWN_PROJECT_CONFIG` is read here and
 * nowhere else. Default on; exactly `off` closes every door this seam opens.
 */

export const MEMBER_OWN_PROJECT_CONFIG_ENV = "PAPERCLIP_MEMBER_OWN_PROJECT_CONFIG";
export const OWN_PROJECT_CONFIG_RULE_ID = "R-own-project-config";

/** True unless the release switch is exactly `off`. Read on every call, never cached. */
export function ownProjectConfigReleaseOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[MEMBER_OWN_PROJECT_CONFIG_ENV] !== "off";
}

export type OwnProjectConfigBinding = { personId: string; mode: "report" | "enforce" };

type RestrictedCaller = OwnProjectConfigBinding & { ownSession: boolean };

/**
 * The restricted person this caller works for in one company, and whether it
 * is his own browser session. Null for the local board, an instance admin,
 * an unrestricted person, mode `off` and the kill switch (as the route
 * guard). A failed read throws 503 `MEMBER_RESTRICTION_UNAVAILABLE`.
 */
async function restrictedCaller(db: Db, actor: Request["actor"], companyId: string): Promise<RestrictedCaller | null> {
  if (!actor || actor.type === "none" || actor.source === "local_implicit" || actor.isInstanceAdmin) return null;
  const resolve = memberRestrictionResolver(db);
  const carried = await memberRestrictionForActor(resolve, actor, companyId);
  if (carried?.restricted && carried.mode !== "off") {
    const ownSession = actor.type === "board" && actor.source === "session" && actor.userId === carried.personId;
    return { personId: carried.personId, mode: carried.mode, ownSession };
  }
  // A run he authorized works for him too.
  const authorizer = actor.authorizingUserId;
  if (!authorizer || authorizer === carried?.personId) return null;
  const answer = await memberRestrictionOrUnavailable(resolve, authorizer, companyId);
  return answer.restricted && answer.mode !== "off" ? { personId: authorizer, mode: answer.mode, ownSession: false } : null;
}

/**
 * Call before an opened door's handler does anything.
 * - `null`: not restricted, mode `off`, kill switch; or a closed door under
 *   `report` (recorded). Run today's code.
 * - `{ personId, mode }`: the restricted person's own session with the release
 *   switch on. The stage decides; under `report` it records and runs today's code.
 * - Throws 403 `MEMBER_RESTRICTED` under `enforce` for a run, key or assistant
 *   connection working for him, and for his session with the switch off.
 * - Throws 503 when the restriction cannot be read.
 */
export async function ownProjectConfigBinding(db: Db, req: Request, companyId: string): Promise<OwnProjectConfigBinding | null> {
  const caller = await restrictedCaller(db, req.actor, companyId);
  if (!caller) return null;
  if (caller.ownSession && ownProjectConfigReleaseOn()) return { personId: caller.personId, mode: caller.mode };
  await recordMemberRestrictionDenial(db, {
    companyId,
    personId: caller.personId,
    ruleId: OWN_PROJECT_CONFIG_RULE_ID,
    target: `${req.method.toUpperCase()} ${(req.originalUrl ?? req.url).split("?")[0]}`,
    mode: caller.mode,
  });
  if (caller.mode === "report") return null;
  throw forbidden(MEMBER_RESTRICTED_MESSAGE, { code: MEMBER_RESTRICTED_CODE });
}

/**
 * For an opened door: the restricted person whose own session acts now under
 * `enforce` with the release switch on; the stage applies his rule. `report`
 * records the would-refuse and answers null, as does every caller that is not
 * restricted: today's code runs. Throws as `ownProjectConfigBinding`.
 */
export async function ownProjectConfigPerson(db: Db, req: Request, companyId: string): Promise<string | null> {
  const binding = await ownProjectConfigBinding(db, req, companyId);
  if (!binding) return null;
  if (binding.mode === "enforce") return binding.personId;
  await recordMemberRestrictionDenial(db, {
    companyId,
    personId: binding.personId,
    ruleId: OWN_PROJECT_CONFIG_RULE_ID,
    target: `${req.method.toUpperCase()} ${(req.originalUrl ?? req.url).split("?")[0]}`,
    mode: binding.mode,
  });
  return null;
}

/**
 * True when `actor` is `personId`'s own browser session and the release
 * switch is on: a body key classed for his own configuration passes for him
 * (PAR-17397 4.2, `repositoryIds` on project create) and nobody else.
 */
export function ownProjectConfigSession(actor: Request["actor"], personId: string): boolean {
  return actor?.type === "board" && actor.source === "session" && actor.userId === personId && ownProjectConfigReleaseOn();
}

/**
 * PAR-17397 4.4a / 5.4: with no run in scope, a restricted authorizer's stored
 * project authorization may serve the host for `workspace` only when he
 * attached it (`metadata.attachedByUserId` is his id) and the release switch
 * is on. Pure: the restriction itself is still read by the caller's rule 4.6a
 * row 5 check, which this only skips.
 */
export function hostCloneOfOwnRepository(metadata: Record<string, unknown> | null | undefined, authorizerId: string): boolean {
  const stamp = metadata?.attachedByUserId;
  return typeof stamp === "string" && stamp.length > 0 && stamp === authorizerId && ownProjectConfigReleaseOn();
}

/**
 * `memberConfig` of the project read: `{ open }` for a bound caller (his own
 * session under `enforce`), `open` false with the release switch off; absent
 * (undefined) for everybody else, so their answer is today's.
 */
export async function ownProjectMemberConfig(db: Db, req: Request, companyId: string): Promise<{ open: boolean } | undefined> {
  // Only a browser session can be bound; nobody else pays for a restriction read here.
  if (req.actor?.type !== "board" || req.actor.source !== "session") return undefined;
  const caller = await restrictedCaller(db, req.actor, companyId);
  if (!caller?.ownSession || caller.mode !== "enforce") return undefined;
  return { open: ownProjectConfigReleaseOn() };
}

/**
 * PAR-17397 plan 4.1 / 5.1: true when the GitHub repository catalogue and the
 * server-side GitHub reads for `personId` must show his own grants only
 * (no organization grant, no legacy shared connection). True only for a
 * restricted person under `enforce` with the release switch on. `report`
 * records and answers false; `off`, the kill switch, no person (local board)
 * and an unrestricted person answer false. A failed restriction read throws
 * 503, never false.
 */
export async function restrictedGitHubCatalog(db: Db, personId: string | null, companyId: string): Promise<boolean> {
  if (!personId) return false;
  const restriction = await memberRestrictionOrUnavailable(memberRestrictionResolver(db), personId, companyId);
  if (!restriction.restricted || restriction.mode === "off") return false;
  if (!ownProjectConfigReleaseOn()) return false;
  if (restriction.mode === "report") {
    await recordMemberRestrictionDenial(db, {
      companyId, personId, ruleId: OWN_PROJECT_CONFIG_RULE_ID, target: "github repository catalogue", mode: "report",
    });
    return false;
  }
  return true;
}
