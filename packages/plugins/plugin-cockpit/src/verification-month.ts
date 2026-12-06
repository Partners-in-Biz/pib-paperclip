/**
 * Monthly verification figures per repo (PAR-16633): the SQL reads, the GitHub
 * search calls, the tool and the monthly report job. Rules and rendering are in
 * `verification-month-model.ts`.
 *
 * Repo = issue -> project -> that project's workspace repo URL. Spend is the
 * notional USD in `heartbeat_runs.usage_json.costUsd`, summed as whole
 * micro-dollars so the class buckets add up to the month total exactly.
 */
import { configSaved, createWorkIssue, readConfig, SecretResolver } from "@partnersinbiz/pib-plugin-kit";
import { ORIGIN, ORIGIN_ID } from "./constants.js";
import { listRoles } from "./db.js";
import type { Env } from "./env.js";
import { message, throwIfEveryCompanyFailed } from "./env.js";
import { usage, VERDICT_FIRST_LINE_SQL } from "./measure.js";
import { classifyReviewVerdict, REVIEW_AGENT } from "./measure-model.js";
import { PR_TOKEN_PATH } from "./pr-merge.js";
import {
  classifySeat,
  isRevertTitle,
  mergedQuery,
  monthBounds,
  NO_ISSUE,
  NO_REPO,
  parseGithubRepo,
  pickProjectRepo,
  previousMonth,
  renderReport,
  revertQuery,
  revertRate,
  searchUrl,
  spendBuckets,
  type GithubRepo,
  type MonthBounds,
  type RepoRow,
  type SeatClass,
  type SeatFirstPass,
  type WorkspaceRow,
} from "./verification-month-model.js";

type Raw = Record<string, unknown>;
const text = (value: unknown): string | null => (value == null || value === "" ? null : String(value));

// ---------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------

export const GITHUB_CALL_TIMEOUT_MS = 4_000;
/** The tool answers within the host's 30 s RPC limit: the GitHub part stops 20 s after the tool started. */
export const TOOL_DEADLINE_MS = 20_000;
/** GitHub search allows 30 requests a minute. */
export const JOB_SPACING_MS = 2_500;
const MAX_REVERT_PAGES = 10;

type FetchLike = (url: string, init?: Record<string, unknown>) => Promise<{ status: number; headers?: { get(name: string): string | null }; json(): Promise<unknown> }>;

export interface GithubOptions {
  token: string | undefined;
  fetchImpl: FetchLike;
  timeoutMs?: number;
  /** Epoch ms after which no call starts (the rest is unknown, reason `deadline`). */
  deadlineAt?: number | null;
  nowMs?: () => number;
  spacingMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

type Search = { ok: true; total: number; items: Array<{ title: string }> } | { ok: false; reason: string };

/** One run's GitHub reads: a rate limit or the deadline stops every later call. */
export class GithubReader {
  private stopped: string | null = null;
  private calls = 0;
  constructor(private readonly o: GithubOptions) {}

  private now(): number {
    return (this.o.nowMs ?? Date.now)();
  }

