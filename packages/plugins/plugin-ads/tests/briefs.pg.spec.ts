/**
 * Briefs and learnings stay with one client (PAR-22251), on real Postgres: two clients and our own ads. The calls go through the plugin's own tool
 * and page doors, so the access table and the own-scope rules are in the path.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NOT_AMONG_YOUR_COMPANIES, accessCompanyScope, accessGrantScope, isRefusal } from "@partnersinbiz/pib-plugin-kit";
import { runFor } from "@partnersinbiz/pib-plugin-kit/access-testing";
import { getBrief, insertLearning, saveBrief } from "../src/briefs-db.js";
import { briefRecord, dailyBudgetMinor } from "../src/briefs.js";
import { table } from "../src/db.js";
import { embeddedAvailable, startPg, type Pg } from "./helpers/pg.js";
import { ADS_AGENT, COMPANY, MEMBER, OWNER, world, type World } from "./helpers/world.js";

const available = await embeddedAvailable();
let pg: Pg;
beforeAll(async () => {
  if (available) pg = await startPg();
}, 120_000);
afterAll(async () => {
  if (available) await pg?.stop();
});

const A = "company:acme";
const B = "company:beta";
type Brief = Awaited<ReturnType<typeof briefRecord>>;

describe.skipIf(!available)("briefs and learnings, per client", () => {
  let w: World;
  const crm = (id: string, name: string, ownerUserId: string, services = ["ads"]) =>
    w.harness.emit("plugin.partnersinbiz.crm.company.upserted", { id, name, domain: null, lifecycle: null, services, updatedAt: "2026-10-01T00:00:00Z", managers: { ownerUserId, managerUserIds: [] } }, { companyId: COMPANY });
  const tool = <T = Brief>(name: string, params: Record<string, unknown>, limited = false) =>
    w.harness.executeTool<{ data?: T; error?: string }>(name, params, { companyId: COMPANY, agentId: ADS_AGENT, runId: "run-1", projectId: "proj-1", ...(limited ? runFor(MEMBER, { restricted: true }) : {}) } as never);
  const ok = async <T = Brief>(name: string, params: Record<string, unknown>): Promise<T> => {
    const out = await tool<T>(name, params);
    if (out.error || !out.data) throw new Error(out.error ?? "no data");
    return out.data;
  };
  const act = <T = Brief>(key: string, params: Record<string, unknown>, actor: { type: "user" | "agent"; id: string } = { type: "user", id: OWNER }) =>
    w.harness.performAction<T>(key, params, { companyId: COMPANY, actor: { type: actor.type, userId: actor.type === "user" ? actor.id : null, agentId: actor.type === "agent" ? actor.id : null, runId: null, companyId: COMPANY } } as never);
  const brief = (client: string, extra: Record<string, unknown> = {}) => ok("create-ad-brief", { client, title: "Spring", goal: "20 leads", ...extra });
  const count = async (name: string) => Number(((await pg.client.query(`SELECT count(*) AS n FROM ${table(w.ctx, name)}`)).rows as Array<{ n: string }>)[0]!.n);
  const source = { type: "own_material", state: "checked", claim: "Setup takes two days.", link: "https://example.com/faq", seenOn: "2026-10-14" };

  /** Member is limited to client A. */
  function limit() {
    const key = (s: { scopeId?: string; namespace?: string; stateKey: string }) => `${s.scopeId ?? ""}|${s.namespace ?? ""}|${s.stateKey}`;
    const rows = new Map<string, unknown>([
      [key(accessCompanyScope(COMPANY)), { mode: "enforce", rev: 1, userIds: [MEMBER], receivedAt: new Date().toISOString() }],
      [key(accessGrantScope(COMPANY, MEMBER)), { preset: "clientManager", allow: [] }],
    ]);
    const { get } = w.ctx.state;
    w.ctx.state.get = async (scope: Parameters<typeof get>[0]) => (rows.has(key(scope)) ? rows.get(key(scope)) : get.call(w.ctx.state, scope));
  }

  beforeEach(async () => {
    await pg.reset();
    w = await world(pg);
    await crm("acme", "Acme Ltd", MEMBER);
    await crm("beta", "Beta Bakery", OWNER);
    await crm("noads", "No Ads Co", OWNER, ["seo"]);
  });

  it("client A's winner and preference are in A's next brief, and never in client B's or our own", async () => {
    const before = await brief(A);
    const winner = await insertLearning(w.ctx, COMPANY, A, { kind: "winner", text: "Before and after photo", evidence: { results: 12 }, createdBy: "system" });
    const preference = await ok<{ learningId: string; created: boolean }>("save-ad-preference", { client: A, text: "No discounts in the headline" });
    expect(preference.created).toBe(true);

    const next = await brief(A);
    expect(next.learnings.map((l) => [l.id, l.kind, l.text]).sort()).toEqual([[winner, "winner", "Before and after photo"], [preference.learningId, "preference", "No discounts in the headline"]].sort());
    for (const client of [B, "own"]) expect((await brief(client)).learnings, client).toEqual([]);
    // The brief made before them keeps what it was made with.
    expect((await ok("get-ad-brief", { briefId: before.briefId })).learnings).toEqual([]);

    // And the other way round: B's and our own do not reach A.
    await ok("save-ad-preference", { client: B, text: "Beta only" });
    await ok("save-ad-preference", { client: "own", text: "Ours only" });
    expect((await brief(B)).learnings.map((l) => l.text)).toEqual(["Beta only"]);
    expect((await brief("own")).learnings.map((l) => l.text)).toEqual(["Ours only"]);
    expect(JSON.stringify(await brief(A))).not.toMatch(/Beta only|Ours only/);
  });

  it("lists one client's briefs only", async () => {
    const a = await brief(A);
    await brief(B);
    await brief("own");
    const ids = async (params: Record<string, unknown>) => (await ok<{ briefs: Array<{ briefId: string }> }>("list-ad-briefs", params)).briefs.map((b) => b.briefId);
    expect(await ids({ client: A })).toEqual([a.briefId]);
    expect(await ids({})).toHaveLength(1);
    expect(await ids({ client: A, status: "archived" })).toEqual([]);
  });

  it("the client must be named, exist and have the ads service", async () => {
    for (const name of ["create-ad-brief", "save-ad-preference"]) {
      const params = { title: "t", goal: "g", text: "x" };
      for (const client of [undefined, null, ""]) expect((await tool(name, { ...params, client })).error, `${name} ${client}`).toMatch(/client is required/);
      for (const client of ["company:noads", "company:nobody"]) expect((await tool(name, { ...params, client })).error, `${name} ${client}`).toBeTruthy();
    }
    expect(await count("ad_briefs")).toBe(0);
    expect(await count("ad_learnings")).toBe(0);
  });

  it("a limited person's guess at another client's brief or learning is refused like an id that is none", async () => {
    const mine = await brief(A);
    const theirs = await brief(B);
    const learning = await ok<{ learningId: string }>("save-ad-preference", { client: B, text: "Beta only" });
    limit();
    expect((await tool("get-ad-brief", { briefId: mine.briefId }, true)).error).toBeUndefined();
    for (const briefId of [theirs.briefId, "guessed-id"]) {
      for (const name of ["get-ad-brief", "update-ad-brief"]) {
        const out = await tool(name, { briefId, title: "Mine now" }, true);
        expect(out.error, `${name} ${briefId}`).toBe(`Access refused: ${NOT_AMONG_YOUR_COMPANIES}.`);
        expect(out.data).toEqual({ ok: false, error: out.error });
      }
      expect(await act("ads.add-brief-source", { briefId, source }, { type: "user", id: MEMBER })).toMatchObject({ message: NOT_AMONG_YOUR_COMPANIES });
    }
    for (const learningId of [learning.learningId, "guessed-id"]) expect(await act("ads.remove-learning", { learningId }, { type: "user", id: MEMBER })).toMatchObject({ message: NOT_AMONG_YOUR_COMPANIES });
    for (const client of [B, "own"]) {
      expect((await tool("create-ad-brief", { client, title: "t", goal: "g" }, true)).error, client).toBe(`Access refused: ${NOT_AMONG_YOUR_COMPANIES}.`);
      expect((await tool("list-ad-briefs", { client }, true)).error, client).toBe(`Access refused: ${NOT_AMONG_YOUR_COMPANIES}.`);
      expect((await tool("save-ad-preference", { client, text: "x" }, true)).error, client).toBe(`Access refused: ${NOT_AMONG_YOUR_COMPANIES}.`);
    }
    expect((await getBrief(w.ctx, COMPANY, theirs.briefId))?.title).toBe("Spring");
  });

  it("a brief's scope cannot be changed after creation", async () => {
    const made = await brief(A);
    for (const other of [{ client: B }, { scopeKey: B }, { client: "own" }, { client: null }, { client: A, scopeKey: B }]) {
      expect((await tool("update-ad-brief", { briefId: made.briefId, title: "Moved", ...other })).error, JSON.stringify(other)).toMatch(/stays with the client/);
    }
    const updated = await ok("update-ad-brief", { briefId: made.briefId, client: A, title: "Renamed" });
    expect([updated.scopeKey, updated.title]).toEqual([A, "Renamed"]);
    // Once it has a source, the database refuses a move as well.
    await ok("update-ad-brief", { briefId: made.briefId, addSources: [source] });
    await expect(pg.client.query(`UPDATE ${table(w.ctx, "ad_briefs")} SET scope_key = '${B}' WHERE id = '${made.briefId}'`)).rejects.toThrow(/brief_sources_brief/);
  });

  it("a brief takes an ad account of its own client only", async () => {
    const a = await w.account({ scope: A, externalId: "ext-a" });
    const b = await w.account({ scope: B, externalId: "ext-b" });
    expect((await tool("create-ad-brief", { client: A, title: "t", goal: "g", accountId: b.accountId })).error).toMatch(/not one of this brief's scope/);
    const made = await brief(A, { accountId: a.accountId });
    expect(made.accountId).toBe(a.accountId);
    expect((await tool("update-ad-brief", { briefId: made.briefId, accountId: b.accountId })).error).toMatch(/not one of this brief's scope/);
  });

  it("an agent is refused a person-only link by every door; a signed-in person adds it on the page; Reddit is refused for both", async () => {
    const made = await brief(A);
    const agent = { type: "agent" as const, id: ADS_AGENT };
    for (const link of ["https://www.facebook.com/ads/library/?id=1", "https://www.hellopeter.com/acme", "https://www.google.com/maps/place/Acme"]) {
      const s = { ...source, link };
      expect((await tool("create-ad-brief", { client: A, title: "t", goal: "g", sources: [s] })).error, link).toMatch(/signed-in person/);
      expect((await tool("update-ad-brief", { briefId: made.briefId, addSources: [s] })).error, link).toMatch(/signed-in person/);
      const byAgent = await act("ads.add-brief-source", { briefId: made.briefId, source: s }, agent).then((r) => (isRefusal(r) ? "refused" : r), () => "refused");
      expect(byAgent, link).toBe("refused");
      const added = await act("ads.add-brief-source", { briefId: made.briefId, source: s });
      expect(added.sources.at(-1), link).toMatchObject({ link, addedBy: `user:${OWNER}` });
    }
    const reddit = { ...source, link: "https://www.reddit.com/r/x" };
    expect((await tool("update-ad-brief", { briefId: made.briefId, addSources: [reddit] })).error).toMatch(/Reddit/);
    await expect(act("ads.add-brief-source", { briefId: made.briefId, source: reddit })).rejects.toThrow(/Reddit/);
    expect(await count("brief_sources")).toBe(3);
    // A refused source leaves no half-made brief behind.
    expect(await count("ad_briefs")).toBe(1);
    // What a person added, an agent cannot take out.
    const { sources } = await ok("get-ad-brief", { briefId: made.briefId });
    expect((await tool("update-ad-brief", { briefId: made.briefId, removeSourceIds: [sources[0]!.id] })).error).toMatch(/A person added that source/);
  });

  it("the database keeps the source rules too", async () => {
    const made = await brief(A);
    const insert = (cols: Record<string, string | null>) => {
      const row: Record<string, string | null> = { id: "s1", company_id: COMPANY, scope_key: A, brief_id: made.briefId, type: "buyer_question", state: "checked", claim: "c", link: "https://x.test", seen_on: "2026-10-01", added_by: "x", ...cols };
      const keys = Object.keys(row);
      return pg.client.query(`INSERT INTO ${table(w.ctx, "brief_sources")} (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(row));
    };
    for (const bad of [{ link: null }, { link: "http://x.test" }, { seen_on: null }, { state: "not_checked", reason: "r" }, { state: "not_checked", claim: null, seen_on: null }] as Array<Record<string, string | null>>) await expect(insert(bad), JSON.stringify(bad)).rejects.toThrow(/brief_sources_state/);
    await expect(insert({ type: "competitor_ad" })).rejects.toThrow(/brief_sources_competitor/);
    await expect(insert({ type: "competitor_ad", claim: null, note: "a".repeat(501) })).rejects.toThrow(/brief_sources_note/);
    await expect(insert({ scope_key: B })).rejects.toThrow(/brief_sources_brief/);
    await insert({});
  });

  it("only a person removes a learning; no later brief gets it and earlier ones stop showing it", async () => {
    const saved = await ok<{ learningId: string }>("save-ad-preference", { client: A, text: "No stock photos" });
    const made = await brief(A);
    expect(made.learnings).toHaveLength(1);
    const byAgent = await act("ads.remove-learning", { learningId: saved.learningId }, { type: "agent", id: ADS_AGENT }).then((r) => (isRefusal(r) ? "refused" : r), () => "refused");
    expect(byAgent).toBe("refused");
    expect((await brief(A)).learnings).toHaveLength(1);

    expect(await act("ads.remove-learning", { learningId: saved.learningId })).toEqual({ learningId: saved.learningId, status: "removed" });
    expect((await brief(A)).learnings).toEqual([]);
    expect((await ok("get-ad-brief", { briefId: made.briefId })).learnings).toEqual([]);
    // It can be saved again later.
    expect((await ok<{ created: boolean }>("save-ad-preference", { client: A, text: "No stock photos" })).created).toBe(true);
  });

  it("the same preference is kept once per client", async () => {
    const first = await ok<{ learningId: string }>("save-ad-preference", { client: A, text: "No stock photos" });
    expect(await ok("save-ad-preference", { client: A, text: "no stock photos" })).toEqual({ learningId: first.learningId, scopeKey: A, created: false });
    expect((await ok<{ created: boolean }>("save-ad-preference", { client: B, text: "No stock photos" })).created).toBe(true);
  });

  it("inputs are filled in over several calls; the daily budget, cap and objective are worked out", async () => {
    const made = await brief(A, { totalBudgetMinor: 100_000, startDate: "2026-11-01", endDate: "2026-11-07" });
    expect(made).toMatchObject({ dailyBudgetMinor: 14_285, campaignCapMinor: 100_000, objective: null });
    expect(made.missing).toEqual(expect.arrayContaining(["accountId", "pageId", "event", "a checked source", "draftAds"]));
    const next = await ok("update-ad-brief", { briefId: made.briefId, event: "SCHEDULE", campaignCapMinor: 80_000, specialAdCategories: [], countries: ["za"], addSources: [source] });
    expect(next).toMatchObject({ dailyBudgetMinor: 14_285, campaignCapMinor: 80_000, objective: "OUTCOME_LEADS", inputs: { totalBudgetMinor: 100_000, countries: ["ZA"], specialAdCategories: [] } });
    expect(next.missing).not.toContain("a checked source");
    expect((await ok("update-ad-brief", { briefId: made.briefId, campaignCapMinor: null })).campaignCapMinor).toBe(100_000);
    for (const [bad, message] of [
      [{ campaignCapMinor: 100_001 }, /cannot be more than/],
      [{ endDate: "2026-10-01" }, /before startDate/],
      [{ ageMin: 40, ageMax: 20 }, /less than ageMin/],
      [{ pageId: "my page" }, /digits only/],
      [{ landingUrl: "http://x.test" }, /https/],
      [{ event: "LIKE" }, /event must be/],
      [{ specialAdCategories: ["NOPE"] }, /not one of/],
    ] as const) expect((await tool("update-ad-brief", { briefId: made.briefId, ...bad })).error, JSON.stringify(bad)).toMatch(message);
    expect(dailyBudgetMinor({ totalBudgetMinor: 100 })).toBeNull();
  });

  it("a brief that is no longer a draft, or changed in between, is not overwritten", async () => {
    const made = await brief(A);
    const read = (await getBrief(w.ctx, COMPANY, made.briefId))!;
    await ok("update-ad-brief", { briefId: made.briefId, title: "First" });
    expect(await saveBrief(w.ctx, COMPANY, read, { ...read, title: "Second", status: "draft" })).toBe(false);
    expect((await ok("get-ad-brief", { briefId: made.briefId })).title).toBe("First");
    await ok("update-ad-brief", { briefId: made.briefId, status: "archived" });
    expect((await tool("update-ad-brief", { briefId: made.briefId, title: "Again" })).error).toMatch(/is archived/);
    await expect(act("ads.add-brief-source", { briefId: made.briefId, source })).rejects.toThrow(/is archived/);
  });
});
