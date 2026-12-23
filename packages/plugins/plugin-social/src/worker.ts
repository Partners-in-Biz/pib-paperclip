import { registerDecisionsRollupJob } from "@partnersinbiz/pib-plugin-kit";
import { runCalendarCheck } from "./calendar-check.js";
import { runReadinessEscalation } from "./readiness-escalation.js";
import { setDefaultDestinationsRecord } from "./default-destinations.js";
import { getCadenceRecord, setCadenceRecord } from "./cadence-record.js";
import {
  createAccessGuard,
  jobCompanyIds,
  GROWTH_TOOL_NAMES,
  listManagedCrmCompanyIds,
  looksLikeInstruction,
  NOT_AMONG_YOUR_COMPANIES,
  ownCompaniesOf,
  ownCompanyRefusalText,
  parseClientParam,
  permissionRefusal,
  registerCanvasCards,
  normalizeToolResult,
  registerGrowthTools,
  routeRefusal,
  type AccessCheck,
  type AccessGuard,
  type GrowthToolsHost,
} from "@partnersinbiz/pib-plugin-kit";
import {
  definePlugin,
  runWorker,
  type PluginApiRequestInput,
  type PluginApiResponse,
  type PluginContext,
  type PluginPerformActionContext,
  type ToolResult,
  type ToolRunContext,
} from "@paperclipai/plugin-sdk";
import {
  COCKPIT_ROUTE,
  installAskEffects,
  linkAgent,
  publishSetupStatus,
  redeliver,
  registerAskEffect,
  registerClientProjectWatch,
  registerCompanyBootstrap,
  registerEraseReceiver,
  registerRoleWatch,
  syncAllCompanies,
  trackJob,
  registerCrmProjection,
  registerHireWatch,
  onPartnerApprovalDecided,
  registerDoneChecks,
  registerModuleWatch,
  rememberPluginUiBase,
  SETUP_STATUS_ROUTE,
  startHire,
  unlinkAgent,
} from "@partnersinbiz/pib-plugin-kit";
import { hireOptions, onSocialAgentLinked, resumeHint, resyncAgent, tryLinkSocialHire } from "./agent.js";
import { clientAnswersJob } from "./client-approval.js";
import { scopeFromParams, sessionScope } from "./clients.js";
import { addManualAccountRecord, markDestinationPostedRecord, skipDestinationRecord } from "./manual.js";
import { createCompanyBootstrap, type CompanyBootstrap } from "./company.js";
import { CONNECT_EFFECT_KEY, connectEffect } from "./connect-requests.js";
import { eraseSubject } from "./erasure.js";
import { loadSocialConfig } from "./config.js";
import { deleteExpiredOauthSessions, getOauthSession, sessionExtra } from "./db.js";
import { SocialError } from "./domain.js";
import { cockpitSnapshot, publishCockpitSnapshots } from "./cockpit.js";
import { registerHandoffs } from "./handoff.js";
import { SOCIAL_DONE_CHECKS } from "./done-checks.js";
import { SOCIAL_HIRE_ROLE, SOCIAL_MATCH_ROLE } from "./hire.js";
import { pollInboxJob } from "./inbox.js";
import {
  abandonExperiment,
  approveExperiment,
  decidePlaybookChange,
  getPlaybookRecord,
  growthEnv,
  growthSnapshot,
  listExperimentsRecord,
  measureExperimentsJob,
  performanceReview,
  proposeExperiment,
  proposeFeatureQuestion,
  setFocus,
  hookBoardRecord,
  hookGivePrepareRecord,
  proposePlaybookChange,
  rejectExperiment,
  savePlaybookRecord,
  scorePostsJob,
  updateProgramRecord,
} from "./growth/service.js";
import { spaceOf } from "./space.js";
import { registerStudioImport } from "./studio-import.js";
import { applyPartnerPostDecision } from "./partner-approval.js";
import { registerSocialBrandKit } from "./brand-kit.js";
import { registerMonthlyFocusProvider } from "./focus.js";
import { storeRenderedAsset } from "./asset-path.js";
import { announceExistingMedia } from "./media-announce.js";
import { importFromAttachment, importFromUrl, listIssueAttachments, presignUpload, registerAsset } from "./media.js";
import { knownCompanies, MODULE_OFF_MESSAGE, socialOn } from "./modules.js";
import { collectMetricsJob, recollectPostMetrics } from "./metrics.js";
import { completeOAuth, confirmPicker, connectBlueskyAccount, OAuthFlowError, pendingOptions, startOAuth } from "./oauth/flow.js";
import { publishDueJob } from "./publish.js";
import { recheckYoutubeVisibility, setYoutubeVisibility } from "./youtube-visibility.js";
import { planSweep } from "./plan-trigger.js";
import { PLAN_ROUTINE_KEY, PLUGIN_ID } from "./platforms.js";
import { saveRoutineReport } from "./routine-state.js";
import { ownClientsFor, ownsScope } from "./own-clients.js";
import { limitToOwnClients } from "./own-scope.js";
import {
  dismissRedditOpportunityRecord,
  getRedditWatchRecord,
  linkRedditReplyRecord,
  listRedditOpportunitiesRecord,
  saveRedditWatchRecord,
  scanRedditJob,
  upsertRedditOpportunityRecord,
} from "./reddit-watch.js";
import { pollRssJob } from "./rss.js";
import {
  accountAnalyticsRecord,
  approvalStatusRecord,
  attachDestination,
  bulkSchedule,
  connectAccountRecord,
  createPostRecord,
  createRssFeedRecord,
  createTemplateRecord,
  deletePostRecord,
  detachDestination,
  deleteAccountRecord,
  disconnectAccountRecord,
  getApprovalPolicyRecord,
  getPostDetail,
  skippedPostsRecord,
  listAccountsRecord,
  listClientsRecord,
  listInboxRecord,
  listMediaRecord,
  listPostsRecord,
  listRssFeedsRecord,
  listTemplatesRecord,
  loadSnapshot,
  markInboxReadRecord,
  markInboxRepliedRecord,
  runReviewsNowRecord,
  markPostPostedRecord,
  requestInboxDraftRecord,
  objectParams,
  optionalString,
  postAnalyticsRecord,
  recordClientApprovalRecord,
  recordInboxRecord,
  recordMetricsRecord,
  recordReviewVerdictRecord,
  approvePostAsDelegateRecord,
  returnPostAsDelegateRecord,
  requestChangesRecord,
  changeNotesRecord,
  refreshAccountRecord,
  tiktokCreatorRecord,
  replyInboxRecord,
  requestClientApprovalRecord,
  requiredString,
  requireUser,
  retryPostRecord,
  requestCreativeRecord,
  reviewOutcomesRecord,
  mediaComplianceRecord,
  schedulePost,
  setApprovalDelegateRecord,
  setApprovalPolicyRecord,
  setRssActiveRecord,
  transitionPost,
  updateAccountRecord,
  updatePostRecord,
  unschedulePostRecord,
  archivePostRecord,
  validatePostRecord,
  type Viewer,
} from "./service.js";
import { growthAction } from "./growth/action.js";
import { createPostCardKind } from "./canvas-cards.js";
import { REFUSABLE_ACTIONS, refusalAsResult } from "./refusal.js";
import { createPersonalDraftRecord } from "./personal-draft.js";
import { loadPreferencesAction, savePreferencesAction } from "./preferences.js";
import {
  myAccountsAction,
  myPostsAction,
  myCreateDraftAction,
  myUpdateDraftAction,
  myDeleteDraftAction,
  myApproveAction,
  myDisconnectAccountAction,
} from "./my-social.js";
import { handleClientSummary } from "./routes.js";
import { ACCESS_TABLE } from "./access-table.js";
import { socialSetupStatus } from "./setup-status.js";
import { GROWTH_TOOL_DESCRIPTIONS, GROWTH_TOOL_KINDS, SOCIAL_TOOLS } from "./tools.js";
import { refreshTokensJob } from "./tokens.js";
import { correctTriage } from "./triage.js";

