/**
 * Social approvals about his companies (G11, PAR-15255 3.5), driven through the shipped paths: the growth service's
 * `proposeExperiment` (the kit service, which builds its approval with `wrapKitEnv.buildApprovalInput`) and that builder with its port
 * directly (service.ts `announce` is unused code and was left alone), asserting the assignee of the issue the
 * host receives. The actor shapes are the GrowthActor Social's guard builds for a person's session, an agent key with no
 * person and a run for the owner. The server's HTTP auth middleware is not reachable from a plugin test: T10 covers it.
 */
import { describe, expect, it } from "vitest";
import { copyClientApproverUserId } from "@partnersinbiz/pib-plugin-kit";
import { NAMESPACE } from "../src/namespace.js";
import { SOCIAL_APPROVAL_CLASSES, wrapKitEnvWithConfig } from "../src/growth/host.js";
import { proposeExperiment, type GrowthActor, type GrowthEnv } from "../src/growth/service.js";
import { fakeCtx, TEST_UI_BASE } from "./helpers.js";
import { memoryStore } from "./memory-store.js";
import { JAN, OWNER, approvalHost, clientApproverCtx } from "./helpers/client-approver-ctx.js";

const T = (name: string) => `${NAMESPACE}.${name}`;
const proposal = { hypothesis: "A question lifts replies", hypothesisType: "hook:question", variable: "Opening line", arms: [{ key: "control", description: "statement" }, { key: "variant", description: "question" }] };
const ACTORS: Array<[string, GrowthActor]> = [
  ["session user", { companyId: "co-1", userId: "user-session", agentId: null, isAgent: false }],
  ["agent key, no person", { companyId: "co-1", userId: null, agentId: "agent-1", isAgent: true }],
  ["run for the owner", { companyId: "co-1", userId: OWNER, agentId: "agent-1", isAgent: true }],
];
const MANAGERS: Record<string, string> = { acme: JAN, other: OWNER };

function world(options: Parameters<typeof approvalHost>[1] & { linked?: boolean } = {}) {
  const { store } = memoryStore();
  const config = { publicBaseUrl: "https://paperclip.test", timezone: "Africa/Johannesburg" };
  const host = approvalHost({}, options);
  const hostCtx = host.ctx as unknown as { state: { get: (k: unknown) => Promise<unknown> } };
  const ctx = fakeCtx(
    {
      ...(host.ctx as unknown as Record<string, unknown>),
      config: { get: async () => config },
      projects: { managed: { get: async () => ({ projectId: "proj-social" }) } },
      state: { get: async (key: { stateKey?: string }) => (key.stateKey === "plugin-ui-base" ? TEST_UI_BASE : options.linked && key.stateKey === "client-projects:company:acme" ? { projectIds: ["proj-acme"], updatedAt: "2026-12-01T00:00:00.000Z" } : hostCtx.state.get(key)), set: async () => undefined, delete: async () => undefined },
    },
    {
      queryResult: (sql, params) => {
        if (sql.includes("AS owner")) return MANAGERS[String(params[1])] ? [{ owner: MANAGERS[String(params[1])], managers: [] }] : [];
        if (sql.includes("managers->>'ownerUserId' = $2")) return Object.entries(MANAGERS).filter(([, user]) => user === params[1]).map(([id]) => ({ id }));
        if (sql.includes(T("crm_contacts"))) return params[1] === "ada" ? [{ account_ids: ["acme"] }] : [];
        if (sql.includes(T("crm_companies")) && MANAGERS[String(params[1])]) return [{ id: params[1], name: String(params[1]), domain: null, lifecycle: "customer" }];
        return [];
      },
    },
  );
  const env: GrowthEnv = { ctx, store, now: () => new Date() };
  const run = async (actor: GrowthActor, client: string | null) => {
    const before = host.created.length;
    await proposeExperiment(env, actor, { ...proposal, ...(client ? { client } : {}) });
    return host.created.slice(before).map((i) => i.assigneeUserId ?? null);
  };
  const viaKit = async (actor: GrowthActor, client: string | null) => {
    const before = host.created.length;
    const wrapped = await wrapKitEnvWithConfig(env, "co-1");
    const input = await wrapped.buildApprovalInput({ companyId: "co-1", clientKind: client ? "company" : null, clientRef: client, ownerUserId: null, id: "p1", clientName: client }, "2026-W49", [], client ? { kind: "company", id: client } : null);
    await wrapped.issuePort("co-1").createApproval(input);
    return host.created.slice(before).map((i) => i.assigneeUserId ?? null);
  };
  const issueFor = async (client: string | null) => {
    await viaKit(ACTORS[0]![1], client);
    return host.created[host.created.length - 1]!;
  };
  return { run, viaKit, issueFor, created: host.created };
}

