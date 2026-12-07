/**
 * Signal → hypothesis → proposed tasks. Each signal type has one or more
 * candidate hypotheses. They are ranked with UCB over this site's scoreboard
 * (kit `rankHypothesisTypes`): untried types first, then the best mean result
 * plus an exploration bonus, so one early win does not lock the loop into
 * the same fix forever. Ties keep the candidate order. Tasks are created for
 * the CURRENT week when the proposal is approved (the old system used week
 * 99, which hid them).
 */
import { rankHypothesisTypes, type Scoreboard as KitScoreboard } from "@partnersinbiz/pib-plugin-kit";
import type { TaskOwner } from "../templates/outrank-90.js";
import type { Scoreboard } from "../engine/measure.js";
import type { HealthSignal, Severity } from "./detectors.js";

export interface ProposedTaskSpec {
  title: string;
  taskType: string;
  owner: TaskOwner;
  autopilotEligible: boolean;
  playbook: string;
}

export interface Proposal {
  signal: HealthSignal;
  hypothesis: string;
  hypothesisType: string;
  proposedAction: string;
  tasks: ProposedTaskSpec[];
  targetKeywordIds: string[];
  targetUrl: string | null;
}

type Candidate = Omit<Proposal, "signal" | "targetKeywordIds" | "targetUrl">;

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function agentTask(title: string, taskType: string, playbook: string, autopilotEligible = true): ProposedTaskSpec {
  return { title, taskType, owner: "agent", autopilotEligible, playbook };
}

const CANDIDATES: Record<HealthSignal["type"], (s: HealthSignal) => Candidate[]> = {
  stuck_page: (s) => {
    const kw = str(s.evidence.keyword, "the keyword");
    const url = str(s.evidence.url, `the page for "${kw}"`);
    return [
      {
        hypothesis: `The page for "${kw}" lacks depth and FAQ coverage`,
        hypothesisType: "stuck_page:depth-faq",
        proposedAction: `Rewrite ${url} with deeper coverage of "${kw}" and add FAQ schema`,
        tasks: [agentTask(`Rewrite stuck page for "${kw}" — add depth + FAQ`, "page-rewrite", "opt:page-rewrite")],
      },
      {
        hypothesis: `The page for "${kw}" lacks internal authority`,
        hypothesisType: "stuck_page:internal-links",
        proposedAction: `Add 3+ contextual internal links to ${url} from strong pages`,
        tasks: [agentTask(`Add 3 internal links to the "${kw}" page`, "internal-link-add", "opt:internal-link-add")],
      },
    ];
  },
  lost_keyword: (s) => {
    const kw = str(s.evidence.keyword, "the keyword");
    return [
      {
        hypothesis: `The page for "${kw}" lost relevance or links`,
        hypothesisType: "lost_keyword:rebuild",
        proposedAction: `Refresh the "${kw}" page content and add internal links to it`,
        tasks: [
          agentTask(`Refresh the page for "${kw}"`, "page-rewrite", "opt:page-rewrite"),
          agentTask(`Add 3 internal links to the "${kw}" page`, "internal-link-add", "opt:internal-link-add"),
        ],
      },
    ];
  },
  zero_impression_content: (s) => {
    const title = str(s.evidence.title, "the post");
    return [
      {
        hypothesis: `"${title}" is not indexed or targets the wrong keyword`,
        hypothesisType: "zero_impression:relaunch",
        proposedAction: `Diagnose indexing for "${title}", fix it, and request indexing`,
        tasks: [
          agentTask(`Diagnose indexing for "${title}"`, "index-diagnose", "opt:index-diagnose"),
          agentTask(`Get "${title}" recrawled (sitemap, IndexNow, inspection)`, "gsc-request-index", "opt:gsc-request-index"),
        ],
      },
    ];
  },
  unindexed_page: (s) => {
    const url = str(s.evidence.url, "the page");
    return [
      {
        hypothesis: `${url} is not crawled or not indexable`,
        hypothesisType: "unindexed:fix",
        proposedAction: `Audit crawler access for ${url}, fix it, and request indexing`,
        tasks: [
          agentTask(`Crawler and index check for ${url}`, "index-diagnose", "opt:index-diagnose"),
          agentTask(`Get ${url} recrawled (sitemap, IndexNow, inspection)`, "gsc-request-index", "opt:gsc-request-index"),
        ],
      },
    ];
  },
  directory_silence: (s) => {
    const source = str(s.evidence.source, "the directory");
    return [
      {
        hypothesis: `The ${source} submission was lost or silently rejected`,
        hypothesisType: "directory:reattempt",
        proposedAction: `Check ${source} for the listing; follow up or replace it with an alternative directory`,
        tasks: [agentTask(`Follow up on the ${source} listing`, "directory-followup", "opt:directory-followup")],
      },
    ];
  },
  cwv_regression: (s) => {
    const url = str(s.evidence.url, "the page");
    return [
      {
        hypothesis: `Core Web Vitals on ${url} hold the page back`,
        hypothesisType: "cwv:fix",
        proposedAction: `Fix Core Web Vitals on ${url} (LCP ${s.evidence.lcpMs ?? "?"} ms, CLS ${s.evidence.cls ?? "?"}, INP ${s.evidence.inpMs ?? "?"} ms)`,
        tasks: [agentTask(`Fix Core Web Vitals on ${url}`, "cwv-audit", "opt:cwv-audit", false)],
      },
    ];
  },
  keyword_misalignment: (s) => {
    const kw = str(s.evidence.keyword, "the keyword");
    const url = str(s.evidence.url, `the "${kw}" page`);
    return [
      {
        hypothesis: `${url} shows for "${kw}" but the snippet does not match intent`,
        hypothesisType: "misalignment:retarget",
        proposedAction: `Rewrite the title, H1 and meta description of ${url} around the queries it gets`,
        tasks: [agentTask(`Retarget the title and meta of ${url}`, "page-rewrite", "opt:retarget")],
      },
    ];
  },
  pillar_orphan: (s) => {
    const title = str(s.evidence.title, "the pillar");
    return [
      {
        hypothesis: `Pillar "${title}" lacks supporting links`,
        hypothesisType: "orphan:cluster",
        proposedAction: `Add inbound links to "${title}" from at least 3 related posts`,
        tasks: [agentTask(`Add inbound links to pillar "${title}"`, "internal-link-add", "opt:internal-link-add")],
      },
    ];
  },
  compound_stagnation: () => [
    {
      hypothesis: "Growth has flattened and needs fresh content",
      hypothesisType: "stagnation:refresh",
      proposedAction: "Plan a new pillar and 3 cluster posts on a new keyword theme",
      tasks: [agentTask("Pick a new keyword cluster theme and plan a pillar + 3 posts", "cluster-pick", "opt:cluster-pick")],
    },
  ],
  unmatched_query: (s) => {
    const query = str(s.evidence.query, "the search query");
    const impressions = typeof s.evidence.impressions === "number" ? s.evidence.impressions : null;
    return [
      {
        hypothesis: `Google already shows the site for "${query}"${impressions ? ` (${impressions} impressions)` : ""} with no dedicated page answering it`,
        hypothesisType: "unmatched_query:new-page",
        proposedAction: `Track "${query}" and publish a dedicated page (or comparison/FAQ section) answering it directly`,
        tasks: [agentTask(`Create a dedicated page for unmatched GSC query "${query}"`, "content-brief", "opt:unmatched-query-page")],
      },
    ];
  },
  keyword_cannibalization: (s) => {
    const query = str(s.evidence.query, "the query");
    const lead = str(s.evidence.leadPage, "the primary page");
    const rival = str(s.evidence.rivalPage, "the competing page");
    return [
      {
        hypothesis: `Two pages (${lead} and ${rival}) split ranking signals for "${query}"`,
        hypothesisType: "cannibalization:merge",
        proposedAction: `Consolidate ${rival} into ${lead} (301 redirect or clearly differentiate intent & canonicals) for "${query}"`,
        tasks: [agentTask(`Resolve cannibalization for "${query}"`, "page-rewrite", "opt:cannibalization-merge", false)],
      },
    ];
  },
  content_decay: (s) => {
    const url = str(s.evidence.url, "the decaying page");
    const dropPct = typeof s.evidence.dropPct === "number" ? s.evidence.dropPct : null;
    return [
      {
        hypothesis: `${url} lost ${dropPct ? `${dropPct}% ` : ""}visibility because its facts, dates, or query fan-out coverage became stale`,
        hypothesisType: "content_decay:refresh",
        proposedAction: `Refresh ${url} with updated facts, visible dateModified, missing query fan-out answers, and IndexNow ping`,
        tasks: [agentTask(`Refresh decaying page ${url}`, "page-rewrite", "opt:content-refresh")],
      },
    ];
  },
  ai_visibility_drop: (s) => {
    const query = str(s.evidence.query, "the buyer query");
    const engine = str(s.evidence.engine, "AI search");
    return [
      {
        hypothesis: `The site lost its ${engine} mention for "${query}" due to weaker answer clarity or uncited third-party listicles`,
        hypothesisType: "ai_visibility:recover",
        proposedAction: `Strengthen the target page's direct answer & specs for "${query}" and add uncited listicles to outreach_targets`,
        tasks: [agentTask(`Recover ${engine} visibility for "${query}"`, "geo-answer-blocks", "opt:ai-visibility-recover")],
      },
    ];
  },
};