  async search(q: string, page = 1): Promise<Search> {
    if (!this.o.token) return { ok: false, reason: "no_token" };
    if (this.stopped) return { ok: false, reason: this.stopped };
    if (this.o.deadlineAt != null && this.now() >= this.o.deadlineAt) {
      this.stopped = "deadline";
      return { ok: false, reason: "deadline" };
    }
    if (this.calls > 0 && (this.o.spacingMs ?? 0) > 0) await (this.o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))))(this.o.spacingMs!);
    this.calls += 1;
    const remaining = this.o.deadlineAt != null ? this.o.deadlineAt - this.now() : Infinity;
    const timeoutMs = Math.max(1, Math.min(this.o.timeoutMs ?? GITHUB_CALL_TIMEOUT_MS, remaining));
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error("timeout"));
        }, timeoutMs);
      });
      const res = await Promise.race([
        this.o.fetchImpl(searchUrl(q, page), { headers: { Authorization: `Bearer ${this.o.token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "paperclip-cockpit" }, signal: controller.signal }),
        timeout,
      ]);
      if (res.status < 200 || res.status > 299) {
        // 429, or 403 with no quota left or a retry-after (the secondary limit): stop reading for this run.
        const limited = res.status === 429 || (res.status === 403 && (res.headers?.get("x-ratelimit-remaining") === "0" || res.headers?.get("retry-after") != null));
        if (limited) {
          this.stopped = "rate_limited";
          return { ok: false, reason: "rate_limited" };
        }
        return { ok: false, reason: `http_${res.status}` };
      }
      const body = (await res.json()) as { total_count?: unknown; incomplete_results?: unknown; items?: unknown };
      if (body.incomplete_results === true) return { ok: false, reason: "incomplete_results" };
      if (typeof body.total_count !== "number" || !Array.isArray(body.items)) return { ok: false, reason: "bad_response" };
      return { ok: true, total: body.total_count, items: (body.items as Array<Raw>).map((i) => ({ title: String(i.title ?? "") })) };
    } catch (error) {
      return { ok: false, reason: message(error) === "timeout" ? "timeout" : "network" };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Merged PRs and reverted PRs of one repo for a month; each is null with a reason when it could not be read. */
  async readRepo(slug: string, bounds: MonthBounds): Promise<{ merged: number | null; reverted: number | null; reason: string | null }> {
    const reasons: string[] = [];
    const m = await this.search(mergedQuery(slug, bounds));
    if (!m.ok) reasons.push(`merged: ${m.reason}`);
    let reverted: number | null = null;
    const first = await this.search(revertQuery(slug, bounds));
    if (!first.ok) reasons.push(`reverts: ${first.reason}`);
    else if (first.total > 1000) reasons.push("reverts: truncated");
    else {
      const titles = first.items.map((i) => i.title);
      let page = 1;
      let failed: string | null = null;
      while (titles.length < first.total && page < MAX_REVERT_PAGES && !failed) {
        page += 1;
        const next = await this.search(revertQuery(slug, bounds), page);
        if (!next.ok) failed = next.reason;
        else if (next.items.length === 0) break;
        else titles.push(...next.items.map((i) => i.title));
      }
      if (failed) reasons.push(`reverts: ${failed}`);
      else if (titles.length < first.total) reasons.push("reverts: truncated");
      else reverted = titles.filter(isRevertTitle).length;
    }
    return { merged: m.ok ? m.total : null, reverted, reason: reasons.length ? reasons.join("; ") : null };
  }
}

// ---------------------------------------------------------------------------
// Database reads
// ---------------------------------------------------------------------------

const WORKSPACE_BATCH = 10;

interface ProjectInfo {
  name: string;
  repo: GithubRepo | null;
}

/** Every project of the company with the repo of its workspaces (primary first, else the oldest with a repo). Repo URLs are parsed to owner/repo and never kept. */
async function readProjects(env: Env, companyId: string): Promise<Map<string, ProjectInfo>> {
  const rows = await env.ctx.db.query<Raw>(`SELECT id::text AS project_id, name FROM public.projects WHERE company_id = $1::uuid ORDER BY id`, [companyId]);
  const out = new Map<string, ProjectInfo>();
  // `project_workspaces` is not a table a plugin may read; the host call is company-checked. A failed call fails the report: a silent gap would file the project under (no repo).
  for (let i = 0; i < rows.length; i += WORKSPACE_BATCH) {
    await Promise.all(
      rows.slice(i, i + WORKSPACE_BATCH).map(async (r) => {
        const id = String(r.project_id);
        const spaces = await env.ctx.projects.listWorkspaces(id, companyId);
        const list: WorkspaceRow[] = spaces.map((w) => ({ repoUrl: w.repoUrl, isPrimary: w.isPrimary, createdAt: w.createdAt }));
        out.set(id, { name: String(r.name ?? ""), repo: pickProjectRepo(list) });
      }),
    );
  }
  return out;
}

interface SpendRow {
  agentId: string;
  projectId: string | null;
  noIssue: boolean;
  runs: number;
  micro: number;
}

/** Runs started in the month, per agent and project, as whole micro-dollars (exact sums). */
async function readSpend(env: Env, companyId: string, b: MonthBounds): Promise<SpendRow[]> {
  const rows = await env.ctx.db.query<Raw>(
    `SELECT r.agent_id::text AS agent_id, i.project_id::text AS project_id, (i.id IS NULL) AS no_issue,
            count(*)::text AS runs, coalesce(sum(round(${usage("costUsd")} * 1000000)::bigint), 0)::text AS micro
       FROM public.heartbeat_runs r
       LEFT JOIN public.issues i ON i.id = r.issue_id AND i.company_id = r.company_id
      WHERE r.company_id = $1::uuid AND r.started_at >= $2::timestamptz AND r.started_at < $3::timestamptz
      GROUP BY r.agent_id, i.project_id, (i.id IS NULL)`,
    [companyId, b.start, b.end],
  );
  return rows.map((r) => ({ agentId: String(r.agent_id), projectId: text(r.project_id), noIssue: r.no_issue === true, runs: Number(r.runs) || 0, micro: Number(r.micro) || 0 }));
}

interface VerdictRow {
  issueId: string;
  identifier: string;
  projectId: string | null;
  reviewerAgentId: string;
  body: string;
}

/**
 * Each reviewer seat's first verdict comment on an issue (across all history),
 * kept when it was written inside the month. Per seat, so a plan review before
 * the code review does not hide the code reviewer's own first verdict.
 */
async function readSeatVerdicts(env: Env, companyId: string, b: MonthBounds, reviewers: string[]): Promise<VerdictRow[]> {
  if (reviewers.length === 0) return [];
  const rows = await env.ctx.db.query<Raw>(
    `WITH first_verdict AS (
       SELECT DISTINCT ON (c.issue_id, c.author_agent_id)
              c.issue_id, c.author_agent_id, c.created_at, c.body
         FROM public.issue_comments c
         JOIN public.issues i ON i.id = c.issue_id AND i.company_id = c.company_id
        WHERE c.company_id = $1::uuid
          AND c.deleted_at IS NULL
          AND i.hidden_at IS NULL
          AND c.created_at < $3::timestamptz
          AND c.author_agent_id = ANY(ARRAY(SELECT jsonb_array_elements_text($4::jsonb))::uuid[])
          AND ${VERDICT_FIRST_LINE_SQL}
        ORDER BY c.issue_id, c.author_agent_id, c.created_at ASC
     )
     SELECT f.issue_id::text AS issue_id, coalesce(i.identifier, f.issue_id::text) AS identifier, i.project_id::text AS project_id,
            f.author_agent_id::text AS reviewer_agent_id, f.body
       FROM first_verdict f
       JOIN public.issues i ON i.id = f.issue_id AND i.company_id = $1::uuid
      WHERE f.created_at >= $2::timestamptz
      ORDER BY f.created_at DESC, f.issue_id`,
    [companyId, b.start, b.end, JSON.stringify(reviewers)],
  );
  return rows.map((r) => ({ issueId: String(r.issue_id), identifier: String(r.identifier), projectId: text(r.project_id), reviewerAgentId: String(r.reviewer_agent_id), body: String(r.body ?? "") }));
}

// ---------------------------------------------------------------------------
// The month
// ---------------------------------------------------------------------------

export interface MonthData {
  bounds: MonthBounds;
  rows: RepoRow[];
  /** Slugs of the repos the GitHub part can read, in row order. */
  githubSlugs: string[];
}

interface Seat {
  name: string;
  role: string | null;
  title: string | null;
}

async function readSeats(env: Env, companyId: string): Promise<Map<string, Seat>> {
  const agents = (await env.ctx.agents.list({ companyId, limit: 500 })) as unknown as Raw[];
  return new Map(agents.map((a) => [String(a.id), { name: String(a.name ?? a.id), role: text(a.role), title: text(a.title) }]));
}

/** The database half of the report: spend by seat class and first-pass per seat, per repo. GitHub columns start as `not_read`. */
export async function readMonth(env: Env, companyId: string, month: string, reviewerAgentId: string | null): Promise<MonthData> {
  const bounds = monthBounds(month, env.now());
  const [projects, seats] = await Promise.all([readProjects(env, companyId), readSeats(env, companyId)]);
  const reviewers = new Set<string>(reviewerAgentId ? [reviewerAgentId] : []);
  for (const [id, s] of seats) if (classifySeat(s) === "verify" || REVIEW_AGENT.test(`${s.name} ${s.title ?? ""}`)) reviewers.add(id);
  const headline = new Set<string>(reviewerAgentId ? [reviewerAgentId] : [...seats].filter(([, s]) => /code review/i.test(s.title ?? "")).map(([id]) => id));
  const [spend, verdicts] = await Promise.all([readSpend(env, companyId, bounds), readSeatVerdicts(env, companyId, bounds, [...reviewers])]);

  interface Acc {
    repo: string;
    projects: Set<string>;
    micro: Record<SeatClass, number>;
    runs: number;
    seats: Map<string, { reviewed: number; pass: number; samples: string[] }>;
  }
  const acc = new Map<string, Acc>();
  const slugs = new Map<string, string>();
  const get = (key: string, repo: string): Acc => {
    let a = acc.get(key);
    if (!a) {
      a = { repo, projects: new Set(), micro: { build: 0, verify: 0, plan: 0, other: 0 }, runs: 0, seats: new Map() };
      acc.set(key, a);
    }
    return a;
  };
  const keyOf = (projectId: string | null, noIssue = false): { key: string; repo: string; project: string | null } => {
    if (noIssue) return { key: NO_ISSUE, repo: NO_ISSUE, project: null };
    const p = projectId ? projects.get(projectId) : undefined;
    if (!p?.repo) return { key: NO_REPO, repo: NO_REPO, project: p?.name ?? null };
    if (!slugs.has(p.repo.key)) slugs.set(p.repo.key, p.repo.slug);
    return { key: p.repo.key, repo: slugs.get(p.repo.key)!, project: p.name };
  };
  // Every mapped repo is a row, even a quiet one (its merged PRs still count).
  for (const [id, p] of projects) {
    if (!p.repo) continue;
    const k = keyOf(id);
    get(k.key, k.repo).projects.add(p.name);
  }
  for (const s of spend) {
    const k = keyOf(s.projectId, s.noIssue);
    const a = get(k.key, k.repo);
    if (k.project) a.projects.add(k.project);
    a.micro[classifySeat(seats.get(s.agentId))] += s.micro;
    a.runs += s.runs;
  }
  for (const v of verdicts) {
    if (!classifyReviewVerdict(v.body)) continue;
    const k = keyOf(v.projectId);
    const a = get(k.key, k.repo);
    const seat = a.seats.get(v.reviewerAgentId) ?? { reviewed: 0, pass: 0, samples: [] };
    seat.reviewed += 1;
    if (classifyReviewVerdict(v.body) === "pass") seat.pass += 1;
    if (seat.samples.length < 3) seat.samples.push(v.identifier);
    a.seats.set(v.reviewerAgentId, seat);
  }

  const rows: RepoRow[] = [...acc.values()].map((a) => {
    const firstPass: SeatFirstPass[] = [...a.seats].map(([agentId, s]) => ({
      agentId,
      name: seats.get(agentId)?.name ?? agentId,
      headline: headline.has(agentId),
      reviewed: s.reviewed,
      firstPassApproved: s.pass,
      rate: s.reviewed === 0 ? null : Math.round((s.pass / s.reviewed) * 1000) / 1000,
      sampleIssues: s.samples,
    }));
    return {
      repo: a.repo,
      projects: [...a.projects].sort(),
      github: "not_read",
      merged: null,
      reverted: null,
      revertRate: null,
      githubReason: null,
      firstPass,
      runs: a.runs,
      spend: spendBuckets(a.micro),
    };
  });
  rows.sort((x, y) => y.spend.total - x.spend.total || x.repo.localeCompare(y.repo));
  return { bounds, rows, githubSlugs: rows.filter((r) => r.repo !== NO_REPO && r.repo !== NO_ISSUE).map((r) => r.repo) };
}

/** Reads the GitHub columns for the given repos into their rows (in place). Others stay `not_read`. */
export async function readGithubColumns(env: Env, companyId: string, data: MonthData, slugs: string[], options: { deadlineMs?: number | null; spacingMs?: number; timeoutMs?: number; nowMs?: () => number } = {}): Promise<void> {
  let token: string | undefined;
  try {
    token = await new SecretResolver(env.ctx, companyId, await readConfig(env.ctx, companyId)).get(PR_TOKEN_PATH);
  } catch (error) {
    env.ctx.logger.info("Verification month: the GitHub token could not be read", { companyId, error: message(error).slice(0, 80) });
  }
  const nowMs = options.nowMs ?? Date.now;
  const reader = new GithubReader({
    token,
    fetchImpl: (env.fetchImpl ?? fetch) as unknown as FetchLike,
    timeoutMs: options.timeoutMs,
    deadlineAt: options.deadlineMs != null ? nowMs() + options.deadlineMs : null,
    nowMs,
    spacingMs: options.spacingMs,
    sleep: env.sleep,
  });
  for (const slug of slugs) {
    const row = data.rows.find((r) => r.repo.toLowerCase() === slug.toLowerCase());
    if (!row) continue;
    const g = await reader.readRepo(row.repo, data.bounds);
    row.github = "read";
    row.merged = g.merged;
    row.reverted = g.reverted;
    row.revertRate = revertRate(g.merged, g.reverted);
    row.githubReason = g.reason;
  }
}

export interface VerificationMonthResult {
  month: string;
  rows: RepoRow[];
  markdown: string;
  generatedAt: string;
}

function result(env: Env, data: MonthData): VerificationMonthResult {
  const generatedAt = env.now().toISOString();
  return { month: data.bounds.month, rows: data.rows, markdown: renderReport({ month: data.bounds.month, rows: data.rows, generatedAt }), generatedAt };
}

/** The tool: the database part first, then GitHub for at most 3 repos (given, else the 3 with the most spend) within the 20 s deadline. */
export async function verificationMonthTool(env: Env, companyId: string, input: { month: string; repos?: string[] }, reviewerAgentId: string | null, options: { deadlineMs?: number; timeoutMs?: number; nowMs?: () => number } = {}): Promise<VerificationMonthResult> {
  const repos = input.repos ?? [];
  if (repos.length > 3) throw new Error("Pass at most 3 repos (owner/repo): GitHub allows few searches a minute.");
  const wanted: string[] = [];
  for (const r of repos) {
    const parsed = parseGithubRepo(`https://github.com/${String(r).trim()}`);
    if (!parsed) throw new Error(`"${String(r).slice(0, 60)}" is not a GitHub owner/repo.`);
    wanted.push(parsed.slug);
  }
  const started = (options.nowMs ?? Date.now)();
  const data = await readMonth(env, companyId, input.month, reviewerAgentId);
  for (const slug of wanted) {
    if (!data.rows.some((r) => r.repo.toLowerCase() === slug.toLowerCase())) {
      data.rows.push({ repo: slug, projects: [], github: "not_read", merged: null, reverted: null, revertRate: null, githubReason: null, firstPass: [], runs: 0, spend: spendBuckets({ build: 0, verify: 0, plan: 0, other: 0 }) });
    }
  }
  const chosen = wanted.length > 0 ? wanted : data.githubSlugs.slice(0, 3);
  const budget = options.deadlineMs ?? TOOL_DEADLINE_MS;
  await readGithubColumns(env, companyId, data, chosen, { deadlineMs: Math.max(0, budget - ((options.nowMs ?? Date.now)() - started)), timeoutMs: options.timeoutMs, nowMs: options.nowMs });
  return result(env, data);
}

// ---------------------------------------------------------------------------
// The monthly job
// ---------------------------------------------------------------------------

export type ReportAction = { action: "opened" | "updated"; issueId: string } | { action: "no_operator"; issueId: null };

/** One company's report for a closed month: one issue per company-month; a rerun updates its description. */
export async function runVerificationReport(env: Env, companyId: string, operatorAgentId: string | null, reviewerAgentId: string | null, month = previousMonth(env.now())): Promise<ReportAction> {
  if (!operatorAgentId) return { action: "no_operator", issueId: null };
  const data = await readMonth(env, companyId, month, reviewerAgentId);
  await readGithubColumns(env, companyId, data, data.githubSlugs, { spacingMs: JOB_SPACING_MS });
  const body = result(env, data).markdown;
  const originId = `${ORIGIN_ID.verificationMonth}${companyId}:${month}`;
  const found = (await env.ctx.issues.list({ companyId, originKind: ORIGIN.verificationMonth as `plugin:${string}`, limit: 200 })) as unknown as Array<{ id: string; originId?: string | null }>;
  const existing = found.find((i) => i.originId === originId);
  if (existing) {
    await env.ctx.issues.update(existing.id, { description: body }, companyId);
    return { action: "updated", issueId: existing.id };
  }
  const issue = await createWorkIssue(env.ctx, {
    companyId,
    title: `Verification report ${month}`,
    description: body,
    priority: "low",
    originKind: ORIGIN.verificationMonth as `plugin:${string}`,
    originId,
    assigneeAgentId: operatorAgentId,
    wakeReason: "Monthly verification report",
  });
  return { action: "opened", issueId: issue.id };
}

/** Monthly job: every company with an Operator role. A company that fails is logged and skipped; all failing throws. */
export async function verificationMonthReports(env: Env): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  let tried = 0;
  for (const row of await listRoles(env.ctx)) {
    if (!row.operatorAgentId) {
      counts.no_operator = (counts.no_operator ?? 0) + 1;
      continue;
    }
    if (!(await configSaved(env.ctx, row.companyId))) continue;
    tried += 1;
    let key: string;
    try {
      key = (await runVerificationReport(env, row.companyId, row.operatorAgentId, row.reviewerAgentId)).action;
    } catch (error) {
      key = "failed";
      env.ctx.logger.info("Verification report failed for a company", { companyId: row.companyId, error: message(error) });
    }
    counts[key] = (counts[key] ?? 0) + 1;
  }
  throwIfEveryCompanyFailed("The verification report", tried, counts.failed ?? 0);
  return counts;
}