describe("Social weekly growth approval", () => {
  for (const [label, actor] of ACTORS) {
    it(`propose-experiment: his company goes to him, company C and own work to the owner (${label})`, async () => {
      expect(await world().run(actor, "company:acme")).toEqual([JAN]);
      expect(await world().run(actor, "company:other")).toEqual([OWNER]);
      expect(await world().run(actor, null)).toEqual([OWNER]);
    });
    it(`host builder: the same through buildApprovalInput and the approval port (${label})`, async () => {
      expect(await world().viaKit(actor, "acme")).toEqual([JAN]);
      expect(await world().viaKit(actor, "other")).toEqual([OWNER]);
      expect(await world().viaKit(actor, null)).toEqual([OWNER]);
    });
  }

  it.each([["off"], ["report"], [null]] as const)("switch %s: the usual person, as today (propose-experiment and the host builder)", async (mode) => {
    expect(await world({ mode }).run(ACTORS[0]![1], "company:acme")).toEqual([OWNER]);
    expect(await world({ mode }).viaKit(ACTORS[0]![1], "acme")).toEqual([OWNER]);
  });

  it("a manager the host refuses falls back to the usual person (propose-experiment and the host builder)", async () => {
    expect(await world({ refuse: [JAN] }).run(ACTORS[0]![1], "company:acme")).toEqual([OWNER]);
    expect(await world({ refuse: [JAN] }).viaKit(ACTORS[0]![1], "acme")).toEqual([OWNER]);
  });

  it("his linked Social project: he is the responsible person (systemOpened)", async () => {
    expect(await world({ linked: true }).issueFor("acme")).toMatchObject({ projectId: "proj-acme", assigneeUserId: JAN, responsibleUserId: JAN, systemOpened: true });
  });

  it("no link (shared Social project): no responsible override", async () => {
    const issue = await world().issueFor("acme");
    expect(issue).toMatchObject({ projectId: "proj-social", assigneeUserId: JAN });
    expect(issue.responsibleUserId).not.toBe(JAN);
  });

  it("own-company program: unchanged, even when a link exists for a client", async () => {
    const issue = await world({ linked: true }).issueFor(null);
    expect(issue).toMatchObject({ projectId: "proj-social", assigneeUserId: OWNER });
    expect(issue.responsibleUserId).not.toBe(JAN);
  });

  it("linked project, host refuses him: the retried input has no responsibleUserId/systemOpened for him", async () => {
    const w = world({ linked: true, refuse: [JAN] });
    const issue = await w.issueFor("acme");
    expect(issue).toMatchObject({ projectId: "proj-acme", assigneeUserId: OWNER });
    expect(issue.responsibleUserId).not.toBe(JAN);
  });

  it("an admin who manages the company keeps the usual person", async () => {
    expect(await world({ jan: { role: "admin" } }).run(ACTORS[0]![1], "company:acme")).toEqual([OWNER]);
  });
});

describe("Social kind classes, every kind of the real table", () => {
  const ask = (kind: string) => copyClientApproverUserId(clientApproverCtx(), "plugin_x", { companyId: "co-1", kind, classes: SOCIAL_APPROVAL_CLASSES, scope: { kind: "company", id: "acme" } });
  it.each(SOCIAL_APPROVAL_CLASSES.his.map((k) => [k]))("his kind %s about his company goes to him", async (kind) => {
    expect(await ask(kind)).toBe(JAN);
  });
  it.each([...SOCIAL_APPROVAL_CLASSES.owner, "never-listed-kind"].map((k) => [k]))("owner or unlisted kind %s goes to the owner", async (kind) => {
    expect(await ask(kind)).toBeNull();
  });
});