let pluginCtx: PluginContext | null = null;
let guard: AccessGuard | null = null;
let bootstrap: CompanyBootstrap | null = null;
const lastRuns: Record<string, { at: string; ok: boolean; summary?: unknown; error?: string }> = {};

// ── viewers ─────────────────────────────────────────────────────────────────

async function responsibleUser(ctx: PluginContext, companyId: string, agentId: string | null, runId: string | null): Promise<string | null> {
  if (!agentId || !runId) return null;
  try {
    const rows = await ctx.db.query<{ responsible_user_id: string | null }>(
      "SELECT responsible_user_id FROM public.heartbeat_runs WHERE id = $1 AND company_id = $2 AND agent_id = $3 LIMIT 1",
      [runId, companyId, agentId],
    );
    return rows[0]?.responsible_user_id ?? null;
  } catch {
    return null;
  }
}

/** `check`: the guard's answer; a limited person's viewer carries his clients (stage B2, `own-clients.ts`). */
async function actionViewer(ctx: PluginContext, context: PluginPerformActionContext, check?: AccessCheck): Promise<Viewer> {
  const companyId = context.companyId ?? context.actor.companyId;
  if (!companyId) throw new SocialError("Company is required");
  const isAgent = context.actor.type === "agent";
  const userId = context.actor.type === "user" ? context.actor.userId : await responsibleUser(ctx, companyId, context.actor.agentId, context.actor.runId);
  await bootstrap?.ensure(companyId);
  const own = await ownClientsFor(ctx, companyId, ownCompaniesOf(check));
  return { companyId, userId, agentId: context.actor.agentId, runId: context.actor.runId, isAgent, own };
}

async function toolViewer(ctx: PluginContext, run: ToolRunContext, check?: AccessCheck): Promise<Viewer> {
  await bootstrap?.ensure(run.companyId);
  return {
    companyId: run.companyId,
    userId: await responsibleUser(ctx, run.companyId, run.agentId, run.runId),
    agentId: run.agentId,
    runId: run.runId,
    isAgent: true,
    own: await ownClientsFor(ctx, run.companyId, ownCompaniesOf(check)),
  };
}

// ── agent tools ─────────────────────────────────────────────────────────────

