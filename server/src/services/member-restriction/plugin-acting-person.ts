import { and, eq } from "drizzle-orm";
import { heartbeatRuns, runIdentityContexts, type Db } from "@paperclipai/db";
import { MEMBER_RESTRICTION_UNAVAILABLE_CODE, isUuidLike, type MemberRestriction } from "@paperclipai/shared";
import { HttpError } from "../../errors.js";
import { runPeopleAtCall } from "../issue-access-people.js";
import { PLUGIN_CALLER_VERSION, storedPluginCallerClass, type PluginCallerKind } from "../run-plugin-caller.js";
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
 * PAR-16697 stage 1 adds the plugin caller class of the call (`onBehalfOfKind`),
 * its system origin and (stage 1c) the people behind the call
 * (`onBehalfOfPeople`). They are additive: `onBehalfOfUserId` and
 * `onBehalfOfRestricted` keep today's values, so a kit that ignores the new
 * fields decides as before.
 */
export interface PluginActingPerson {
  onBehalfOfUserId: string | null;
  onBehalfOfRestricted: boolean;
  onBehalfOfKind: PluginCallerKind;
  onBehalfOfOrigin: string | null;
  onBehalfOfPeople: string[];
}

/** The plugin caller of a call, from the one reader. */
export interface PluginCaller {
  userId: string | null;
  kind: PluginCallerKind;
  agentId: string | null;
  origin: string | null;
  /** Everyone behind the call, read at call time (stage 1c). */
  people: string[];
}

const NO_PERSON: PluginActingPerson = {
  onBehalfOfUserId: null, onBehalfOfRestricted: false, onBehalfOfKind: "none", onBehalfOfOrigin: null, onBehalfOfPeople: [],
};

type ActingActor = Parameters<typeof actorPersonMembership>[0] & {
  source?: string;
  runId?: string | null;
  agentId?: string | null;
  companyId?: string | null;
};

type RunReader = Pick<Db, "select" | "execute">;

function enforcedRestriction(restriction: MemberRestriction): boolean {
  return restriction.restricted && restriction.mode === "enforce";
}

/**
 * The one reader of a run's plugin caller (PAR-16697 plan rev 4, "Target
 * design" 3). It answers at call time: `{ userId, kind, agentId, origin,
 * people }`, where people are the people of every task linked to the run, read
 * now, plus the person who caused the wake and the people stored at classing.
 * The kind is the stored class, lowered to `none` when the call is not proven
 * to be that run (`proven`: a run token of that very run), the run is not
 * `running`, a linked task has an unproven write row, a run the classing took
 * links over from cannot be read, or the row predates this release.
 *
 * The run is read by its id and the call's company together; the agent comes
 * from the run row. A run of another company or agent is `none` with no
 * people. A failed read throws 503 `MEMBER_RESTRICTION_UNAVAILABLE`, so no
 * call reaches the plugin.
 */
export async function pluginCallerForRun(
  db: RunReader,
  input: { companyId: string; runId: string | null | undefined; agentId?: string | null; proven?: boolean },
): Promise<PluginCaller> {
  const none: PluginCaller = { userId: null, kind: "none", agentId: null, origin: null, people: [] };
  if (!input.runId || !isUuidLike(input.runId) || !isUuidLike(input.companyId)) return none;
  try {
    const [row] = await db
      .select({
        agentId: heartbeatRuns.agentId,
        status: heartbeatRuns.status,
        pluginCallerKind: runIdentityContexts.pluginCallerKind,
        pluginCallerUserId: runIdentityContexts.pluginCallerUserId,
        pluginCallerOrigin: runIdentityContexts.pluginCallerOrigin,
        pluginCallerVersion: runIdentityContexts.pluginCallerVersion,
      })
      .from(heartbeatRuns)
      .leftJoin(runIdentityContexts, and(
        eq(runIdentityContexts.id, heartbeatRuns.activeIdentityContextId),
        eq(runIdentityContexts.companyId, heartbeatRuns.companyId),
        eq(runIdentityContexts.runId, heartbeatRuns.id),
      ))
      .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId)));
    if (!row || (input.agentId && row.agentId !== input.agentId)) return none;
    const stored = storedPluginCallerClass(row);
    const people = await runPeopleAtCall(db, { companyId: input.companyId, runId: input.runId });
    if (!people) return none;
    const lowered = input.proven !== true
      || row.status !== "running"
      || (row.pluginCallerVersion ?? 0) < PLUGIN_CALLER_VERSION
      || people.unprovenTask
      || people.unreadableSourceRun;
    return {
      userId: stored.userId,
      kind: lowered ? "none" : stored.kind,
      agentId: row.agentId,
      origin: stored.origin,
      people: people.userIds,
    };
  } catch (error) {
    throw memberRestrictionUnavailable(error);
  }
}

/** A caller without a run: a person when the call carries one, else `none`. */
function runlessCaller(personId: string | null | undefined, agentId: string | null | undefined): PluginCaller {
  return {
    userId: personId ?? null, kind: personId ? "person" : "none", agentId: agentId ?? null, origin: null,
    people: personId ? [personId] : [],
  };
}

function callerFields(caller: PluginCaller): Pick<PluginActingPerson, "onBehalfOfKind" | "onBehalfOfOrigin" | "onBehalfOfPeople"> {
  return { onBehalfOfKind: caller.kind, onBehalfOfOrigin: caller.origin, onBehalfOfPeople: caller.people };
}

/**
 * For a request actor: a board user's own id (null for the local board), or
 * the person an agent works for (a run's, a long-lived key's or an
 * agent-purpose connection's person). An agent's call that names a run gets
 * that run's class and people from the one reader. Only the run token of that
 * very run (`agent_jwt`) proves the run; a long-lived key's run header and a
 * run named in a tool run context do not. `options.runId` is the run the
 * plugin is told about when it is not the actor's (the tool run context). A
 * failed read throws 503 `MEMBER_RESTRICTION_UNAVAILABLE`, so no call reaches
 * the plugin.
 */
export async function pluginActingPersonForActor(
  resolve: MemberRestrictionResolver,
  actor: ActingActor,
  companyId: string | null | undefined,
  db: RunReader,
  options: { runId?: string | null } = {},
): Promise<PluginActingPerson> {
  if (actor.source === "local_implicit") return NO_PERSON;
  const carried = actorPersonMembership(actor, companyId ?? "");
  const agentId = actor.type === "agent" ? actor.agentId ?? null : null;
  const runId = options.runId !== undefined ? options.runId : actor.runId;
  let caller: PluginCaller;
  if (actor.type === "agent" && runId) {
    const proven = actor.source === "agent_jwt"
      && Boolean(actor.runId) && actor.runId === runId
      && (!actor.companyId || actor.companyId === companyId);
    caller = companyId ? await pluginCallerForRun(db, { companyId, runId, agentId, proven }) : runlessCaller(null, agentId);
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
 * and people of the session's run from the one reader. `run.proven` is the
 * session's `runProven`: a run token of that very run opened it. Same refusal
 * on a failed read: 503 `MEMBER_RESTRICTION_UNAVAILABLE`.
 */
export async function pluginActingPersonForUser(
  resolve: MemberRestrictionResolver,
  personId: string | null | undefined,
  companyId: string,
  run: { db: RunReader; runId: string | null | undefined; agentId: string | null | undefined; proven: boolean },
): Promise<PluginActingPerson> {
  const caller = run.runId
    ? await pluginCallerForRun(run.db, { companyId, runId: run.runId, agentId: run.agentId, proven: run.proven })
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
