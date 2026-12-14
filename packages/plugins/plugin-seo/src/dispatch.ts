/**
 * One dispatcher for agent tools and the UI's `seo.call*` actions (one per permission, src/access-table.ts).
 */
import * as analytics from "./service/analytics.js";
import * as checks from "./service/checks.js";
import * as chunks from "./service/chunks.js";
import { asParams, SeoError, type Actor, type Env, type Params } from "./service/common.js";
import * as data from "./service/data.js";
import * as gsc from "./service/gsc.js";
import * as indexing from "./service/indexing.js";
import * as launch from "./service/launch.js";
import * as needsYou from "./service/needs-you.js";
import * as pageApply from "./service/page-apply.js";
import * as pageTools from "./service/page-tools.js";
import * as setup from "./service/setup.js";
import * as site from "./service/site.js";
import * as optimize from "./service/optimize.js";
import * as outreach from "./service/outreach.js";
import * as scout from "./service/scout.js";
import * as facts from "./service/facts.js";
import * as geo from "./service/geo.js";
import * as redesign from "./service/redesign.js";
import * as build from "./service/build.js";
import * as signoff from "./service/signoff.js";
import * as clientSignoff from "./service/client-signoff.js";
import * as report from "./service/report.js";
import * as cancel from "./service/cancel.js";
import * as rehearsalPreview from "./service/rehearsal-preview.js";
import * as cityPage from "./service/city-page.js";
import * as gbp from "./service/gbp.js";
import * as preview from "./service/preview.js";
import * as previewDecisions from "./service/preview-decisions.js";
import * as playbook from "./service/playbook.js";
import * as plans from "./service/plans.js";
import * as snapshots from "./service/snapshots.js";
import * as sprints from "./service/sprints.js";
import * as switches from "./service/switches.js";
import * as tasks from "./service/tasks.js";
import * as thread from "./service/thread.js";
import * as topicalMap from "./service/topical-map.js";

type Handler = (env: Env, companyId: string, actor: Actor, params: Params) => Promise<unknown>;