async function dispatchTool(ctx: PluginContext, viewer: Viewer, name: string, p: Record<string, unknown>): Promise<unknown> {
  switch (name) {
    case "list-clients":
      return listClientsRecord(ctx, viewer);
    case "list-connected-accounts":
      return listAccountsRecord(ctx, viewer, p);
    case "connect-account": {
      const config = await loadSocialConfig(ctx, viewer.companyId);
      let redirectUri: string | null = null;
      try {
        redirectUri = config.redirectUri();
      } catch {
        redirectUri = null;
      }
      return connectAccountRecord(ctx, viewer, p, redirectUri);
    }
    case "refresh-account":
      return refreshAccountRecord(ctx, viewer, requiredString(p, "accountId"));
    case "create-post":
      return createPostRecord(ctx, viewer, p);
    case "create-personal-draft":
      return createPersonalDraftRecord(ctx, viewer, p);
    case "update-post":
      return updatePostRecord(ctx, viewer, p);
    case "get-post":
      return getPostDetail(ctx, viewer, requiredString(p, "postId"));
    case "list-posts":
      return (await listPostsRecord(ctx, viewer, p)).map(withholdFlaggedPost);
    case "validate-post":
      return validatePostRecord(ctx, viewer, requiredString(p, "postId"));
    case "attach-destination":
      return attachDestination(ctx, viewer, p);
    case "detach-destination":
      return detachDestination(ctx, viewer, p);
    case "skip-destination":
      return skipDestinationRecord(ctx, viewer, p);
    case "request-review":
      return transitionPost(ctx, viewer, requiredString(p, "postId"), "review");
    case "archive-post":
      return archivePostRecord(ctx, viewer, p, true);
    case "unarchive-post":
      return archivePostRecord(ctx, viewer, p, false);
    case "unschedule-post":
      return unschedulePostRecord(ctx, viewer, p);
    case "schedule-post":
      return schedulePost(ctx, viewer, p);
    case "bulk-schedule":
      return bulkSchedule(ctx, viewer, p);
    case "retry-post":
      return retryPostRecord(ctx, viewer, requiredString(p, "postId"));
    case "set-youtube-visibility":
      return setYoutubeVisibility(ctx, viewer, p);
    case "create-template":
      return createTemplateRecord(ctx, viewer, p);
    case "list-templates":
      return listTemplatesRecord(ctx, viewer);
    case "list-media-assets":
      return listMediaRecord(ctx, viewer, p);
    case "create-media-asset":
      return registerAsset(ctx, viewer.companyId, p);
    case "import-media-from-url":
      return importFromUrl(ctx, viewer.companyId, p);
    case "store-rendered-asset":
      return storeRenderedAsset(ctx, viewer, p);
    case "list-issue-attachments":
      return listIssueAttachments(ctx, viewer.companyId, p);
    case "import-media-from-attachment":
      return importFromAttachment(ctx, viewer.companyId, p);
    // Who approves, the client's link, the Reviewer's verdict, the autonomy inputs.
    case "get-approval-policy":
      return getApprovalPolicyRecord(ctx, viewer, p);
    case "get-approval-status":
      return approvalStatusRecord(ctx, viewer, requiredString(p, "postId"));
    case "request-client-approval":
      return requestClientApprovalRecord(ctx, viewer, p);
    case "record-review-verdict":
      return recordReviewVerdictRecord(ctx, viewer, p);
    case "approve-post-as-delegate":
      return approvePostAsDelegateRecord(ctx, viewer, p);
    case "return-post-as-delegate":
      return returnPostAsDelegateRecord(ctx, viewer, p);
    case "request-creative":
      return requestCreativeRecord(ctx, viewer, p);
    case "review-outcomes":
      return reviewOutcomesRecord(ctx, viewer, p);
    case "media-compliance":
      return mediaComplianceRecord(ctx, viewer, p);
    case "create-rss-feed":
      return createRssFeedRecord(ctx, viewer, p);
    case "list-rss-feeds":
      return listRssFeedsRecord(ctx, viewer, p);
    case "pause-rss-feed":
      return setRssActiveRecord(ctx, viewer, requiredString(p, "feedId"), false);
    case "resume-rss-feed":
      return setRssActiveRecord(ctx, viewer, requiredString(p, "feedId"), true);
    case "record-inbox-item":
      return recordInboxRecord(ctx, viewer, p);
    case "list-inbox":
      return listInboxRecord(ctx, viewer, p);
    case "mark-inbox-read":
      return markInboxReadRecord(ctx, viewer, requiredString(p, "itemId"));
    case "reply-inbox":
      return replyInboxRecord(ctx, viewer, p);
    case "record-post-metrics":
      return recordMetricsRecord(ctx, viewer, p);
    case "recollect-post-metrics":
      return recollectPostMetrics(ctx, viewer.companyId, p);
    case "post-analytics":
      return postAnalyticsRecord(ctx, viewer, p);
    case "account-analytics":
      return accountAnalyticsRecord(ctx, viewer, p);
    // Growth Lab (eight of its tools come from the kit factory, registered in setup)
    case "propose-feature-question":
      return proposeFeatureQuestion(growthEnv(ctx), viewer, p);
    case "set-focus":
      return setFocus(growthEnv(ctx), viewer, p);
    case "hook-board":
      return hookBoardRecord(growthEnv(ctx), viewer, p);
    case "get-cadence":
      return getCadenceRecord(ctx, viewer, p);
    case "set-default-destinations":
      return setDefaultDestinationsRecord(ctx, viewer, p);
    // Reddit Watch & Opportunity Queue (0.21.0)
    case "get-reddit-watch":
      return getRedditWatchRecord(ctx, viewer, p);
    case "list-reddit-opportunities":
      return listRedditOpportunitiesRecord(ctx, viewer, p);
    case "upsert-reddit-opportunity":
      return upsertRedditOpportunityRecord(ctx, viewer, p);
    case "dismiss-reddit-opportunity":
      return dismissRedditOpportunityRecord(ctx, viewer, p);
    case "link-reddit-reply":
      return linkRedditReplyRecord(ctx, viewer, p);
    default:
      throw new SocialError(`Unknown social tool ${name}`);
  }
}

/** The kit's Growth Lab tools, run for Social: the module switch, the viewer and Social's service. */
function socialGrowthToolsHost(ctx: PluginContext): GrowthToolsHost<Viewer> {
  const run = (fn: (env: ReturnType<typeof growthEnv>, viewer: Viewer, p: Record<string, unknown>) => Promise<unknown>) =>
    (viewer: Viewer, p: Record<string, unknown>) => fn(growthEnv(ctx), viewer, p);
  return {
    kinds: GROWTH_TOOL_KINDS,
    descriptions: GROWTH_TOOL_DESCRIPTIONS,
    async actor(runContext) {
      if (!(await socialOn(ctx, runContext.companyId))) throw new Error(MODULE_OFF_MESSAGE);
      return toolViewer(ctx, runContext);
    },
    handlers: {
      "performance-review": run(performanceReview),
      "get-playbook": run(getPlaybookRecord),
      "propose-playbook-change": run(proposePlaybookChange),
      "decide-playbook-change": run(decidePlaybookChange),
      "list-experiments": run(listExperimentsRecord),
      "propose-experiment": run(proposeExperiment),
      "approve-experiment": run(approveExperiment),
      "reject-experiment": run(rejectExperiment),
    },
  };
}

/**
 * One post that reads like an instruction would make the tool gateway block the whole list (PAR-23029): it goes out as
 * id, status and a marker, with none of its text. Tool path only; the page shows a person the post. Both forms the
 * gateway scans are checked: `data` (keys sorted) and the `content` JSON.
 */
function withholdFlaggedPost<T extends { id: string; status: string }>(post: T): T | { id: string; status: string; withheld: string } {
  if (!looksLikeInstruction(post) && !looksLikeInstruction(JSON.stringify(post, null, 2))) return post;
  return { id: post.id, status: post.status, withheld: WITHHELD_POST_TEXT };
}

const WITHHELD_POST_TEXT = "[post withheld for safety; a person can read it on the Social page]";

function toolContent(name: string, data: unknown): string {
  const json = JSON.stringify(data, null, 2) ?? "null";
  return json.length > 24_000 ? `${json.slice(0, 24_000)}\n… (truncated; narrow the request)` : json;
}

