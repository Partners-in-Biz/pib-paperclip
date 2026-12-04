/**
 * The Member Economics owner gate with the context the real host builds (PAR-16398). For a signed-in
 * board user core sends `{ onBehalfOfUserId: <session user id>, onBehalfOfRestricted }`
 * (server pluginActingPersonForActor) and the SDK hands the handler `Object.freeze({ actor:
 * Object.freeze(...) })` (worker-rpc-host dataContextFromParams). A refusal is a normal
 * `{ allowed: false }` answer: a thrown error became a 502 that the page retried on "Loading".
 */
import { describe, expect, it } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { memberEconomicsData } from "../src/member-economics.js";

const COMPANY = "11111111-2222-4333-8444-555555555555";
const OWNER = "OwnerSessionUserId0000000000000a";
const ADMIN = "AdminSessionUserId0000000000000b";
const OPERATOR = "OperatorSessionUserId00000000000c";
const NOW = new Date("2026-12-04T05:16:45.000Z");

/** The live membership rows' shape (`access.members.list`), one owner, one admin, one operator. */
const MEMBERS = [
  { id: "m1", companyId: COMPANY, principalType: "user", principalId: OWNER, status: "active", membershipRole: "owner", grants: [] },
  { id: "m2", companyId: COMPANY, principalType: "user", principalId: ADMIN, status: "active", membershipRole: "admin", grants: [] },
  { id: "m3", companyId: COMPANY, principalType: "user", principalId: OPERATOR, status: "active", membershipRole: "operator", grants: [] },
];

/** Exactly what the SDK passes as the handler's second argument. */
const hostContext = (onBehalfOfUserId: string | null, onBehalfOfRestricted = false) =>
  Object.freeze({ actor: Object.freeze({ onBehalfOfUserId, onBehalfOfRestricted }) });

function stubCtx() {
  const reads = { members: 0, db: 0, costs: 0 };
  const ctx = {
    access: { members: { list: async () => (reads.members++, MEMBERS) } },
    db: {
      query: async () => (reads.db++, []),
      execute: async () => (reads.db++, { rowCount: 0 }),
    },
    costs: { byUser: async () => (reads.costs++, { rows: [] }) },
  } as unknown as PluginContext;
  return { ctx, reads };
}

describe("member economics owner gate, host-shaped context (PAR-16398)", () => {
  it("passes the owner signed in as himself and returns the report", async () => {
    const { ctx, reads } = stubCtx();
    const answer = await memberEconomicsData(ctx, COMPANY, hostContext(OWNER).actor, NOW);
    expect(answer.allowed).toBe(true);
    expect(answer).toHaveProperty("windows");
    expect(reads.db).toBeGreaterThan(0);
  });

  it.each([
    ["admin (the account the live 502 came from)", hostContext(ADMIN)],
    ["operator", hostContext(OPERATOR)],
    ["restricted owner", hostContext(OWNER, true)],
    ["agent or local board without a person", hostContext(null)],
    ["a host that sent no person", Object.freeze({ actor: Object.freeze({}) })],
    ["someone outside the company", hostContext("not-a-member")],
  ])("answers { allowed: false } for %s and reads nothing but the member list", async (_label, context) => {
    const { ctx, reads } = stubCtx();
    await expect(memberEconomicsData(ctx, COMPANY, context.actor, NOW)).resolves.toEqual({ allowed: false });
    expect(reads.db).toBe(0);
    expect(reads.costs).toBe(0);
  });

  it("answers { allowed: false } without a company", async () => {
    const { ctx, reads } = stubCtx();
    await expect(memberEconomicsData(ctx, "", hostContext(OWNER).actor, NOW)).resolves.toEqual({ allowed: false });
    expect(reads.members).toBe(0);
  });

  it("a failed member read is still an error, never a silent refusal", async () => {
    const { ctx } = stubCtx();
    (ctx.access.members as { list: unknown }).list = async () => { throw new Error("access.members.read is not granted"); };
    await expect(memberEconomicsData(ctx, COMPANY, hostContext(OWNER).actor, NOW)).rejects.toThrow(/not granted/);
  });
});