export const HANDLERS: Record<string, Handler> = {
  // Sprints
  "list-sprints": (env, c, _a, p) => sprints.listSprintsTool(env, c, p),
  "create-sprint": (env, c, a, p) => sprints.createSprint(env, c, a, p),
  "get-sprint": (env, c, _a, p) => sprints.getSprintTool(env, c, p),
  // Read only: which extras (AI search, Google Analytics, page groups) a person switched on. Changing one is page-only (below).
  "get-switches": (env, c, _a, p) => switches.getSwitchesTool(env, c, p),
  today: (env, c, _a, p) => sprints.todayTool(env, c, p),
  "set-autopilot": (env, c, a, p) => sprints.setAutopilot(env, c, a, p),
  "update-sprint": (env, c, a, p) => sprints.updateSprintTool(env, c, a, p),
  "change-plan": (env, c, a, p) => plans.changePlan(env, c, a, p),
  "pause-sprint": (env, c, a, p) => sprints.setSprintStatus(env, c, a, p, "paused"),
  "resume-sprint": (env, c, a, p) => sprints.setSprintStatus(env, c, a, p, "resume"),
  "archive-sprint": (env, c, a, p) => sprints.setSprintStatus(env, c, a, p, "archived"),
  "post-digest": (env, c, a, p) => sprints.postDigest(env, c, a, p),
  // The site-live gate (PAR-15787): check now (person or agent), mark live (a person only).
  "check-site-live": (env, c, a, p) => launch.checkSiteLiveTool(env, c, a, p),
  "mark-site-live": (env, c, a, p) => launch.markSiteLive(env, c, a, p),
  // Tasks
  "list-tasks": (env, c, _a, p) => tasks.listTasksTool(env, c, p),
  "start-task": (env, c, a, p) => tasks.startTask(env, c, a, p),
  "complete-task": (env, c, a, p) => tasks.completeTask(env, c, a, p),
  "block-task": (env, c, a, p) => tasks.blockTask(env, c, a, p),
  "skip-task": (env, c, a, p) => tasks.skipTask(env, c, a, p),
  "attach-task-issue": (env, c, a, p) => tasks.attachTaskIssue(env, c, a, p),
  "add-task": (env, c, a, p) => tasks.addTask(env, c, a, p),
  "start-tasks-now": (env, c, a, p) => tasks.startTasksNow(env, c, a, p),
  "compact-task-thread": (env, c, a, p) => thread.compactTaskThreadTool(env, c, p, a),
  "split-task": (env, c, a, p) => chunks.splitTaskTool(env, c, a, p),
  // Client previews
  "cancel-previews": (env, c, a, p) => cancel.cancelPreviews(env, c, a, p),
  "create-preview": (env, c, a, p) => preview.createPreview(env, c, a, p),
  "get-client-facts": (env, c, _a, p) => facts.getClientFacts(env, c, p),
  "confirm-client-facts": (env, c, a, p) => facts.confirmClientFacts(env, c, a, p),
  "draft-progress-report": (env, c, a, p) => report.draftProgressReport(env, c, a, p),
  "propose-client-facts": (env, c, a, p) => facts.proposeClientFacts(env, c, a, p),
  "request-build": (env, c, a, p) => build.requestBuild(env, c, a, p),
  "review-preview": (env, c, a, p) => preview.reviewPreview(env, c, a, p),
  "set-rehearsal-preview": (env, c, a, p) => rehearsalPreview.setRehearsalPreview(env, c, a, p),
  "list-previews": (env, c, _a, p) => preview.listPreviews(env, c, p),
  "city-page-check": (env, c, _a, p) => cityPage.cityPageCheckTool(env, c, p),
  // pr_only page apply grants (PAR-9493): a person or a sign-off delegate opens or closes a task's pages; the handlers check the actor.
  "approve-page-apply": (env, c, a, p) => pageApply.approvePageApply(env, c, a, p),
  "revoke-page-apply": (env, c, a, p) => pageApply.revokePageApply(env, c, a, p),
  // Keywords
  "list-keywords": (env, c, _a, p) => data.listKeywordsTool(env, c, p),
  "add-keywords": (env, c, a, p) => data.addKeywords(env, c, a, p),
  "update-keyword": (env, c, _a, p) => data.updateKeywordTool(env, c, p),
  "retire-keyword": (env, c, _a, p) => data.retireKeyword(env, c, p),
  "record-position": (env, c, a, p) => data.recordPosition(env, c, a, p),
  "keyword-history": (env, c, _a, p) => data.keywordHistoryTool(env, c, p),
  "discover-keywords": (env, c, _a, p) => data.discoverKeywordsTool(env, c, p),
  // Backlinks
  "list-backlinks": (env, c, _a, p) => data.listBacklinksTool(env, c, p),
  "add-backlink": (env, c, a, p) => data.addBacklink(env, c, a, p),
  "update-backlink": (env, c, a, p) => data.updateBacklinkTool(env, c, a, p),
  // Content
  "list-content": (env, c, _a, p) => data.listContentTool(env, c, p),
  "add-content": (env, c, _a, p) => data.addContent(env, c, p),
  "update-content": (env, c, _a, p) => data.updateContentTool(env, c, p),
  "link-social-post": (env, c, _a, p) => data.linkSocialPost(env, c, p),
  // Site checks
  "check-robots": (env, c, _a, p) => checks.checkRobotsTool(env, c, p),
  "check-sitemap": (env, c, _a, p) => checks.checkSitemapTool(env, c, p),
  "check-meta": (env, c, _a, p) => checks.checkMetaTool(env, c, p),
  "check-canonical": (env, c, _a, p) => checks.checkCanonicalTool(env, c, p),
  "page-diff": (env, c, _a, p) => pageTools.pageDiffTool(env, c, p),
  "page-for-keyword": (env, c, _a, p) => pageTools.pageForKeywordTool(env, c, p),
  "validate-schema": (env, c, _a, p) => checks.validateSchemaTool(env, c, p),
  "internal-link-audit": (env, c, _a, p) => checks.internalLinkAuditTool(env, c, p),
  "crawler-sim": (env, c, _a, p) => checks.crawlerSimTool(env, c, p),
  "check-soft404": (env, c, _a, p) => checks.checkSoft404Tool(env, c, p),
  "check-thin-content": (env, c, _a, p) => checks.checkThinContentTool(env, c, p),
  "check-byline": (env, c, _a, p) => checks.checkBylineTool(env, c, p),
  "run-pagespeed": (env, c, _a, p) => checks.runPagespeedTool(env, c, p),
  // GSC
  "gsc-connect-url": (env, c, _a, p) => gsc.gscConnectUrl(env, c, p),
  "gsc-properties": (env, c, _a, p) => gsc.gscProperties(env, c, p),
  "gsc-set-property": (env, c, _a, p) => gsc.gscSetProperty(env, c, p),
  "gsc-pull": (env, c, _a, p) => gsc.gscPullTool(env, c, p),
  "gsc-query": (env, c, _a, p) => gsc.gscQuery(env, c, p),
  "gsc-submit-sitemap": (env, c, _a, p) => gsc.gscSubmitSitemap(env, c, p),
  "gsc-inspect-url": (env, c, _a, p) => gsc.gscInspectUrl(env, c, p),
  "gsc-verification-token": (env, c, _a, p) => gsc.gscVerificationToken(env, c, p),
  "gsc-verify-site": (env, c, a, p) => gsc.gscVerifySite(env, c, a, p),
  "gsc-check-access": (env, c, _a, p) => gsc.gscCheckAccess(env, c, p),
  // Indexing and Bing
  "indexnow-key": (env, c, _a, p) => indexing.indexNowKeyTool(env, c, p),
  "request-indexing": (env, c, _a, p) => indexing.requestIndexingTool(env, c, p),
  "bing-add-site": (env, c, _a, p) => indexing.bingAddSiteTool(env, c, p),
  "bing-verify-site": (env, c, _a, p) => indexing.bingVerifySiteTool(env, c, p),
  "bing-submit": (env, c, _a, p) => indexing.bingSubmitTool(env, c, p),
  "bing-report": (env, c, _a, p) => indexing.bingReportTool(env, c, p),
  "record-bing-ai-report": (env, c, a, p) => indexing.recordBingAiReportTool(env, c, a, p),
  // Site repo
  "list-site-projects": (env, c, _a, p) => site.listSiteProjectsTool(env, c, p),
  "link-site": (env, c, a, p) => site.linkSiteTool(env, c, a, p),
  "get-site-link": (env, c, _a, p) => site.getSiteLinkTool(env, c, p),
  "check-change-scope": (env, c, _a, p) => site.checkChangeScopeTool(env, c, p),
  // Needs you + setup
  "needs-you": (env, c, _a, p) => needsYou.needsYouTool(env, c, p),
  "needs-you-add": (env, c, a, p) => needsYou.needsYouAddTool(env, c, a, p),
  "needs-you-resolve": (env, c, a, p) => needsYou.needsYouResolveTool(env, c, a, p),
  "setup-checklist": (env, c, _a, p) => setup.setupChecklistTool(env, c, p),
  // Audits
  "run-audit-snapshot": (env, c, _a, p) => snapshots.runAuditSnapshotTool(env, c, p),
  "record-finding": (env, c, a, p) => data.recordFinding(env, c, a, p),
  "resolve-finding": (env, c, _a, p) => data.resolveFindingTool(env, c, p),
  "audit-summary": (env, c, _a, p) => snapshots.auditSummaryTool(env, c, p),
  // Google Business Profile (PAR-16197 T5a)
  "record-gbp-snapshot": (env, c, a, p) => gbp.recordGbpSnapshotTool(env, c, a, p),
  "gbp-check": (env, c, _a, p) => gbp.gbpCheckTool(env, c, p),
  // AI search (GEO) and Google Analytics
  "geo-audit": (env, c, a, p) => geo.geoAuditTool(env, c, a, p),
  "probe-ai-visibility": (env, c, a, p) => geo.probeAiVisibilityTool(env, c, a, p),
  "record-ai-mentions": (env, c, a, p) => geo.recordAiMentionsTool(env, c, a, p),
  "list-ai-mentions": (env, c, _a, p) => geo.listAiMentionsTool(env, c, p),
  "connect-ga4": (env, c, a, p) => analytics.connectGa4Tool(env, c, a, p),
  "list-ga4-summary": (env, c, _a, p) => analytics.listGa4SummaryTool(env, c, p),
  "run-ga4-realtime": (env, c, _a, p) => analytics.runGa4RealtimeTool(env, c, p),
  // Optimization
  "detect-signals": (env, c, _a, p) => optimize.detectSignalsTool(env, c, p),
  "list-optimizations": (env, c, _a, p) => optimize.listOptimizationsTool(env, c, p),
  "approve-optimization": (env, c, a, p) => optimize.approveOptimization(env, c, a, p),
  "reject-optimization": (env, c, a, p) => optimize.rejectOptimization(env, c, a, p),
  // Learned playbook
  "get-playbook": (env, c, a, p) => playbook.getPlaybookTool(env, c, a, p),
  "propose-playbook-change": (env, c, a, p) => playbook.proposePlaybookChangeTool(env, c, a, p),
  "decide-playbook-change": (env, c, a, p) => playbook.decidePlaybookChangeTool(env, c, a, p),
  // Citation / listicle outreach ledger (0.56.0)
  "add-outreach-target": (env, c, a, p) => outreach.addOutreachTargetTool(env, c, a, p),
  "list-outreach-targets": (env, c, _a, p) => outreach.listOutreachTargetsTool(env, c, p),
  "update-outreach-target": (env, c, a, p) => outreach.updateOutreachTargetTool(env, c, a, p),
  "verify-outreach-live": (env, c, a, p) => outreach.verifyOutreachLiveTool(env, c, a, p),
  // Growth Scout: trend pages, free tools & competitor watch (0.56.0)
  "record-scout-ideas": (env, c, a, p) => scout.recordScoutIdeasTool(env, c, a, p),
  "list-scout-ideas": (env, c, _a, p) => scout.listScoutIdeasTool(env, c, p),
  "update-scout-idea": (env, c, a, p) => scout.updateScoutIdeaTool(env, c, a, p),
  "set-competitors": (env, c, a, p) => scout.setCompetitorsTool(env, c, a, p),
  // Semantic SEO Topical Map (0.57.0)
  "get-topical-map": (env, c, _a, p) => topicalMap.getTopicalMapTool(env, c, p),
  "set-topical-map": (env, c, a, p) => topicalMap.setTopicalMapTool(env, c, a, p),
  "audit-topical-map": (env, c, _a, p) => topicalMap.auditTopicalMapTool(env, c, p),
};