async function runTool(ctx: PluginContext, name: string, params: unknown, run: ToolRunContext, check?: AccessCheck): Promise<ToolResult> {
  try {
    // Switched off in Setup: agents (and their routine runs) get a clear refusal.
    if (!(await socialOn(ctx, run.companyId))) return { error: MODULE_OFF_MESSAGE };
    const viewer = await toolViewer(ctx, run, check);
    let p = objectParams(params);
    let after: ((result: unknown) => unknown) | undefined;
    if (viewer.own) {
      const limited = await limitToOwnClients(ctx, viewer.companyId, viewer.own, `tool:${name}`, p);
      if ("refused" in limited) return { error: ownCompanyRefusalText(limited.refused, check) };
      ({ params: p, after } = limited);
    }
    const result = await dispatchTool(ctx, viewer, name, p);
    const data = after ? after(result) : result;
    return { content: toolContent(name, data), data };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Social tool failed";
    return { error: message === NOT_AMONG_YOUR_COMPANIES ? ownCompanyRefusalText(message, check, message) : message };
  }
}

// ── UI actions ──────────────────────────────────────────────────────────────

type ActionHandler = (ctx: PluginContext, viewer: Viewer, params: Record<string, unknown>) => Promise<unknown>;

/** False only for a signed-in user whose active role is verified as viewer; anything unverifiable keeps the button (the server still decides). */
async function canPostHere(ctx: PluginContext, v: Viewer): Promise<boolean> {
  if (v.isAgent || !v.userId || v.userId === "local-board") return true;
  try {
    const members = await ctx.access.members.list({ companyId: v.companyId });
    const role = members.find((m) => m.principalType === "user" && m.principalId === v.userId && m.status === "active")?.membershipRole;
    return role !== "viewer";
  } catch {
    return true;
  }
}

