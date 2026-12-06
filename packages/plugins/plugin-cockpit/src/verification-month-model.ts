/**
 * Monthly verification figures per repo (PAR-16633): pure parts. Month bounds,
 * repo URL normalising, seat classes, the GitHub query strings, the revert
 * title filter, row assembly and the markdown table. No I/O here.
 *
 * A figure that could not be read is `null` and renders as `unknown`, never 0.
 */

export const NO_REPO = "(no repo)";
export const NO_ISSUE = "(no issue)";

// ---------------------------------------------------------------------------
// Month
// ---------------------------------------------------------------------------

export interface MonthBounds {
  /** `YYYY-MM`. */
  month: string;
  /** First instant of the month, UTC (inclusive). */
  start: string;
  /** First instant of the next month, UTC (exclusive). */
  end: string;
  /** `YYYY-MM-DDT00:00:00Z`..`YYYY-MM-DDT23:59:59Z` bounds GitHub's `merged:` range uses. */
  rangeFrom: string;
  rangeTo: string;
}

const pad = (n: number): string => String(n).padStart(2, "0");

/** The bounds of a closed UTC month. Refuses a bad value and the current or a future month (its figures are not final). */
export function monthBounds(month: string, now: Date): MonthBounds {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(month ?? "").trim());
  if (!m) throw new Error(`Month must look like 2026-11 (got "${String(month ?? "").slice(0, 20)}").`);
  const year = Number(m[1]);
  const mon = Number(m[2]);
  const start = new Date(Date.UTC(year, mon - 1, 1));
  const end = new Date(Date.UTC(year, mon, 1));
  if (end.getTime() > now.getTime()) throw new Error(`${m[1]}-${m[2]} is not over yet: ask for a month that has ended.`);
  const last = new Date(end.getTime() - 1000);
  const day = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  return { month: `${m[1]}-${m[2]}`, start: start.toISOString(), end: end.toISOString(), rangeFrom: `${day(start)}T00:00:00Z`, rangeTo: `${day(last)}T23:59:59Z` };
}

/** The month before `now`, `YYYY-MM` (the job's report month; December rolls to the previous year's). */
export function previousMonth(now: Date): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
}

// ---------------------------------------------------------------------------
// Repo
// ---------------------------------------------------------------------------

export interface GithubRepo {
  /** Lower case `owner/repo`, the grouping key. */
  key: string;
  /** `owner/repo` as written (GitHub search ignores case; the report shows what the project says). */
  slug: string;
}

/**
 * `owner/repo` of a GitHub workspace URL. Userinfo (`user:token@`), a trailing
 * `.git` or `/`, the SSH form and case are handled; any other host is `null`.
 * Never returns the raw URL, so a credential in it cannot reach a report.
 */
