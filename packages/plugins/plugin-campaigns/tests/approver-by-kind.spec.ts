/**
 * Campaigns approvals about his companies (G11, PAR-15255 3.5): the weekly growth approval of a client program goes to the
 * limited person whose company it is; company C's, the company's own work, and any switch but `enforce` keep today's route.
 * The program's owner stands for the person who asked (a session user, an agent key or a run's person): the route does
 * not depend on who asked, so each actor class below gets the same answer.
 */
import { describe, expect, it } from "vitest";
import { CAMPAIGNS_APPROVAL_CLASSES, campaignsGrowthEnv } from "../src/growth-host.js";
import { JAN, OWNER, clientApproverCtx } from "./helpers/client-approver-ctx.js";

const program = (clientRef: string | null, ownerUserId: string | null = null, clientKind: "company" | "contact" = "company") =>
  ({ id: "p1", companyId: "co-1", clientKind: clientRef ? clientKind : null, clientRef, clientName: "Acme", ownerUserId, autopilot: "safe" }) as never;
const REQUESTERS = [["session user", JAN], ["agent key (no person)", null], ["run for the owner", OWNER]] as const;

type Builder = { buildApprovalInput(p: unknown, week: string, lines: string[]): Promise<unknown> };
const approverOf = async (ctx: ReturnType<typeof clientApproverCtx>, p: never) => ((await (campaignsGrowthEnv(ctx) as unknown as Builder).buildApprovalInput(p, "2026-W49", [])) as { approverUserId?: unknown }).approverUserId as string | null | undefined;

describe("Campaigns approval routing", () => {
  it.each(REQUESTERS)("a his kind for his company goes to him (%s)", async (_who, requester) => {
    expect(await approverOf(clientApproverCtx(), program("acme", requester))).toBe(JAN);
  });
  it("the same for company C, and for the company's own work, goes to the owner", async () => {
    expect(await approverOf(clientApproverCtx(), program("other"))).toBeNull();
    expect(await approverOf(clientApproverCtx(), program(null))).toBeNull();
  });
  it("a launch that sends, and any unlisted kind, is the owner's", () => {
    expect(CAMPAIGNS_APPROVAL_CLASSES.owner).toEqual(expect.arrayContaining(["campaign_launch", "request-approval", "approve"]));
    expect(CAMPAIGNS_APPROVAL_CLASSES.his).toEqual(["growth_review"]);
  });
  it.each([["off"], ["report"], [null]] as const)("switch %s: today's route", async (mode) => {
    expect(await approverOf(clientApproverCtx({ mode }), program("acme"))).toBeNull();
  });
});
