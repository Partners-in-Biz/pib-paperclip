import type { Request } from "express";
import { and, eq } from "drizzle-orm";
import { connectionGrants, type Db } from "@paperclipai/db";
import { MEMBER_RESTRICTED_CODE } from "@paperclipai/shared";
import { forbidden, notFound } from "../../errors.js";
import { recordMemberRestrictionDenial } from "./admin.js";
import { loadActorMemberships, memberRestrictionForActor } from "./actor-memberships.js";
import {
  memberRestrictionKillSwitchOn,
  memberRestrictionOrUnavailable,
  memberRestrictionResolver,
} from "./resolver.js";
import { MEMBER_RESTRICTED_MESSAGE } from "./route-middleware.js";
import { restrictionPersonIds } from "./strict-read.js";

/**
 * Per-member opt-in seam for restricted members allowed to connect and manage
 * their own personal (`per_user`, `connectionPurpose = "tool"`) connectors.
 *
 * Every personal-connector route is session-only: a run, API key, or assistant
 * connection working for a restricted member always gets 403 `MEMBER_RESTRICTED`.
 * A restricted member without `restricted_allow_personal_connectors = true`
 * also gets 403 `MEMBER_RESTRICTED`. Unrestricted callers, mode `off`, and the
 * kill switch pass through untouched (`null`).
 */

export const PERSONAL_CONNECTORS_RULE_ID = "R-personal-connectors";

export type PersonalConnectorsBinding = {
  personId: string;
  mode: "enforce";
  agentIds: string[];
};

type RestrictedPersonalCaller = {
  personId: string;
  mode: "report" | "enforce";
  ownSession: boolean;
  allowPersonalConnectors: boolean;
  agentIds: string[];
};

async function restrictedPersonalCaller(
  db: Db,
  actor: Request["actor"],
  companyId: string,
): Promise<RestrictedPersonalCaller | null> {
  if (!actor || actor.type === "none" || actor.source === "local_implicit" || actor.isInstanceAdmin) return null;
  if (memberRestrictionKillSwitchOn()) return null;
  const resolve = memberRestrictionResolver(db);
  const carried = await memberRestrictionForActor(resolve, actor, companyId);
  if (carried?.restricted && carried.mode !== "off") {
    const ownSession = actor.type === "board" && actor.source === "session" && actor.userId === carried.personId;
    return {
      personId: carried.personId,
      mode: carried.mode,
      ownSession,
      allowPersonalConnectors: carried.allowPersonalConnectors === true,
      agentIds: carried.agentIds,
    };
  }
  const authorizer = actor.authorizingUserId;
  if (!authorizer || authorizer === carried?.personId) return null;
  const answer = await memberRestrictionOrUnavailable(resolve, authorizer, companyId);
  return answer.restricted && answer.mode !== "off"
    ? {
        personId: authorizer,
        mode: answer.mode,
        ownSession: false,
        allowPersonalConnectors: answer.allowPersonalConnectors === true,
        agentIds: answer.agentIds,
      }
    : null;
}

/**
 * Gate a company-scoped personal-connector route.
 * - `null`: unrestricted caller, mode `off`, kill switch, or `report` (denial recorded when ineligible).
 * - `PersonalConnectorsBinding`: restricted member's own browser session under `enforce` with
 *   `allowPersonalConnectors === true` — caller MUST enforce personal-only isolation.
 * - Throws 403 `MEMBER_RESTRICTED` under `enforce` for restricted members without the opt-in
 *   or for non-session callers (agent runs, API keys, assistant connections).
 */
export async function personalConnectorsBinding(
  db: Db,
  req: Request,
  companyId: string,
): Promise<PersonalConnectorsBinding | null> {
  const caller = await restrictedPersonalCaller(db, req.actor, companyId);
  if (!caller) return null;
  if (caller.ownSession && caller.allowPersonalConnectors) {
    return caller.mode === "enforce"
      ? { personId: caller.personId, mode: "enforce", agentIds: caller.agentIds }
      : null;
  }
  await recordMemberRestrictionDenial(db, {
    companyId,
    personId: caller.personId,
    ruleId: PERSONAL_CONNECTORS_RULE_ID,
    target: `${req.method.toUpperCase()} ${(req.originalUrl ?? req.url).split("?")[0]}`,
    mode: caller.mode,
  });
  if (caller.mode === "report") return null;
  throw forbidden(MEMBER_RESTRICTED_MESSAGE, { code: MEMBER_RESTRICTED_CODE });
}

/**
 * For routes that have no `:companyId` and no loaded resource yet (e.g., OAuth
 * callbacks with invalid state, cloud-connector enrollment status, or missing
 * connection IDs): ensures a restricted member without `allowPersonalConnectors`
 * (or any non-session caller for a restricted person) still receives 403
 * `MEMBER_RESTRICTED`.
 */