const ACTIONS: Record<string, ActionHandler> = {
  "social.load": async (ctx, v, p) => {
    // The page reports /_plugins/<installation uuid>/ui/ so redirect URIs can use it.
    await rememberPluginUiBase(ctx, p.uiBase);
    // `client` is the page's ?client= (company:<id> / contact:<id>); none = own work.
    // The own page shows the agent card, so it also links a hire whose agent has appeared.
    if (!p.client && !v.isAgent && spaceOf(p) === "company") await tryLinkSocialHire(ctx, v.companyId);
    const snapshot = await loadSnapshot(ctx, v, { client: p.client ?? null, space: p.space });
    return { ...snapshot, canPost: await canPostHere(ctx, v) };
  },
  "social.clients": (ctx, v) => listClientsRecord(ctx, v),
  "social.create-post": (ctx, v, p) => createPostRecord(ctx, v, p),
  "social.update-post": (ctx, v, p) => updatePostRecord(ctx, v, p),
  "social.get-post": (ctx, v, p) => getPostDetail(ctx, v, requiredString(p, "postId")),
  "social.skipped-posts": (ctx, v, p) => skippedPostsRecord(ctx, v, p),
  "social.validate-post": (ctx, v, p) => validatePostRecord(ctx, v, requiredString(p, "postId")),
  "social.mark-posted": (ctx, v, p) => markPostPostedRecord(ctx, v, p),
  "social.mark-destination-posted": (ctx, v, p) => markDestinationPostedRecord(ctx, v, p),
  "social.skip-destination": (ctx, v, p) => skipDestinationRecord(ctx, v, p),
  "social.add-manual-account": (ctx, v, p) => addManualAccountRecord(ctx, v, p),
  "social.delete-post": (ctx, v, p) => deletePostRecord(ctx, v, requiredString(p, "postId")),
  "social.attach": (ctx, v, p) => attachDestination(ctx, v, p),
  "social.detach": (ctx, v, p) => detachDestination(ctx, v, p),
  "social.review": (ctx, v, p) => transitionPost(ctx, v, requiredString(p, "postId"), "review"),
  "social.run-reviews-now": (ctx, v, p) => runReviewsNowRecord(ctx, v, p),
  "social.back-to-draft": (ctx, v, p) => transitionPost(ctx, v, requiredString(p, "postId"), "draft"),
  "social.request-changes": (ctx, v, p) => requestChangesRecord(ctx, v, p),
  "social.change-notes": (ctx, v, p) => changeNotesRecord(ctx, v, p),
  "social.approve": (ctx, v, p) => {
    requireUser(v, "approve a post");
    return transitionPost(ctx, v, requiredString(p, "postId"), "approved", optionalString(p, "tiktokConsent"));
  },
  // Who approves posts (people only: a policy delegates authority), the client's link, the client's approval recorded by hand.
  "social.approval-policy": (ctx, v, p) => getApprovalPolicyRecord(ctx, v, p),
  "social.set-approval-policy": (ctx, v, p) => setApprovalPolicyRecord(ctx, v, p),
  // The delegated approver of a scope (PAR-9561): a page action only, never an agent tool.
  "social.set-approval-delegate": (ctx, v, p) => setApprovalDelegateRecord(ctx, v, p),
  "social.approval-status": (ctx, v, p) => approvalStatusRecord(ctx, v, requiredString(p, "postId")),
  "social.request-client-approval": (ctx, v, p) => {
    requireUser(v, "make the client's approval link");
    return requestClientApprovalRecord(ctx, v, p);
  },
  "social.record-client-approval": (ctx, v, p) => recordClientApprovalRecord(ctx, v, p),
  "social.review-outcomes": (ctx, v, p) => reviewOutcomesRecord(ctx, v, p),
  "social.schedule": (ctx, v, p) => schedulePost(ctx, v, p),
  "social.unschedule": (ctx, v, p) => transitionPost(ctx, v, requiredString(p, "postId"), "approved"),
  "social.retry-post": (ctx, v, p) => retryPostRecord(ctx, v, requiredString(p, "postId")),
  "social.create-template": (ctx, v, p) => createTemplateRecord(ctx, v, p),
  "social.list-templates": (ctx, v) => listTemplatesRecord(ctx, v),
  "social.oauth-start": async (ctx, v, p) => {
    const space = optionalString(p, "space") ?? "company";
    if (space !== "company" && space !== "me") throw new SocialError(`space must be 'company' or 'me', not '${space}'`);
    if (space === "me") requireUser(v, "connect a personal account");
    const userId = v.userId ?? (space === "company" ? null : undefined);
    if (userId === undefined) throw new SocialError("Personal account connection requires a signed-in user");
    return startOAuth(ctx, v.companyId, userId, {
      platform: requiredString(p, "platform"),
      app: optionalString(p, "app"),
      instanceUrl: optionalString(p, "instanceUrl"),
      defaultSubreddit: optionalString(p, "defaultSubreddit"),
      reconnectAccountId: optionalString(p, "reconnectAccountId"),
      target: await scopeFromParams(ctx, v.companyId, p),
      space: space as "company" | "me",
    });
  },
  "social.oauth-pending": (ctx, v, p) => pendingOptions(ctx, v.companyId, requireUser(v, "choose accounts"), requiredString(p, "pickerId")),
  "social.oauth-confirm": (ctx, v, p) => {
    const selections = Array.isArray(p.selections) ? p.selections.filter((s): s is string => typeof s === "string") : [];
    return confirmPicker(ctx, v.companyId, requireUser(v, "choose accounts"), {
      pickerId: requiredString(p, "pickerId"),
      selections,
    });
  },
  "social.connect-bluesky": async (ctx, v, p) =>
    connectBlueskyAccount(ctx, v.companyId, requireUser(v, "connect an account"), {
      identifier: requiredString(p, "identifier"),
      appPassword: requiredString(p, "appPassword"),
      pdsUrl: optionalString(p, "pdsUrl") ?? null,
      target: await scopeFromParams(ctx, v.companyId, spaceOf(p) === "me" ? { ...p, client: null } : p),
      reconnectAccountId: optionalString(p, "reconnectAccountId") ?? null,
      personal: spaceOf(p) === "me",
    }),
  "social.disconnect-account": (ctx, v, p) => disconnectAccountRecord(ctx, v, requiredString(p, "accountId")),
  "social.delete-account": (ctx, v, p) => deleteAccountRecord(ctx, v, requiredString(p, "accountId")),
  "social.update-account": (ctx, v, p) => updateAccountRecord(ctx, v, p),
  "social.refresh-account": (ctx, v, p) => refreshAccountRecord(ctx, v, requiredString(p, "accountId")),
  "social.tiktok-creator": (ctx, v, p) => tiktokCreatorRecord(ctx, v, requiredString(p, "accountId")),
  "social.media-presign": (ctx, v, p) =>
    presignUpload(ctx, v.companyId, { fileName: requiredString(p, "fileName"), mime: requiredString(p, "mime"), bytes: Number(p.bytes) }),
  "social.create-media-asset": (ctx, v, p) => registerAsset(ctx, v.companyId, p, undefined, personalOwner(v, p)),
  "social.announce-media": (ctx, v) => announceExistingMedia(ctx, v.companyId),
  "social.import-media": (ctx, v, p) => importFromUrl(ctx, v.companyId, p, personalOwner(v, p)),
  "social.create-rss-feed": (ctx, v, p) => createRssFeedRecord(ctx, v, p),
  "social.set-rss-active": (ctx, v, p) => setRssActiveRecord(ctx, v, requiredString(p, "feedId"), p.active === true),
  "social.mark-inbox-read": (ctx, v, p) => markInboxReadRecord(ctx, v, requiredString(p, "itemId")),
  "social.reply-inbox": (ctx, v, p) => replyInboxRecord(ctx, v, p),
  "social.mark-inbox-replied": (ctx, v, p) => markInboxRepliedRecord(ctx, v, p),
  "social.request-inbox-draft": (ctx, v, p) => requestInboxDraftRecord(ctx, v, p),
  "social.post-analytics": (ctx, v, p) => postAnalyticsRecord(ctx, v, p),
  "social.correct-triage": (ctx, v, p) =>
    correctTriage(ctx, v.companyId, requireUser(v, "correct a triage"), { itemId: requiredString(p, "itemId"), key: requiredString(p, "key"), value: requiredString(p, "value") }),
  // Growth Lab (people): the Growth tab.
  "social.growth-load": (ctx, v, p) => growthSnapshot(growthEnv(ctx), v, { ...p, client: p.client ?? null }),
  "social.growth-update-program": growthAction((ctx, v, p) => updateProgramRecord(growthEnv(ctx), v, p)),
  "social.hook-give-prepare": growthAction((ctx, v, p) => hookGivePrepareRecord(growthEnv(ctx), v, p)),
  "social.get-cadence": (ctx, v, p) => getCadenceRecord(ctx, v, p),
  "social.set-cadence": (ctx, v, p) => setCadenceRecord(ctx, v, p),
  "social.set-default-destinations": (ctx, v, p) => setDefaultDestinationsRecord(ctx, v, p),
  "social.reddit-watch-load": (ctx, v, p) => getRedditWatchRecord(ctx, v, p),
  "social.reddit-watch-save": (ctx, v, p) => saveRedditWatchRecord(ctx, v, p),
  "social.reddit-opportunities-list": (ctx, v, p) => listRedditOpportunitiesRecord(ctx, v, p),
  "social.reddit-opportunity-dismiss": (ctx, v, p) => dismissRedditOpportunityRecord(ctx, v, p),
  "social.growth-save-playbook": growthAction((ctx, v, p) => savePlaybookRecord(growthEnv(ctx), v, p)),
  "social.growth-set-focus": growthAction((ctx, v, p) => {
    requireUser(v, "set the monthly focus");
    return setFocus(growthEnv(ctx), v, p);
  }),
  "social.growth-approve-experiment": growthAction((ctx, v, p) => {
    requireUser(v, "approve an experiment");
    return approveExperiment(growthEnv(ctx), v, p);
  }),
  "social.growth-reject-experiment": growthAction((ctx, v, p) => {
    requireUser(v, "reject an experiment");
    return rejectExperiment(growthEnv(ctx), v, p);
  }),
  "social.growth-abandon-experiment": growthAction((ctx, v, p) => abandonExperiment(growthEnv(ctx), v, p)),
  "social.growth-decide-change": growthAction((ctx, v, p) => {
    requireUser(v, "decide a playbook change");
    return decidePlaybookChange(growthEnv(ctx), v, p);
  }),
  "social.growth-retire-question": growthAction((ctx, v, p) => {
    requireUser(v, "retire a feature question");
    return proposeFeatureQuestion(growthEnv(ctx), v, { ...p, op: "retire" });
  }),
  // Hiring: a normal task spells out the agent; the plugin links it when it appears, or a person links one by hand.
  "social.hire-options": (ctx, v) => {
    requireUser(v, "hire the Social agent");
    return hireOptions(ctx, v.companyId);
  },
  "social.start-hire": (ctx, v, p) => {
    const actorUserId = requireUser(v, "hire the Social agent");
    return startHire(ctx, v.companyId, SOCIAL_HIRE_ROLE, {
      title: optionalString(p, "title"),
      description: optionalString(p, "description"),
      assigneeAgentId: optionalString(p, "assigneeAgentId") ?? null,
      assigneeUserId: optionalString(p, "assigneeUserId") ?? null,
      actorUserId,
    });
  },
  "social.link-agent": async (ctx, v, p) => {
    const userId = requireUser(v, "link the Social agent");
    const { agent, steps } = await linkAgent(ctx, v.companyId, SOCIAL_HIRE_ROLE, requiredString(p, "agentId"), {
      by: "manual",
      userId,
      onLinked: onSocialAgentLinked(ctx),
    });
    return { agent, steps, message: [...steps, resumeHint(agent.name, agent.status)].filter(Boolean).join(" ") };
  },
  "social.unlink-agent": async (ctx, v) => {
    requireUser(v, "unlink the Social agent");
    await unlinkAgent(ctx, v.companyId, SOCIAL_HIRE_ROLE);
    return { ok: true, message: "The agent is no longer the Social agent. Its routine stays assigned to it until you link another agent." };
  },
  // "Re-sync": wire the linked agent again (tool grant, routine, skills check). Never creates an agent.
  "social.activate-agent": (ctx, v) => resyncAgent(ctx, v.companyId, requireUser(v, "re-sync the Social agent")),
  "social.sync-skills": async (ctx, v) => {
    requireUser(v, "sync skills");
    return { results: [...(await bootstrap!.skills.force(v.companyId)), ...(await bootstrap!.ownSkills.force(v.companyId))] };
  },
  // My Social: personal accounts and posts
  "my-social.accounts": (ctx, v) => myAccountsAction(ctx, v),
  "my-social.posts": (ctx, v) => myPostsAction(ctx, v),
  "my-social.create-draft": (ctx, v, p) => myCreateDraftAction(ctx, v, p),
  "my-social.update-draft": (ctx, v, p) => myUpdateDraftAction(ctx, v, p),
  "my-social.delete-draft": (ctx, v, p) => myDeleteDraftAction(ctx, v, p),
  "my-social.approve": (ctx, v, p) => myApproveAction(ctx, v, p),
  "my-social.disconnect-account": (ctx, v, p) => myDisconnectAccountAction(ctx, v, p),
  // The page (a board user) read the weekly routine's triggers from the host; the worker cannot.
  "social.routine-report": (ctx, v, p) => {
    requireUser(v, "report the routine's schedule");
    return saveRoutineReport(ctx, v.companyId, PLAN_ROUTINE_KEY, p);
  },
};