export function parseGithubRepo(url: string | null | undefined): GithubRepo | null {
  const raw = String(url ?? "").trim();
  if (!raw) return null;
  let path: string | null = null;
  const ssh = /^(?:ssh:\/\/)?[^@/\s]+@github\.com[:/](.+)$/i.exec(raw);
  if (ssh) path = ssh[1]!;
  else {
    const http = /^(?:https?|git):\/\/(?:[^@/\s]*@)?(?:www\.)?github\.com(?::\d+)?\/(.+)$/i.exec(raw);
    if (http) path = http[1]!;
  }
  if (!path) return null;
  const parts = path.split(/[?#]/)[0]!.replace(/\/+$/, "").replace(/\.git$/i, "").split("/");
  if (parts.length !== 2) return null;
  const [owner, repo] = parts as [string, string];
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(repo) || repo === "." || repo === "..") return null;
  return { key: `${owner}/${repo}`.toLowerCase(), slug: `${owner}/${repo}` };
}

export interface WorkspaceRow {
  repoUrl: string | null;
  isPrimary: boolean;
  createdAt: string | null;
}

/**
 * The repo of one project: among workspaces with a GitHub repo URL, the primary
 * one, else the oldest. A primary workspace with no repo (a local path) is skipped.
 */
export function pickProjectRepo(workspaces: WorkspaceRow[]): GithubRepo | null {
  const usable = workspaces
    .map((w) => ({ w, repo: parseGithubRepo(w.repoUrl) }))
    .filter((x): x is { w: WorkspaceRow; repo: GithubRepo } => x.repo !== null)
    .sort((a, b) => Number(b.w.isPrimary) - Number(a.w.isPrimary) || Date.parse(a.w.createdAt ?? "") - Date.parse(b.w.createdAt ?? "") || a.repo.key.localeCompare(b.repo.key));
  return usable[0]?.repo ?? null;
}

// ---------------------------------------------------------------------------
// Seat classes
// ---------------------------------------------------------------------------

export type SeatClass = "build" | "verify" | "plan" | "other";
export const SEAT_CLASSES: readonly SeatClass[] = ["build", "verify", "plan", "other"];

export interface SeatAgent {
  role?: string | null;
  title?: string | null;
  name?: string | null;
}

/**
 * The class of an agent seat. Order matters: verify (role `qa`, or a reviewer or
 * tester title) beats plan (architect or planner), which beats leadership
 * (head of, chief, manager, director: never build even with role `engineer`),
 * which beats build (role `engineer` or `devops`). Everything else, and an agent
 * the company no longer lists, is `other`.
 */
export function classifySeat(agent: SeatAgent | null | undefined): SeatClass {
  if (!agent) return "other";
  const role = String(agent.role ?? "").trim().toLowerCase();
  const title = String(agent.title ?? "");
  if (role === "qa" || /\b(reviewer|tester|dogfood|quality)\b/i.test(title)) return "verify";
  if (/\b(architect|planner)\b/i.test(title)) return "plan";
  if (/\b(head of|chief|director|manager|cto|ceo|operator|chief of staff)\b/i.test(title)) return "other";
  if (role === "engineer" || role === "devops") return "build";
  return "other";
}

// ---------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------

const SEARCH_URL = "https://api.github.com/search/issues";

/** The merged-PR count query: promote PRs (head `development`) are not counted. */
export function mergedQuery(slug: string, b: Pick<MonthBounds, "rangeFrom" | "rangeTo">): string {
  return `repo:${slug} is:pr is:merged merged:${b.rangeFrom}..${b.rangeTo} -head:development`;
}

/** The revert candidates query: merged PRs with `revert` in the title. */
export function revertQuery(slug: string, b: Pick<MonthBounds, "rangeFrom" | "rangeTo">): string {
  return `repo:${slug} is:pr is:merged merged:${b.rangeFrom}..${b.rangeTo} revert in:title`;
}

/** The search URL for a query: encoded as a query string (spaces `+`, `:` `%3A`), never a path. */
export function searchUrl(q: string, page = 1): string {
  const params = new URLSearchParams({ q, per_page: "100" });
  if (page > 1) params.set("page", String(page));
  return `${SEARCH_URL}?${params.toString()}`;
}

/** A revert PR by title: starts with the word Revert (GitHub's revert button writes `Revert "<title>"`). */
export function isRevertTitle(title: string | null | undefined): boolean {
  return /^revert\b/i.test(String(title ?? "").trim());
}

/** Reverted share of merged PRs, 0..1, rounded to 3 decimals; null when either side is unknown or nothing merged. */
export function revertRate(merged: number | null, reverted: number | null): number | null {
  if (merged === null || reverted === null || merged <= 0) return null;
  return Math.round((reverted / merged) * 1000) / 1000;
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

export interface SeatFirstPass {
  agentId: string;
  name: string;
  /** The headline seat (Vera, the Reviewer role). */
  headline: boolean;
  reviewed: number;
  firstPassApproved: number;
  /** 0..1, null when the seat reviewed nothing. */
  rate: number | null;
  /** Up to 3 issue identifiers to check the figure against. */
  sampleIssues: string[];
}

export interface SpendBuckets {
  build: number;
  verify: number;
  plan: number;
  other: number;
  total: number;
  /** verify / total, null when nothing was spent. */
  verifyShare: number | null;
}

export interface RepoRow {
  /** `owner/repo`, `(no repo)` or `(no issue)`. */
  repo: string;
  projects: string[];
  github: "read" | "not_read";
  merged: number | null;
  reverted: number | null;
  revertRate: number | null;
  /** Why the GitHub figures are unknown. */
  githubReason: string | null;
  firstPass: SeatFirstPass[];
  runs: number;
  spend: SpendBuckets;
}

export const microToUsd = (micro: number): number => micro / 1_000_000;

/** Exact bucket sums: inputs are whole micro-dollars, so the buckets add up to the total. */
export function spendBuckets(micro: Record<SeatClass, number>): SpendBuckets {
  const total = micro.build + micro.verify + micro.plan + micro.other;
  return {
    build: microToUsd(micro.build),
    verify: microToUsd(micro.verify),
    plan: microToUsd(micro.plan),
    other: microToUsd(micro.other),
    total: microToUsd(total),
    verifyShare: total > 0 ? Math.round((micro.verify / total) * 1000) / 1000 : null,
  };
}

const pct = (v: number | null): string => (v === null ? "unknown" : `${Math.round(v * 1000) / 10}%`);
const count = (v: number | null): string => (v === null ? "unknown" : String(v));
const usd = (v: number): string => `$${v.toFixed(2)}`;
const cell = (s: string): string => s.replace(/\|/g, "/").replace(/\s+/g, " ").trim();

export interface ReportInput {
  month: string;
  rows: RepoRow[];
  generatedAt: string;
}

/** The markdown report: one table for GitHub and spend, one for first-pass per seat. */
export function renderReport(input: ReportInput): string {
  const lines: string[] = [`# Verification report ${input.month}`, ""];
  lines.push("| Repo | Merged PRs | Reverted | Revert rate | Build | Verify | Plan | Other | Total | Verify share |");
  lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const r of input.rows) {
    const gh = r.github === "read" ? [count(r.merged), count(r.reverted), pct(r.revertRate)] : ["not read", "not read", "not read"];
    lines.push(`| ${cell(r.repo)}${r.projects.length ? ` (${cell(r.projects.join(", "))})` : ""} | ${gh.join(" | ")} | ${usd(r.spend.build)} | ${usd(r.spend.verify)} | ${usd(r.spend.plan)} | ${usd(r.spend.other)} | ${usd(r.spend.total)} | ${pct(r.spend.verifyShare)} |`);
  }
  const reasons = input.rows.filter((r) => r.githubReason);
  if (reasons.length) {
    lines.push("", "GitHub figures that could not be read:");
    for (const r of reasons) lines.push(`- ${cell(r.repo)}: ${cell(r.githubReason!)}`);
  }
  lines.push("", "## First-pass review rate per reviewer seat", "", "| Repo | Seat | Reviewed | First-pass PASS | Rate | Sample issues |", "|---|---|---:|---:|---:|---|");
  let any = false;
  for (const r of input.rows) {
    for (const s of [...r.firstPass].sort((a, b) => Number(b.headline) - Number(a.headline) || a.name.localeCompare(b.name))) {
      any = true;
      lines.push(`| ${cell(r.repo)} | ${cell(s.name)}${s.headline ? " (headline)" : ""} | ${s.reviewed} | ${s.firstPassApproved} | ${pct(s.rate)} | ${s.sampleIssues.join(", ") || "-"} |`);
    }
  }
  if (!any) lines.push("| (none) | | | | | |");
  lines.push(
    "",
    "Notes: spend is notional USD at list price from the runs' token usage (subscription runs bill 0). Merged PRs exclude promote PRs (head `development`). Reverts are merged PRs whose title starts with `Revert`; a manual revert inside another PR is not found. First-pass is per seat: the seat's first verdict comment on an issue decides, counted in the month it was written. A repo is the issue's project's workspace repo as it is today, so older months can be attributed to a changed repo. `unknown` means the figure could not be read, never zero.",
    `Generated ${input.generatedAt}.`,
  );
  return lines.join("\n");
}