export async function assertPersonalConnectorsSessionAnywhere(db: Db, req: Request): Promise<void> {
  const actor = req.actor;
  if (!actor || actor.type === "none" || actor.source === "local_implicit" || actor.isInstanceAdmin) return;
  if (memberRestrictionKillSwitchOn()) return;
  const people = restrictionPersonIds(actor);
  if (people.length === 0) return;
  const resolve = memberRestrictionResolver(db);
  let hasEnforcedRestricted = false;
  let hasAllowedOwnSession = false;
  let deniedSample: { companyId: string; personId: string; mode: "report" | "enforce" } | null = null;
  for (const personId of people) {
    const memberships = actor.type === "board" && actor.userId === personId && actor.memberships
      ? actor.memberships
      : await loadActorMemberships(db, { userId: personId, activeOnly: false });
    const ownSession = actor.type === "board" && actor.source === "session" && actor.userId === personId;
    for (const membership of memberships) {
      const restriction = await memberRestrictionOrUnavailable(resolve, personId, membership.companyId);
      if (!restriction.restricted || restriction.mode === "off") continue;
      if (ownSession && restriction.allowPersonalConnectors === true) {
        if (restriction.mode === "enforce") hasAllowedOwnSession = true;
        continue;
      }
      if (restriction.mode === "enforce") hasEnforcedRestricted = true;
      deniedSample ??= { companyId: membership.companyId, personId, mode: restriction.mode };
    }
  }
  if (!hasEnforcedRestricted || hasAllowedOwnSession) {
    if (deniedSample && deniedSample.mode === "report") {
      await recordMemberRestrictionDenial(db, {
        companyId: deniedSample.companyId,
        personId: deniedSample.personId,
        ruleId: PERSONAL_CONNECTORS_RULE_ID,
        target: `${req.method.toUpperCase()} ${(req.originalUrl ?? req.url).split("?")[0]}`,
        mode: "report",
      });
    }
    return;
  }
  if (deniedSample) {
    await recordMemberRestrictionDenial(db, {
      companyId: deniedSample.companyId,
      personId: deniedSample.personId,
      ruleId: PERSONAL_CONNECTORS_RULE_ID,
      target: `${req.method.toUpperCase()} ${(req.originalUrl ?? req.url).split("?")[0]}`,
      mode: "enforce",
    });
  }
  throw forbidden(MEMBER_RESTRICTED_MESSAGE, { code: MEMBER_RESTRICTED_CODE });
}

export async function isPersonalToolConnectionOwnedBy(
  db: Db,
  connection: {
    id: string;
    companyId: string;
    credentialPolicy?: string | null;
    connectionPurpose?: string | null;
    createdByUserId?: string | null;
  },
  personId: string,
): Promise<boolean> {
  if (connection.credentialPolicy !== "per_user") return false;
  if (connection.connectionPurpose && connection.connectionPurpose !== "tool") return false;
  if (connection.createdByUserId === personId) return true;
  const [grant] = await db
    .select({ id: connectionGrants.id })
    .from(connectionGrants)
    .where(
      and(
        eq(connectionGrants.companyId, connection.companyId),
        eq(connectionGrants.connectionId, connection.id),
        eq(connectionGrants.kind, "user"),
        eq(connectionGrants.subjectUserId, personId),
      ),
    )
    .limit(1);
  return Boolean(grant);
}

/**
 * Checks a loaded tool connection for a restricted caller. Returns `null` when
 * the caller is not bound; returns the binding when the caller is a restricted
 * member with `allowPersonalConnectors` who owns this personal tool connection;
 * throws 404 when the connection belongs to someone else or is company/shared;
 * throws 403 `MEMBER_RESTRICTED` when the member is not opted in.
 */
export async function assertPersonalConnectorForBinding(
  db: Db,
  req: Request,
  connection: {
    id: string;
    companyId: string;
    credentialPolicy?: string | null;
    connectionPurpose?: string | null;
    createdByUserId?: string | null;
  },
): Promise<PersonalConnectorsBinding | null> {
  const binding = await personalConnectorsBinding(db, req, connection.companyId);
  if (!binding) return null;
  if (!(await isPersonalToolConnectionOwnedBy(db, connection, binding.personId))) {
    throw notFound("Tool connection not found");
  }
  return binding;
}

/**
 * Returns the set of personal (`per_user`, `tool`) connection IDs owned by
 * `personId` in `companyId` (either created by them or holding their personal
 * `kind = 'user'` grant).
 */
export async function personalConnectorGrantConnectionIds(
  db: Db,
  companyId: string,
  personId: string,
): Promise<Set<string>> {
  const rows = await db
    .select({ connectionId: connectionGrants.connectionId })
    .from(connectionGrants)
    .where(
      and(
        eq(connectionGrants.companyId, companyId),
        eq(connectionGrants.kind, "user"),
        eq(connectionGrants.subjectUserId, personId),
      ),
    );
  return new Set(rows.map((row) => row.connectionId));
}