// ── API routes ──────────────────────────────────────────────────────────────

/** The manifest's routes, each registered through the access guard. */
const API_ROUTE_KEYS = ["oauth-complete", "client-summary", SETUP_STATUS_ROUTE.routeKey, COCKPIT_ROUTE.routeKey] as const;
const NOT_FOUND: PluginApiResponse = { status: 404, body: { error: "Not found" } };

async function handleApiRoute(ctx: PluginContext, input: PluginApiRequestInput, check?: AccessCheck): Promise<PluginApiResponse> {
  if (input.routeKey === "client-summary") {
    // A limited person (stage B2) gets the tile of his own clients only; a guessed id answers the same.
    const own = input.companyId ? await ownClientsFor(ctx, input.companyId, ownCompaniesOf(check)) : null;
    const q = (key: string) => (typeof input.query?.[key] === "string" ? String(input.query[key]).trim() : "");
    const scope = parseClientParam(`${q("kind")}:${q("id")}`);
    if (own && !ownsScope(own, scope ?? undefined)) return routeRefusal(NOT_AMONG_YOUR_COMPANIES);
    return handleClientSummary(ctx, input);
  }
  if (input.routeKey === COCKPIT_ROUTE.routeKey) {
    const companyId = input.companyId;
    if (!companyId) return { status: 400, body: { error: "companyId is required" } };
    try {
      return { status: 200, body: await cockpitSnapshot(ctx, companyId) };
    } catch (error) {
      return { status: 500, body: { error: error instanceof Error ? error.message : String(error) } };
    }
  }
  if (input.routeKey === SETUP_STATUS_ROUTE.routeKey) {
    const companyId = input.companyId;
    if (!companyId) return { status: 400, body: { error: "companyId is required" } };
    try {
      return { status: 200, body: await socialSetupStatus(ctx, companyId) };
    } catch (error) {
      return { status: 500, body: { error: error instanceof Error ? error.message : String(error) } };
    }
  }
  if (input.routeKey !== "oauth-complete") return NOT_FOUND;
  // OAuth completion (called by the static bridge page).
  try {
    if (input.actor.actorType !== "user") return { status: 403, body: { error: "Only a signed-in person can finish connecting an account." } };
    const body = (input.body && typeof input.body === "object" ? input.body : {}) as Record<string, unknown>;
    const companyId = typeof body.companyId === "string" ? body.companyId : "";
    const state = typeof body.state === "string" ? body.state : "";
    if (!companyId || companyId !== input.companyId) return { status: 400, body: { error: "companyId is missing or does not match." } };
    if (!state) return { status: 400, body: { error: "state is required" } };
    const rawParams = body.params && typeof body.params === "object" && !Array.isArray(body.params) ? (body.params as Record<string, unknown>) : {};
    const params: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawParams)) {
      if (typeof value === "string" && key.length <= 64) params[key] = value.slice(0, 4096);
    }
    await bootstrap?.ensure(companyId);
    const own = await ownClientsFor(ctx, companyId, ownCompaniesOf(check));
    if (own) {
      const session = await getOauthSession(ctx, state);
      const target = session && session.company_id === companyId ? sessionScope(sessionExtra(session)) : null;
      if (!target || !ownsScope(own, target.scope)) return routeRefusal(NOT_AMONG_YOUR_COMPANIES);
    }
    const result = await completeOAuth(ctx, { companyId, userId: input.actor.userId ?? input.actor.actorId, state, params });
    return { status: 200, body: { ok: true, ...result } };
  } catch (error) {
    const status = error instanceof OAuthFlowError ? error.status : 400;
    const message = error instanceof Error ? error.message : String(error);
    ctx.logger.info("Social OAuth completion failed", { error: message });
    return { status, body: { error: message } };
  }
}

