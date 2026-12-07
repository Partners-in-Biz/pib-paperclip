import { and, eq } from "drizzle-orm";
import { heartbeatRuns, runIdentityContexts, type Db } from "@paperclipai/db";
import { MEMBER_RESTRICTION_UNAVAILABLE_CODE, isUuidLike, type MemberRestriction } from "@paperclipai/shared";
import { HttpError } from "../../errors.js";
import { storedPluginCallerClass, type PluginCallerKind } from "../run-plugin-caller.js";
import { actorPersonMembership, memberRestrictionForMembership } from "./actor-memberships.js";
import {
  memberRestrictionOrUnavailable,
  memberRestrictionUnavailable,
  type MemberRestrictionResolver,
} from "./resolver.js";

/**
 * The acting person core hands a plugin (PAR-12608 4.10, H3): who the action,
 * API-route call or tool call works for, as core computed it, and whether that
 * person is restricted in a company on `enforce`. Sent in every mode; the mark
 * is false unless the company is on `enforce` and the person is flagged.
 *
 * PAR-16697 stage 1 adds the plugin caller class of the call (`onBehalfOfKind`)
 * and its system origin. They are additive: `onBehalfOfUserId` keeps today's
 * value, so a kit that ignores the new fields decides as before.
 */
export interface PluginActingPerson {
  onBehalfOfUserId: string | null;
  onBehalfOfRestricted: boolean;
  onBehalfOfKind: PluginCallerKind;
  onBehalfOfOrigin: string | null;
}

/** The plugin caller of a call, from the stored identity context row (one reader). */
export interface PluginCaller {
  userId: string | null;
  kind: PluginCallerKind;
  agentId: string | null;
  origin: string | null;
}

const NO_PERSON: PluginActingPerson = {
  onBehalfOfUserId: null, onBehalfOfRestricted: false, onBehalfOfKind: "none", onBehalfOfOrigin: null,
};

type ActingActor = Parameters<typeof actorPersonMembership>[0] & {
  source?: string;
  runId?: string | null;
  agentId?: string | null;
};

type RunReader = Pick<Db, "select">;

function enforcedRestriction(restriction: MemberRestriction): boolean {
  return restriction.restricted && restriction.mode === "enforce";
}

/**
 * The one reader of a run's plugin caller (PAR-16697 stage 1, plan "Target
 * design" 2): `{ userId, kind, agentId, origin }` from the run's active
 * identity context row. The run is read by its id and the call's company
 * together; the agent comes from the run row. A run of another company or
 * agent, a run without an identity context and a row written before the class
 * existed all give `none`. A failed read throws 503
 * `MEMBER_RESTRICTION_UNAVAILABLE`, so no call reaches the plugin.
 */
export async function pluginCallerForRun(
  db: RunReader,
  input: { companyId: string; runId: string | null | undefined; agentId?: string | null },
): Promise<PluginCaller> {
  const none: PluginCaller = { userId: null, kind: "none", agentId: null, origin: null };
  if (!input.runId || !isUuidLike(input.runId) || !isUuidLike(input.companyId)) return none;
  let row: {
    agentId: string;
    pluginCallerKind: string | null;
    pluginCallerUserId: string | null;
    pluginCallerOrigin: string | null;
  } | undefined;
  try {
    [row] = await db
      .select({
        agentId: heartbeatRuns.agentId,
        pluginCallerKind: runIdentityContexts.pluginCallerKind,
        pluginCallerUserId: runIdentityContexts.pluginCallerUserId,
        pluginCallerOrigin: runIdentityContexts.pluginCallerOrigin,
      })
      .from(heartbeatRuns)
      .leftJoin(runIdentityContexts, and(
        eq(runIdentityContexts.id, heartbeatRuns.activeIdentityContextId),
        eq(runIdentityContexts.companyId, heartbeatRuns.companyId),
        eq(runIdentityContexts.runId, heartbeatRuns.id),
      ))
      .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)));
  } catch (error) {
    throw memberRestrictionUnavailable(error);
  }
  if (!row || (input.agentId && row.agentId !== input.agentId)) return none;
  const stored = storedPluginCallerClass(row);
  return { userId: stored.userId, kind: stored.kind, agentId: row.agentId, origin: stored.origin };
}

/** A caller without a run: a person when the call carries one, else `none`. */
function runlessCaller(personId: string | null | undefined, agentId: string | null | undefined): PluginCaller {
  return { userId: personId ?? null, kind: personId ? "person" : "none", agentId: agentId ?? null, origin: null };
}

function callerFields(caller: PluginCaller): Pick<PluginActingPerson, "onBehalfOfKind" | "onBehalfOfOrigin"> {
  return { onBehalfOfKind: caller.kind, onBehalfOfOrigin: caller.origin };
}

/**
 * For a request actor: a board user's own id (null for the local board), or
 * the person an agent works for (a run's, a long-lived key's or an
 * agent-purpose connection's person). An agent's call that names a run gets
 * that run's class from the one reader. A failed read throws 503
 * `MEMBER_RESTRICTION_UNAVAILABLE`, so no call reaches the plugin.
 */
export async function pluginActingPersonForActor(
  resolve: MemberRestrictionResolver,
  actor: ActingActor,
  companyId: string | null | undefined,
  db: RunReader,
): Promise<PluginActingPerson> {
  if (actor.source === "local_implicit") return NO_PERSON;
  const carried = actorPersonMembership(actor, companyId ?? "");
  const agentId = actor.type === "agent" ? actor.agentId ?? null : null;
  let caller: PluginCaller;
  if (actor.type === "agent" && actor.runId) {
    caller = companyId ? await pluginCallerForRun(db, { companyId, runId: actor.runId, agentId }) : runlessCaller(null, agentId);
  } else {
    caller = runlessCaller(carried?.personId, agentId);
  }
  if (!carried) return { ...NO_PERSON, ...callerFields(caller) };
  // A call with no company scope cannot be in a company on `enforce`.
  if (!companyId) return { onBehalfOfUserId: carried.personId, onBehalfOfRestricted: false, ...callerFields(caller) };
  const restriction = await memberRestrictionForMembership(resolve, carried.personId, companyId, carried.membership);
  return { onBehalfOfUserId: carried.personId, onBehalfOfRestricted: enforcedRestriction(restriction), ...callerFields(caller) };
}

/**
 * For a known person id (a tool-gateway session's run person), with the class
 * of the session's run from the one reader. Same refusal on a failed read:
 * 503 `MEMBER_RESTRICTION_UNAVAILABLE`.
 */
export async function pluginActingPersonForUser(
  resolve: MemberRestrictionResolver,
  personId: string | null | undefined,
  companyId: string,
  run: { db: RunReader; runId: string | null | undefined; agentId: string | null | undefined },
): Promise<PluginActingPerson> {
  const caller = run.runId
    ? await pluginCallerForRun(run.db, { companyId, runId: run.runId, agentId: run.agentId })
    : runlessCaller(personId, run.agentId);
  if (!personId) return { ...NO_PERSON, ...callerFields(caller) };
  const restriction = await memberRestrictionOrUnavailable(resolve, personId, companyId);
  return { onBehalfOfUserId: personId, onBehalfOfRestricted: enforcedRestriction(restriction), ...callerFields(caller) };
}

export function isMemberRestrictionUnavailable(error: unknown): error is HttpError {
  if (!(error instanceof HttpError) || error.status !== 503) return false;
  const details = error.details as { code?: unknown } | null | undefined;
  return details?.code === MEMBER_RESTRICTION_UNAVAILABLE_CODE;
}
