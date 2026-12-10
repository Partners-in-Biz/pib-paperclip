/**
 * Who a call works for, as the host sent it (PAR-12608 4.10, H3; PAR-16697).
 *
 * `hostActingPerson` takes the fields off a call; `soleActingPersonId`, `actingPersonOf` and `callerPersonId` are the
 * one reader every plugin asks for the person (stage 5). The kit no longer looks a run up in core's run table: the
 * lookup it fell back to for a core older than H3 is gone (stage 5); core decides the person and sends it.
 */
import type { PluginActingPersonContext } from "@paperclipai/plugin-sdk";
import type { AccessCaller } from "./guard.js";

/**
 * Whether the person a call works for is a restricted member of this company,
 * as core's member-restriction resolver decided it (PAR-12715 hands it to every
 * action, API route and tool call as `onBehalfOfRestricted`).
 *
 * - `restricted`: flagged, and the company is on `enforce`.
 * - `unrestricted`: anyone else. `off` and `report`, the server kill switch and
 *   the local board all arrive here, so they keep today's answer.
 * - `unavailable`: the host sent no answer (a host older than the mark). A
 *   caller that needs the answer refuses with `MEMBER_RESTRICTION_UNAVAILABLE`,
 *   as core does when its own read fails; never read it as "not restricted".
 */
export type ActingRestriction = "restricted" | "unrestricted" | "unavailable";
/** Core's code (HTTP 503 there) for a member-restriction answer that could not be read. */
export const MEMBER_RESTRICTION_UNAVAILABLE = "MEMBER_RESTRICTION_UNAVAILABLE";
/** Core's code for a call a restricted member may not make. */
export const MEMBER_RESTRICTED = "MEMBER_RESTRICTED";

export function actingRestriction(actor: PluginActingPersonContext | null | undefined): ActingRestriction {
  if (!actor || typeof actor !== "object" || !("onBehalfOfUserId" in actor)) return "unavailable";
  return actor.onBehalfOfRestricted === true ? "restricted" : "unrestricted";
}

/** Who a call works for, as core classed its run (PAR-16697): a person's request, system work, or unclassed. */
export type CallerKind = "person" | "agent_service" | "none";

/** The acting person as the host sent it (PAR-12608 4.10, H3). */
export interface HostActingPerson {
  /** The person core computed: a run's, a long-lived key's or a connection's. Null: no person. */
  userId: string | null;
  /** True only when that person is flagged and the company is on `enforce`. */
  restricted: boolean;
  /**
   * The caller class core sent (PAR-16697 stage 1), with its system origin and (stage 1c) everyone behind the call.
   * Absent when the host sent no known kind; `people` absent when the host sent no list. Never guessed.
   */
  kind?: CallerKind;
  origin?: string | null;
  people?: readonly string[];
}

const trimmed = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** The host's acting person, or null when the host sent no fields (a core older than H3). */
export function hostActingPerson(actor: PluginActingPersonContext | null | undefined): HostActingPerson | null {
  if (!actor || typeof actor !== "object" || !("onBehalfOfUserId" in actor)) return null;
  const person: HostActingPerson = { userId: trimmed(actor.onBehalfOfUserId), restricted: actor.onBehalfOfRestricted === true };
  const kind = actor.onBehalfOfKind;
  if (kind !== "person" && kind !== "agent_service" && kind !== "none") return person;
  person.kind = kind;
  person.origin = trimmed(actor.onBehalfOfOrigin);
  if (Array.isArray(actor.onBehalfOfPeople)) {
    person.people = Object.freeze([...new Set(actor.onBehalfOfPeople.map(trimmed).filter((id): id is string => id !== null))]);
  }
  return person;
}

/**
 * The one reader of who a call works for (PAR-16697 stage 5). Plugins ask this, never `onBehalfOfUserId` itself:
 * core keeps sending the run's person there for older kits, also for a run it classed as system work or could not class.
 *
 * The one person behind the call, or null:
 * - kind `person` and core's person is everyone on the list (a person's own call; a run for that one person): him;
 * - kind `agent_service` (system work) and `none` (unclassed): null, whoever core still sends as the person;
 * - several people on the list, or a kind with no list: null. No one person stands behind it; the guard judges each.
 * - no kind (a core older than the class): core's person, as before.
 */
export function soleActingPersonId(host: HostActingPerson | null | undefined): string | null {
  if (!host?.userId) return null;
  if (host.kind === undefined) return host.userId;
  if (host.kind !== "person" || !host.people) return null;
  return host.people.length === 1 && host.people[0] === host.userId ? host.userId : null;
}

/**
 * The one person a host context (an action, data, route or tool call) works for, with core's restriction mark for
 * him; null when there is none (`soleActingPersonId`). A host that sent no restriction answer gives null: never read
 * a missing answer as "not restricted".
 */
export function actingPersonOf(actor: PluginActingPersonContext | null | undefined): { userId: string; restricted: boolean } | null {
  if (!actor || typeof actor !== "object" || typeof actor.onBehalfOfRestricted !== "boolean") return null;
  const host = hostActingPerson(actor);
  const userId = soleActingPersonId(host);
  return userId ? { userId, restricted: host!.restricted } : null;
}

/**
 * The same answer for a caller in the guard's form (`AccessCaller`, also the Drive relay's): a signed-in person is
 * himself; an agent is his one person (`soleActingPersonId`); the host itself has none.
 */
export function callerPersonId(caller: Pick<AccessCaller, "type" | "userId" | "onBehalfOf">): string | null {
  if (caller.type === "user") return caller.userId;
  if (caller.type !== "agent") return null;
  return soleActingPersonId(caller.onBehalfOf);
}
