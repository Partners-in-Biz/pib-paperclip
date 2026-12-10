/**
 * PAR-17089 (PAR-16697 stage 5): `actingUserIdNow` is the person a `linked` viewer is built for (`viewerFor`), and
 * `canSeeRecord` opens records that person owns or was granted. It comes from the kit's one reader: core still sends
 * a run's person in `onBehalfOf.userId` for a run whose tasks carry someone else, or that it could not class, and that
 * person must not widen the limit.
 */
import { describe, expect, it } from "vitest";
import type { AccessCaller, AccessCheck, HostActingPerson } from "@partnersinbiz/pib-plugin-kit";
import { actingUserIdNow, linkedCompanyIdsNow, withAccessCheck } from "../src/access-scope.js";
import { canSeeRecord } from "../src/domain.js";

const CO = "co-1";
const OWNER = "user-owner";
const LIMITED = "user-limited";

const linked = (caller: AccessCaller): AccessCheck =>
  ({ mode: "enforce", caller, decision: { allowed: true, scope: "linked", companyIds: ["acme"] } }) as unknown as AccessCheck;
const agentRun = (onBehalfOf: HostActingPerson): AccessCaller => ({ type: "agent", userId: null, agentId: "agent-1", runId: "run-1", onBehalfOf });
const sent = (kind: HostActingPerson["kind"], people: string[]): HostActingPerson => ({ userId: OWNER, restricted: false, kind, origin: null, people });

/** The person and the owner's own record, as `viewerFor` and `canSeeRecord` see them inside the guarded call. */
function inside(caller: AccessCaller) {
  return withAccessCheck(linked(caller), () => {
    const userId = actingUserIdNow();
    const viewer = { companyId: CO, userId, agentId: caller.agentId, role: null, linkedCompanyIds: linkedCompanyIdsNow() };
    const ownersRecord = { companyId: CO, ownerUserId: OWNER, assigneeAgentId: null };
    return { userId, seesOwnersRecord: canSeeRecord(viewer as never, ownersRecord as never, [], ["globex"]) };
  });
}

describe("actingUserIdNow: the kit's one reader, not onBehalfOf.userId", () => {
  it("a run with core's person OWNER but only LIMITED on its tasks has no one person; the owner's record stays shut", () => {
    expect(inside(agentRun(sent("person", [LIMITED])))).toEqual({ userId: null, seesOwnersRecord: false });
  });

  it("a run core could not class (none), still carrying OWNER, has no person", () => {
    expect(inside(agentRun(sent("none", [OWNER])))).toEqual({ userId: null, seesOwnersRecord: false });
  });

  it("positive control: a run for OWNER alone is OWNER; a signed-in person is himself", () => {
    expect(inside(agentRun(sent("person", [OWNER])))).toEqual({ userId: OWNER, seesOwnersRecord: true });
    expect(inside({ type: "user", userId: OWNER, agentId: null, runId: null })).toEqual({ userId: OWNER, seesOwnersRecord: true });
  });

  it("outside a guarded call there is no person", () => {
    expect(actingUserIdNow()).toBeNull();
  });
});