const SEVERITY_ORDER: Record<Severity, number> = { high: 0, medium: 1, low: 2 };

/** The sprint scoreboard in the kit's shape (missing counts are zero). */
function kitScoreboard(scoreboard: Scoreboard | null | undefined): KitScoreboard {
  const out: KitScoreboard = {};
  for (const [type, entry] of Object.entries(scoreboard ?? {})) {
    out[type] = { wins: entry?.wins ?? 0, losses: entry?.losses ?? 0, noChange: entry?.noChange ?? 0, inconclusive: entry?.inconclusive ?? 0 };
  }
  return out;
}

/** Candidates in UCB order (untried first); equal scores keep the candidate order. */
export function rankCandidates<T extends { hypothesisType: string }>(candidates: T[], scoreboard?: Scoreboard | null): T[] {
  const ranked = rankHypothesisTypes(kitScoreboard(scoreboard), [...new Set(candidates.map((c) => c.hypothesisType))]);
  const score = new Map(ranked.map((entry) => [entry.type, entry.score]));
  return candidates
    .map((candidate, index) => ({ candidate, index, score: score.get(candidate.hypothesisType) ?? 0 }))
    .sort((a, b) => (a.score === b.score ? a.index - b.index : b.score - a.score))
    .map((entry) => entry.candidate);
}

export function proposeHypotheses(signals: HealthSignal[], scoreboard?: Scoreboard | null): Proposal[] {
  const sorted = [...signals].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
  const out: Proposal[] = [];
  for (const signal of sorted) {
    const candidates = CANDIDATES[signal.type]?.(signal) ?? [];
    if (candidates.length === 0) continue;
    const pick = rankCandidates(candidates, scoreboard)[0]!;
    const keywordId = typeof signal.evidence.keywordId === "string" ? signal.evidence.keywordId : null;
    const url = typeof signal.evidence.url === "string" && signal.evidence.url ? signal.evidence.url : null;
    out.push({ ...pick, signal, targetKeywordIds: keywordId ? [keywordId] : [], targetUrl: url });
  }
  return out;
}
