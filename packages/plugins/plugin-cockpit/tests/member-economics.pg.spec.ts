/**
 * Member Economics data (PAR-16299) against a real Postgres: revenue per Account Owner,
 * the closer (first write wins), non-ZAR currencies listed and not summed, two-company
 * isolation, and the owner gate that refuses before any db call.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HANDOFF_EVENTS, PIB_PLUGINS, pluginEvent, rememberClientProjects } from "@partnersinbiz/pib-plugin-kit";
import { recordPayment } from "../src/client-cost.js";
import { MEMBER_ECONOMICS_KEY } from "../src/member-economics.js";
import { NAMESPACE } from "../src/namespace.js";
import { COMPANY, OTHER_COMPANY, embeddedAvailable } from "./helpers/pg.js";
import { startWorlds, type Hybrid } from "./helpers/hybrid.js";

const available = await embeddedAvailable();
const d = available ? describe : describe.skip;
const A = COMPANY;
const NOW = "2026-10-15T12:00:00.000Z";
const daysAgo = (n: number) => new Date(Date.parse(NOW) - n * 86_400_000).toISOString();
const MEMBERS = [
  { principalType: "user", principalId: "u-owner", status: "active", membershipRole: "owner" },
  { principalType: "user", principalId: "u-admin", status: "active", membershipRole: "admin" },
  { principalType: "user", principalId: "u-op", status: "active", membershipRole: "operator" },
  { principalType: "user", principalId: "u-member", status: "active", membershipRole: "member" },
  { principalType: "user", principalId: "u-viewer", status: "active", membershipRole: "viewer" },
  { principalType: "user", principalId: "u-gone", status: "suspended", membershipRole: "member" },
];
type WindowRow = { usage?: { total?: unknown } | null };
const ownerCtx = { actor: { onBehalfOfUserId: "u-owner", onBehalfOfRestricted: false } };

d("member economics (Postgres)", () => {
  let worlds: Awaited<ReturnType<typeof startWorlds>>;
  beforeAll(async () => {
    worlds = await startWorlds();
  }, 120_000);
  afterAll(async () => {
    await worlds?.stop();
  });

  const make = () => worlds.make({ members: MEMBERS }, NOW);
  const read = (w: Hybrid, companyId = A, context: unknown = ownerCtx) => w.dataHandlers.get(MEMBER_ECONOMICS_KEY)!({ companyId }, context) as Promise<any>;
  async function company(w: Hybrid, companyId: string, id: string, ownerUserId: string | null) {
    await w.client.query(`INSERT INTO ${NAMESPACE}.crm_companies (id, company_id, name, updated_at, managers) VALUES ($1, $2, $3, now(), $4::jsonb)`, [id, companyId, `Client ${id}`, ownerUserId ? JSON.stringify({ ownerUserId, managerUserIds: [] }) : null]);
  }
  const pay = (w: Hybrid, companyId: string, key: string, clientRef: string | null, totalMinor: number, currency: string, at: string) =>
    recordPayment(w.ctx, companyId, { key, clientRef, number: key, totalMinor, currency, paidAt: at });
  const won = (w: Hybrid, dealId: string, clientRef: string, ownerUserId: string, firstWin: boolean, wonAt = NOW) =>
    w.fire(pluginEvent(PIB_PLUGINS.crm, HANDOFF_EVENTS.dealWon), { companyId: A, payload: { key: `crm:deal:${dealId}:won`, dealId, title: "T", valueMinor: 100, currency: "ZAR", clientKind: "company", clientRef, clientName: "Client", firstWin, ownerUserId, wonAt } } as never);

  it("member revenue + House equals total paid ZAR; non-ZAR is listed, not summed; closer never changes a total", async () => {
    const w = await make();
    await company(w, A, "c1", "u-owner");
    await company(w, A, "c2", "u-member");
    await company(w, A, "c3", null);
    await company(w, A, "c4", "u-gone");
    await pay(w, A, "i1", "company:c1", 10_000, "ZAR", daysAgo(5));
    await pay(w, A, "i2", "company:c2", 2_500, "zar", daysAgo(10));
    await pay(w, A, "i3", "company:c3", 700, "ZAR", daysAgo(3));
    await pay(w, A, "i4", "company:c4", 300, "ZAR", daysAgo(3));
    await pay(w, A, "i5", "contact:x9", 111, "ZAR", daysAgo(2));
    await pay(w, A, "i6", null, 9, "ZAR", daysAgo(2));
    await pay(w, A, "i7", "company:c1", 5_000, "USD", daysAgo(4));
    await pay(w, A, "i8", "company:c1", 4_000, "ZAR", daysAgo(45));
    await pay(w, A, "i9", "company:c1", 1_000, "ZAR", daysAgo(40));
    const before = await read(w);
    const win = (r: any, key: string) => r.windows.find((x: any) => x.window.key === key);
    const w30 = win(before, "30d");
    const member = (k: string) => w30.members.find((m: any) => m.key === k);
    expect(member("u-owner").zarMinor).toBe(10_000);
    expect(member("u-member").zarMinor).toBe(2_500);
    expect(w30.house.zarMinor).toBe(700 + 300 + 111 + 9);
    expect(w30.members.reduce((s: number, m: any) => s + m.zarMinor, 0) + w30.house.zarMinor).toBe(w30.totalZarMinor);
    expect(w30.totalZarMinor).toBe(10_000 + 2_500 + 700 + 300 + 111 + 9);
    expect(w30.otherCurrencies).toEqual([{ currency: "USD", totalMinor: 5_000, invoices: 1 }]);
    expect(member("u-owner").priorZarMinor).toBe(5_000);
    expect(win(before, "90d").totalZarMinor).toBe(w30.totalZarMinor + 5_000);
    // Closer: u-member closed c1; the owner's total and the grand total do not move.
    await won(w, "d1", "company:c1", "u-member", true);
    const after = await read(w);
    expect(win(after, "30d").totalZarMinor).toBe(w30.totalZarMinor);
    expect(win(after, "30d").members.find((m: any) => m.key === "u-owner").zarMinor).toBe(10_000);
    expect(win(after, "30d").members.find((m: any) => m.key === "u-member").originated).toEqual({ clients: 1, zarMinor: 10_000 });
  });

  it("a second firstWin does not overwrite the closer", async () => {
    const w = await make();
    await won(w, "d1", "company:c1", "u-op", true);
    await won(w, "d2", "company:c1", "u-member", true);
    const rows = (await w.client.query(`SELECT closer_user_id, deal_id FROM ${NAMESPACE}.client_closers`)).rows;
    expect(rows).toEqual([{ closer_user_id: "u-op", deal_id: "d1" }]);
  });

  it("two companies never mix", async () => {
    const w = await make();
    await company(w, A, "c1", "u-owner");
    await company(w, OTHER_COMPANY, "o1", "u-owner");
    await pay(w, A, "i1", "company:c1", 100, "ZAR", daysAgo(1));
    await pay(w, OTHER_COMPANY, "i2", "company:o1", 9_999, "ZAR", daysAgo(1));
    const r = await read(w, A);
    expect(r.windows[0].totalZarMinor).toBe(100);
    expect((await read(w, OTHER_COMPANY)).windows[0].totalZarMinor).toBe(9_999);
  });

  it("owner passes, local-board only if the host sends that id (today it sends null); everyone else gets { allowed: false } with zero db calls", async () => {
    const w = await make();
    expect((await read(w)).allowed).toBe(true);
    expect((await read(w)).windows).toHaveLength(3);
    expect((await read(w, A, { actor: { onBehalfOfUserId: "local-board", onBehalfOfRestricted: false } })).windows).toHaveLength(3);
    const real = w.ctx.db;
    let calls = 0;
    (w.ctx as unknown as { db: unknown }).db = { query: (...a: unknown[]) => (calls++, (real.query as any)(...a)), execute: (...a: unknown[]) => (calls++, (real.execute as any)(...a)) };
    const refused: Array<[string, unknown]> = [
      ["admin", { actor: { onBehalfOfUserId: "u-admin", onBehalfOfRestricted: false } }],
      ["operator", { actor: { onBehalfOfUserId: "u-op", onBehalfOfRestricted: false } }],
      ["member", { actor: { onBehalfOfUserId: "u-member", onBehalfOfRestricted: false } }],
      ["viewer", { actor: { onBehalfOfUserId: "u-viewer", onBehalfOfRestricted: false } }],
      ["restricted owner", { actor: { onBehalfOfUserId: "u-owner", onBehalfOfRestricted: true } }],
      ["agent without a person", { actor: { onBehalfOfUserId: null, onBehalfOfRestricted: false } }],
      ["host sent nothing", { actor: {} }],
      ["no context", undefined],
    ];
    for (const [label, ctx] of refused) await expect(read(w, A, ctx ?? null), label).resolves.toEqual({ allowed: false });
    expect(calls).toBe(0);
  });

  it("reads cost with one byUserProject call per window and none to byUser; a failed read keeps the revenue and says why", async () => {
    const w = await make();
    const calls: Array<Record<string, unknown>> = [];
    let byUserCalls = 0;
    const empty = { activeUserCount: 1, rows: [], team: {} };
    (w.ctx as unknown as { costs: unknown }).costs = {
      byUser: async () => (byUserCalls++, empty),
      byUserProject: async (p: Record<string, unknown>) => (calls.push(p), { members: empty, projects: [], projectPrior: [] }),
    };
    const ok = await read(w);
    expect(calls.map((c) => c.companyId)).toEqual([A, A, A]);
    expect(byUserCalls).toBe(0);
    expect(calls.every((c) => typeof c.from === "string" && typeof c.to === "string")).toBe(true);
    expect(Object.keys(ok.cost).sort()).toEqual(["30d", "90d", "month"]);
    expect(ok.windows.every((x: WindowRow) => x.usage?.total)).toBe(true);
    expect(typeof ok.linksPending).toBe("boolean");
    expect(typeof ok.linksStale).toBe("boolean");
    expect(ok.usdRate).toBeGreaterThan(0);
    expect(ok.costError).toBeNull();
    (w.ctx as unknown as { costs: unknown }).costs = { byUser: async () => empty, byUserProject: async () => { throw new Error("costs.by-user.read is not granted"); } };
    const failed = await read(w);
    expect(failed.cost["30d"]).toBeNull();
    expect(failed.costError).toMatch(/not granted/);
    expect(failed.windows).toHaveLength(3);
    expect(failed.windows.every((x: WindowRow) => x.usage == null)).toBe(true);
  });

  // The registered handler with the real link reader (PAR-20144 review): a map, a failed read, a stale list.
  const cell = (userId: string | null, projectId: string | null) => ({
    userId, projectId, projectName: projectId, eventCount: 1, estimatedEventCount: 0, unpricedEventCount: 0, costCents: 100, costCentsExact: "100",
    inputTokens: 10, cachedInputTokens: 0, outputTokens: 0, runCount: 1, notionalCents: 0, notionalCentsExact: "0", notionalUnpricedRunCount: 0,
  });
  const costsWith = (w: Hybrid) => {
    const row = { userId: "u-owner", userName: "Owner", userImage: null, eventCount: 1, estimatedEventCount: 0, unpricedEventCount: 0, costCents: 100, costCentsExact: "100", inputTokens: 10, cachedInputTokens: 0, outputTokens: 0, runCount: 1, notionalCents: 0, notionalUnpricedRunCount: 0, externalCostCents: 0, externalEstimatedCents: 0, externalByBiller: [], totalBilledCents: 100, shareOfBilledPct: 0, shareOfTokensPct: 0, prevPeriodBilledCents: null };
    const members = { activeUserCount: 1, rows: [row], team: {} };
    (w.ctx as unknown as { costs: unknown }).costs = { byUserProject: async () => ({ members, projects: [cell("u-owner", "p1"), cell("u-owner", "p9")], projectPrior: [] }) };
  };
  const link = (w: Hybrid, id: string, projectIds: string[]) => rememberClientProjects(w.ctx as never, A, { clientKind: "company", clientRef: id, projectIds, updatedAt: NOW });
  const failLinkReads = (w: Hybrid) => {
    const state = w.ctx.state as unknown as { get: (...a: unknown[]) => Promise<unknown> };
    const real = state.get.bind(state);
    state.get = async (...a: unknown[]) => {
      if (String((a[0] as { stateKey?: string })?.stateKey).startsWith("client-projects:")) throw new Error("state down");
      return real(...a);
    };
  };
  type UsageRead = { linksPending: boolean; linksStale: boolean; windows: Array<{ usage: { byCompany: { clients: Array<{ clientRef: string }> } | null; byProject: Array<{ projectId: string | null; clientRef: string | null }> }; members: Array<{ key: string; usageSplit?: unknown }> }> };

  it("a linked project reads as that client through the handler: links not pending, company row and clientRef set", async () => {
    const w = await make();
    await company(w, A, "c1", "u-owner");
    await link(w, "c1", ["p1"]);
    costsWith(w);
    const r = (await read(w)) as UsageRead;
    expect([r.linksPending, r.linksStale]).toEqual([false, false]);
    const u = r.windows[0]!.usage;
    expect(u.byProject.find((p) => p.projectId === "p1")!.clientRef).toBe("company:c1");
    expect(u.byProject.find((p) => p.projectId === "p9")!.clientRef).toBeNull();
    expect(u.byCompany!.clients.map((c) => c.clientRef)).toEqual(["company:c1"]);
    expect(r.windows[0]!.members.find((m) => m.key === "u-owner")!.usageSplit).toBeTruthy();
  });

  it("a failed link read is pending through the handler: no company view, no split, no project reads as a client", async () => {
    const w = await make();
    await company(w, A, "c1", "u-owner");
    await link(w, "c1", ["p1"]);
    costsWith(w);
    failLinkReads(w);
    const r = (await read(w)) as UsageRead;
    expect(r.linksPending).toBe(true);
    for (const win of r.windows) {
      expect(win.usage.byCompany).toBeNull();
      expect(win.members.every((m) => m.usageSplit == null)).toBe(true);
      expect(win.usage.byProject.every((p) => p.clientRef === null)).toBe(true);
    }
  });

  it("an expired list whose re-read fails is stale, not pending, through the handler", async () => {
    const w = await make();
    await company(w, A, "c1", "u-owner");
    await link(w, "c1", ["p1"]);
    costsWith(w);
    expect(((await read(w)) as UsageRead).linksPending).toBe(false);
    w.clock.set("2026-10-15T14:00:00.000Z");
    failLinkReads(w);
    const r = (await read(w)) as UsageRead;
    expect([r.linksPending, r.linksStale]).toEqual([false, true]);
    expect(r.windows[0]!.usage.byProject.find((p) => p.projectId === "p1")!.clientRef).toBe("company:c1");
  });

  it("a link reader that throws (its client list read fails) is pending, never an empty map", async () => {
    const w = await make();
    await company(w, A, "c1", "u-owner");
    costsWith(w);
    const real = w.ctx.db;
    let companyReads = 0;
    // The first crm_companies read is the report's own; the second is the link reader's.
    (w.ctx as unknown as { db: unknown }).db = {
      query: (sql: string, ...rest: unknown[]) => {
        if (/crm_companies/.test(sql) && ++companyReads === 2) throw new Error("db down");
        return (real.query as any)(sql, ...rest);
      },
      execute: (...a: unknown[]) => (real.execute as any)(...a),
    };
    const r = (await read(w)) as UsageRead;
    expect(companyReads).toBe(2);
    expect(r.linksPending).toBe(true);
    expect(r.windows[0]!.usage.byCompany).toBeNull();
  });
});
