/**
 * Member Economics usage views (PAR-20144, plan rev 3 Approach 3): byProject, byCompany and the per-member
 * usageSplit all come from one byUserProject result per window, and the identities hold exactly.
 */
import { describe, expect, it } from "vitest";
import { buildMemberEconomics, type MemberEconomicsInput, type UsageTotals, type WindowKey } from "../src/member-economics-model.js";

const NOW = new Date("2026-10-15T12:00:00.000Z");
const KEYS: WindowKey[] = ["30d", "month", "90d"];

const cell = (userId: string | null, projectId: string | null, n: number) => ({
  userId, projectId, projectName: projectId ? `Project ${projectId}` : null,
  eventCount: n, estimatedEventCount: 0, unpricedEventCount: 0,
  costCents: n * 100, costCentsExact: String(n * 100),
  inputTokens: n * 10, cachedInputTokens: n * 5, outputTokens: n * 2, runCount: n, notionalCents: n * 7, notionalCentsExact: String(n * 7), notionalUnpricedRunCount: 0,
});
const memberRow = (userId: string | null, cells: ReturnType<typeof cell>[], external = 0) => {
  const sum = (f: (c: ReturnType<typeof cell>) => number) => cells.filter((c) => c.userId === userId).reduce((s, c) => s + f(c), 0);
  return {
    userId, userName: userId, userImage: null, eventCount: sum((c) => c.eventCount), estimatedEventCount: 0, unpricedEventCount: 0,
    costCents: sum((c) => c.costCents), costCentsExact: String(sum((c) => c.costCents)),
    inputTokens: sum((c) => c.inputTokens), cachedInputTokens: sum((c) => c.cachedInputTokens), outputTokens: sum((c) => c.outputTokens),
    runCount: sum((c) => c.runCount), notionalCents: sum((c) => c.notionalCents), notionalUnpricedRunCount: 0,
    externalCostCents: external, externalEstimatedCents: 0, externalByBiller: [], totalBilledCents: sum((c) => c.costCents) + external,
    shareOfBilledPct: 0, shareOfTokensPct: 0, prevPeriodBilledCents: null,
  };
};

// Members: u-owner (active), u-ana (active), u-idle (active, no usage). u-gone owns c3 but is no longer a member.
const MEMBERS = [{ userId: "u-owner", role: "owner" }, { userId: "u-ana", role: "member" }, { userId: "u-idle", role: "member" }];
const CLIENTS = [
  { clientRef: "company:c1", name: "Client One", ownerUserId: "u-owner" },
  { clientRef: "company:c2", name: "Client Two", ownerUserId: "u-ana" },
  { clientRef: "company:c3", name: "Client Gone Owner", ownerUserId: "u-gone" },
  { clientRef: "company:c4", name: "No Owner", ownerUserId: null },
  { clientRef: "contact:k1", name: "A Contact", ownerUserId: "u-owner" },
];
const CELLS = [
  cell("u-owner", "p1", 4), cell("u-owner", "p2", 3), cell("u-owner", "p-orphan", 2), cell("u-owner", null, 1),
  cell("u-ana", "p1", 2), cell("u-ana", "p3", 5), cell("u-ana", "p4", 1),
  cell("u-gone", "p3", 2), cell("u-gone", "p5", 1),
  cell(null, "p1", 1), cell(null, null, 2),
];
const report = (cells = CELLS, external = 50) => ({
  members: {
    activeUserCount: 3,
    rows: [...["u-owner", "u-ana", "u-idle", "u-gone"].map((u, i) => memberRow(u, cells, i === 0 ? external : 0)), memberRow(null, cells)],
    team: {} as never,
  },
  projects: cells,
  projectPrior: [{ projectId: "p1", projectName: "Project p1", costCents: 300, costCentsExact: "300" }, { projectId: null, projectName: null, costCents: 50, costCentsExact: "50" }],
});
// p1, p2 -> c1; p3 -> c2 and c3 (first by id wins: c2 here); p4 -> contact-less deleted company (not in CLIENTS); p5 -> c3; p-orphan unlinked.
const LINKS = new Map([["p1", "company:c1"], ["p2", "company:c1"], ["p3", "company:c2"], ["p5", "company:c3"], ["p4", "company:deleted"]]);

