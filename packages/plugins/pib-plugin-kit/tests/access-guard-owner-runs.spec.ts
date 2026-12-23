/**
 * PAR-19884: an agent run working for the owner was refused on SEO and Cockpit tools. Root cause: core sent a
 * second person on the run's list (a Client manager carried in from another task), and the guard judges every
 * person on the list (PAR-16697 "Target design" 4). These tests pin both halves:
 * - a run with only the owner on its list passes the SEO and Cockpit rows (scope all);
 * - the owner plus a Client manager is still judged as the Client manager (no new access rule), and the tool
 *   refusal now names that other person, so nobody reads it as the owner being limited;
 * - a limited member's own run, and a non-scopable row under `linked`, still refuse (PAR-12576, PAR-15255 3.4).
 */
import { describe, expect, it } from "vitest";
import type { PluginContext, ToolResult } from "@paperclipai/plugin-sdk";
import { createAccessGuard, toolRefusalText, type AccessCheck, type AccessTable } from "../src/access/guard.js";

const CO = "11111111-1111-4111-8111-111111111111";
const AGENT = "22222222-2222-4222-8222-222222222222";
const RUN = "33333333-3333-4333-8333-333333333333";
const OWNER = "owner-peet";
const CM = "client-manager-stean";

// The real rows, copied: plugin-seo/src/access-table.ts (`list-backlinks` is `work("view")`, scoped by own-rules) and
// plugin-cockpit/src/access-table.ts (`tool:memory-recall` is `dashboards("view")`, not scoped).
const SEO_TABLE: AccessTable = {
  "tool:list-backlinks": { resource: "seo.work", action: "view", scoped: true },
  "tool:update-settings": { resource: "seo.settings", action: "edit" },
};
const COCKPIT_TABLE: AccessTable = {
  "tool:memory-recall": { resource: "cockpit.dashboards", action: "view" },
};
// The live grant on 15 Dec 2026: preset clientManager (scope linked), Cockpit and Mailbox keys added, no companies.
const CLIENT_MANAGER_GRANT = {
  preset: "clientManager",
  allow: ["cockpit.dashboards:view", "cockpit.dashboards:export", "seo.settings:edit"],
  linkedCompanyIds: [],
};

function fake(pluginKey: string, table: AccessTable) {
  const state = new Map<string, unknown>([["company", { mode: "enforce", rev: 1, userIds: [CM], receivedAt: new Date().toISOString() }]]);
  const members = [
    { principalType: "user", principalId: OWNER, status: "active", membershipRole: "owner" },
    { principalType: "user", principalId: CM, status: "active", membershipRole: "operator" },
  ];
  state.set(`u:${CM}`, CLIENT_MANAGER_GRANT);
  const tools = new Map<string, (p: unknown, r: unknown) => Promise<ToolResult>>();
  const ctx = {
    state: { get: async (s: { stateKey: string }) => state.get(s.stateKey) ?? null },
    access: { members: { list: async () => members } },
    events: { on: () => undefined, emit: async () => undefined },
    actions: { register: () => undefined },
    tools: { register: (k: string, _d: unknown, h: (p: unknown, r: unknown) => Promise<ToolResult>) => void tools.set(k, h) },
    logger: { info: () => undefined },
  } as unknown as PluginContext;
  const seen: AccessCheck[] = [];
  // The Client manager manages no CRM company: his own-companies list is empty, as live.
  const guard = createAccessGuard(ctx, { pluginKey, table, linkedCompanies: async () => [] });
  for (const key of Object.keys(table)) {
    const name = key.slice("tool:".length);
    guard.tool(name, { displayName: name, description: name, parametersSchema: { type: "object" } }, async (_p, _r, check) => (seen.push(check), { content: name }));
  }
  const call = (name: string, people: string[], userId: string | null = OWNER) =>
    tools.get(name)!({}, {
      agentId: AGENT, runId: RUN, companyId: CO, projectId: "",
      onBehalfOfUserId: userId, onBehalfOfRestricted: false, onBehalfOfKind: "person", onBehalfOfOrigin: null, onBehalfOfPeople: people,
    });
  return { call, seen };
}

describe("an owner's agent run on SEO and Cockpit tools (PAR-19884)", () => {
  it("only the owner on the run's list: seo list-backlinks and cockpit memory-recall pass with scope all", async () => {
    const seo = fake("partnersinbiz.seo", SEO_TABLE);
    expect(await seo.call("list-backlinks", [OWNER])).toEqual({ content: "list-backlinks" });
    expect(seo.seen.at(-1)?.decision).toEqual({ allowed: true, scope: "all" });
    const cockpit = fake("partnersinbiz.cockpit", COCKPIT_TABLE);
    expect(await cockpit.call("memory-recall", [OWNER])).toEqual({ content: "memory-recall" });
    expect(cockpit.seen.at(-1)?.decision).toEqual({ allowed: true, scope: "all" });
  });

  it("owner plus a Client manager is judged as the Client manager: seo carries his empty company list, cockpit refuses and names him", async () => {
    const seo = fake("partnersinbiz.seo", SEO_TABLE);
    expect(await seo.call("list-backlinks", [OWNER, CM])).toEqual({ content: "list-backlinks" });
    // The handler then answers "not found among your companies" for any sprint: what the live run saw.
    expect(seo.seen.at(-1)?.decision).toEqual({ allowed: true, scope: "linked", companyIds: [] });

    const cockpit = fake("partnersinbiz.cockpit", COCKPIT_TABLE);
    const out = await cockpit.call("memory-recall", [OWNER, CM]);
    expect(out.error).toBe(
      `Access refused: another person on this run's tasks (user ${CM}) is limited to their own companies, and this tool does not support that yet. It needs a plugin change. An owner can take the task over to remove him from it.`,
    );
    expect(cockpit.seen).toEqual([]);
  });

  it("a Client manager's own run is still refused, and the text says the run's person", async () => {
    const cockpit = fake("partnersinbiz.cockpit", COCKPIT_TABLE);
    const out = await cockpit.call("memory-recall", [CM], CM);
    expect(out.error).toBe("Access refused: the person this run works for is limited to their own companies, and this tool does not support that yet. It needs a plugin change.");
  });

  it("a non-scopable row under linked is refused for the Client manager, also next to the owner", async () => {
    const seo = fake("partnersinbiz.seo", SEO_TABLE);
    for (const people of [[CM], [OWNER, CM]]) {
      const out = await seo.call("update-settings", people, people[0]);
      expect(out.error).toContain("This item is company-wide and is not open under own companies");
      // Every other refusal keeps its text (PAR-23029).
      expect(out.error).toContain("in Setup under People");
    }
    expect(seo.seen).toEqual([]);
  });
});

describe("toolRefusalText", () => {
  it("names the other person only when the host sent a list and the refused person is not the run's person", () => {
    const caller = (userId: string | null, people?: string[]) => ({
      type: "agent" as const, userId: null, agentId: AGENT, runId: RUN,
      onBehalfOf: { userId, restricted: false, kind: "person" as const, ...(people ? { people } : {}) },
    });
    expect(toolRefusalText({ refused: "x", userId: CM }, caller(OWNER, [OWNER, CM]))).toContain(`another person on this run's tasks (user ${CM})`);
    expect(toolRefusalText({ refused: "x", userId: CM }, caller(CM, [CM]))).toContain("the person this run works for");
    expect(toolRefusalText({ refused: "x", userId: null }, caller(OWNER, [OWNER]))).toContain("the person this run works for");
    expect(toolRefusalText({ refused: "x", userId: CM }, caller(OWNER))).toContain("the person this run works for");
  });
});
