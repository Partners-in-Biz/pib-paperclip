/**
 * Company memory end to end against a real Postgres with the host SQL rules:
 * tools as agents call them, Jev via a fake TypeSafe endpoint.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ToolRunContext } from "@paperclipai/plugin-sdk";
import { NAME_YOUR_COMPANY, NOT_AMONG_YOUR_COMPANIES, type AccessCheck } from "@partnersinbiz/pib-plugin-kit";
import { NAMESPACE } from "../src/namespace.js";
import { clearMemoryJevCache } from "../src/memory/jev.js";
import { exportMemory, harvestComment, importMemory, onCommentCreated, upkeep } from "../src/memory/service.js";
import * as store from "../src/memory/store.js";
import { runMemoryTool } from "../src/memory/tools.js";
import { SELECTION } from "../src/memory/engine.js";
import { COMPANY, OTHER_COMPANY, embeddedAvailable, startPg, type PgHarness } from "./helpers/pg.js";

const available = await embeddedAvailable();
const d = available ? describe : describe.skip;

const RUN: ToolRunContext = { agentId: "agent-seo", runId: "run-1", companyId: COMPANY, projectId: "p1" };

d("company memory (Postgres)", () => {
  let h: PgHarness;
  const tool = async (name: string, params: Record<string, unknown>, run: ToolRunContext = RUN) => {
    const result = (await runMemoryTool(h.env, name, params, run)) as { content: string; data: any; error?: string };
    return result;
  };
  const add = (params: Record<string, unknown>, run?: ToolRunContext) => tool("memory-add", params, run);
  const recall = (params: Record<string, unknown>, run?: ToolRunContext) => tool("memory-recall", params, run);

  beforeAll(async () => {
    h = await startPg();
  }, 120_000);
  afterAll(async () => {
    await h?.stop();
  });
  beforeEach(async () => {
    await h.reset();
    clearMemoryJevCache();
  });

  async function seedNorthwind() {
    h.addIssue({ id: "i-old", identifier: "PIB-9", title: "[Northwind] Set up the blog", originKind: "plugin:partnersinbiz.seo" });
    const facts = [
      { text: "Northwind blog posts use British spelling and a friendly tone.", kind: "preference" },
      { text: "Northwind's site runs on WordPress; changes deploy through WP Engine staging first.", kind: "fact" },
      { text: "Northwind pays invoices on the 25th of each month.", kind: "fact", area: "billing" },
    ];
    for (const f of facts) {
      const r = await add({ ...f, client: "company:nw", clientName: "Northwind", issueId: "PIB-9" });
      expect(r.error).toBeUndefined();
    }
    const acme = await add({ text: "Acme wants all posts approved by their marketing lead first.", client: "company:ac", clientName: "Acme", area: "social", kind: "rule" });
    expect(acme.error).toBeUndefined();
    const wide = await add({ text: "Never publish anything on Sundays.", client: "own", kind: "rule", pinned: true, area: "general" });
    expect(wide.error).toBeUndefined();
  }

  it("adds facts and gives a task only its client's and company-wide facts (baseline, no Jev key)", async () => {
    await seedNorthwind();
    h.addIssue({ id: "i-new", identifier: "PIB-20", title: "[Northwind] Write the October blog post", description: "Draft and publish the blog post about winter menus.", originKind: "plugin:partnersinbiz.seo" });
    const brief = await recall({ issueId: "PIB-20" });
    expect(brief.error).toBeUndefined();
    expect(brief.data.method).toBe("baseline");
    const texts: string[] = brief.data.facts.map((f: { text: string }) => f.text);
    expect(texts[0]).toBe("Never publish anything on Sundays.");
    expect(texts).toContain("Northwind blog posts use British spelling and a friendly tone.");
    expect(texts.some((t) => t.startsWith("Acme"))).toBe(false);
    expect(brief.data.client.refs).toEqual(["company:nw"]);
    expect(brief.content).toContain("Memory brief for PIB-20");
    expect(brief.content).toContain("picked by keyword and recency");
    // Usage is counted.
    const used = await store.getFacts(h.ctx, COMPANY, brief.data.facts.map((f: { id: string }) => f.id));
    expect(used.every((f) => f.useCount === 1)).toBe(true);
  });

  it("reuses a brief for the same issue and agent until a fact changes", async () => {
    await seedNorthwind();
    h.addIssue({ id: "i-new", identifier: "PIB-20", title: "[Northwind] Blog post", originKind: "plugin:partnersinbiz.seo" });
    const first = await recall({ issueId: "i-new" });
    const second = await recall({ issueId: "PIB-20" });
    expect(second.data.cached).toBe(true);
    expect(second.data.briefId).toBe(first.data.briefId);
    await add({ text: "Northwind wants every blog post to end with a booking link.", client: "company:nw", issueId: "PIB-20" });
    const third = await recall({ issueId: "PIB-20" });
    expect(third.data.cached).toBe(false);
    expect(third.data.facts.map((f: { text: string }) => f.text)).toContain("Northwind wants every blog post to end with a booking link.");
    const otherAgent = await recall({ issueId: "PIB-20" }, { ...RUN, agentId: "agent-social" });
    expect(otherAgent.data.cached).toBe(false);
  });

  it("uses Jev to keep only what the task needs, and logs the baseline for comparison", async () => {
    await seedNorthwind();
    h.config.set(COMPANY, { jev: { apiKey: "ts-key" } });
    h.setJev((state, questions) => {
      const facts = (state as { facts?: Record<string, string> }).facts ?? {};
      return Object.fromEntries(Object.keys(questions).map((k) => [k, { type: "noul", noul: /blog|tone|spelling/i.test(facts[k] ?? "") ? 0.92 : 0.05 }]));
    });
    h.addIssue({ id: "i-new", identifier: "PIB-21", title: "[Northwind] Write the October blog post", originKind: "plugin:partnersinbiz.seo" });
    const brief = await recall({ issueId: "PIB-21" });
    expect(brief.data.method).toBe("jev");
    expect(brief.data.facts.map((f: { text: string }) => f.text)).toEqual([
      "Never publish anything on Sundays.", // pinned rules are always in
      "Northwind blog posts use British spelling and a friendly tone.",
    ]);
    const call = h.fetchCalls.at(-1)!;
    expect(JSON.stringify(call.state)).not.toContain("Acme"); // other clients' facts never leave the server
    const row = await store.getBrief(h.ctx, COMPANY, brief.data.briefId);
    expect(row!.method).toBe("jev");
    expect(row!.model).toBe("jev-1.13.0");
    expect(row!.jevInputTokens).toBe(1234);
    expect(row!.baselineIds.length).toBeGreaterThanOrEqual(2);
    expect(Object.keys(row!.scores).length).toBeGreaterThan(0);
  });

  it("falls back to the baseline when Jev is down", async () => {
    await seedNorthwind();
    h.config.set(COMPANY, { jev: { apiKey: "ts-key" } });
    h.setJev(null); // 503
    h.addIssue({ id: "i-new", identifier: "PIB-22", title: "[Northwind] Blog post", originKind: "plugin:partnersinbiz.seo" });
    const brief = await recall({ issueId: "PIB-22" });
    expect(brief.error).toBeUndefined();
    expect(brief.data.method).toBe("baseline");
    expect(brief.data.facts.length).toBeGreaterThan(0);
  });

  it("lets Jev pick the client when the task text does not name one", async () => {
    await seedNorthwind();
    h.config.set(COMPANY, { jev: { apiKey: "ts-key" } });
    h.setJev((_state, questions) => {
      if (questions.client) return { client: { type: "choice", choice: "c1", probabilities: { c1: 0.9 }, confidence: 0.9 } };
      return Object.fromEntries(Object.keys(questions).map((k) => [k, { type: "noul", noul: 0.8 }]));
    });
    h.addIssue({ id: "i-x", identifier: "PIB-23", title: "Fix the meta descriptions on the menu pages", originKind: "plugin:partnersinbiz.seo" });
    const known = await store.knownClients(h.ctx, COMPANY);
    const brief = await recall({ issueId: "PIB-23" });
    expect(brief.data.client.how).toBe("jev");
    expect(brief.data.client.refs).toEqual([known[0]!.clientRef]);
  });

  it("caps a brief at 12 facts and ~1,500 tokens however much is stored", async () => {
    for (let i = 0; i < 40; i += 1) {
      const r = await add({ text: `Northwind blog note ${i}: keep paragraphs short and add one image per section, variant ${i}.`, client: "company:nw", clientName: "Northwind", area: "seo" });
      expect(r.error).toBeUndefined();
    }
    h.addIssue({ id: "i-b", identifier: "PIB-30", title: "[Northwind] Blog post", originKind: "plugin:partnersinbiz.seo" });
    const brief = await recall({ issueId: "PIB-30" });
    expect(brief.data.facts.length).toBeLessThanOrEqual(12);
    expect(brief.data.tokens).toBeLessThanOrEqual(1500);
    expect(brief.data.totalFacts).toBe(40);
  });

  it("refuses secrets, overlong facts and unknown clients", async () => {
    const secret = await add({ text: "The WordPress admin password: Winter2026!", client: "own" });
    expect(secret.error).toContain("password");
    const long = await add({ text: "x".repeat(301), client: "own" });
    expect(long.error).toContain("at most 300");
    const unknown = await add({ text: "Some client fact that matters.", client: "Globex" });
    expect(unknown.error).toContain("Unknown client");
    const nameless = await add({ text: "Some client fact that matters.", client: "company:new" });
    expect(nameless.error).toContain("clientName is required");
  });

  it("detects duplicates exactly and (with Jev) by meaning, and flags conflicts", async () => {
    const first = await add({ text: "Northwind prefers posts at 09:00 SAST.", client: "company:nw", clientName: "Northwind", area: "social" });
    const again = await add({ text: "northwind prefers posts at 09:00 SAST", client: "company:nw", area: "social" });
    expect(again.data.status).toBe("duplicate");
    expect(again.data.id).toBe(first.data.id);

    h.config.set(COMPANY, { jev: { apiKey: "ts-key" } });
    h.setJev((_state, questions) => Object.fromEntries(Object.keys(questions).map((k) => [k, { type: "noul", noul: k.startsWith("same") ? 0.95 : 0.1 }])));
    const same = await add({ text: "Northwind prefers their posts at 09:00 SAST.", client: "company:nw", area: "social" });
    expect(same.data.status).toBe("duplicate");

    clearMemoryJevCache();
    h.setJev((_state, questions) => Object.fromEntries(Object.keys(questions).map((k) => [k, { type: "noul", noul: k.startsWith("conflict") ? 0.9 : 0.1 }])));
    const changed = await add({ text: "Northwind now prefers posts at 17:00 SAST.", client: "company:nw", area: "social" });
    expect(changed.data.status).toBe("added");
    expect(changed.content).toContain("may contradict");
    expect(changed.data.similar[0].relation).toBe("conflict");
  });

  it("supersedes an old fact so briefs only carry the new one", async () => {
    const old = await add({ text: "Northwind prefers posts at 09:00 SAST.", client: "company:nw", clientName: "Northwind", area: "social" });
    const next = await add({ text: "Northwind now prefers posts at 17:00 SAST.", client: "company:nw", area: "social", supersedes: old.data.id });
    expect(next.data.superseded).toBe(old.data.id);
    const oldRow = await store.getFact(h.ctx, COMPANY, old.data.id);
    expect(oldRow!.status).toBe("superseded");
    expect(oldRow!.supersededBy).toBe(next.data.id);
    const brief = await recall({ query: "When should Northwind posts go out?", client: "company:nw" });
    const ids = brief.data.facts.map((f: { id: string }) => f.id);
    expect(ids).toContain(next.data.id);
    expect(ids).not.toContain(old.data.id);
  });

  it("takes the client from the issue when the agent forgets it", async () => {
    await add({ text: "Northwind's brand colour is forest green.", client: "company:nw", clientName: "Northwind", area: "social" });
    h.addIssue({ id: "i-s", identifier: "PIB-40", title: "[Northwind] Instagram carousel", originKind: "plugin:partnersinbiz.social" });
    const r = await add({ text: "Northwind carousels do best with 5 slides.", issueId: "PIB-40", kind: "lesson" });
    expect(r.data.fact.clientRef).toBe("company:nw");
    expect(r.data.fact.area).toBe("social");
    expect(r.data.fact.sourceIdentifier).toBe("PIB-40");
    expect(r.content).toContain("taken from the issue");
  });

  it("limits pinned rules per client and area", async () => {
    for (let i = 0; i < 5; i += 1) {
      const r = await add({ text: `Rule number ${i} for Northwind social posts.`, client: "company:nw", clientName: "Northwind", area: "social", kind: "rule", pinned: true });
      expect(r.data.fact.pinned).toBe(true);
    }
    const sixth = await add({ text: "Rule number six for Northwind social posts.", client: "company:nw", area: "social", kind: "rule", pinned: true });
    expect(sixth.data.fact.pinned).toBe(false);
    expect(sixth.content).toContain("already has 5 pinned");
    const fact = await add({ text: "A plain fact cannot be pinned at all.", client: "own", pinned: true });
    expect(fact.data.fact.pinned).toBe(false);
  });

  it("updates, archives and restores facts", async () => {
    const r = await add({ text: "Northwind closes for the holidays.", client: "company:nw", clientName: "Northwind" });
    const id = r.data.id;
    expect((await tool("memory-update", { id, text: "Northwind closes 15 Dec to 5 Jan.", expiresAt: "2099-01-06" })).error).toBeUndefined();
    const updated = await store.getFact(h.ctx, COMPANY, id);
    expect(updated!.text).toBe("Northwind closes 15 Dec to 5 Jan.");
    expect(updated!.expiresAt).toContain("2099-01-06");
    expect((await tool("memory-update", { id, pinned: true })).error).toContain("Only rules and warnings");
    expect((await tool("memory-update", { id, status: "archived" })).error).toBeUndefined();
    expect((await store.getFact(h.ctx, COMPANY, id))!.status).toBe("archived");
    expect((await tool("memory-update", { id, status: "active" })).error).toBeUndefined();
    expect((await tool("memory-update", { id: "m-nope", text: "x" })).error).toContain("No fact");
  });

  it("lists one client known under several refs in one go (the Memory tab shows it once)", async () => {
    await seedNorthwind();
    const both = await store.listFacts(h.ctx, COMPANY, { status: "active", clientRefs: ["company:nw", "company:ac"], limit: 50, offset: 0 });
    expect(both.total).toBe(4);
    expect(new Set(both.facts.map((f) => f.clientRef))).toEqual(new Set(["company:nw", "company:ac"]));
    const one = await store.listFacts(h.ctx, COMPANY, { status: "active", clientRefs: ["company:nw"], limit: 50, offset: 0 });
    expect(one.total).toBe(3);
  });

  it("records feedback, bumps counters and says whether the baseline would have caught a miss", async () => {
    await seedNorthwind();
    h.addIssue({ id: "i-f", identifier: "PIB-50", title: "[Northwind] Monthly invoice", originKind: "plugin:partnersinbiz.billing" });
    const brief = await recall({ issueId: "PIB-50" });
    const inBrief: string[] = brief.data.facts.map((f: { id: string }) => f.id);
    const all = await store.listFacts(h.ctx, COMPANY, { status: "active", limit: 50, offset: 0 });
    const notInBrief = all.facts.find((f) => !inBrief.includes(f.id) && f.clientRef === "company:nw")!;
    const fb = await tool("memory-feedback", { briefId: brief.data.briefId, noise: [inBrief[0]], missing: [notInBrief.id], missingText: "How Northwind wants invoices addressed" });
    expect(fb.data.recorded).toBe(3);
    expect((await store.getFact(h.ctx, COMPANY, inBrief[0]!))!.noiseCount).toBe(1);
    expect((await store.getFact(h.ctx, COMPANY, notInBrief.id))!.helpfulCount).toBe(1);
    const stats = await store.memoryStats(h.ctx, COMPANY);
    expect(stats.feedback30d.noise).toBe(1);
    expect(stats.feedback30d.missing).toBe(2);
    expect(stats.feedback30d.missingInBaseline + stats.feedback30d.missingNotInBaseline).toBe(1);
    expect((await tool("memory-feedback", { briefId: brief.data.briefId })).error).toContain("Say what was missing");
  });

  it("searches with a cap and never shows other companies' facts", async () => {
    await seedNorthwind();
    await add({ text: "Other company's secret sauce recipe is private.", client: "own" }, { ...RUN, companyId: OTHER_COMPANY });
    const found = await tool("memory-search", { query: "WordPress deploy staging" });
    expect(found.data.facts[0].text).toContain("WordPress");
    const other = await tool("memory-search", { query: "secret sauce recipe" });
    expect(other.data.facts).toHaveLength(0);
  });

  it("keeps scopes under their cap and archives expired facts in daily upkeep", async () => {
    await add({ text: "Holiday closure notice for the office.", client: "own" });
    await h.client.query(`UPDATE ${NAMESPACE}.memory_facts SET expires_at = now() - interval '1 day'`);
    const values: string[] = [];
    for (let i = 0; i < SELECTION.scopeActiveCap + 5; i += 1) {
      values.push(`('cap-${i}', '${COMPANY}', 'company:nw', 'Northwind', 'seo', 'fact', 'Cap fact ${i}', 'hash-${i}', ${i < 3 ? "true" : "false"}, now() - interval '${i} days')`);
    }
    await h.client.query(`INSERT INTO ${NAMESPACE}.memory_facts (id, company_id, client_ref, client_name, area, kind, text, text_hash, pinned, updated_at) VALUES ${values.join(", ")}`);
    const result = await upkeep(h.env);
    expect(result.expired).toBe(1);
    expect(result.archived).toBe(5);
    const stats = await store.memoryStats(h.ctx, COMPANY);
    expect(stats.facts.active).toBe(SELECTION.scopeActiveCap);
    const pinned = await store.listFacts(h.ctx, COMPANY, { status: "active", pinned: true, limit: 10, offset: 0 });
    expect(pinned.total).toBe(3); // pinned facts are never archived
  });

  it("reviews memory for the Operator: duplicates, noise, stats", async () => {
    await add({ text: "Blog posts for Northwind must use British spelling.", client: "company:nw", clientName: "Northwind", area: "seo" });
    await add({ text: "Northwind blog posts must use British spelling always.", client: "company:nw", area: "seo" });
    const review = await tool("memory-review", {});
    expect(review.error).toBeUndefined();
    expect(review.data.duplicates.length).toBe(1);
    expect(review.data.stats.facts.active).toBe(2);
    expect(review.content).toContain("2 active facts");
  });

  describe("a run whose person is limited to his own companies (PAR-20716)", () => {
    // The guard's check for Stean-like access: CRM company nw is his ("Managed by"), ac is another company's.
    const limited = (companyIds: string[], ownWork = false): AccessCheck => ({
      mode: "enforce",
      caller: { type: "agent", userId: null, agentId: RUN.agentId!, runId: RUN.runId! },
      decision: (ownWork ? { allowed: true, scope: "linked", companyIds, ownWork: true } : { allowed: true, scope: "linked", companyIds }) as AccessCheck["decision"],
    });
    const as = async (check: AccessCheck, name: string, params: Record<string, unknown>, run: ToolRunContext = RUN) =>
      (await runMemoryTool(h.env, name, params, run, check)) as { content: string; data: LimitedData; error?: string };
    type Fact = { text: string; clientRef: string | null };
    type LimitedData = {
      briefId?: string;
      cached?: boolean;
      client: { refs: string[] };
      facts: Fact[];
      active?: number;
      stats?: unknown;
    };
    const STEAN = limited(["nw"]);

    it("on a run for someone else the refusals name the limited person and the way out (PAR-22316)", async () => {
      await seedNorthwind();
      h.addIssue({ id: "i-own", identifier: "PIB-82", title: "Tidy the internal checklist", originKind: "plugin:partnersinbiz.seo" });
      const chain: AccessCheck = {
        ...STEAN,
        limitedUserId: "user-stean",
        caller: { ...STEAN.caller, onBehalfOf: { userId: "user-runs-it", restricted: false, people: ["user-runs-it", "user-stean"] } },
      };
      const named = (reason: string) => `Access refused: another person on this run's tasks (user user-stean) may not do this (${reason}`;
      expect((await as(chain, "memory-recall", { query: "approval", client: "company:ac" })).error).toContain(named(NOT_AMONG_YOUR_COMPANIES));
      // The two "name your client" errors: recall with no client found, and search and review with none given.
      for (const [tool, params] of [["memory-recall", { issueId: "PIB-82" }], ["memory-search", { query: "Sundays" }], ["memory-review", {}]] as const) {
        const error = (await as(chain, tool, params)).error;
        expect(error, tool).toContain(named(NAME_YOUR_COMPANY));
        expect(error, tool).toContain("take the task over");
      }
    });
    const leaksAcme = (r: unknown) => JSON.stringify(r).includes("Acme");

    it("recall on his client's issue holds only his client's facts and the company-wide ones; another client is refused", async () => {
      await seedNorthwind();
      h.addIssue({ id: "i-nw", identifier: "PIB-80", title: "[Northwind] Write the blog post", originKind: "plugin:partnersinbiz.seo" });
      h.addIssue({ id: "i-ac", identifier: "PIB-81", title: "[Acme] Plan the social posts", originKind: "plugin:partnersinbiz.social" });
      const mine = await as(STEAN, "memory-recall", { issueId: "PIB-80" });
      expect(mine.error).toBeUndefined();
      expect(mine.data.client.refs).toEqual(["company:nw"]);
      const texts: string[] = mine.data.facts.map((f) => f.text);
      expect(texts).toContain("Never publish anything on Sundays.");
      expect(texts.some((t) => t.startsWith("Northwind"))).toBe(true);
      expect(leaksAcme(mine)).toBe(false);
      // The brief cache is keyed by issue and agent and ignores `client` (as for everyone): it serves his own brief.
      const again = await as(STEAN, "memory-recall", { issueId: "PIB-80", client: "company:ac" });
      expect(again.data.cached).toBe(true);
      expect(leaksAcme(again)).toBe(false);
      for (const params of [{ issueId: "PIB-81" }, { issueId: "PIB-80", client: "company:ac", fresh: true }, { query: "approval", client: "company:ac" }]) {
        const refused = await as(STEAN, "memory-recall", params);
        expect(refused.error, JSON.stringify(params)).toContain(NOT_AMONG_YOUR_COMPANIES);
        expect(leaksAcme(refused.data ?? null)).toBe(false);
      }
    });

    it("no client found: refused without the own-work marker; with it, only the company-wide facts", async () => {
      await seedNorthwind();
      h.addIssue({ id: "i-own", identifier: "PIB-82", title: "Tidy the internal checklist", originKind: "plugin:partnersinbiz.seo" });
      expect((await as(STEAN, "memory-recall", { issueId: "PIB-82" })).error).toContain(NAME_YOUR_COMPANY);
      expect((await as(STEAN, "memory-recall", { query: "Sundays", client: "own" })).error).toContain(NAME_YOUR_COMPANY);
      const holder = limited(["nw"], true);
      const own = await as(holder, "memory-recall", { query: "Sundays", client: "own" });
      expect(own.error).toBeUndefined();
      expect(own.data.facts.length).toBeGreaterThan(0);
      expect(own.data.facts.every((f) => f.clientRef === null)).toBe(true);
    });

    it("search and review name one of his clients and never show another client's facts", async () => {
      await seedNorthwind();
      expect((await as(STEAN, "memory-search", { query: "posts" })).error).toContain(NAME_YOUR_COMPANY);
      expect((await as(STEAN, "memory-search", { query: "posts", client: "company:ac" })).error).toContain(NOT_AMONG_YOUR_COMPANIES);
      const found = await as(STEAN, "memory-search", { query: "posts approved marketing blog", client: "company:nw" });
      expect(found.error).toBeUndefined();
      expect(found.data.facts.every((f) => f.clientRef === null || f.clientRef === "company:nw")).toBe(true);
      expect(leaksAcme(found)).toBe(false);
      expect((await as(STEAN, "memory-review", {})).error).toContain(NAME_YOUR_COMPANY);
      expect((await as(STEAN, "memory-review", { client: "company:ac" })).error).toContain(NOT_AMONG_YOUR_COMPANIES);
      const review = await as(STEAN, "memory-review", { client: "company:nw" });
      expect(review.error).toBeUndefined();
      expect(review.data.active).toBe(3);
      expect(review.data.stats).toBeUndefined();
      expect(leaksAcme(review)).toBe(false);
      // An owner's run (no limit) keeps the company-wide review.
      expect((await tool("memory-review", {})).data.stats.facts.active).toBe(5);
    });

    it("a brief cached for an owner's run on an issue is not served to him when its client is not his", async () => {
      await seedNorthwind();
      h.addIssue({ id: "i-ac2", identifier: "PIB-83", title: "[Acme] Social calendar", originKind: "plugin:partnersinbiz.social" });
      h.addIssue({ id: "i-nw2", identifier: "PIB-84", title: "[Northwind] Blog calendar", originKind: "plugin:partnersinbiz.seo" });
      const ownersAcme = await recall({ issueId: "PIB-83" });
      expect(ownersAcme.data.client.refs).toEqual(["company:ac"]);
      const refused = await as(STEAN, "memory-recall", { issueId: "PIB-83" });
      expect(refused.error).toContain(NOT_AMONG_YOUR_COMPANIES);
      expect(leaksAcme(refused.data ?? null)).toBe(false);
      // A cached brief whose client is his is served as before.
      const ownersNw = await recall({ issueId: "PIB-84" });
      const cached = await as(STEAN, "memory-recall", { issueId: "PIB-84" });
      expect(cached.data.cached).toBe(true);
      expect(cached.data.briefId).toBe(ownersNw.data.briefId);
    });

    it("without a check (an owner's run, a job) nothing changes", async () => {
      await seedNorthwind();
      const all = await tool("memory-search", { query: "posts approved marketing" });
      expect(leaksAcme(all)).toBe(true);
    });
  });

  describe("feedback signal (Q2-7): silence is not good news", () => {
    async function briefsFor(count: number) {
      await seedNorthwind();
      const ids: string[] = [];
      for (let i = 0; i < count; i += 1) {
        h.addIssue({ id: `i-sig-${i}`, identifier: `PIB-${300 + i}`, title: "[Northwind] Blog post", originKind: "plugin:partnersinbiz.seo" });
        ids.push((await recall({ issueId: `PIB-${300 + i}` }, { ...RUN, runId: `run-sig-${i}` })).data.briefId);
      }
      return ids;
    }

    it("says NO SIGNAL, and names no comparison, when no brief got any feedback", async () => {
      await briefsFor(12);
      const review = await tool("memory-review", {});
      expect(review.data.feedbackSignal).toMatchObject({ briefs: 12, withFeedback: 0, coverage: 0, level: "none" });
      expect(review.data.verdict).toContain("NO SIGNAL");
      expect(review.data.verdict).toContain("do not count it under what worked");
      expect(review.data.verdict).not.toContain("No missing-fact reports");
      expect(review.content).toContain("NO SIGNAL");
      const stats = await store.memoryStats(h.ctx, COMPANY);
      expect(stats.briefs30d.total).toBe(12);
      expect(stats.feedback30d.briefsWithFeedback).toBe(0);
    });

    it("counts a brief that fully helped as feedback, bumps the helped facts, and can say all", async () => {
      const ids = await briefsFor(12);
      const brief = await store.getBrief(h.ctx, COMPANY, ids[0]!);
      const helped = brief!.factIds[0]!;
      const one = await tool("memory-feedback", { briefId: ids[0], helpful: [helped] });
      expect(one.error).toBeUndefined();
      expect(one.data.recorded).toBe(1);
      expect((await store.getFact(h.ctx, COMPANY, helped))!.helpfulCount).toBe(1);
      const all = await tool("memory-feedback", { briefId: ids[1], helpful: ["all"] });
      const second = await store.getBrief(h.ctx, COMPANY, ids[1]!);
      expect(all.data.recorded).toBe(second!.factIds.length);
      // a fact that was not in the brief cannot be marked as helping it
      const outside = (await store.listFacts(h.ctx, COMPANY, { status: "active", limit: 50, offset: 0 })).facts.find((f) => !brief!.factIds.includes(f.id))!;
      expect((await tool("memory-feedback", { briefId: ids[2], helpful: [outside.id] })).error).toContain("Say what was missing");
      const stats = await store.memoryStats(h.ctx, COMPANY);
      expect(stats.feedback30d.helpful).toBe(1 + second!.factIds.length);
      expect(stats.feedback30d.briefsWithFeedback).toBe(2);
      const review = await tool("memory-review", {});
      // 2 of 12 is real but thin: most briefs went unreviewed
      expect(review.data.feedbackSignal).toMatchObject({ briefs: 12, withFeedback: 2, level: "thin" });
      expect(review.data.verdict).toContain("Thin signal: 2 of 12 briefs (17%)");
    });

    it("a fact reported helpful and noise in one call counts as noise", async () => {
      const [id] = await briefsFor(1);
      const brief = await store.getBrief(h.ctx, COMPANY, id!);
      const fact = brief!.factIds[0]!;
      await tool("memory-feedback", { briefId: id, helpful: [fact], noise: [fact] });
      const after = await store.getFact(h.ctx, COMPANY, fact);
      expect(after!.noiseCount).toBe(1);
      expect(after!.helpfulCount).toBe(0);
    });

    it("every brief ends by asking for a report, helpful included", async () => {
      await seedNorthwind();
      h.addIssue({ id: "i-p", identifier: "PIB-399", title: "[Northwind] Blog post" });
      const brief = await recall({ issueId: "PIB-399" });
      expect(brief.content).toContain("call memory-feedback once with this brief id: helpful (ids that helped, or [\"all\"])");
      expect(brief.content).toContain("No report tells us nothing.");
    });
  });

  it("flags pinned company-wide facts that describe how a tool behaves, for folding into the skill (Q2-12)", async () => {
    await add({ text: "Call partnersinbiz.* tools as MCP tools, never over curl to /api/plugins/tools/execute.", client: "own", kind: "rule", pinned: true, area: "general" });
    await add({ text: "Northwind prefers posts on Tuesdays.", client: "own", kind: "preference", pinned: false, area: "social" });
    await add({ text: "Hunt and Gun call themselves H&G in emails; never use the full name.", client: "company:hg", clientName: "Hunt and Gun", kind: "rule" });
    const review = await tool("memory-review", {});
    expect(review.data.skillCandidates).toHaveLength(1);
    expect(review.data.skillCandidates[0]).toMatchObject({ pinned: true, module: null });
    expect(review.data.skillCandidates[0].text).toContain("MCP tools");
    expect(review.content).toContain("belongs in its skill");
  });

  it("gives a clear message when there is nothing to recall, and validates input", async () => {
    h.addIssue({ id: "i-e", identifier: "PIB-60", title: "Anything" });
    const empty = await recall({ issueId: "PIB-60" });
    expect(empty.data.method).toBe("empty");
    expect(empty.content).toContain("no stored facts yet");
    expect((await recall({})).error).toContain("Pass issueId");
    expect((await recall({ issueId: "PIB-404" })).error).toContain("not found");
  });

  it("measures how often each agent starts a run with memory", async () => {
    const agent = "aaaaaaaa-0000-0000-0000-000000000001";
    const runs = ["bbbbbbbb-0000-0000-0000-000000000001", "bbbbbbbb-0000-0000-0000-000000000002", "bbbbbbbb-0000-0000-0000-000000000003"];
    for (const id of runs) await h.client.query(`INSERT INTO public.heartbeat_runs (id, company_id, agent_id, status, started_at) VALUES ($1, $2, $3, 'succeeded', now() - interval '1 hour')`, [id, COMPANY, agent]);
    await add({ text: "Northwind site runs on WordPress.", client: "company:nw", clientName: "Northwind" });
    h.addIssue({ id: "i-c", identifier: "PIB-70", title: "[Northwind] Update plugins" });
    await recall({ issueId: "PIB-70" }, { ...RUN, agentId: agent, runId: runs[0]! });
    const coverage = await store.recallCoverage(h.ctx, COMPANY);
    expect(coverage).toEqual([{ agentId: agent, runs: 3, withBrief: 1 }]);
    const review = await tool("memory-review", {});
    expect(review.data.agentsSkippingMemory).toEqual([{ agentId: agent, runs: 3, withBrief: 1 }]);
    expect(review.content).toContain("started most runs without memory-recall");
  });

  it("saves Learned lines from a closing comment for the issue's client and area", async () => {
    await add({ text: "Northwind's site runs on WordPress.", client: "company:nw", clientName: "Northwind", area: "seo" });
    h.addIssue({ id: "i-h", identifier: "PIB-80", title: "[Northwind] Publish the winter menu post", originKind: "plugin:partnersinbiz.seo" });
    h.comments.push({
      id: "c-1",
      companyId: COMPANY,
      issueId: "i-h",
      authorAgentId: "agent-seo",
      authorUserId: null,
      createdByRunId: "run-9",
      body: [
        "Published and checked on production.",
        "",
        "**Learned:**",
        "- Northwind wants a booking link at the end of every post.",
        "- Rule: never publish on public holidays.",
        "- The admin password: Winter2026! works for staging.",
        "- Northwind's site runs on WordPress.",
      ].join("\n"),
    });
    const result = await harvestComment(h.env, COMPANY, { issueId: "i-h", commentId: "c-1", authorAgentId: "agent-seo", authorUserId: null });
    expect(result.saved.map((s) => s.text)).toEqual(["Northwind wants a booking link at the end of every post.", "Never publish on public holidays."]);
    expect(result.duplicates).toBe(1);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0]!.reason).toContain("password");
    const saved = await store.getFacts(h.ctx, COMPANY, result.saved.map((s) => s.id));
    for (const fact of saved) {
      expect(fact.clientRef).toBe("company:nw");
      expect(fact.area).toBe("seo");
      expect(fact.origin).toBe("harvest");
      expect(fact.sourceCommentId).toBe("c-1");
      expect(fact.sourceIdentifier).toBe("PIB-80");
      expect(fact.createdByAgentId).toBe("agent-seo");
    }
    expect(saved.find((f) => f.text.startsWith("Never"))!.kind).toBe("rule");
    expect(saved.find((f) => f.text.startsWith("Northwind wants"))!.kind).toBe("lesson");
    // Reading the same comment again changes nothing (and does not inflate usefulness).
    const again = await harvestComment(h.env, COMPANY, { issueId: "i-h", commentId: "c-1", authorAgentId: "agent-seo", authorUserId: null });
    expect(again.saved).toHaveLength(0);
    expect(again.duplicates).toBe(3);
    const wordpress = (await store.listFacts(h.ctx, COMPANY, { status: "active", q: "WordPress", limit: 5, offset: 0 })).facts[0]!;
    expect(wordpress.helpfulCount).toBe(0);
    // The next task for Northwind gets them in its brief.
    h.addIssue({ id: "i-n", identifier: "PIB-81", title: "[Northwind] Write the spring post", originKind: "plugin:partnersinbiz.seo" });
    const brief = await recall({ issueId: "PIB-81" });
    expect(brief.data.facts.map((f: { text: string }) => f.text)).toContain("Northwind wants a booking link at the end of every post.");
    const stats = await store.memoryStats(h.ctx, COMPANY);
    expect(stats.harvested7d).toBe(2);
  });

  it("ignores comments without a Learned label and company-wide lessons stay company-wide", async () => {
    h.addIssue({ id: "i-o", identifier: "PIB-90", title: "Tidy the routines" });
    h.comments.push({ id: "c-2", companyId: COMPANY, issueId: "i-o", authorAgentId: "agent-op", authorUserId: null, body: "Done. Paused the duplicate routine." });
    expect(await harvestComment(h.env, COMPANY, { issueId: "i-o", commentId: "c-2", authorAgentId: "agent-op", authorUserId: null })).toEqual({ saved: [], duplicates: 0, skipped: [] });
    h.comments.push({ id: "c-3", companyId: COMPANY, issueId: "i-o", authorAgentId: null, authorUserId: "user-peet", body: "Learned: routines should always have a named owner." });
    const byPerson = await harvestComment(h.env, COMPANY, { issueId: "i-o", commentId: "c-3", authorAgentId: null, authorUserId: "user-peet" });
    expect(byPerson.saved).toHaveLength(1);
    const fact = (await store.getFact(h.ctx, COMPANY, byPerson.saved[0]!.id))!;
    expect(fact.clientRef).toBeNull();
    expect(fact.createdByUserId).toBe("user-peet");
    expect(await harvestComment(h.env, COMPANY, { issueId: "i-o", commentId: "missing", authorAgentId: null, authorUserId: null })).toEqual({ saved: [], duplicates: 0, skipped: [] });
  });

  it("handles the host's comment event: agents and people yes, plugins and system no", async () => {
    h.addIssue({ id: "i-ev", identifier: "PIB-95", title: "Update the invoice template", originKind: "plugin:partnersinbiz.billing" });
    h.comments.push({ id: "c-ev", companyId: COMPANY, issueId: "i-ev", authorAgentId: "agent-books", authorUserId: null, body: "Done.\n\n**Learned:** the invoice template needs the VAT number in the footer." });
    const base = { companyId: COMPANY, entityType: "issue", entityId: "i-ev", payload: { commentId: "c-ev", bodySnippet: "Done.", identifier: "PIB-95", agentId: "agent-books" } } as const;
    expect((await onCommentCreated(h.env, { ...base, actorType: "plugin", actorId: "partnersinbiz.cockpit" })).saved).toHaveLength(0);
    expect((await onCommentCreated(h.env, { ...base, actorType: "system", actorId: "system" })).saved).toHaveLength(0);
    expect((await onCommentCreated(h.env, { ...base, entityType: "project" as never, actorType: "agent", actorId: "agent-books" })).saved).toHaveLength(0);
    const result = await onCommentCreated(h.env, { ...base, actorType: "agent", actorId: "agent-books" });
    expect(result.saved).toHaveLength(1);
    const fact = (await store.getFact(h.ctx, COMPANY, result.saved[0]!.id))!;
    expect(fact.area).toBe("billing");
    expect(fact.createdByAgentId).toBe("agent-books");
    expect(fact.origin).toBe("harvest");
  });

  describe("a new client from the CRM (no facts yet)", () => {
    async function crm() {
      await h.client.query(`INSERT INTO ${NAMESPACE}.crm_companies (id, company_id, name, domain, lifecycle, updated_at) VALUES ('bs1', $1, 'Brightside Dental', 'https://www.brightsidedental.co.za', 'customer', now()), ('gone', $1, 'Old Client', null, 'churned', now())`, [COMPANY]);
      await h.client.query(`UPDATE ${NAMESPACE}.crm_companies SET deleted = true WHERE id = 'gone'`);
      await h.client.query(
        `INSERT INTO ${NAMESPACE}.crm_contacts (id, company_id, name, emails, account_ids, updated_at) VALUES ('ct1', $1, 'Jane Mokoena', ARRAY['jane@brightsidedental.co.za'], ARRAY['bs1'], now()), ('ct2', $1, 'Sam', ARRAY['sam@x.co.za'], ARRAY[]::text[], now()), ('ct3', $1, 'Thabo Nkosi', ARRAY['thabo@gmail.com'], ARRAY[]::text[], now())`,
        [COMPANY],
      );
    }

    it("files its first Learned lines under it, never company-wide, and keeps them out of other clients' briefs", async () => {
      await seedNorthwind();
      await crm();
      h.addIssue({ id: "i-bs", identifier: "PIB-100", title: "Update Brightside Dental's Google Business Profile", originKind: "plugin:partnersinbiz.seo" });
      h.comments.push({ id: "c-bs", companyId: COMPANY, issueId: "i-bs", authorAgentId: "agent-seo", authorUserId: null, body: "Done.\n\n**Learned:**\n- Their receptionist answers email only before 10:00.\n- Preference: they want before-and-after photos in every update." });
      const result = await harvestComment(h.env, COMPANY, { issueId: "i-bs", commentId: "c-bs", authorAgentId: "agent-seo", authorUserId: null });
      expect(result.saved).toHaveLength(2);
      const saved = await store.getFacts(h.ctx, COMPANY, result.saved.map((f) => f.id));
      for (const fact of saved) {
        expect(fact.clientRef).toBe("company:bs1");
        expect(fact.clientName).toBe("Brightside Dental");
      }
      // Northwind's next brief never sees them.
      h.addIssue({ id: "i-nw", identifier: "PIB-101", title: "[Northwind] Write the October blog post", originKind: "plugin:partnersinbiz.seo" });
      const northwind = await recall({ issueId: "PIB-101" });
      expect(northwind.data.facts.map((f: { text: string }) => f.text).join(" ")).not.toContain("receptionist");
      // Brightside's next brief has them.
      h.addIssue({ id: "i-bs2", identifier: "PIB-102", title: "Brightside Dental: monthly photo update", originKind: "plugin:partnersinbiz.seo" });
      const brightside = await recall({ issueId: "PIB-102" });
      expect(brightside.data.client.refs).toEqual(["company:bs1"]);
      expect(brightside.data.facts.map((f: { text: string }) => f.text)).toContain("They want before-and-after photos in every update.");
    });

    it("recognises the client by its website domain and by a contact who works there", async () => {
      await crm();
      h.addIssue({ id: "i-d", identifier: "PIB-110", title: "Fix the meta titles on brightsidedental.co.za", originKind: "plugin:partnersinbiz.seo" });
      h.comments.push({ id: "c-d", companyId: COMPANY, issueId: "i-d", authorAgentId: "agent-seo", authorUserId: null, body: "**Learned:** the site runs on Wix, so titles are set per page in the Wix editor." });
      const byDomain = await harvestComment(h.env, COMPANY, { issueId: "i-d", commentId: "c-d", authorAgentId: "agent-seo", authorUserId: null });
      expect((await store.getFact(h.ctx, COMPANY, byDomain.saved[0]!.id))!.clientRef).toBe("company:bs1");

      h.addIssue({ id: "i-c", identifier: "PIB-111", title: "Follow up with Jane Mokoena about the quote", originKind: "plugin:partnersinbiz.crm" });
      h.comments.push({ id: "c-c", companyId: COMPANY, issueId: "i-c", authorAgentId: "agent-am", authorUserId: null, body: "**Learned:** Jane signs off anything over R 10,000 herself." });
      const byContact = await harvestComment(h.env, COMPANY, { issueId: "i-c", commentId: "c-c", authorAgentId: "agent-am", authorUserId: null });
      expect((await store.getFact(h.ctx, COMPANY, byContact.saved[0]!.id))!.clientRef).toBe("company:bs1");

      // A contact with no company is its own client; a one-word contact name never matches (it would catch agents called Sam).
      h.addIssue({ id: "i-t", identifier: "PIB-112", title: "Send Thabo Nkosi the onboarding pack", originKind: "plugin:partnersinbiz.crm" });
      h.comments.push({ id: "c-t", companyId: COMPANY, issueId: "i-t", authorAgentId: "agent-am", authorUserId: null, body: "**Learned:** Thabo prefers WhatsApp to email." });
      const sole = await harvestComment(h.env, COMPANY, { issueId: "i-t", commentId: "c-t", authorAgentId: "agent-am", authorUserId: null });
      expect((await store.getFact(h.ctx, COMPANY, sole.saved[0]!.id))!.clientRef).toBe("contact:ct3");
      h.addIssue({ id: "i-s", identifier: "PIB-113", title: "Sam: tidy the routines", originKind: "plugin:partnersinbiz.cockpit" });
      h.comments.push({ id: "c-s", companyId: COMPANY, issueId: "i-s", authorAgentId: "agent-op", authorUserId: null, body: "**Learned:** routines need a named owner." });
      const own = await harvestComment(h.env, COMPANY, { issueId: "i-s", commentId: "c-s", authorAgentId: "agent-op", authorUserId: null });
      expect((await store.getFact(h.ctx, COMPANY, own.saved[0]!.id))!.clientRef).toBeNull();
      // A deleted CRM company is not a client any more.
      h.addIssue({ id: "i-g", identifier: "PIB-114", title: "Archive Old Client files", originKind: "plugin:partnersinbiz.cockpit" });
      h.comments.push({ id: "c-g", companyId: COMPANY, issueId: "i-g", authorAgentId: "agent-op", authorUserId: null, body: "**Learned:** archived files go to the cold-storage folder." });
      const gone = await harvestComment(h.env, COMPANY, { issueId: "i-g", commentId: "c-g", authorAgentId: "agent-op", authorUserId: null });
      expect((await store.getFact(h.ctx, COMPANY, gone.saved[0]!.id))!.clientRef).toBeNull();
    });

    it("a task for a person who works for three companies gets facts from all three", async () => {
      await h.client.query(`INSERT INTO ${NAMESPACE}.crm_companies (id, company_id, name, lifecycle, updated_at) VALUES ('g1', $1, 'Goosen Farming', 'customer', now()), ('g2', $1, 'Goosen Legal', 'customer', now()), ('g3', $1, 'Goosen Auctions', 'customer', now()), ('g4', $1, 'Unrelated Co', 'customer', now())`, [COMPANY]);
      await h.client.query(`INSERT INTO ${NAMESPACE}.crm_contacts (id, company_id, name, emails, account_ids, updated_at) VALUES ('pg', $1, 'Pieter Goosen', ARRAY['pieter@example.co.za'], ARRAY['g3','g1','g2'], now())`, [COMPANY]);
      for (const [ref, name] of [["company:g1", "Goosen Farming"], ["company:g2", "Goosen Legal"], ["company:g3", "Goosen Auctions"], ["company:g4", "Unrelated Co"]] as const) {
        const r = await add({ text: `${name} wants invoices sent to their bookkeeper, not to Pieter.`, client: ref, clientName: name, area: "crm" });
        expect(r.error).toBeUndefined();
      }
      h.addIssue({ id: "i-pg", identifier: "PIB-120", title: "Draft an email to Pieter Goosen about the year-end paperwork", originKind: "plugin:partnersinbiz.crm" });
      const brief = await recall({ issueId: "PIB-120" });
      expect(brief.error).toBeUndefined();
      expect([...brief.data.client.refs].sort()).toEqual(["company:g1", "company:g2", "company:g3"]);
      const texts: string[] = brief.data.facts.map((f: { text: string }) => f.text);
      for (const name of ["Goosen Farming", "Goosen Legal", "Goosen Auctions"]) expect(texts.some((t) => t.startsWith(name))).toBe(true);
      expect(texts.some((t) => t.startsWith("Unrelated Co"))).toBe(false);
    });

    it("lets the memory tools take the CRM name or ref (the name comes from the CRM)", async () => {
      await crm();
      const byName = await add({ text: "Brightside Dental closes on Wednesday afternoons.", client: "Brightside Dental" });
      expect(byName.error).toBeUndefined();
      expect(byName.data.fact).toMatchObject({ clientRef: "company:bs1", clientName: "Brightside Dental" });
      const byRef = await add({ text: "Brightside Dental's brand colour is teal.", client: "company:bs1" });
      expect(byRef.error).toBeUndefined();
      expect(byRef.data.fact.clientName).toBe("Brightside Dental");
      const byDomain = await add({ text: "Their booking page is on Calendly.", client: "brightsidedental.co.za" });
      expect(byDomain.data.fact.clientRef).toBe("company:bs1");
    });

    it("the weekly review flags company-wide facts that name a client, with how to move them", async () => {
      await crm();
      const wide = await add({ text: "Brightside Dental wants invoices on the 1st.", client: "own", area: "billing" });
      await add({ text: "Always reply to leads within one working day.", client: "own" });
      const review = await tool("memory-review", {});
      expect(review.data.misfiled).toEqual([expect.objectContaining({ id: wide.data.id, clientRef: "company:bs1", clientName: "Brightside Dental", area: "billing" })]);
      expect(review.data.misfiled[0].suggestion).toContain(`supersedes: "${wide.data.id}"`);
      expect(review.content).toContain("1 company-wide fact names a client");
      // Moving it: memory-add for the client, superseding the company-wide one.
      const moved = await add({ text: "Brightside Dental wants invoices on the 1st.", client: "company:bs1", area: "billing", supersedes: wide.data.id });
      expect(moved.data.superseded).toBe(wide.data.id);
      expect((await tool("memory-review", {})).data.misfiled).toEqual([]);
    });
  });

  it("unpins a rule when its kind changes to one that cannot be pinned", async () => {
    const rule = await add({ text: "Never merge on Fridays without green checks.", client: "own", kind: "rule", pinned: true });
    expect(rule.data.fact.pinned).toBe(true);
    const changed = await tool("memory-update", { id: rule.data.id, kind: "lesson" });
    expect(changed.error).toBeUndefined();
    expect((await store.getFact(h.ctx, COMPANY, rule.data.id))!.pinned).toBe(false);
  });

  it("finds archived facts only when asked to", async () => {
    const r = await add({ text: "Northwind used to host on Afrihost before WP Engine.", client: "company:nw", clientName: "Northwind", area: "seo" });
    await tool("memory-update", { id: r.data.id, status: "archived" });
    const normal = await tool("memory-search", { query: "Northwind hosting Afrihost" });
    expect(normal.data.facts).toHaveLength(0);
    const deep = await tool("memory-search", { query: "Northwind hosting Afrihost", includeArchived: true });
    expect(deep.data.facts.map((f: { id: string }) => f.id)).toEqual([r.data.id]);
    expect(deep.content).toContain("archived");
  });

  it("exports everything and imports it back without duplicates; another company gets only company-wide facts", async () => {
    await add({ text: "Northwind pays invoices on the 25th of each month.", client: "company:nw", clientName: "Northwind", area: "billing" });
    await add({ text: "Never publish anything on Sundays.", client: "own", kind: "rule", pinned: true });
    const old = await add({ text: "Quotes are valid for 14 days.", client: "own", area: "billing" });
    await add({ text: "Quotes are valid for 30 days.", client: "own", area: "billing", supersedes: old.data.id });
    const archived = await add({ text: "The office closes at 16:00 on Fridays.", client: "own", area: "operations" });
    await tool("memory-update", { id: archived.data.id, status: "archived" });
    const file = JSON.parse(JSON.stringify(await exportMemory(h.env, COMPANY)));
    expect(file.format).toBe("pib-company-memory");
    expect(file.facts).toHaveLength(5);

    // Same company: nothing new (all already there), superseded history skipped.
    const again = await importMemory(h.env, COMPANY, file, { agentId: null, runId: null, userId: "user-1" });
    expect(again).toMatchObject({ added: 0, skippedSuperseded: 1, skippedClient: 0 });
    expect(again.duplicates).toBe(4); // active and archived ones are already here; restoring never resurrects a retired fact

    // Another company: only company-wide facts, archived stays archived, pinned rule stays pinned.
    const other = await importMemory(h.env, OTHER_COMPANY, file, { agentId: null, runId: null, userId: "user-2" });
    expect(other).toMatchObject({ skippedClient: 1, skippedSuperseded: 1 });
    expect(other.added).toBe(3);
    const otherFacts = await store.exportFacts(h.ctx, OTHER_COMPANY);
    expect(otherFacts.every((f) => f.clientRef === null && f.origin === "person")).toBe(true);
    expect(otherFacts.find((f) => f.text.startsWith("Never publish"))!.pinned).toBe(true);
    expect(otherFacts.find((f) => f.text.startsWith("The office"))!.status).toBe("archived");

    await expect(importMemory(h.env, COMPANY, { format: "nope" }, { agentId: null, runId: null, userId: "u" })).rejects.toThrow("not a company memory export");
    await expect(importMemory(h.env, COMPANY, { ...file, version: 99 }, { agentId: null, runId: null, userId: "u" })).rejects.toThrow("version 99");
    const secret = await importMemory(h.env, OTHER_COMPANY, { ...file, facts: [{ text: "The admin password: Winter2026!", status: "active" }] }, { agentId: null, runId: null, userId: "u" });
    expect(secret.invalid[0]!.reason).toContain("password");
  });
});