/** Page-only actions (people press a button; no agent tool): reached through the UI's `seo.call*` action of their permission. */
export const UI_ONLY_HANDLERS: Record<string, Handler> = {
  "approve-site-writes": (env, c, a, p) => signoff.approveSiteWrites(env, c, a, p),
  "add-redesign": (env, c, a, p) => redesign.addRedesign(env, c, a, p),
  "set-client-facts": (env, c, a, p) => facts.setClientFacts(env, c, a, p),
  // A signed-in person turns an extra on or off (the handler checks the actor itself and records who).
  "set-switch": (env, c, a, p) => switches.setSwitchTool(env, c, a, p),
  // A signed-in person chooses automatic or manual pacing for a sprint (the handler checks the actor itself).
  "set-pacing": (env, c, a, p) => sprints.setPacing(env, c, a, p),
  // A signed-in person chooses automatic or manual client sign-off for a sprint (the handler checks the actor itself).
  "set-signoff-mode": (env, c, a, p) => clientSignoff.setSignoffMode(env, c, a, p),
  // A signed-in person says how far the plan runs by itself (the handler checks the actor itself).
  "set-release-through": (env, c, a, p) => sprints.setReleaseThrough(env, c, a, p),
  // A signed-in person gives Needs you items the SEO agent can do back to it (the handler checks the actor itself).
  "needs-you-give": (env, c, a, p) => needsYou.giveNeedsYouToAgent(env, c, a, p),
  // A signed-in person opens the host's New Task popup prefilled from any open Needs you item.
  "needs-you-give-prepare": (env, c, a, p) => needsYou.prepareNeedsYouGive(env, c, a, p),
  // A signed-in person decides previews, undoes an unapplied decision, or confirms a client's email approval (PAR-9131 T1c).
  // The handlers take the actor only from the authenticated context and refuse anyone else with "Do not retry".
  "decide-preview": (env, c, a, p) => previewDecisions.decidePreview(env, c, a, p),
  "undo-preview-decision": (env, c, a, p) => previewDecisions.undoPreviewDecision(env, c, a, p),
  "confirm-preview-approval": (env, c, a, p) => previewDecisions.confirmPreviewApproval(env, c, a, p),
};

export async function dispatch(env: Env, companyId: string, actor: Actor, name: string, params: unknown): Promise<unknown> {
  const handler = HANDLERS[name] ?? UI_ONLY_HANDLERS[name];
  if (!handler) throw new SeoError(`Unknown SEO tool ${name}`);
  return handler(env, companyId, actor, asParams(params));
}

/** Short text for the agent next to the structured data. */
export function toolSummary(name: string, data: unknown): string {
  const json = JSON.stringify(data);
  return json.length <= 12_000 ? json : `${json.slice(0, 12_000)}… (truncated; full result in data)`;
}