// ── jobs ────────────────────────────────────────────────────────────────────

/**
 * Hourly, for each company with accounts: link a hire whose agent has appeared
 * (agent events are delivered at most once), then give every scope that has a
 * live account and no plan its first plan (the connect flow does this at once;
 * this catches accounts connected before it existed and plans that failed).
 */
async function hourlyUpkeep(ctx: PluginContext, companyId: string): Promise<void> {
  await tryLinkSocialHire(ctx, companyId);
  const plans = await planSweep(ctx, companyId);
  if (plans.opened) ctx.logger.info("Social plan sweep opened first plans", { companyId, ...plans });
  // The escalation runs first: while it is switched off, its actions are the calendar digest's dry-run section.
  const readiness = await runReadinessEscalation(ctx, companyId);
  if (readiness.enabled && (readiness.created || readiness.pibIssues || readiness.closed || readiness.missed || readiness.events)) {
    ctx.logger.info("Social readiness escalation ran", { companyId, ...readiness, actions: readiness.actions.length });
  }
  const calendar = await runCalendarCheck(ctx, companyId, new Date(), { readiness });
  if (calendar.ran) ctx.logger.info("Social calendar check ran", { companyId, ...calendar });
}

function registerJob(ctx: PluginContext, key: string, run: () => Promise<unknown>) {
  ctx.jobs.register(key, async () => {
    try {
      // Recorded for the Cockpit's job health (kit jobHealth).
      const summary = await trackJob(ctx, key, run);
      lastRuns[key] = { at: new Date().toISOString(), ok: true, summary };
      ctx.logger.info(`Social job ${key} finished`, { summary });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      lastRuns[key] = { at: new Date().toISOString(), ok: false, error: message };
      ctx.logger.error(`Social job ${key} failed`, { error: message });
      throw error;
    }
  });
}

/**
 * True for a company that can use Social: the module is not switched off and its settings were saved. The hourly sweeps act only for
 * these (the host refuses company calls for a company with no saved settings, which would only fill the sweep's problem count).
 */
export async function companyUsesSocial(ctx: PluginContext, companyId: string): Promise<boolean> {
  return (await socialOn(ctx, companyId)) && (await loadSocialConfig(ctx, companyId)).saved;
}