function build(over: Partial<MemberEconomicsInput> = {}, cells = CELLS, links: { pending: boolean; stale: boolean } = { pending: false, stale: false }) {
  const usage = Object.fromEntries(KEYS.map((k) => [k, report(cells)]));
  const payments = Object.fromEntries(
    KEYS.map((k) => [k, { current: [
      { clientRef: "company:c1", currency: "ZAR", totalMinor: 10_000, invoices: 1 },
      { clientRef: "company:c2", currency: "ZAR", totalMinor: 2_500, invoices: 1 },
      { clientRef: "company:deleted", currency: "ZAR", totalMinor: 700, invoices: 1 },
      { clientRef: "contact:k1", currency: "ZAR", totalMinor: 111, invoices: 1 },
    ], prior: [] }]),
  ) as unknown as MemberEconomicsInput["payments"];
  return buildMemberEconomics({ now: NOW, members: MEMBERS, clients: CLIENTS, closers: {}, payments, usage: usage as never, links: { map: LINKS, ...links }, ...over });
}
const sum = (list: UsageTotals[], f: keyof UsageTotals) => list.reduce((s, u) => s + u[f], 0);
const FIELDS: Array<keyof UsageTotals> = ["billedCents", "tokens", "runs", "notionalCents"];
const win = (r: ReturnType<typeof build>) => r.windows[0]!;

describe("member economics usage views: identities", () => {
  const r = build();
  const u = win(r).usage!;
  const rep = report();

  it("per person, the project cells equal the members row; per member the four usageSplit buckets equal it too", () => {
    for (const row of rep.members.rows) {
      const bucket = win(r).members.find((m) => m.key === row.userId);
      if (!bucket) continue;
      const s = bucket.usageSplit!;
      const parts = [s.managedClients, s.otherClients, s.noClient, s.noProject];
      expect(sum(parts, "billedCents")).toBe(row.costCents);
      expect(sum(parts, "tokens")).toBe(row.inputTokens + row.cachedInputTokens + row.outputTokens);
      expect(sum(parts, "runs")).toBe(row.runCount);
      expect(sum(parts, "notionalCents")).toBe(row.notionalCents);
    }
  });

  it("company rows + No client + No project = project rows = members + Unattributed + former members, exactly", () => {
    const company = u.byCompany!;
    for (const f of FIELDS) {
      const projects = sum(u.byProject.map((p) => p.usage), f);
      expect(sum([...company.clients.map((c) => c.usage), company.noClient, company.noProject], f), f).toBe(projects);
      expect(u.total[f], f).toBe(projects);
      const fieldOf = (row: (typeof rep.members.rows)[number]) => (f === "billedCents" ? row.costCents : f === "tokens" ? row.inputTokens + row.cachedInputTokens + row.outputTokens : f === "runs" ? row.runCount : row.notionalCents);
      const people = rep.members.rows.reduce((s, row) => s + fieldOf(row), 0);
      expect(projects, f).toBe(people);
      expect(sum([u.unattributedUsage, u.formerUsage, ...win(r).members.map((m) => m.usageSplit!.managedClients), ...win(r).members.map((m) => m.usageSplit!.otherClients), ...win(r).members.map((m) => m.usageSplit!.noClient), ...win(r).members.map((m) => m.usageSplit!.noProject)], f), f).toBe(projects);
    }
  });

  it("billed: projects + External no project cut = members' billed + Unattributed", () => {
    const members = rep.members.rows.reduce((s, row) => s + row.totalBilledCents, 0);
    expect(u.total.billedCents + u.externalNoProjectCents).toBe(members);
  });

  it("revenue is Members + House and never split per project", () => {
    const w = win(r);
    expect(w.members.reduce((s, m) => s + m.zarMinor, 0) + w.house.zarMinor).toBe(w.totalZarMinor);
    expect(w.totalZarMinor).toBe(10_000 + 2_500 + 700 + 111);
    expect(u.byProject.every((p) => !("zarMinor" in p) && !("revenueZarMinor" in p))).toBe(true);
  });

  it("the prior trend is billed LLM per project (rows without usage included)", () => {
    expect(u.priorBilledCents).toBe(350);
    expect(u.byProject.find((p) => p.projectId === "p1")!.priorBilledCents).toBe(300);
    expect(u.byProject.find((p) => p.projectId === null)!.priorBilledCents).toBe(50);
    expect(u.byProject.find((p) => p.projectId === "p2")!.priorBilledCents).toBe(0);
  });
});

