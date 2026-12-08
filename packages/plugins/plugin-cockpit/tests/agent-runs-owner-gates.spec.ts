/**
 * PAR-16697 stage 3a: from this kit on, proven system work passes the guard with full access, `ADMIN_ONLY` included.
 * Member Economics and Watch live keep their own owner gates behind the guard, so neither opens to an agent run:
 * not to a system run with nobody on its tasks, and not to a member's run. These tests pin that on the real worker
 * under `enforce`, with the caller fields core sends since stage 1c (kind, origin, people).
 */
import type { PluginApiRequestInput } from "@paperclipai/plugin-sdk";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { accessCompanyScope, PERMISSION_DENIED } from "@partnersinbiz/pib-plugin-kit";
import { describe, expect, it } from "vitest";
import { BROWSER_LIVE_REFUSAL } from "../src/browser-live.js";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";

const OWNER_CO = "c1700000-0000-4000-8000-000000000001";
const OWNER = "c1700000-0000-4000-8000-000000000011";
const MEMBER = "c1700000-0000-4000-8000-000000000013";
const AGENT = "c1700000-0000-4000-8000-000000000021";
const RUN = "c1700000-0000-4000-8000-000000000031";

/** What core sends for a run: proven system work with nobody on its tasks, or a run with the member on its task. */
const SYSTEM_RUN = { onBehalfOfUserId: null, onBehalfOfRestricted: false, onBehalfOfKind: "agent_service" as const, onBehalfOfOrigin: "routine_schedule", onBehalfOfPeople: [] };
const MEMBER_RUN = { onBehalfOfUserId: MEMBER, onBehalfOfRestricted: false, onBehalfOfKind: "person" as const, onBehalfOfOrigin: null, onBehalfOfPeople: [MEMBER] };
const RUNS = [["system run", SYSTEM_RUN], ["member's run", MEMBER_RUN]] as const;

async function cockpit() {
  const harness = createTestHarness({ manifest, config: { browserLive: "view" } });
  const at = new Date().toISOString();
  const member = (userId: string, role: string) => ({ id: `m-${userId}`, companyId: OWNER_CO, principalType: "user" as const, principalId: userId, status: "active" as const, membershipRole: role, grants: [], createdAt: at, updatedAt: at });
  harness.seed({
    companies: [{ id: OWNER_CO, name: "Partners in Biz", issuePrefix: "PAR" } as never],
    accessMembers: [member(OWNER, "owner"), member(MEMBER, "member")],
  });
  await plugin.definition.setup(harness.ctx);
  await harness.ctx.state.set(accessCompanyScope(OWNER_CO), { mode: "enforce", rev: 1, userIds: [], receivedAt: at });
  const route = (query: Record<string, string>, actor: Record<string, unknown>) =>
    plugin.definition.onApiRequest!({
      routeKey: "browser-live", method: "GET", path: "/browser/live", params: {}, query: { companyId: OWNER_CO, ...query }, body: null,
      actor: actor as unknown as PluginApiRequestInput["actor"], companyId: OWNER_CO, headers: {},
    });
  return { harness, route };
}

describe("Member Economics under enforce: refused to agent runs", () => {
  it.each(RUNS)("%s: { allowed: false }, nothing read", async (_label, run) => {
    const { harness } = await cockpit();
    expect(await harness.getData("member-economics", { companyId: OWNER_CO }, { actor: run })).toEqual({ allowed: false });
  });
});

describe("Watch live under enforce: refused to agent runs", () => {
  it("system run: the guard lets it through (ADMIN_ONLY), the ticket's own person check refuses it", async () => {
    const { harness } = await cockpit();
    await expect(
      harness.performAction("browser.live.ticket", { mode: "view" }, { companyId: OWNER_CO, actor: { type: "agent", agentId: AGENT, runId: RUN, ...SYSTEM_RUN } }),
    ).rejects.toThrow("Only a signed-in person can watch the live browser");
  });

  it("member's run: the guard refuses the ticket (ADMIN_ONLY)", async () => {
    const { harness } = await cockpit();
    const answer = await harness.performAction("browser.live.ticket", { mode: "view" }, { companyId: OWNER_CO, actor: { type: "agent", agentId: AGENT, runId: RUN, ...MEMBER_RUN } });
    expect(answer).toMatchObject({ ok: false, refused: true, code: PERMISSION_DENIED });
  });

  it.each(RUNS)("%s: cannot redeem even the owner's live ticket on the websocket route", async (_label, run) => {
    const { harness, route } = await cockpit();
    const { ticket } = await harness.performAction<{ ticket: string }>("browser.live.ticket", { mode: "view" }, { companyId: OWNER_CO, actor: { type: "user", userId: OWNER } });
    const answer = await route({ ticket }, { actorType: "agent", actorId: AGENT, agentId: AGENT, runId: RUN, ...run });
    expect(answer).not.toHaveProperty("websocket");
    expect([BROWSER_LIVE_REFUSAL.status, 403]).toContain((answer as { status: number }).status);
  });
});