/** Hourly: push each known company's setup checklist to the Setup plugin. */
export async function publishSetupStatuses(ctx: PluginContext): Promise<{ published: number; skipped: number }> {
  const result = { published: 0, skipped: 0 };
  for (const companyId of await jobCompanyIds(ctx, await knownCompanies(ctx))) {
    try {
      // Off in Setup, or settings never saved (the host refuses company calls): the status route still answers on demand.
      if (!(await companyUsesSocial(ctx, companyId))) {
        result.skipped += 1;
        continue;
      }
      await publishSetupStatus(ctx, companyId, await socialSetupStatus(ctx, companyId));
      result.published += 1;
    } catch (error) {
      result.skipped += 1;
      ctx.logger.info("Social setup status skipped", { companyId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}

/** The user who owns media added from My Social (`space: "me"`); null for the company's own library. */
function personalOwner(v: Viewer, p: Record<string, unknown>): string | null {
  return spaceOf(p) === "me" ? requireUser(v, "add personal media") : null;
}

const plugin = definePlugin({
  async setup(ctx) {
    pluginCtx = ctx;
    bootstrap = createCompanyBootstrap(ctx);
    const ensure = (companyId: string) => bootstrap!.ensure(companyId);

    // Every action, tool and API route goes through the access guard (PAR-12677). With the switch off it is a pass-through.
    // A limited person's own companies come from the CRM copy (stage B2): the ones he owns or manages.
    const g = createAccessGuard(ctx, {
      pluginKey: PLUGIN_ID,
      table: ACCESS_TABLE,
      linkedCompanies: (companyId, userId) => listManagedCrmCompanyIds(ctx, ctx.db.namespace, companyId, userId),
    });
    guard = g;
    for (const tool of SOCIAL_TOOLS) {
      if ((GROWTH_TOOL_NAMES as readonly string[]).includes(tool.name)) continue;
      g.tool(tool.name, tool, async (params, run, check) => normalizeToolResult(await runTool(ctx, tool.name, params, run, check)));
    }
    registerGrowthTools(ctx, socialGrowthToolsHost(ctx), g);
    for (const [key, raw] of Object.entries(ACTIONS)) {
      const handler = REFUSABLE_ACTIONS.has(key) ? refusalAsResult(raw) : raw;
      g.action(key, async (params, context, check) => {
        const viewer = await actionViewer(ctx, context, check);
        if (!viewer.own) return handler(ctx, viewer, objectParams(params));
        // A limited person (stage B2): the rule for this key keeps him to his clients (`own-scope.ts`).
        const limited = await limitToOwnClients(ctx, viewer.companyId, viewer.own, key, objectParams(params));
        if ("refused" in limited) return permissionRefusal(limited.refused);
        const result = await handler(ctx, viewer, limited.params);
        return limited.after ? limited.after(result) : result;
      });
    }
    // Planning Canvas post cards (PAR-14389 B3a): registered through the access guard's action; the helper repeats core's person rules.
    registerCanvasCards({ register: g.action, kinds: [createPostCardKind(ctx)] });
    // Company preferences: the kit checks the caller is an owner or admin of the company (agents are refused).
    g.action("social.preferences-load", async (_params, context) => loadPreferencesAction(ctx, context));
    g.action("social.preferences-save", async (params, context) => savePreferencesAction(ctx, context, objectParams(params)));
    for (const routeKey of API_ROUTE_KEYS) g.apiRoute(routeKey, (input, check) => handleApiRoute(ctx, input, check));

    registerDecisionsRollupJob(ctx, PLUGIN_ID);
    registerJob(ctx, "publish-due", () => publishDueJob(ctx, ensure));
    registerJob(ctx, "refresh-tokens", async () => {
      const summary = await refreshTokensJob(ctx, ensure, (companyId) => hourlyUpkeep(ctx, companyId));
      await deleteExpiredOauthSessions(ctx).catch(() => undefined);
      const setupStatus = await publishSetupStatuses(ctx);
      // Every known company, not only the ones that call us: a company nobody touches still gets this release's skills.
      const skillSync = await syncAllCompanies(ctx, bootstrap!.skills, { companyIds: await knownCompanies(ctx), isEnabled: (companyId) => companyUsesSocial(ctx, companyId), plugin: PLUGIN_ID })
        .then((sweep) => ({ companies: sweep.outcomes.length, reset: sweep.outcomes.filter((o) => o.status === "synced").length, problems: sweep.outcomes.filter((o) => o.status === "failed" || o.status === "needs_settings").length }))
        .catch((error: unknown) => {
          ctx.logger.info("Social skill sweep failed", { error: error instanceof Error ? error.message : String(error) });
          return { companies: 0, reset: 0, problems: 1 };
        });
      const cockpit = await publishCockpitSnapshots(ctx).catch((error: unknown) => {
        ctx.logger.info("Social cockpit publish failed", { error: error instanceof Error ? error.message : String(error) });
        return { published: 0, skipped: 0, leads: 0 };
      });
      return { ...summary, setupStatus, skillSync, cockpit };
    });
    registerJob(ctx, "collect-metrics", async () => ({
      ...(await collectMetricsJob(ctx, ensure)),
      youtubeVisibility: await recheckYoutubeVisibility(ctx, ensure),
    }));
    registerJob(ctx, "poll-inbox", () => pollInboxJob(ctx, ensure));
    registerJob(ctx, "poll-rss", () => pollRssJob(ctx));
    registerJob(ctx, "scan-reddit", () => scanRedditJob(ctx));
    registerJob(ctx, "score-posts", () => scorePostsJob(ctx, ensure));
    registerJob(ctx, "measure-experiments", () => measureExperimentsJob(ctx, ensure));
    // Leads the CRM has not answered yet are re-sent with backoff (kit outbox).
    registerJob(ctx, "redeliver", () => redeliver(ctx));
    // The client's answers on the approval page: comment on the post's review issue, wake the Social agent, approve when the policy's sign-offs are in.
    registerJob(ctx, "client-answers", () => clientAnswersJob(ctx, ensure));

    // Matching leaves out the operating manual every PiB agent carries (see SOCIAL_MATCH_ROLE).
    registerHireWatch(ctx, [{ role: SOCIAL_MATCH_ROLE, onLinked: onSocialAgentLinked(ctx) }]);
    registerModuleWatch(ctx);
    // Cockpit roles (Operator, Reviewer) and hand-offs (SEO content → repurpose task; the CRM's answers to leads).
    registerRoleWatch(ctx);
    registerHandoffs(ctx);
    // An agent's close of Social's work issues is checked against Social's own data (repurpose drafts, approved posts
    // with no time, reconnects, the reply queue, failed posts); unfinished work is reopened with what is missing.
    // This is the plugin's only issue.updated subscription (a second one would deliver each event twice).
    registerDoneChecks(ctx, SOCIAL_DONE_CHECKS);
    // The one company.created wiring (kit): remembers the company, syncs the skills, checks the weekly routine's stored template.
    registerCompanyBootstrap(ctx, { ensureResources: (companyId) => bootstrap!.ensure(companyId, { waitForSkills: true }) });
    // `managers` (stage B2): who manages each company, so a limited person's own companies can be read here.
    registerCrmProjection(ctx, ctx.db.namespace, { companies: true, contacts: true, companyManagers: true, companyServices: true });
    // The CRM's client-to-project links: a client's Social issues open in the client's own project (Q1a-12).
    registerClientProjectWatch(ctx);
    // Studio's hand-off: an approved Studio asset is imported into the client's media library.
    registerStudioImport(ctx);
    // M6: a partner org approved (or asked changes to) a post inside Paperclip: it is applied as a client answer, once.
    onPartnerApprovalDecided(ctx, ["social_post"], (decided, companyId) => applyPartnerPostDecision(ctx, companyId, decided));
    // Client brand kit replies from the CRM over the event bus (for get-playbook and review banned-word checks).
    registerSocialBrandKit(ctx);
    // Shared monthly focus provider for Ads, Campaigns and SEO over the event bus (PAR-15466).
    registerMonthlyFocusProvider(ctx);
    // An answered "connect this account" ask verifies the connection (Q9-10); the connect flow itself resolves the asking issue.
    registerAskEffect(CONNECT_EFFECT_KEY, connectEffect);
    installAskEffects(ctx);
    // POPIA: the CRM sends an approved erasure; Social wipes the person from its inbox data (Q10-13).
    registerEraseReceiver(ctx, { plugin: PLUGIN_ID, erase: (request, companyId) => eraseSubject(ctx, request, companyId) });
  },
  async onHealth() {
    const failing = Object.entries(lastRuns).filter(([, run]) => !run.ok);
    return {
      status: failing.length ? "degraded" : "ok",
      message: failing.length ? `Last run failed: ${failing.map(([key]) => key).join(", ")}` : "Social plugin ready",
      details: { lastRuns },
    };
  },
  async onApiRequest(input) {
    if (!pluginCtx || !guard) return { status: 503, body: { error: "Social plugin is not ready" } };
    // An unknown key under the switch `off` answers as before; under report and enforce the guard refuses it.
    return guard.handleApiRequest(input, async () => NOT_FOUND);
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