describe("member economics usage views: cases", () => {
  const r = build();
  const u = win(r).usage!;
  const split = (id: string) => win(r).members.find((m) => m.key === id)!.usageSplit!;

  it("splits managed / other / no client / no project by Account Owner", () => {
    // u-owner manages c1: p1 (4) + p2 (3). p-orphan (2) is unlinked = no client. null project (1) = no project.
    expect(split("u-owner").managedClients.runs).toBe(7);
    expect(split("u-owner").noClient.runs).toBe(2);
    expect(split("u-owner").noProject.runs).toBe(1);
    expect(split("u-owner").otherClients.runs).toBe(0);
    // u-ana manages c2 (p3: 5); p1 is c1's (other); p4 links to a deleted company (no client).
    expect(split("u-ana").managedClients.runs).toBe(5);
    expect(split("u-ana").otherClients.runs).toBe(2);
    expect(split("u-ana").noClient.runs).toBe(1);
    expect(split("u-owner").managedRevenueZarMinor).toBe(10_000);
  });

  it("an idle member has a zero split and a row; a former member is counted once, as former usage", () => {
    expect(split("u-idle").managedClients.tokens + split("u-idle").noClient.tokens).toBe(0);
    expect(win(r).members.map((m) => m.key)).toContain("u-idle");
    expect(u.formerUsage.runs).toBe(3);
    expect(u.unattributedUsage.runs).toBe(3);
  });

  it("a former-member owner's client usage still shows under that client, revenue goes to House", () => {
    const c3 = u.byCompany!.clients.find((c) => c.clientRef === "company:c3")!;
    expect(c3.accountOwner).toBe("house");
    expect(c3.usage.runs).toBe(1);
    expect(c3.carriedBy.map((c) => c.userId)).toEqual(["u-gone"]);
  });

  it("a contact client has no usage link and its revenue goes to House; a deleted company's revenue goes to House and its projects read No client", () => {
    expect(win(r).house.zarMinor).toBe(700 + 111);
    expect(u.byCompany!.clients.some((c) => c.clientRef.startsWith("contact:"))).toBe(false);
    expect(u.byProject.find((p) => p.projectId === "p4")!.clientRef).toBeNull();
    expect(u.byCompany!.noClient.runs).toBe(2 + 1);
  });

  it("a canary or unknown client (not in the client list) never gets a company row", () => {
    const canary = build({ clients: CLIENTS.filter((c) => c.clientRef !== "company:c2") });
    expect(win(canary).usage!.byCompany!.clients.some((c) => c.clientRef === "company:c2")).toBe(false);
    expect(win(canary).usage!.byProject.find((p) => p.projectId === "p3")!.clientRef).toBeNull();
  });

  it("a client with revenue and no usage still has a company row", () => {
    const row = u.byCompany!.clients.find((c) => c.clientRef === "company:c2")!;
    expect(row.revenueZarMinor).toBe(2_500);
    const none = build({}, []);
    expect(win(none).usage!.byCompany!.clients.find((c) => c.clientRef === "company:c1")!.usage.runs).toBe(0);
  });

  it("links pending hides the company view and the split, keeps member totals, revenue and the project view without client names", () => {
    const p = build({}, CELLS, { pending: true, stale: false });
    expect(p.linksPending).toBe(true);
    expect(win(p).usage!.byCompany).toBeNull();
    expect(win(p).members.every((m) => m.usageSplit == null)).toBe(true);
    expect(win(p).usage!.byProject.every((x) => x.clientRef === null && x.clientName === null)).toBe(true);
    expect(win(p).usage!.total.runs).toBe(u.total.runs);
    expect(win(p).totalZarMinor).toBe(win(r).totalZarMinor);
  });

  it("stale and pending flags", () => {
    expect([r.linksPending, r.linksStale]).toEqual([false, false]);
    expect(build({}, CELLS, { pending: false, stale: true }).linksStale).toBe(true);
    expect(build({ links: undefined }).linksPending).toBe(true);
  });

  it("a failed cost read leaves revenue and no usage views", () => {
    const failed = build({ usage: { "30d": null, month: null, "90d": null } });
    expect(win(failed).usage).toBeNull();
    expect(win(failed).totalZarMinor).toBe(win(r).totalZarMinor);
  });
});
