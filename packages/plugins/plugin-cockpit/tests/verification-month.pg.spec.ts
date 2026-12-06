/**
 * Monthly verification figures (PAR-16633) on a real Postgres with the host's SQL rules: the repo of an issue
 * through its project's workspace, exact spend buckets, per-seat first-pass, two companies, GitHub failure modes
 * with a fake fetch, the 20 s tool deadline and the monthly job.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ORIGIN, ORIGIN_ID } from "../src/constants.js";
import { saveTeam } from "../src/roles.js";
import { GithubReader, verificationMonthTool, verificationMonthReports } from "../src/verification-month.js";
import { mergedQuery, monthBounds, revertQuery, searchUrl } from "../src/verification-month-model.js";
import { COMPANY, OTHER_COMPANY, embeddedAvailable } from "./helpers/pg.js";
import { startWorlds, type Hybrid } from "./helpers/hybrid.js";

const available = await embeddedAvailable();
const d = available ? describe : describe.skip;

const A = COMPANY;
const B = OTHER_COMPANY;
const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const SAM = u(901); // build
const VERA = u(902); // verify, Code Reviewer: the headline
const TOBY = u(903); // verify
const QUINN = u(904); // verify
const ADA = u(905); // plan
const MARCUS = u(906); // engineer role, Head of Engineering: other
const OP = u(907); // the Operator: other
const GHOST = u(999); // deleted: not in the agent list
const P = { pib: u(11), seo: u(12), velox: u(13), local: u(14), none: u(15), other: u(16) };
const I = { pib: u(21), seo: u(22), velox: u(23), local: u(24), none: u(25), early: u(26), dec: u(27), other: u(28) };
const NOW = "2026-12-06T10:00:00.000Z";
const JOB_NOW = "2026-12-01T05:00:00.000Z";
const RUN = { agentId: OP, runId: "run-1", companyId: A, projectId: "" };

type Reply = { status: number; headers?: Record<string, string>; body?: unknown } | "hang";
const reply = (r: Reply) =>
  r === "hang"
    ? new Promise<never>(() => undefined)
    : Promise.resolve({ status: r.status, headers: { get: (k: string) => r.headers?.[k.toLowerCase()] ?? null }, json: async () => r.body ?? {} });

d("verification month (Postgres)", () => {
  let worlds: Awaited<ReturnType<typeof startWorlds>>;
  beforeAll(async () => {
    worlds = await startWorlds();
  }, 120_000);
  afterAll(async () => {
    await worlds?.stop();
  });

  const agent = (id: string, name: string, role: string, title: string) => ({ id, companyId: A, name, status: "idle", role, title });
  const AGENTS = [agent(SAM, "Sam", "engineer", "Software Engineer"), agent(VERA, "Vera", "qa", "Code Reviewer"), agent(TOBY, "Toby", "qa", "Dogfood Tester"), agent(QUINN, "Quinn", "qa", "Plan Reviewer"), agent(ADA, "Ada", "engineer", "Software Architect"), agent(MARCUS, "Marcus", "engineer", "Head of Engineering"), agent(OP, "PiB", "ceo", "Chief of Staff")];

  async function make(now = NOW, config: Record<string, unknown> = { credentialChecks: { github: "tok" } }) {
    const w = await worlds.make({ savedConfigs: { [A]: config }, prefixes: { [A]: "PAR" }, agents: AGENTS }, now);
    const spaces = new Map<string, Array<{ companyId: string; repoUrl: string | null; isPrimary: boolean; createdAt: string }>>();
    const ws = (project: string, companyId: string, repoUrl: string | null, isPrimary: boolean, createdAt: string) => spaces.set(project, [...(spaces.get(project) ?? []), { companyId, repoUrl, isPrimary, createdAt }]);
    (w.ctx as unknown as { projects: unknown }).projects = {
      listWorkspaces: async (projectId: string, companyId: string) =>
        (spaces.get(projectId) ?? []).filter((s) => s.companyId === companyId).map((s) => ({ id: "w", projectId, name: "ws", path: "/x", repoUrl: s.repoUrl, repoRef: null, defaultRef: null, isPrimary: s.isPrimary, createdAt: s.createdAt, updatedAt: s.createdAt })),
    };
    const q = (sql: string, params: unknown[] = []) => w.client.query(sql, params);
    const project = (id: string, name: string, company = A) => q(`INSERT INTO public.projects (id, company_id, name) VALUES ($1, $2, $3)`, [id, company, name]);
    const issue = (id: string, identifier: string, projectId: string | null, company = A) => q(`INSERT INTO public.issues (id, company_id, identifier, title, status, project_id) VALUES ($1, $2, $3, 't', 'done', $4)`, [id, company, identifier, projectId]);
    const run = (agentId: string, issueId: string | null, usd: number | null, at: string, company = A) =>
      q(`INSERT INTO public.heartbeat_runs (id, company_id, agent_id, status, started_at, usage_json, issue_id) VALUES (gen_random_uuid(), $1, $2, 'succeeded', $3, $4::jsonb, $5)`, [company, agentId, at, usd === null ? "{}" : JSON.stringify({ costUsd: usd }), issueId]);
    const verdict = (agentId: string, issueId: string, body: string, at: string, company = A) =>
      q(`INSERT INTO public.issue_comments (company_id, issue_id, author_agent_id, body, created_at) VALUES ($1, $2, $3, $4, $5)`, [company, issueId, agentId, body, at]);
    return { w, ws, q, project, issue, run, verdict };
  }

  /** The shared world: see the expected numbers in the tests. */
  async function seed(m: Awaited<ReturnType<typeof make>>) {
    const { ws, project, issue, run, verdict } = m;
    await project(P.pib, "PiB Platform");
    await project(P.seo, "SEO");
    await project(P.velox, "Velox");
    await project(P.local, "Local only");
    await project(P.none, "No workspace");
    await project(P.other, "Other company project", B);
    // Two projects share one repo; the SEO one spells it differently.
    ws(P.pib, A, "https://github.com/Partners-in-Biz/pib-paperclip.git", true, "2026-01-01T00:00:00Z");
    ws(P.seo, A, "https://GitHub.com/partners-in-biz/PIB-PAPERCLIP/", false, "2026-02-01T00:00:00Z");
    // Two workspaces: the primary wins over the older one (and its userinfo never shows).
    ws(P.velox, A, "https://github.com/Partners-in-Biz/velox-math-challenge", false, "2025-01-01T00:00:00Z");
    ws(P.velox, A, "https://user:ghp_leak@github.com/Partners-in-Biz/velox.git", true, "2026-03-01T00:00:00Z");
    // A primary with no repo (a local path) and nothing else.
    ws(P.local, A, null, true, "2026-01-01T00:00:00Z");
    // Another company's project on the very same repo: nothing of it may appear.
    ws(P.other, B, "https://github.com/Partners-in-Biz/pib-paperclip.git", true, "2026-01-01T00:00:00Z");
    await issue(I.pib, "PAR-1", P.pib);
    await issue(I.seo, "PAR-2", P.seo);
    await issue(I.velox, "PAR-3", P.velox);
    await issue(I.local, "PAR-4", P.local);
    await issue(I.none, "PAR-5", P.none);
    await issue(I.early, "PAR-6", P.pib);
    await issue(I.dec, "PAR-7", P.pib);
    await issue(I.other, "OTH-1", P.other, B);

    // Spend (USD): pib-paperclip build 1.25 + 0.333333 + 0.01 (last ms of the month), verify 0.5.
    await run(SAM, I.pib, 1.25, "2026-11-10T10:00:00Z");
    await run(SAM, I.seo, 0.333333, "2026-11-11T10:00:00Z");
    await run(VERA, I.pib, 0.5, "2026-11-12T10:00:00Z");
    await run(SAM, I.pib, 0.01, "2026-11-30T23:59:59.999Z");
    await run(SAM, I.pib, 100, "2026-12-01T00:00:00Z"); // first instant of December: out
    await run(SAM, I.pib, 100, "2026-10-31T23:59:59.999Z"); // last instant of October: out
    await run(ADA, I.velox, 2, "2026-11-05T10:00:00Z");
    await run(MARCUS, I.velox, 1, "2026-11-06T10:00:00Z");
    await run(GHOST, I.local, 0.1, "2026-11-07T10:00:00Z"); // deleted agent: other; project without a repo
    await run(SAM, I.none, 0.2, "2026-11-08T10:00:00Z");
    await run(SAM, null, 0.7, "2026-11-09T10:00:00Z"); // no issue
    await run(SAM, I.pib, null, "2026-11-09T11:00:00Z"); // no usage: counted as a run, 0 USD
    await run(SAM, I.other, 50, "2026-11-10T10:00:00Z", B);

    // First verdicts. I.pib: Quinn (plan review) came first, then Vera: both count for their own seat.
    await verdict(QUINN, I.pib, "CHANGES NEEDED: plan gaps", "2026-11-05T09:00:00Z");
    await verdict(VERA, I.pib, "PASS: fine", "2026-11-10T09:00:00Z");
    await verdict(VERA, I.seo, "CHANGES NEEDED: tests", "2026-11-11T09:00:00Z");
    await verdict(VERA, I.seo, "PASS: fixed", "2026-11-12T09:00:00Z"); // second verdict: not the first
    await verdict(TOBY, I.seo, "DOGFOOD: PASS", "2026-11-13T09:00:00Z");
    await verdict(VERA, I.velox, "FAIL: broken", "2026-11-20T09:00:00Z");
    await verdict(VERA, I.velox, "looks fine to me, thanks", "2026-11-21T09:00:00Z"); // not a verdict
    await verdict(VERA, I.early, "CHANGES NEEDED: x", "2026-10-28T09:00:00Z"); // first verdict last month
    await verdict(VERA, I.early, "PASS: now", "2026-11-03T09:00:00Z");
    await verdict(VERA, I.dec, "PASS: late", "2026-12-02T09:00:00Z"); // next month
    await verdict(VERA, I.other, "PASS: other company", "2026-11-10T09:00:00Z", B);
  }

  const okFetch = (log?: string[]) => async (url: string) => {
    log?.push(url);
    const q = new URL(url).searchParams.get("q") ?? "";
    return reply(q.includes("revert in:title") ? { status: 200, body: { total_count: 2, incomplete_results: false, items: [{ title: 'Revert "feat: x"' }, { title: "fix: revert flag" }] } } : { status: 200, body: { total_count: 200, incomplete_results: false, items: [] } });
  };

  describe("the database figures", () => {
    it("maps repos through projects, sums exactly, splits by seat class and per-seat first-pass", async () => {
      const m = await make();
      await seed(m);
      (m.w.env as { fetchImpl?: unknown }).fetchImpl = okFetch();
      const out = await verificationMonthTool(m.w.env, A, { month: "2026-11", repos: ["Partners-in-Biz/pib-paperclip"] }, null);
      const byRepo = Object.fromEntries(out.rows.map((r) => [r.repo, r]));
      // Another company's project, even on the same repo, adds nothing; no other repo appears.
      expect(Object.keys(byRepo).sort()).toEqual(["(no issue)", "(no repo)", "Partners-in-Biz/pib-paperclip", "Partners-in-Biz/velox"]);
      expect(JSON.stringify(out)).not.toMatch(/ghp_leak|velox-math-challenge|Other company/);

      const pib = byRepo["Partners-in-Biz/pib-paperclip"]!;
      expect(pib.projects).toEqual(["PiB Platform", "SEO"]);
      expect(pib.spend).toMatchObject({ build: 1.593333, verify: 0.5, plan: 0, other: 0, total: 2.093333, verifyShare: 0.239 });
      expect(pib.runs).toBe(5);
      expect(byRepo["Partners-in-Biz/velox"]!.spend).toMatchObject({ build: 0, verify: 0, plan: 2, other: 1, total: 3 });
      expect(byRepo["(no repo)"]!.spend).toMatchObject({ build: 0.2, other: 0.1, total: 0.3 }); // no workspace, a repo-less primary and a deleted agent
      expect(byRepo["(no issue)"]!.spend).toMatchObject({ build: 0.7, total: 0.7 });

      // The buckets add up to the month total, which an independent query reads.
      const exact = await m.q(`SELECT sum(round((usage_json ->> 'costUsd')::numeric * 1000000))::bigint AS micro FROM public.heartbeat_runs WHERE company_id = $1 AND started_at >= '2026-11-01' AND started_at < '2026-12-01'`, [A]);
      const micro = Number((exact.rows[0] as { micro: string }).micro);
      const summed = out.rows.reduce((s, r) => s + Math.round(r.spend.total * 1e6), 0);
      expect(summed).toBe(micro);
      for (const r of out.rows) expect(Math.round((r.spend.build + r.spend.verify + r.spend.plan + r.spend.other) * 1e6)).toBe(Math.round(r.spend.total * 1e6));

      // Two seats on one issue: Quinn's earlier verdict does not hide Vera's. Last month's and next month's first verdicts are out.
      const seat = (repo: string, name: string) => byRepo[repo]!.firstPass.find((s) => s.name === name);
      expect(seat("Partners-in-Biz/pib-paperclip", "Vera")).toMatchObject({ headline: true, reviewed: 2, firstPassApproved: 1, rate: 0.5, sampleIssues: ["PAR-2", "PAR-1"] });
      expect(seat("Partners-in-Biz/pib-paperclip", "Toby")).toMatchObject({ headline: false, reviewed: 1, firstPassApproved: 1, rate: 1 });
      expect(seat("Partners-in-Biz/pib-paperclip", "Quinn")).toMatchObject({ reviewed: 1, firstPassApproved: 0, rate: 0 });
      expect(seat("Partners-in-Biz/velox", "Vera")).toMatchObject({ reviewed: 1, firstPassApproved: 0 });
      expect(out.markdown).toContain("Vera (headline)");
    });

    it("reads GitHub for the repo asked for only, with the pinned queries, and marks the others not read", async () => {
      const m = await make();
      await seed(m);
      const urls: string[] = [];
      (m.w.env as { fetchImpl?: unknown }).fetchImpl = okFetch(urls);
      const out = await verificationMonthTool(m.w.env, A, { month: "2026-11", repos: ["Partners-in-Biz/pib-paperclip"] }, null);
      const b = monthBounds("2026-11", new Date(NOW));
      expect(urls).toEqual([searchUrl(mergedQuery("Partners-in-Biz/pib-paperclip", b)), searchUrl(revertQuery("Partners-in-Biz/pib-paperclip", b))]);
      const pib = out.rows.find((r) => r.repo === "Partners-in-Biz/pib-paperclip")!;
      expect(pib).toMatchObject({ github: "read", merged: 200, reverted: 1, revertRate: 0.005, githubReason: null });
      expect(out.rows.find((r) => r.repo === "Partners-in-Biz/velox")).toMatchObject({ github: "not_read", merged: null });
      expect(out.markdown).toContain("| not read | not read | not read |");
    });

    it("refuses a current month, more than 3 repos and a non-GitHub repo", async () => {
      const m = await make();
      await expect(verificationMonthTool(m.w.env, A, { month: "2026-12" }, null)).rejects.toThrow("not over yet");
      await expect(verificationMonthTool(m.w.env, A, { month: "2026-11", repos: ["a/b", "a/c", "a/d", "a/e"] }, null)).rejects.toThrow("at most 3");
      await expect(verificationMonthTool(m.w.env, A, { month: "2026-11", repos: ["nope"] }, null)).rejects.toThrow("not a GitHub owner/repo");
    });

    it("answers through the registered tool", async () => {
      const m = await make();
      await seed(m);
      (m.w.env as { fetchImpl?: unknown }).fetchImpl = okFetch();
      const res = (await m.w.tools.get("verification-month")!({ month: "2026-11", repos: ["Partners-in-Biz/pib-paperclip"] }, RUN)) as { error?: string; data: { rows: unknown[]; markdown: string } };
      expect(res.error).toBeUndefined();
      expect(res.data.rows).toHaveLength(4);
      const bad = (await m.w.tools.get("verification-month")!({ month: "2026-12" }, RUN)) as { error?: string };
      expect(bad.error).toContain("not over yet");
    });
  });

  describe("GitHub failures give unknown with a reason, never 0", () => {
    const b = monthBounds("2026-11", new Date(NOW));
    const reader = (over: { token?: string | undefined; fetchImpl: (url: string) => Promise<unknown>; timeoutMs?: number; deadlineAt?: number; nowMs?: () => number }) =>
      new GithubReader({ token: "tok", timeoutMs: 30, ...over, fetchImpl: over.fetchImpl as never });
    const calls = () => {
      const n = { count: 0 };
      return n;
    };

    it("non-2xx", async () => {
      const n = calls();
      const r = reader({ fetchImpl: async () => (n.count++, reply({ status: 500 })) });
      expect(await r.readRepo("o/r", b)).toEqual({ merged: null, reverted: null, reason: "merged: http_500; reverts: http_500" });
    });

    it("timeout", async () => {
      const r = reader({ fetchImpl: () => reply("hang") });
      expect(await r.readRepo("o/r", b)).toEqual({ merged: null, reverted: null, reason: "merged: timeout; reverts: timeout" });
    });

    it("no token", async () => {
      const n = calls();
      const r = reader({ token: undefined, fetchImpl: async () => (n.count++, reply({ status: 200 })) });
      expect(await r.readRepo("o/r", b)).toEqual({ merged: null, reverted: null, reason: "merged: no_token; reverts: no_token" });
      expect(n.count).toBe(0);
    });

    it("incomplete_results", async () => {
      const r = reader({ fetchImpl: async () => reply({ status: 200, body: { total_count: 5, incomplete_results: true, items: [] } }) });
      expect(await r.readRepo("o/r", b)).toMatchObject({ merged: null, reverted: null, reason: "merged: incomplete_results; reverts: incomplete_results" });
    });

    it.each([
      ["403 with no quota left", { status: 403, headers: { "x-ratelimit-remaining": "0" } }],
      ["429", { status: 429 }],
      ["403 secondary limit with retry-after", { status: 403, headers: { "retry-after": "60" } }],
    ])("%s stops every later call", async (_name, first) => {
      const n = calls();
      const r = reader({ fetchImpl: async () => (n.count++, reply(first as Reply)) });
      expect(await r.readRepo("o/r", b)).toEqual({ merged: null, reverted: null, reason: "merged: rate_limited; reverts: rate_limited" });
      expect(await r.readRepo("o/other", b)).toEqual({ merged: null, reverted: null, reason: "merged: rate_limited; reverts: rate_limited" });
      expect(n.count).toBe(1);
    });

    it("a plain 403 without rate-limit signs is only that repo's failure", async () => {
      const n = calls();
      const r = reader({ fetchImpl: async () => (n.count++, reply({ status: 403, headers: { "x-ratelimit-remaining": "17" } })) });
      expect((await r.readRepo("o/r", b)).reason).toBe("merged: http_403; reverts: http_403");
      expect(n.count).toBe(2);
    });

    it("pages through more than 100 revert candidates and counts only titles that start with Revert", async () => {
      const pages: number[] = [];
      const r = reader({
        fetchImpl: async (url: string) => {
          const sp = new URL(url).searchParams;
          if (!sp.get("q")!.includes("revert in:title")) return reply({ status: 200, body: { total_count: 400, items: [] } });
          const page = Number(sp.get("page") ?? 1);
          pages.push(page);
          const items = page === 1 ? Array.from({ length: 100 }, (_, i) => ({ title: `rework ${i} revert` })) : [{ title: 'Revert "a"' }, { title: "revert b" }];
          return reply({ status: 200, body: { total_count: 102, incomplete_results: false, items } });
        },
      });
      expect(await r.readRepo("o/r", b)).toEqual({ merged: 400, reverted: 2, reason: null });
      expect(pages).toEqual([1, 2]);
    });

    it("marks reverts unknown when GitHub says there are more than it can list", async () => {
      const r = reader({ fetchImpl: async (url: string) => reply({ status: 200, body: { total_count: new URL(url).searchParams.get("q")!.includes("revert") ? 1200 : 9, items: [] } }) });
      expect(await r.readRepo("o/r", b)).toEqual({ merged: 9, reverted: null, reason: "reverts: truncated" });
    });

    it("the 20 s tool deadline marks the repos it did not reach unknown", async () => {
      const m = await make();
      await seed(m);
      let clock = 1_000_000_000_000;
      (m.w.env as { fetchImpl?: unknown }).fetchImpl = async (url: string) => {
        clock += 12_000; // each call takes 12 s
        return okFetch()(url);
      };
      const out = await verificationMonthTool(m.w.env, A, { month: "2026-11", repos: ["Partners-in-Biz/pib-paperclip", "Partners-in-Biz/velox"] }, null, { deadlineMs: 20_000, nowMs: () => clock });
      const row = (repo: string) => out.rows.find((r) => r.repo === repo)!;
      expect(row("Partners-in-Biz/pib-paperclip")).toMatchObject({ merged: 200, githubReason: null }); // started at 0 s and 12 s
      expect(row("Partners-in-Biz/velox")).toMatchObject({ github: "read", merged: null, reverted: null, revertRate: null, githubReason: "merged: deadline; reverts: deadline" });
      expect(out.markdown).toContain("- Partners-in-Biz/velox: merged: deadline; reverts: deadline");
    });

    it("a tool call with no GitHub token still returns the database figures", async () => {
      const m = await make(NOW, { healthIssue: true });
      await seed(m);
      const out = await verificationMonthTool(m.w.env, A, { month: "2026-11", repos: ["Partners-in-Biz/pib-paperclip"] }, null);
      expect(out.rows.find((r) => r.repo === "Partners-in-Biz/pib-paperclip")).toMatchObject({ merged: null, githubReason: "merged: no_token; reverts: no_token", spend: { total: 2.093333 } });
    });
  });

  describe("the monthly job", () => {
    const reports = (w: Hybrid) => [...w.issues.values()].filter((i) => i.originKind === ORIGIN.verificationMonth);

    it("opens one issue per company-month for the Operator, and a rerun updates it", async () => {
      const m = await make(JOB_NOW);
      await seed(m);
      (m.w.env as { fetchImpl?: unknown }).fetchImpl = okFetch();
      await saveTeam(m.w.env, A, { operatorAgentId: OP }, "user-owner");
      await m.w.jobs.get("verification-month-report")!();
      const [issue] = reports(m.w);
      expect(reports(m.w)).toHaveLength(1);
      expect(issue).toMatchObject({ title: "Verification report 2026-11", assigneeAgentId: OP, originId: `${ORIGIN_ID.verificationMonth}${A}:2026-11` });
      expect(issue!.description).toContain("| Partners-in-Biz/pib-paperclip (PiB Platform, SEO) | 200 | 1 | 0.5% |");
      expect(issue!.description).toContain("| Partners-in-Biz/velox (Velox) | 200 | 1 | 0.5% |");
      expect(issue!.description).not.toMatch(/ghp_leak/);

      await m.run(SAM, I.pib, 1, "2026-11-15T10:00:00Z"); // a late run
      await m.w.jobs.get("verification-month-report")!();
      expect(reports(m.w)).toHaveLength(1);
      expect(reports(m.w)[0]!.description).toContain("| $2.59 |");
    });

    it("does nothing without an Operator role", async () => {
      const m = await make(JOB_NOW);
      await seed(m);
      (m.w.env as { fetchImpl?: unknown }).fetchImpl = okFetch();
      await saveTeam(m.w.env, A, {}, "user-owner");
      expect(await verificationMonthReports(m.w.env)).toEqual({ no_operator: 1 });
      expect(reports(m.w)).toHaveLength(0);
    });

    it("fails closed when the company cannot be read: no issue, and the job says so", async () => {
      const m = await make(JOB_NOW);
      await seed(m);
      await saveTeam(m.w.env, A, { operatorAgentId: OP }, "user-owner");
      (m.w.ctx as unknown as { agents: { list: () => Promise<never> } }).agents.list = async () => {
        throw new Error("agents unreadable");
      };
      await expect(verificationMonthReports(m.w.env)).rejects.toThrow("failed for its company");
      expect(reports(m.w)).toHaveLength(0);
    });
  });
});
