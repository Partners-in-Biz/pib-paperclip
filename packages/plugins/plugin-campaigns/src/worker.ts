import {
  agentMayCreateIn,
  agentMaySetMode,
  CAMPAIGN_MODE_LABELS,
  createAccessGuard,
  listManagedCrmCompanyIds,
  normalizeToolResult,
  ownCompaniesOf,
  ownCompanyRefusalText,
  permissionRefusal,
  refusalOf,
  routeRefusal,
  parseCampaignMode,
  registerCanvasCards,
  type AccessCheck,
  type AccessGuard,
  type CampaignMode,
  type PreferenceValue,
} from "@partnersinbiz/pib-plugin-kit";
import type { WakeActor } from "@partnersinbiz/pib-plugin-kit";
import { actionActor, actorRef, logCampaignActivity, toolActor, type CampaignActor } from "./activity.js";
import { campaignChangesAction, recordCampaignChange } from "./changes.js";
import { addRunningVariant, bVersionStep, clearWinner, isRunning, undoRunningVariant } from "./running-variant.js";
import { decideChangeAction, reviewChangeTool } from "./change-proposals.js";
import { assertAgentMay, assertModeAllowed, resumeRule } from "./mode-gates.js";
import { mayStillSend } from "./auto-pause.js";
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
  approvedDrafts,
  campaignByApprovalIssue,
  campaignFunnel,
  campaignStats,
  claimLaunch,
  clearApproval,
  setApprovalAudience,
  clientCampaignCounts,
  closedStepIssues,
  crmContactsByIds,
  dueEnrollments,
  enrollmentById,
  enrollmentViews,
  isoTime,
  enrollmentByIssue,
  enrollmentsForContact,
  getCampaign,
  getCampaignTemplate,
  insertCampaign,
  insertCampaignTemplate,
  insertEnrollment,
  insertReplyLog,
  insertStep,
  insertStepEvent,
  insertStepEventOnce,
  isSuppressed,
  listCampaigns,
  listCampaignTemplates,
  listSteps,
  markEdited,
  moveDraft,
  REPLY_OUTCOMES,
  replyEvent,
  saveCampaign,
  setCampaignMode,
  setLiAssessment,
  setCampaignStatus,
  saveEnrollment,
  setLaunchError,
  setStepHtml,
  updateStepText,
  stepEventStats,
  stepEventStatsByVersion,
  stopEnrollment,
  stopEnrollmentsForContact,
  suppressionCount,
  channelSuppressionCount,
} from "./db.js";
import {
  advanceEnrollment,
  ALL_CONTACTS_MARK,
  assertChannel,
  assertStepFitsDelivery,
  assertTemplateRef,
  audienceLine,
  campaignAddress,
  campaignSenderKey,
  enrollmentStart,
  isAutomatic,
  isEveryContact,
  personalize,
  pickVariant,
  stepChannel,
  stepFor,
  assertCanComplete,
  assertCanDeclareWinner,
  assertCanEnroll,
  assertCanLaunch,
  assertCanPause,
  assertCanRequestApproval,
  assertColdDelivery,
  assertEventType,
  assertVariant,
  CampaignError,
  campaignClientSummary,
  campaignScope,
  clientPrefix,
  createCampaign,
  createCampaignTemplate,
  startEnrollment,
  stepIssueCopy,
  withClient,
  type CampaignClient,
  type CampaignDraft,
  type ClientSummary,
  type CampaignStepDraft,
  type EnrollmentDraft,
} from "./domain.js";
import { CAMPAIGN_TOOLS } from "./tools.js";
import { seedCanaryResultsFixture } from "./canary-fixture.js";
import { createFeedDigest } from "./feed-digest.js";
import { CAMPAIGNS_ACCESS_TABLE } from "./access-table.js";
import { limitToOwnClients } from "./own-scope.js";
import { SKILLS } from "./skills.js";
import { firstName, needsNewLaunchApproval, nextSend } from "./detail.js";
import { channelsUsed, firstChannel, launchAudience, type LaunchAudience } from "./audience.js";
import { gateApprovalLines, type LeftOutReason } from "./left-out.js";
import { isColdCampaign, isOutboundContact } from "./client-exclusion.js";
import { audienceChangedMessage, audienceFingerprint, CLIENT_YES_MISSING, customerCount } from "./approval-audience.js";
import { approveAction, reviewApprovalTool, sendBackAction, type ApprovalPaths } from "./approve.js";
import { CHANNEL_LABELS, describeWindows, isMessagingChannel, smsLength } from "./channels.js";
import { pollMessaging } from "./inbound.js";
import { firstHeldLog, forgetMessagingSetup, messagingSetup } from "./messaging.js";
import { objectParams, optionalString, requiredString, stringList, integer } from "./params.js";
import { DOMAIN_HEALTH_EVENT, gatherPreflight, preflightLines, rememberDomainHealth, rememberSenderHealth, SENDER_HEALTH_EVENT, unfilledPlaceholders } from "./preflight.js";
import { campaignState, failedByCampaign, openReviseCampaigns, withGateWarning, type CampaignFacts } from "./attention.js";
import { isClientCampaign, isOwnBrandCampaign, ownBrands, withBrand, type OwnBrand } from "./brands.js";
import { enrollmentPeople, peopleView, replyList, resultRows, resultsView, stepNumbers, stepTaskCounts, type TaskCounts } from "./people.js";
import { eraseSubject, exportPersonDataTool, onConsentRecorded } from "./privacy.js";
import { applyImport, clientLeadsForPicker, listMembersWithReach, person, pickableContacts, pickClientLeads, previewImport, readCsvPeople, readProvenance, tickContacts, type ColumnMap } from "./audience-import.js";
import { CLIENT_LEADS_EVENTS, crmClientLeadsReader, onClientLeadsErased, registerClientLeadsReplies } from "./client-leads.js";
import { CAMPAIGNS_PROJECT_KEY } from "./namespace.js";
import { projectForCampaign } from "./projects.js";
import { campaignsPreferences, ownerOnlyRefusal, preferencesLoad, preferencesSave, readCampaignPreferences, readEmailBasisGate, readLeadsTab } from "./preferences.js";
import { coldEnrolmentMessage, coldEnrolmentRefusal, hasColdLane, readColdLane, rememberColdLane } from "./cold-lane.js";
import { installAskEffects, OUTREACH_LOOSEN_EFFECT, registerAskEffect, savePreferences } from "@partnersinbiz/pib-plugin-kit";
import { changeOutreachRule, gateWarnReport, loosenEffect, outreachRulesView, reannounceLoosenings } from "./outreach-editor.js";
import { assertIcpChannel, ICP_SAFE_ONLY, readIcpId, refusePoolPolicyParam, savePoolPolicyAction } from "./icp-campaign.js";
import { registerProspectingRoute } from "./prospecting-route.js";
import { promoteTranche } from "./promote.js";
import { approvalKind, assertLaunchUnchanged, assertTrancheUnchanged, launchApprovalLines, launchChange, launchPlan, NO_LAUNCH_APPROVAL, planLaunch, readPromoted, readTranche, registerProspectingClient, shownAudienceHash, snapshotOf, stillPending, storedSnapshot, trancheApprovalId, trancheApprovalLines, trancheApprovals, trancheChange, trancheEmpty, trancheUnreadable, type ApprovalKind, type LaunchPlan, type TrancheReading } from "./tranche-approval.js";
import { growthApproveExperiment, growthDecideChange, growthRejectExperiment, growthReviewLoad } from "./growth-review.js";
import { identityChanged, listSenderIdentities, preflightCampaign, recordChannelConsent, removeSenderIdentity, setSenderIdentity, suppressPhone } from "./sender-tools.js";
import { composeMessage, sendMessagingStep } from "./sms.js";
import { handleWebhook } from "./webhook.js";
import {
  clientScopeFromInput,
  COCKPIT_ROUTE,
  configSaved,
  createSkillSyncer,
  createWorkIssue,
  openApprovalIssue,
  registerClientProjectWatch,
  GROWTH_TOOL_NAMES,
  registerCompanyBootstrap,
  registerGrowthTools,
  registerConsentReceiver,
  registerEraseReceiver,
  senderKeyOf,
  syncAllCompanies,
  getCrmContact as projectedContact,
  isModuleEnabled,
  checkDoneOnUpdate,
  registerModuleWatch,
  registerMonthlyFocusReplies,
  registerRoleWatch,
  rememberPluginUiBase,
  reopenApprovalForPerson,
  reviewerBrief,
  SETUP_STATUS_ROUTE,
  trackJob,
  listCrmContactsAtCompany,
  parseClientParam,
  readConfig,
  clientServiceRefusal,
  hasCrmClientService,
  registerCrmProjection,
  resolveCrmClient,
  withClientParam,
  MAIL_EVENTS,
  PIB_PLUGINS,
  pluginEvent,
  type ClientScope,
} from "@partnersinbiz/pib-plugin-kit";
import type { PluginEvent } from "@paperclipai/plugin-sdk";
import { onMailDelivery } from "./delivery.js";
import { abSuggestionFor, CONTACT_GONE, campaignAssignee, handSentEmail, mayBeColdStep, onMailReceived, onSendResult, openIssueOnce, personalVars, redeliverMail, sendCampaignStep, stepGate, stopColdStep } from "./mail.js";
import { customKeysOf, gapSentences, hasBlockingGap, mergeGaps } from "./merge.js";
import { listMergeValuesTool, setMergeValuesTool } from "./merge-values.js";
import { PLUGIN_ID } from "./namespace.js";
import { registerDecisionsRollupJob } from "@partnersinbiz/pib-plugin-kit";
import { campaignsGrowthStore, campaignsGrowthToolsHost } from "./growth-host.js";
import { linkCampaignToExperiment, measureExperimentsJob } from "./growth-measure.js";
import { weeklyReviewJob } from "./weekly-review.js";
import { campaignMergeValues, claimColdLaunch, setIcpSnapshot, setLaunchApproval, findIcpDraft, suppressedEmails, suppressedDomainRows, enrolledContactIds, listCampaignChanges, enrollmentsWithFailedSend, eventCounts, eventDays, runningEnrollments } from "./db.js";
import { ownClientCounts } from "./client-summary.js";
import { eventTotals, weeklySends } from "./series.js";
import { knownCompanies, publishAllSetupStatus, rememberCompany, setupStatus } from "./setup-status.js";
import { cockpitSnapshot, publishAllCockpit } from "./cockpit.js";
import { campaignCardKind } from "./canvas-cards.js";
import { CAMPAIGN_DONE_CHECKS } from "./donechecks.js";
import { approverUserId, assigneeFields, companyOwnerUserId, workOwner } from "./owner.js";
import { approvalOrigin, handSentKey, reviseOrigin, stepOrigin } from "./origins.js";
import { announceSuppression, onContactSuppressed, reannounceSuppressedDomains, reannounceSuppressions, suppressAddress, suppressDomain, suppressionEvents, suppressionPayload, unsuppressDomain } from "./suppress.js";
import { recipientRef } from "./recipient.js";

type Owner = { userId?: string | null; agentId?: string | null };

const ORIGIN = `plugin:${PLUGIN_ID}` as const;

let pluginCtx: PluginContext | null = null;
let skillSync: ReturnType<typeof createSkillSyncer> | null = null;
let guard: AccessGuard | null = null;

const plugin = definePlugin({
  async setup(ctx) {
    pluginCtx = ctx;
    skillSync = createSkillSyncer(ctx, SKILLS);
    // Every action, tool and API route goes through the access guard (PAR-12578 plan 4.4; rows in access-table.ts).
    // A limited person's own companies come from the CRM copy (stage B2): the ones he owns or manages.
    const g = createAccessGuard(ctx, {
      pluginKey: PLUGIN_ID,
      table: CAMPAIGNS_ACCESS_TABLE,
      linkedCompanies: (companyId, userId) => listManagedCrmCompanyIds(ctx, ctx.db.namespace, companyId, userId),
    });
    guard = g;
    // The owner's answer to a looser outreach rule (W1-10, S5): the Cockpit announces it, this applies it and reports back.
    registerAskEffect(OUTREACH_LOOSEN_EFFECT, loosenEffect());
    installAskEffects(ctx);
    // A limited person's page call is checked against his companies first (own-scope.ts); everyone else's runs as before.
    const act = (key: string, handler: (params: Record<string, unknown>, context: PluginPerformActionContext) => Promise<unknown>) =>
      g.action(key, async (params, context, check) => {
        const own = ownCompaniesOf(check);
        if (!own) return handler(params, context);
        const limited = await limitToOwnClients(ctx, requiredCompany(context), own, key, params);
        if ("refused" in limited) return permissionRefusal(limited.refused);
        const result = await handler(limited.params, context);
        return limited.after ? limited.after(result) : result;
      });
    // `managers` (stage B2): who manages each company, so a limited person's own companies can be read here.
    // `outreach` (PAR-20821): each contact's country, entity type, lawful basis, basis source and ICP, for the email basis gate.
    registerCrmProjection(ctx, ctx.db.namespace, { companies: true, contacts: true, companyManagers: true, companyServices: true, outreach: true, companyCountry: true });
    registerModuleWatch(ctx);
    registerRoleWatch(ctx);
    // A client's issues open in the client's own project (the CRM's link), else the managed Campaigns project.
    registerClientProjectWatch(ctx);
    // POPIA: erase one approved person, and keep consent records (opt-ins gate SMS and WhatsApp).
    registerEraseReceiver(ctx, { plugin: PLUGIN_ID, erase: (request, companyId) => eraseSubject(ctx, request, companyId) });
    registerConsentReceiver(ctx, { plugin: PLUGIN_ID, onConsent: (companyId, consent) => onConsentRecorded(ctx, companyId, consent) });
    // Stage 4e: a client's leads come from the CRM on request; a CRM erase deletes the list rows copied from those leads.
    // The erase runs with the module off too: POPIA does not wait for a setting.
    registerClientLeadsReplies(ctx);
    // W1-14: Prospecting (kit CAMPAIGNS_ROUTE_CALLERS) asks for an ICP's draft campaign and for old suppressions.
    registerProspectingRoute(ctx, {
      createDraft: (companyId, input) => createIcpDraft(ctx, companyId, input),
      suppressed: (companyId, emails, senderKey) => suppressedEmails(ctx, companyId, emails, senderKey),
      trancheApprovals: (companyId) => trancheApprovals(ctx, companyId),
    });
    // The other direction (W1-21): the ICP criteria and accepted tranche a tranche approval shows and checks again.
    registerProspectingClient(ctx);
    ctx.events.on(pluginEvent(PIB_PLUGINS.crm, CLIENT_LEADS_EVENTS.erased), async (event) => {
      try {
        await onClientLeadsErased(ctx, event);
      } catch (error) {
        ctx.logger.error("Deleting list rows of erased CRM leads failed; the CRM re-sends within the hour", { error: error instanceof Error ? error.message : String(error) });
      }
    });
    // The Mailbox may report how a sender's domain is set up; the preflight uses it when present.
    ctx.events.on(pluginEvent(PIB_PLUGINS.mailbox, SENDER_HEALTH_EVENT), async (event) => {
      if (event.companyId) await rememberSenderHealth(ctx, event.companyId, event.payload).catch(() => false);
    });
    // What the Mailbox really announces (0.5.0+): the health of each sending domain, a Gmail mailbox's or an email provider account's (SPF, DKIM, DMARC, and for a
    // provider domain its bounce and complaint rates). The preflight reads it for the domain of the address a campaign sends from.
    ctx.events.on(pluginEvent(PIB_PLUGINS.mailbox, DOMAIN_HEALTH_EVENT), async (event) => {
      if (event.companyId) await rememberDomainHealth(ctx, event.companyId, event.payload).catch(() => false);
    });
    // Whether the cold lane is open, and the health of its domains (S5-14). A lost or unreadable one leaves the lane closed within 24 hours.
    ctx.events.on(pluginEvent(PIB_PLUGINS.mailbox, MAIL_EVENTS.coldLaneState), async (event) => {
      if (!event.companyId) return;
      await rememberColdLane(ctx, event.companyId, event.payload).catch((error) => ctx.logger.warn("The cold lane state was not kept", { companyId: event.companyId, error: error instanceof Error ? error.message : String(error) }));
    });
    for (const tool of CAMPAIGN_TOOLS) {
      if ((GROWTH_TOOL_NAMES as readonly string[]).includes(tool.name)) continue;
      g.tool(tool.name, tool, async (params, run, check) => {
        // A tool call never waits long for the skill sync (kit `soon`).
        await skillSync?.soon(run.companyId);
        return runTool(ctx, tool.name, params, run, check).then(normalizeToolResult);
      });
    }
    registerGrowthTools(ctx, campaignsGrowthToolsHost(ctx), g);
    act("campaigns.load", async (params, context) => {
      // The page never waits long for the skill sync (kit `soon`).
      if (context.companyId) await skillSync?.soon(context.companyId);
      // The page reports /_plugins/<installation uuid>/ui/ so Setup can link the settings page.
      await rememberPluginUiBase(ctx, params.uiBase);
      if (context.companyId) await rememberCompany(ctx, context.companyId);
      return load(ctx, context, params);
    });
    act("campaigns.client-summary", async (_params, context) => ({ clients: await ownClientCounts(ctx, requiredCompany(context)) }));
    g.action("campaigns.preferences-load", (_params, context) => preferencesLoad(ctx, context, requiredCompany(context)));
    g.action("campaigns.preferences-save", async (params, context) => {
      const result = await preferencesSave(ctx, context, (params.patch ?? {}) as Record<string, PreferenceValue | null>);
      if (result.ok && context.companyId) forgetMessagingSetup(context.companyId);
      return result;
    });
    g.action("campaigns.growth-load", (params, context) => growthReviewLoad(ctx, context, params));
    g.action("campaigns.growth-approve-experiment", (params, context) => growthApproveExperiment(ctx, context, params));
    g.action("campaigns.growth-reject-experiment", (params, context) => growthRejectExperiment(ctx, context, params));
    g.action("campaigns.growth-decide-change", (params, context) => growthDecideChange(ctx, context, params));
    act("campaigns.approve", (params, context) => approveAction(ctx, context, params, APPROVAL_PATHS));
    act("campaigns.send-back", (params, context) => sendBackAction(ctx, context, params, APPROVAL_PATHS));
    act("campaigns.request-approval", (params, context) => requestApproval(ctx, requiredCompany(context), params, actionActor(context)));
    g.action("campaigns.sync-skills", async (_params, context) => ({ results: await skillSync?.force(requiredCompany(context)) }));
    act("campaigns.create-campaign", (params, context) => createCampaignAction(ctx, context, params));
    act("campaigns.add-step", (params, context) => addStepAction(ctx, context, params));
    act("campaigns.launch", (params, context) => launchAction(ctx, context, params));
    act("campaigns.pause", (params, context) => pauseAction(ctx, context, params));
    act("campaigns.resume", (params, context) => resumeAction(ctx, context, params));
    act("campaigns.complete", (params, context) => completeAction(ctx, context, params));
    act("campaigns.set-mode", (params, context) => setMode(ctx, requiredCompany(context), params, actionActor(context)));
    act("campaigns.stats", (params, context) => statsAction(ctx, context, params));
    act("campaigns.enroll", (params, context) => enrollAction(ctx, context, params));
    g.action("campaigns.move", (params, context) => moveCampaignAction(ctx, context, params));
    g.action("campaigns.set-own-brand", (params, context) => setOwnBrandAction(ctx, context, params));
    // Domain suppression (W1-09): an agent may add a row (the tool); only the company owner releases one.
    g.action("campaigns.suppressed-domains", (_params, context) => listSuppressedDomainsRecord(ctx, requiredCompany(context)));
    g.action("campaigns.suppress-domain", (params, context) => suppressDomainRecord(ctx, requiredCompany(context), params, domainActor(context)));
    g.action("campaigns.unsuppress-domain", (params, context) => unsuppressDomainAction(ctx, context, params));
    // The rules editor (W1-10, S5): anyone may read; only the company owner changes; a loosening waits for the owner's Cockpit card.
    g.action("campaigns.outreach-rules", (_params, context) => outreachRulesView(ctx, context));
    g.action("campaigns.outreach-rules-change", (params, context) => changeOutreachRule(ctx, context, params));
    // The lead pool policy of an ICP campaign (W1-14, S3): a signed-in person only; countries never wider than the rules.
    g.action("campaigns.pool-policy-save", (params, context) => savePoolPolicyAction(ctx, context, params));
    act("campaigns.detail", (params, context) => campaignDetail(ctx, requiredCompany(context), params, context));
    // The UK legitimate-interest assessment (S5-13): the company owner only. Not scoped: a limited person is never the owner.
    g.action("campaigns.set-li-assessment", (params, context) => saveLiAssessmentAction(ctx, context, params));
    act("campaigns.results", (params, context) => campaignResultsView(ctx, requiredCompany(context), params, actionActor(context)));
    // The change list (Stage 5a): pauses, resumes, completes, modes and winners, newest first. Stage 6 draws the timeline.
    act("campaigns.changes", (params, context) => campaignChangesAction(ctx, requiredCompany(context), params));
    // Planning Canvas entity cards (PAR-14423): registered through the kit helper with the guard's `action`.
    registerCanvasCards({ register: g.action, kinds: [campaignCardKind(ctx)] });
    act("campaigns.ab-suggestion", (params, context) => suggestWinner(ctx, requiredCompany(context), params, actionActor(context)));
    act("campaigns.declare-winner", (params, context) => declareWinner(ctx, requiredCompany(context), params, actionActor(context)));
    // Stage 5b: undo a live B version added while running (people on B finish on B), and clear a declared winner.
    act("campaigns.undo-variant", async (params, context) =>
      undoRunningVariant(ctx, requiredCompany(context), await requireCampaign(ctx, requiredCompany(context), requiredString(params, "campaignId")), params, actionActor(context)));
    // An agent's proposed B version: a person approves or rejects it (PAR-9254).
    act("campaigns.approve-change", (params, context) => decideChangeAction(ctx, context, params, true));
    act("campaigns.reject-change", (params, context) => decideChangeAction(ctx, context, params, false));
    act("campaigns.clear-winner", async (params, context) =>
      clearWinner(ctx, requiredCompany(context), await requireCampaign(ctx, requiredCompany(context), requiredString(params, "campaignId")), params, actionActor(context)));
    // Adding people (Stage 4c): preview, import, add one, tick own contacts, a client list with its reach. Never a send.
    act("campaigns.audience-preview", (params, context) => audienceAction(ctx, context, params, "preview"));
    act("campaigns.audience-import", (params, context) => audienceAction(ctx, context, params, "import"));
    act("campaigns.audience-add", (params, context) => audienceAction(ctx, context, params, "add"));
    g.action("campaigns.audience-tick", (params, context) => audienceAction(ctx, context, params, "tick"));
    act("campaigns.audience-members", (params, context) => audienceAction(ctx, context, params, "members"));
    act("campaigns.audience-contacts", (params, context) => audienceAction(ctx, context, params, "contacts"));
    // Stage 4e: a client campaign's Pick from CRM lists that client's leads and copies the ticked ones.
    act("campaigns.audience-leads", (params, context) => audienceAction(ctx, context, params, "leads"));
    act("campaigns.audience-pick-leads", (params, context) => audienceAction(ctx, context, params, "pick-leads"));
    // W1-22: an ICP campaign's approved tranche into the CRM (promote-only, B1). Not open to a limited person: our CRM.
    g.action("campaigns.promote-tranche", async (params, context) => {
      const companyId = requiredCompany(context);
      const person = context.actor.agentId || context.actor.type !== "user" ? null : context.actor.userId ?? null;
      return promoteTranche(ctx, companyId, await requireCampaign(ctx, companyId, requiredString(params, "campaignId")), person);
    });
    registerDecisionsRollupJob(ctx, PLUGIN_ID);
    ctx.jobs.register("open-due-steps", () => trackJob(ctx, "open-due-steps", async () => {
      // Catch up on approvals and step issues whose events were missed (delivery is at-most-once).
      await catchUpApprovals(ctx);
      await catchUpStepIssues(ctx);
      await openDueSteps(ctx);
    }));
    ctx.jobs.register("measure-experiments", () => trackJob(ctx, "measure-experiments", async () => {
      const summary = await measureExperimentsJob(ctx);
      if (summary.experiments) ctx.logger.info("Growth experiments measured", summary);
    }));
    ctx.jobs.register("weekly-review", () => trackJob(ctx, "weekly-review", async () => {
      const summary = await weeklyReviewJob(ctx);
      if (summary.scopes) ctx.logger.info("Weekly campaign review", { ...summary });
    }));
    ctx.jobs.register("redeliver-mail", async () => {
      await trackJob(ctx, "redeliver-mail", async () => {
        const result = await redeliverMail(ctx);
        if (result.emitted || result.failed || result.handedOver) ctx.logger.info("Campaign mail redelivery", result);
      });
    });
    ctx.jobs.register("poll-messaging", async () => {
      await trackJob(ctx, "poll-messaging", async () => {
        const results = await pollMessaging(ctx);
        const read = results.reduce((sum, r) => sum + r.inbound, 0);
        const stops = results.reduce((sum, r) => sum + r.stops, 0);
        if (read || stops) ctx.logger.info("Messaging poll", { companies: results.length, read, stops });
      });
    });
    ctx.jobs.register("setup-status", async () => {
      await trackJob(ctx, "setup-status", async () => {
        await publishAllSetupStatus(ctx);
        await publishAllCockpit(ctx);
        await reannounceSuppressions(ctx);
        await reannounceSuppressedDomains(ctx);
        await reannounceLoosenings(ctx).catch((error) => ctx.logger.info("Re-announcing outreach loosenings failed", { error: error instanceof Error ? error.message : String(error) }));
        // Every company's managed skills, not only the one a call arrives from (a failure is reported, not fatal).
        if (skillSync) {
          await syncAllCompanies(ctx, skillSync, { companyIds: await knownCompanies(ctx), isEnabled: (companyId) => isModuleEnabled(ctx, companyId, PLUGIN_ID), plugin: PLUGIN_ID }).catch((error) => {
            ctx.logger.info("Skill sweep failed", { error: error instanceof Error ? error.message : String(error) });
          });
        }
      });
    });
    ctx.events.on(pluginEvent(PIB_PLUGINS.mailbox, MAIL_EVENTS.received), async (event) => {
      // Replies are ignored while the Campaigns module is switched off for the company.
      if (event.companyId && !(await isModuleEnabled(ctx, event.companyId, PLUGIN_ID))) return;
      await onMailReceived(ctx, event);
    });
    ctx.events.on(pluginEvent(PIB_PLUGINS.mailbox, MAIL_EVENTS.sendResult), (event) => onSendResult(ctx, event));
    // What the email provider says became of a campaign email (delivered, bounced, marked as spam, opened, clicked): step events for the report, and a
    // hard bounce or a complaint stops the address. Only mail the provider took is reported, so with the provider off nothing arrives.
    ctx.events.on(pluginEvent(PIB_PLUGINS.mailbox, MAIL_EVENTS.delivery), async (event) => {
      if (event.companyId && !(await isModuleEnabled(ctx, event.companyId, PLUGIN_ID))) return;
      await onMailDelivery(ctx, event);
    });
    // Unsubscribes and hard bounces from the CRM and the Mailbox join Campaigns' own list.
    for (const eventType of suppressionEvents()) {
      ctx.events.on(eventType as `plugin.${string}`, (event) => onContactSuppressed(ctx, event));
    }
    // One subscription (a second would run both twice). A closed step issue moves its contact on before its done check looks.
    ctx.events.on("issue.updated", async (event) => {
      try {
        await onIssueUpdated(ctx, event);
      } catch (error) {
        ctx.logger.error("Campaign issue update failed", { issueId: event.entityId, error: error instanceof Error ? error.message : String(error) });
      }
      await checkDoneOnUpdate(ctx, CAMPAIGN_DONE_CHECKS, event);
    });
    // The one company.created wiring (kit): remembers the company, syncs the skills, creates the Campaigns project.
    registerCompanyBootstrap(ctx, {
      ...(skillSync ? { syncer: skillSync } : {}),
      ensureResources: (companyId) => ctx.projects.managed.reconcile(CAMPAIGNS_PROJECT_KEY, companyId),
    });
    // Shared monthly focus replies from Social over the event bus (PAR-15466).
    registerMonthlyFocusReplies(ctx);
    g.apiRoute(SETUP_STATUS_ROUTE.routeKey, async (input) => ({ status: 200, body: await setupStatus(ctx, input.companyId) }));
    g.apiRoute(COCKPIT_ROUTE.routeKey, async (input) => ({ status: 200, body: await cockpitSnapshot(ctx, input.companyId) }));
    g.apiRoute("client-summary", async (input, check) => {
      // A limited person reads the counts of his own clients only; another company's and a guessed id get the same 403.
      const own = ownCompaniesOf(check);
      if (own) {
        const limited = await limitToOwnClients(ctx, input.companyId, own, "api:client-summary", { client: `${firstQuery(input.query.kind)}:${firstQuery(input.query.id)}` });
        if ("refused" in limited) return routeRefusal(limited.refused);
      }
      return handleApiRoute(ctx, input);
    });
    ctx.logger.info("Campaigns plugin ready");
  },
  async onHealth() {
    return { status: "ok", message: "Campaigns plugin ready" };
  },
  async onWebhook(input) {
    if (!pluginCtx) throw new Error("Campaigns plugin is not ready");
    await handleWebhook(pluginCtx, input);
  },
  async onApiRequest(input) {
    const ctx = pluginCtx;
    if (!ctx || !guard) return { status: 503, body: { error: "Campaigns plugin is not ready" } };
    // An unknown key answers today's 404 with the switch off; under report and enforce the guard refuses it.
    return guard.handleApiRequest(input, (unknown) => handleApiRoute(ctx, unknown));
  },
});

export default plugin;
runWorker(plugin, import.meta.url);

/** `check` is the guard's: a limited person's call is held to his own companies (stage B2). */
async function runTool(ctx: PluginContext, name: string, params: unknown, run: ToolRunContext, check?: AccessCheck): Promise<ToolResult> {
  const own = ownCompaniesOf(check);
  try {
    let body = objectParams(params);
    if (!own) return { content: name, data: await dispatch(ctx, name, body, run) };
    const limited = await limitToOwnClients(ctx, run.companyId, own, `tool:${name}`, body);
    if ("refused" in limited) return { error: ownCompanyRefusalText(limited.refused, check) };
    body = limited.params;
    const result = await dispatch(ctx, name, body, run);
    const data = limited.after ? await limited.after(result) : result;
    return { content: name, data };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Campaign tool failed" };
  }
}

/** Who recorded something, for the audit trail: `agent:<id>` or `user:<id>`. */
function actorLabel(run: Pick<ToolRunContext, "agentId"> & { userId?: string | null }): string | null {
  return run.agentId ? `agent:${run.agentId}` : run.userId ? `user:${run.userId}` : null;
}

/** A sender's identity changed: the approver saw the old one, so a draft of that sender that waits for approval needs a new request. */
async function setSenderAndResetApprovals(ctx: PluginContext, companyId: string, body: Record<string, unknown>, actor: string | null) {
  const scope = readClientScope(body) ?? null;
  const result = await setSenderIdentity(ctx, companyId, body, actor, async (before, after) => {
    if (!identityChanged(before, after)) return;
    // A running or paused campaign was approved as it was: its sender cannot change under it (a new reply-to would redirect real replies unapproved).
    const live = (await listCampaigns(ctx, companyId, scope)).filter((campaign) => campaign.status === "active" || campaign.status === "paused" || campaign.status === "scheduled");
    if (live.length > 0) {
      throw new CampaignError(`This sender has ${live.length === 1 ? "a campaign" : `${live.length} campaigns`} running or paused (${live.slice(0, 3).map((campaign) => campaign.name).join(", ")}), approved as it goes out now. Complete ${live.length === 1 ? "it" : "them"} (complete-campaign) first, then change the sender and ask for approval of a new campaign.`);
    }
  });
  let reset = 0;
  for (const campaign of await listCampaigns(ctx, companyId, scope)) {
    if (campaign.status === "draft" && campaign.approvalIssueId && (await invalidateApproval(ctx, companyId, campaign, "the sender it goes out as changed"))) reset += 1;
  }
  return { ...result, approvalsReset: reset };
}

/** Ties the saved campaign to the Growth Lab experiment the call names. A refusal says the campaign itself was saved. */
async function withExperiment<T extends { id?: unknown }>(ctx: PluginContext, companyId: string, body: Record<string, unknown>, saved: T): Promise<T> {
  const experimentId = optionalString(body, "experimentId");
  if (!experimentId) return saved;
  try {
    await linkCampaignToExperiment(ctx, campaignsGrowthStore(ctx), companyId, experimentId, String(saved.id ?? body.campaignId));
  } catch (error) {
    throw new CampaignError(`Campaign ${String(saved.id ?? body.campaignId)} was saved but not tied to the experiment: ${error instanceof Error ? error.message : String(error)}`);
  }
  return saved;
}

async function dispatch(ctx: PluginContext, name: string, body: Record<string, unknown>, run: ToolRunContext): Promise<unknown> {
  const companyId = run.companyId;
  if (name === "create-campaign") return withExperiment(ctx, companyId, body, await createCampaignRecord(ctx, companyId, body, { agentId: run.agentId }, toolActor(run)));
  if (name === "update-campaign") return withExperiment(ctx, companyId, body, await updateCampaignRecord(ctx, companyId, body, toolActor(run)));
  if (name === "list-campaigns") return listCampaignsRecord(ctx, companyId, body);
  if (name === "add-campaign-step") return addStep(ctx, companyId, body, toolActor(run));
  if (name === "launch-campaign") return launch(ctx, companyId, body, toolActor(run));
  if (name === "stop-enrollment") return stopEnrollmentTool(ctx, companyId, body);
  if (name === "suppress-address") return suppressAddressTool(ctx, companyId, body);
  if (name === "suppress-domain") return suppressDomainRecord(ctx, companyId, body, actorLabel(run));
  if (name === "list-suppressed-domains") return listSuppressedDomainsRecord(ctx, companyId);
  if (name === "suppress-phone") return suppressPhone(ctx, companyId, body);
  if (name === "record-channel-consent") return recordChannelConsent(ctx, companyId, body, actorLabel(run));
  if (name === "set-sender-identity") return setSenderAndResetApprovals(ctx, companyId, body, actorLabel(run));
  if (name === "remove-sender-identity") return removeSenderIdentity(ctx, companyId, body);
  if (name === "list-sender-identities") return listSenderIdentities(ctx, companyId);
  if (name === "preflight-campaign") return preflightCampaign(ctx, companyId, body);
  if (name === "export-person-data") return exportPersonDataTool(ctx, companyId, body);
  if (name === "log-reply") return logReplyTool(ctx, companyId, body, run.agentId ?? null);
  if (name === "pause-campaign") return setStatus(ctx, companyId, body, "paused", toolActor(run));
  if (name === "resume-campaign") return setStatus(ctx, companyId, body, "active", toolActor(run));
  if (name === "complete-campaign") return setStatus(ctx, companyId, body, "completed", toolActor(run));
  if (name === "set-campaign-mode") return setMode(ctx, companyId, body, toolActor(run));
  if (name === "campaign-stats") return stats(ctx, companyId, body, toolActor(run));
  if (name === "enroll-contact") return enroll(ctx, companyId, body, toolActor(run));
  if (name === "request-campaign-approval") return requestApproval(ctx, companyId, body, toolActor(run));
  if (name === "create-feed-digest") return createFeedDigest(ctx, companyId, body, { agentId: run.agentId }, (c, co, p) => requestApproval(c, co, p, toolActor(run)));
  if (name === "review-campaign-approval") return reviewApprovalTool(ctx, companyId, run.agentId, body, APPROVAL_PATHS);
  if (name === "review-campaign-change") return reviewChangeTool(ctx, companyId, run.agentId, body);
  if (name === "create-ab-variant") return createAbVariant(ctx, companyId, body, toolActor(run));
  if (name === "campaign-funnel") return funnel(ctx, companyId, body, toolActor(run));
  if (name === "record-step-event") return recordStepEvent(ctx, companyId, body);
  if (name === "campaign-step-analytics") return stepAnalytics(ctx, companyId, body, toolActor(run));
  if (name === "get-campaign-steps") return getCampaignSteps(ctx, companyId, body, toolActor(run));
  if (name === "campaign-results") return campaignResults(ctx, companyId, body, toolActor(run));
  if (name === "seed-canary-results-fixture") return seedCanaryResultsFixture(ctx, companyId, { client: requiredString(body, "client") });
  if (name === "set-step-html") return setStepHtmlAction(ctx, companyId, body, toolActor(run));
  if (name === "edit-campaign-step") return editCampaignStepAction(ctx, companyId, body, toolActor(run));
  if (name === "set-campaign-merge-values") {
    return setMergeValuesTool(ctx, companyId, await requireCampaign(ctx, companyId, requiredString(body, "campaignId")), body, toolActor(run), (campaign, what) => invalidateApproval(ctx, companyId, campaign, what));
  }
  if (name === "list-campaign-merge-values") return listMergeValuesTool(ctx, companyId, await requireCampaign(ctx, companyId, requiredString(body, "campaignId")), body, toolActor(run));
  if (name === "create-campaign-template") return createTemplateAction(ctx, companyId, body);
  if (name === "list-campaign-templates") return listTemplatesAction(ctx, companyId);
  if (name === "create-campaign-from-template") return createFromTemplate(ctx, companyId, body, { agentId: run.agentId }, toolActor(run));
  if (name === "declare-ab-winner") return declareWinner(ctx, companyId, body, toolActor(run));
  if (name === "undo-ab-variant") return undoRunningVariant(ctx, companyId, await requireCampaign(ctx, companyId, requiredString(body, "campaignId")), body, toolActor(run));
  if (name === "clear-ab-winner") return clearWinner(ctx, companyId, await requireCampaign(ctx, companyId, requiredString(body, "campaignId")), body, toolActor(run));
  if (name === "suggest-ab-winner") return suggestWinner(ctx, companyId, body, toolActor(run));
  throw new CampaignError(`Unknown campaign tool ${name}`);
}

/**
 * The Campaigns page. No `client` is PiB's own campaigns; a client returns
 * only that client's campaigns plus the client's CRM details for the
 * workspace header.
 */
/** How many campaigns the page load reads at once: enough to be quick, few enough not to crowd out other work. */
const LOAD_CONCURRENCY = 8;

/** `items.map(run)` with at most `limit` running at a time; results keep the order of `items`. */
async function mapLimited<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  }));
  return results;
}

async function load(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown> = {}) {
  const companyId = requiredCompany(context);
  const scope = readClientScope(params) ?? null;
  const senderKey = senderKeyOf(scope ? { clientKind: scope.kind, clientRef: scope.id } : null);
  const campaigns = await listCampaigns(ctx, companyId, scope);
  const now = new Date();
  const ids = new Set(campaigns.map((campaign) => campaign.id));
  // A failed read is reported (`brandsUnread`), never shown as "no brands".
  let brandsUnread = false;
  // Every read is a round trip to the host, so the ones that do not need each other run together.
  const [counts, days, suppressed, doNotContact, attention, config, brands, setup] = await Promise.all([
    // null = the counts could not be read: the page then claims no number, never 0.
    eventCounts(ctx, companyId).catch(() => null),
    eventDays(ctx, companyId, new Date(now.getTime() - 84 * 86_400_000).toISOString()).catch(() => []),
    suppressionCount(ctx, companyId, senderKey).catch(() => 0),
    channelSuppressionCount(ctx, companyId, senderKey).catch(() => ({ sms: 0, whatsapp: 0 })),
    attentionFacts(ctx, companyId),
    readConfig(ctx, companyId).catch(() => ({})),
    ownBrands(ctx, companyId).catch(() => {
      brandsUnread = true;
      return [] as OwnBrand[];
    }),
    messagingSetup(ctx, companyId).catch(() => null),
  ]);
  const byCampaign = eventTotals(counts ?? [], ids);
  const rows = async (list: CampaignDraft[], totals: Record<string, { sent: number }>) => {
    // Under `warn`: per running campaign, how many `enforce` would leave out (null = could not be read, shown as unknown).
    const warn = await gateWarnReport(ctx, companyId, list).catch(() => new Map<string, number | null>());
    return mapLimited(list, LOAD_CONCURRENCY, async (campaign) => {
      const [steps, stats, approval, declared] = await Promise.all([
        listSteps(ctx, campaign.id),
        campaignStats(ctx, campaign.id),
        campaign.approvalIssueId ? ctx.issues.get(campaign.approvalIssueId, companyId).catch(() => null) : null,
        // A running campaign's own merge fields are not leftover placeholders.
        campaign.status === "active" ? campaignMergeValues(ctx, companyId, campaign.id).then((values) => [...values.keys()]).catch(() => []) : [],
      ]);
      const state = withGateWarning(campaignState(stateFacts(campaign, steps, stats, approval, counts ? totals[campaign.id]?.sent ?? 0 : null, attention, declared), now), warn.has(campaign.id) ? warn.get(campaign.id)! : undefined, stats.running);
      return { ...publicCampaign(campaign), steps, stats, approvalStatus: approval?.status ?? null, state, ownBrand: isOwnBrandCampaign(brands, campaign) };
    });
  };
  const result = await rows(campaigns, byCampaign);
  // The own page also lists each of our own brands with its campaigns (they live in the brand's workspace).
  const brandGroups = [];
  if (!scope) {
    for (const brand of brands) {
      const list = await listCampaigns(ctx, companyId, { kind: "company", id: brand.id });
      const totals = eventTotals(counts ?? [], new Set(list.map((campaign) => campaign.id)));
      brandGroups.push({ client: { kind: "company" as const, id: brand.id, name: brand.name }, campaigns: await rows(list, totals), byCampaign: totals });
    }
  }
  return {
    campaigns: result,
    brands: brandGroups,
    brandsUnread,
    // Whether this page's client is one of our own brands (the workspace says so, and the client's-yes rule does not apply).
    ownBrand: scope ? isOwnBrandCampaign(brands, { clientKind: scope.kind, clientRef: scope.id }) : false,
    suppressed,
    doNotContact,
    series: { weeks: weeklySends(days, now, 12, ids), byCampaign },
    settingsSaved: Object.keys(config).length > 0,
    client: scope ? await clientDetails(ctx, companyId, scope, campaigns) : null,
    messaging: setup ? { sms: setup.sms, whatsapp: setup.whatsapp, windows: describeWindows(setup.config.windows) } : null,
  };
}

/**
 * What the list and the "Needs attention" strip need beyond the campaign rows: open step tasks, failed sends and
 * drafts a person sent back. A part that cannot be read is null, and the state then says it could not be checked:
 * a failed read is never shown as "nothing wrong".
 */
interface AttentionFacts { tasks: Map<string, TaskCounts> | null; failed: Map<string, number> | null; revise: Set<string> | null }

async function attentionFacts(ctx: PluginContext, companyId: string): Promise<AttentionFacts> {
  const [tasks, failed, revise] = await Promise.all([
    stepTaskCounts(ctx, companyId).catch(() => null),
    enrollmentsWithFailedSend(ctx).then((rows) => failedByCampaign(rows.filter((row) => row.companyId === companyId))).catch(() => null),
    openReviseCampaigns(ctx, companyId).catch(() => null),
  ]);
  return { tasks, failed, revise };
}

function stateFacts(
  campaign: CampaignDraft,
  steps: CampaignStepDraft[],
  stats: { enrolled: number; running: number; done: number },
  approval: { status: string; assigneeAgentId?: string | null } | null,
  /** Emails sent so far, or null when they could not be counted. */
  sent: number | null,
  attention: AttentionFacts,
  /** The campaign's own merge fields (they have values), and lines such as "{{offer_code}} missing for 3 enrolled contacts". */
  declared: Iterable<string> = [],
  mergeMissing: CampaignFacts["placeholders"] = [],
): CampaignFacts {
  const numbers = stepNumbers(steps);
  return {
    status: campaign.status,
    stepCount: numbers.size,
    approvalIssueId: campaign.approvalIssueId ?? null,
    approvalStatus: approval?.status ?? null,
    approvalWithAgent: Boolean(approval?.assigneeAgentId),
    launchError: campaign.launchError ?? null,
    stats,
    sent,
    tasks: attention.tasks?.get(campaign.id) ?? null,
    failedSends: attention.failed?.get(campaign.id) ?? 0,
    sendsChecked: Boolean(attention.tasks && attention.failed),
    // Only a running campaign is judged on leftover placeholders here: a draft's are caught by the check before approval.
    placeholders: campaign.status === "active"
      ? [...steps.map((step) => ({ number: numbers.get(step.position) ?? step.position, items: unfilledPlaceholders(step, declared) })).filter((entry) => entry.items.length > 0), ...mergeMissing]
      : [],
    reviseOpen: attention.revise?.has(campaign.id) ?? false,
  };
}

/**
 * The approver's sample (plan PAR-15826): for each step that uses a campaign's own field, the step filled in for the first
 * person who will get it and has every value: the subject and the lines with links, so the final link is seen before approval.
 */
async function mergeSamples(ctx: PluginContext, companyId: string, campaign: CampaignDraft, steps: CampaignStepDraft[], eligible: Array<{ id: string; name: string; emails: string[] }>): Promise<string[]> {
  const values = await campaignMergeValues(ctx, companyId, campaign.id);
  if (values.size === 0) return [];
  const samples: string[] = [];
  for (const step of steps) {
    const keys = customKeysOf(step).filter((key) => values.has(key));
    if (keys.length === 0) continue;
    const person = eligible.find((contact) => {
      const email = campaignAddress(contact.emails);
      return email && keys.every((key) => values.get(key)!.has(email));
    });
    if (!person) continue;
    const vars = await personalVars(ctx, companyId, campaign, person);
    const body = personalize(step.body, vars);
    const lines = body.split("\n").filter((line) => /https?:\/\//i.test(line));
    const vars1 = (step.templateVars ?? []).map((token, index) => `{{${index + 1}}} = ${personalize(token, vars)}`);
    samples.push([
      `${step.position}${step.variant === "b" ? "B" : ""}. For ${person.name}:${stepChannel(step) === "email" ? ` **${personalize(step.subject, vars)}**` : ""}`,
      ...(lines.length ? lines : [body.slice(0, 300)]),
      ...(vars1.length ? [`Template variables: ${vars1.join(", ")}`] : []),
    ].join("\n"));
  }
  return samples;
}

/** A running campaign's own merge fields, and per field the running enrollments held because their contact has no value. */
async function mergeMissingLines(ctx: PluginContext, companyId: string, campaign: CampaignDraft, steps: CampaignStepDraft[]) {
  const values = await campaignMergeValues(ctx, companyId, campaign.id);
  if (campaign.status !== "active" || values.size === 0) return { declared: [...values.keys()], missing: [], lines: [] };
  const running = await runningEnrollments(ctx, campaign.id);
  const contacts = await crmContactsByIds(ctx, companyId, [...new Set(running.map((row) => row.contactId))]);
  const numbers = stepNumbers(steps);
  const missing = mergeGaps(steps, contacts, values).missing.map((gap) => ({ field: gap.field, count: gap.contacts.length }));
  const lines = missing.map((gap) => {
    const first = steps.find((step) => customKeysOf(step).includes(gap.field));
    return { number: first ? numbers.get(first.position) ?? first.position : 1, items: [`{{${gap.field}}} missing for ${gap.count} enrolled contact${gap.count === 1 ? "" : "s"}`] };
  });
  return { declared: [...values.keys()], missing, lines };
}

/** The workspace header's client. `found: false` when the CRM projection does not know it (yet). */
async function clientDetails(ctx: PluginContext, companyId: string, scope: NonNullable<ClientScope>, campaigns: CampaignDraft[]) {
  const client = await resolveCrmClient(ctx, ctx.db.namespace, companyId, scope).catch(() => null);
  const contactCount = scope.kind === "company"
    ? (await listCrmContactsAtCompany(ctx, ctx.db.namespace, companyId, scope.id).catch(() => [])).length
    : null;
  return {
    kind: scope.kind,
    id: scope.id,
    name: client?.name ?? campaigns.find((campaign) => campaign.clientName)?.clientName ?? null,
    detail: client?.domain ?? client?.email ?? null,
    found: Boolean(client),
    contactCount,
  };
}

/**
 * One campaign for the page's detail view: what a person reads before
 * approving. Every step in order, who gets it (the audience that matches now,
 * with unsubscribed and bounced addresses left out), who is enrolled, when the
 * next email goes out, and where the approval stands.
 */
async function campaignDetail(ctx: PluginContext, companyId: string, params: Record<string, unknown>, context: PluginPerformActionContext) {
  const campaign = await requireCampaign(ctx, companyId, requiredString(params, "campaignId"));
  const now = new Date();
  const [steps, stats, enrollments, approval, peopleRows, results, attention, replies] = await Promise.all([
    listSteps(ctx, campaign.id),
    campaignStats(ctx, campaign.id),
    enrollmentViews(ctx, campaign.id),
    campaign.approvalIssueId ? ctx.issues.get(campaign.approvalIssueId, companyId).catch(() => null) : Promise.resolve(null),
    // The People and Results tabs. A read that fails shows as "could not be read", never as nobody or nothing.
    enrollmentPeople(ctx, companyId, campaign.id).catch(() => null),
    resultRows(ctx, companyId, campaign.id).catch(() => null),
    attentionFacts(ctx, companyId),
    listSteps(ctx, campaign.id).then((all) => replyList(ctx, companyId, campaign.id, all)).catch(() => null),
  ]);
  // The same resolution (and country) as the approve action, so the hash the bar sends matches when nothing changed.
  const setup = await messagingSetup(ctx, companyId).catch(() => null);
  const audience = await launchAudience(ctx, companyId, campaign, steps, [], setup?.config.defaultCountry).catch(() => null);
  // Who it goes out as and what is wrong, without asking the web: the page shows this before anyone approves.
  const preflight = await gatherPreflight(ctx, companyId, campaign, steps, { network: false, audience: false }).catch(() => null);
  const running = enrollments.filter((row) => row.status === "running");
  const enrolledIds = campaign.status === "draft" ? new Set<string>() : await enrolledContactIds(ctx, campaign.id).catch(() => new Set(enrollments.map((row) => row.contactId)));
  const fingerprint = audience ? audienceFingerprint(audience.eligible.map((contact) => contact.id)) : null;
  // The approval bar (plan 5.1): for an own campaign, how many of the people are current clients.
  const deciding = campaign.status === "draft" && Boolean(campaign.approvalIssueId);
  // One of our own brands is decided like an own campaign, so its bar shows the current clients too.
  const forClient = await isClientCampaign(ctx, companyId, campaign);
  const countsCustomers = Boolean(deciding && fingerprint && !forClient);
  const customers = countsCustomers ? await customerCount(ctx, companyId, fingerprint!.contactIds) : null;
  const merge = await mergeMissingLines(ctx, companyId, campaign, steps).catch(() => null);
  return {
    campaign: {
      ...publicCampaign(campaign),
      steps,
      stats,
      approvalStatus: approval?.status ?? null,
      clientYes: campaign.clientYesRef ? { ref: campaign.clientYesRef, by: campaign.clientYesBy ?? null, at: campaign.clientYesAt ?? null } : null,
      ownBrand: !forClient && Boolean(campaign.clientRef),
    },
    // A cold draft only (S5-13): the text everyone who may see the campaign reads, and whether this caller writes it.
    liAssessment: campaign.status === "draft" && isColdCampaign(campaign)
      ? { text: campaign.liAssessment ?? "", canWrite: (await liAssessmentRefusal(ctx, context)) === null }
      : null,
    // Open proposals and B versions added while running (Stage 5b): Approve / Reject and Undo on the campaign screen.
    changes: await listCampaignChanges(ctx, companyId, campaign.id, 100).catch(() => null),
    // Where a person may move it: our own work or one of our own brands. Empty when it cannot move.
    moveTargets: await moveTargets(ctx, companyId, campaign),
    // The Leads tab (W1-20): only for a campaign with an ICP, and only with the company's switch on (default off).
    leadsTab: campaign.icpId ? await readLeadsTab(ctx, companyId) : false,
    sender: preflight ? { sentAs: preflight.sentAs, channels: preflight.channels } : null,
    preflight: preflight ? { errors: preflight.errors, warnings: preflight.warnings } : null,
    approval: approval
      ? { issueId: approval.id, identifier: approval.identifier ?? null, status: approval.status, withPerson: Boolean(approval.assigneeUserId), withAgent: Boolean(approval.assigneeAgentId) }
      : null,
    audience: audience
      ? {
          matching: audience.contacts.length,
          willGet: audience.eligible.length,
          leftOut: audience.suppressedCount,
          notReachable: audience.notReachable,
          clientExcluded: audience.clientExcluded,
          reasons: audience.reasons,
          gate: audience.gate,
          gateWarnings: audience.gateWarnings,
          rulesUnreadable: audience.rulesUnreadable,
          reach: audience.reach,
          sample: audience.eligible.slice(0, 5).map((contact) => contact.name),
          firstNames: audience.eligible.slice(0, 8).map((contact) => firstName(contact.name)),
          customers,
          // The count was asked for and the CRM read failed: the bar says unknown, never 0 (S6).
          customersUnknown: countsCustomers && customers === null,
          // An ICP campaign's hash also covers the tranche and criteria its approval showed (W1-21).
          hash: detailHash(campaign, fingerprint!.hash),
        }
      : null,
    enrolled: {
      total: stats.enrolled,
      running: stats.running,
      done: stats.done,
      stopped: Math.max(0, stats.enrolled - stats.running - stats.done),
      sample: enrollments.slice(0, 5).map((row) => ({ name: row.name, status: row.status, stepPosition: row.stepPosition, nextDueAt: row.nextDueAt, waiting: row.waiting })),
    },
    next: nextSend(running),
    state: campaignState(stateFacts(campaign, steps, stats, approval, results ? results.filter((row) => row.eventType === "sent").reduce((total, row) => total + row.count, 0) : null, attention, merge?.declared ?? [], merge?.lines ?? []), now),
    /** A running campaign: per own merge field, how many enrolled contacts have no value (their steps are held). Null when not read. */
    mergeMissing: merge ? merge.missing : null,
    people: peopleRows ? peopleView(peopleRows, steps, now) : null,
    peopleCapped: (peopleRows?.length ?? 0) < stats.enrolled,
    // Before launch nobody is enrolled: the People tab lists who would get it (the same audience the approver sees).
    // A launched campaign: who matches the audience now but is not in it (a person enrolls them, never an agent on its own).
    newPeople: campaign.status !== "draft" && campaign.status !== "completed" && audience
      ? audience.eligible.filter((contact) => !enrolledIds.has(contact.id)).slice(0, 200).map((contact) => ({ contactId: contact.id, name: contact.name, email: campaignAddress(contact.emails) ?? null }))
      : null,
    newPeopleCount: campaign.status !== "draft" && campaign.status !== "completed" && audience ? audience.eligible.filter((contact) => !enrolledIds.has(contact.id)).length : null,
    audiencePeople: campaign.status === "draft" && audience
      ? audience.eligible.slice(0, 500).map((contact) => ({ contactId: contact.id, name: contact.name, email: campaignAddress(contact.emails) ?? null, reason: gateWarningFor(audience, contact.id) }))
      : null,
    // Before launch: who the audience leaves out, each with the reason (W1-07). Null when not read or when the reads failed.
    leftOutPeople: campaign.status === "draft" && audience && !audience.rulesUnreadable ? leftOutPeople(audience) : null,
    results: results ? resultsView(steps, results) : null,
    replies,
  };
}

/** The Results section for a date range: the same view as the detail's, plus the replies in that range. `from` is inclusive and `to` is EXCLUSIVE: to include 30 Nov, pass 1 Dec. */
async function campaignResultsView(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: CampaignActor | null) {
  const campaign = await requireCampaign(ctx, companyId, requiredString(params, "campaignId"));
  await assertAgentMay(ctx, companyId, campaign, actor, "read-results");
  const from = optionalString(params, "from");
  const to = optionalString(params, "to");
  for (const [key, value] of [["from", from], ["to", to]] as const) {
    if (value && Number.isNaN(Date.parse(value))) throw new CampaignError(`${key} must be a date like 2026-11-01`);
  }
  const range = { from, to };
  const steps = await listSteps(ctx, campaign.id);
  const [rows, replies] = await Promise.all([resultRows(ctx, companyId, campaign.id, range), replyList(ctx, companyId, campaign.id, steps, range)]);
  return { results: resultsView(steps, rows), replies };
}

/** Why this campaign cannot move between our own work and our own brands, or null when it can. */
function moveBlocker(campaign: CampaignDraft, brands: OwnBrand[]): string | null {
  if (campaign.clientRef && !isOwnBrandCampaign(brands, campaign)) return "This is a client's campaign. It stays with the client.";
  // Once people are enrolled, their emails, step tasks and opt-out links were made for the current sender.
  if (campaign.status !== "draft") return "Only a draft can move. A launched campaign stays with the sender it went out as; make a new campaign for the brand.";
  return null;
}

async function moveTargets(ctx: PluginContext, companyId: string, campaign: CampaignDraft) {
  const brands = await ownBrands(ctx, companyId).catch(() => [] as OwnBrand[]);
  if (brands.length === 0 || moveBlocker(campaign, brands)) return [];
  return [{ client: null as string | null, name: "Our own campaigns" }, ...brands.map((brand) => ({ client: `company:${brand.id}` as string | null, name: brand.name }))]
    .filter((target) => target.client !== (campaign.clientRef ? `company:${campaign.clientRef}` : null));
}

/**
 * Page action `campaigns.move`: a person moves a draft between our own work and one of our own brands, so it shows
 * under the brand, goes out as the brand and uses the brand's do-not-email list. Never for an agent, never to or from a
 * client, and never after launch. The audience stays as it is. An open approval is cancelled: the approver saw another
 * sender.
 */
async function moveCampaignAction(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  const companyId = requiredCompany(context);
  if (context.actor.agentId || context.actor.type !== "user" || !context.actor.userId) throw new CampaignError("Only a signed-in person moves a campaign to a brand.");
  const campaign = await requireCampaign(ctx, companyId, requiredString(params, "campaignId"));
  const brands = await ownBrands(ctx, companyId);
  const blocker = moveBlocker(campaign, brands);
  if (blocker) throw new CampaignError(blocker);
  const scope = readClientScope(params);
  if (scope === undefined) throw new CampaignError('Say where it moves to: client "company:<crm id>" of one of our own brands, or "own".');
  if (scope && !isOwnBrandCampaign(brands, { clientKind: scope.kind, clientRef: scope.id })) {
    throw new CampaignError("A campaign only moves to one of our own brands (Preferences, Our own brands). A client's campaign is created in the client's workspace.");
  }
  const client = await requireClient(ctx, companyId, scope);
  // Who it goes to must not change by moving: only a tag audience means the same people under another sender.
  if (campaign.audienceMode !== "tags") {
    throw new CampaignError(`Its audience is the contacts at ${campaign.clientName ?? "its company"}, which means other people somewhere else. Change the audience to tags first, then move it.`);
  }
  const next = withClient(campaign, client, "tags");
  if (campaignScopeKey(next) === campaignScopeKey(campaign)) return { ...publicCampaign(campaign), moved: false, approvalReset: false };
  // The move first, and only while it is still a draft: if a launch landed meanwhile it returns false and the
  // approval stays untouched. Only a move that happened cancels the approval, since the approver saw another sender.
  if (!(await moveDraft(ctx, next))) throw new CampaignError("It was launched or changed just now, so it stays where it is. Reload the campaign.");
  const approvalReset = await invalidateApproval(ctx, companyId, next, "the campaign moved to another sender");
  await markEdited(ctx, next.id);
  return { ...publicCampaign(next), moved: true, approvalReset };
}

/**
 * Page action `campaigns.set-own-brand`: a company owner or admin marks a CRM company as one of our own brands, or
 * takes the mark away. The kit's `savePreferences` checks the person and their role and refuses anyone else, an agent
 * included. The company is stored by its CRM id.
 */
async function setOwnBrandAction(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  const companyId = requiredCompany(context);
  const scope = readClientScope(params);
  if (!scope || scope.kind !== "company") throw new CampaignError('Say which CRM company: client "company:<crm id>". A contact cannot be a brand.');
  const client = await requireClient(ctx, companyId, scope);
  const own = params.own === true;
  const current = await readCampaignPreferences(ctx, companyId);
  const saved = await savePreferences(ctx, context, campaignsPreferences, { ownBrands: withBrand(current.ownBrands, { id: client!.id, name: client!.name }, own) });
  if (!saved.ok) throw new CampaignError(saved.error ?? "The list of our own brands could not be saved.");
  return { client: { kind: "company" as const, id: client!.id, name: client!.name }, ownBrand: own };
}

function campaignScopeKey(campaign: CampaignDraft): string {
  return campaign.clientRef ? `${campaign.clientKind ?? "company"}:${campaign.clientRef}` : "own";
}

async function listCampaignsRecord(ctx: PluginContext, companyId: string, params: Record<string, unknown>) {
  const scope = readClientScope(params) ?? null;
  const campaigns = await listCampaigns(ctx, companyId, scope);
  const result = [];
  for (const campaign of campaigns) {
    result.push({ ...publicCampaign(campaign), stats: await campaignStats(ctx, campaign.id) });
  }
  return { client: scope, campaigns: result };
}

async function createCampaignAction(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  return createCampaignRecord(ctx, requiredCompany(context), params, { userId: context.actor.userId, agentId: context.actor.agentId }, actionActor(context));
}

async function addStepAction(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  return addStep(ctx, requiredCompany(context), params, actionActor(context));
}

async function launchAction(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  return launch(ctx, requiredCompany(context), params, actionActor(context));
}

async function pauseAction(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  return setStatus(ctx, requiredCompany(context), params, "paused", actionActor(context));
}

async function resumeAction(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  return setStatus(ctx, requiredCompany(context), params, "active", actionActor(context));
}

async function completeAction(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  return setStatus(ctx, requiredCompany(context), params, "completed", actionActor(context));
}

async function statsAction(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  return stats(ctx, requiredCompany(context), params, actionActor(context));
}

async function enrollAction(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  return enroll(ctx, requiredCompany(context), params, actionActor(context));
}

/** Nobody creates a campaign in Auto: it starts in Safe or Off and a person raises it on the campaign screen (plan 5.2). */
const NO_CREATE_IN_AUTO = "A new campaign starts in Safe or Off. Create it, then a person raises it to Auto on the campaign screen.";

/** The mode a new campaign starts in: Safe unless the call names Off or Safe. Nobody creates in Auto (an agent never may). */
function creationMode(params: Record<string, unknown>, owner: Owner): CampaignMode | undefined {
  if (params.autopilotMode === undefined || params.autopilotMode === null) return undefined;
  const mode = parseCampaignMode(params.autopilotMode);
  if (!mode) throw new CampaignError("autopilotMode must be off, safe or full.");
  if (owner.agentId) {
    const rule = agentMayCreateIn(mode);
    if (!rule.allowed) throw new CampaignError(rule.reason);
  }
  if (mode === "full") throw new CampaignError(NO_CREATE_IN_AUTO);
  return mode;
}

/** The page's Add people (audience-import.ts). An own campaign's result carries the CRM call the page makes next. */
type AudienceStep = "preview" | "import" | "add" | "tick" | "members" | "contacts" | "leads" | "pick-leads";

/**
 * The Add people dialog's actions. A known refusal (CampaignError: wrong audience, CRM says no client, nothing ticked)
 * answers a 200 refusal, never a throw (PAR-21822, kit refusal.ts): a thrown action error is a host 502, and Cloudflare
 * swaps that body for "error code: 502", so the page showed "Something went wrong" instead of the reason. The page's
 * `useCampaignsAction` turns the refusal back into an Error with the same message. Host or database faults still throw.
 */
async function audienceAction(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>, step: AudienceStep) {
  try {
    return await audienceStep(ctx, context, params, step);
  } catch (error) {
    if (error instanceof CampaignError) return refusalOf({ code: "CAMPAIGN_REFUSED", message: error.message });
    throw error;
  }
}

async function audienceStep(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>, step: AudienceStep) {
  const companyId = requiredCompany(context);
  const campaign = await requireCampaign(ctx, companyId, requiredString(params, "campaignId"));
  if (step === "members") return listMembersWithReach(ctx, companyId, campaign, params.listName);
  if (step === "contacts") return pickableContacts(ctx, companyId, campaign, params.query, params.tag);
  if (step === "tick") return tickContacts(ctx, companyId, campaign, stringList(params, "contactIds") ?? []);
  if (step === "leads") return clientLeadsForPicker(ctx, companyId, campaign, params.cursor, crmClientLeadsReader(ctx));
  if (step === "pick-leads") {
    const addedBy = actorLabel({ agentId: context.actor.agentId ?? "", userId: context.actor.userId });
    return pickClientLeads(ctx, companyId, campaign, stringList(params, "leadIds") ?? [], addedBy, crmClientLeadsReader(ctx));
  }
  const people = step === "add" ? [person(1, params.name, params.email, params.phone)] : readCsvPeople(requiredString(params, "csv"), columnMapOf(params.columns)).people;
  if (step === "preview") return previewImport(ctx, companyId, campaign, people, params.listName);
  const result = await applyImport(ctx, companyId, campaign, people, readProvenance(params, actorLabel({ agentId: context.actor.agentId ?? "", userId: context.actor.userId })), params.listName);
  const one = result.rows[0];
  if (step === "add" && one && one.status !== "new" && !(one.status === "duplicate" && result.crm)) throw new CampaignError(`Not added: ${one.reason ?? one.status}`);
  return result;
}

function columnMapOf(value: unknown): ColumnMap {
  const map = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const pick = (key: string) => (typeof map[key] === "string" ? (map[key] as string) : null);
  return { name: pick("name"), email: pick("email"), phone: pick("phone") };
}

/**
 * Prospecting's request (W1-14): the ICP's draft, found or created in Safe with no owner. Runs as an unknown caller,
 * so the mode gate treats it as an agent. Two requests at the same moment may make two drafts (no unique index):
 * harmless, both are drafts a person can delete.
 */
async function createIcpDraft(ctx: PluginContext, companyId: string, input: { name: string; description: string | null; icpId: string; client: string | null }) {
  const existing = await findIcpDraft(ctx, companyId, input.icpId);
  const params: Record<string, unknown> = { name: input.name, description: input.description ?? undefined, icpId: input.icpId, autopilotMode: "safe" };
  if (input.client) params.client = input.client;
  const campaign = existing ? publicCampaign(existing) : await createCampaignRecord(ctx, companyId, params, { userId: null, agentId: null }, null);
  return { id: campaign.id, status: campaign.status, autopilotMode: campaign.autopilotMode, icpId: input.icpId, existing: Boolean(existing) };
}

/** Create (tool and page). A new draft is an edit of a draft (plan 5.2): an agent may not create one in Off. One entry. */
async function createCampaignRecord(ctx: PluginContext, companyId: string, params: Record<string, unknown>, owner: Owner, actor: CampaignActor | null) {
  refusePoolPolicyParam(params);
  const icpId = readIcpId(params);
  const autopilotMode = creationMode(params, owner);
  // An ICP campaign is a draft in Safe (W1-14); a call naming another mode is refused, not quietly changed.
  if (icpId && autopilotMode !== undefined && autopilotMode !== "safe") throw new CampaignError(ICP_SAFE_ONLY);
  const client = await requireClient(ctx, companyId, readClientScope(params) ?? null);
  if (client && !client.id.startsWith("canary-")) {
    const enabled = await hasCrmClientService(ctx, ctx.db.namespace, companyId, { kind: client.kind, id: client.id }, "campaigns");
    if (!enabled) throw new CampaignError(clientServiceRefusal(client.name, { kind: client.kind, id: client.id }, "campaigns", "Email campaigns"));
  }
  const campaign = createCampaign({
    companyId,
    name: requiredString(params, "name"),
    description: optionalString(params, "description"),
    fromName: optionalString(params, "fromName"),
    fromLocal: optionalString(params, "fromLocal"),
    replyTo: optionalString(params, "replyTo"),
    audienceTags: stringList(params, "audienceTags"),
    audienceMode: optionalString(params, "audienceMode"),
    client,
    startAt: optionalString(params, "startAt"),
    endAt: optionalString(params, "endAt"),
    delivery: optionalString(params, "delivery") ?? (icpId ? "email" : undefined),
    ownerUserId: owner.userId ?? null,
    ownerAgentId: owner.agentId ?? null,
    autopilotMode: icpId ? "safe" : autopilotMode,
    icpId: icpId ?? null,
  });
  assertColdDelivery(campaign);
  await assertAgentMay(ctx, companyId, campaign, actor, "edit-draft");
  await insertCampaign(ctx, campaign);
  await logCampaignActivity(ctx, { companyId, actor, action: "create", summary: "created", campaign });
  return publicCampaign(campaign);
}

/** Edits a draft. `client` moves it to a client (or `null` to own work); omitted fields stay. Gated (edit-draft); one entry. */
async function updateCampaignRecord(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: CampaignActor | null) {
  refusePoolPolicyParam(params);
  if (params.icpId !== undefined) throw new CampaignError("A campaign's ICP is set when it is created and does not change.");
  const original = await requireCampaign(ctx, companyId, requiredString(params, "campaignId"));
  let campaign = original;
  if (campaign.status !== "draft") throw new CampaignError("Only a draft campaign can be edited");
  await assertAgentMay(ctx, companyId, campaign, actor, "edit-draft");
  const scope = readClientScope(params);
  const audienceMode = optionalString(params, "audienceMode");
  if (scope !== undefined) {
    campaign = withClient(campaign, await requireClient(ctx, companyId, scope), audienceMode);
  } else if (audienceMode) {
    const current = campaignScope(campaign);
    campaign = withClient(campaign, current ? { kind: current.kind, id: current.id, name: campaign.clientName ?? current.id } : null, audienceMode);
  }
  const edited = createCampaign({
    companyId,
    id: campaign.id,
    name: optionalString(params, "name") ?? campaign.name,
    description: optionalString(params, "description") ?? campaign.description,
    fromName: optionalString(params, "fromName") ?? campaign.fromName,
    fromLocal: optionalString(params, "fromLocal") ?? campaign.fromLocal,
    replyTo: params.replyTo === undefined ? campaign.replyTo : optionalString(params, "replyTo") ?? null,
    audienceTags: params.audienceTags === undefined ? campaign.audienceTags : stringList(params, "audienceTags"),
    audienceMode: campaign.audienceMode,
    client: campaign.clientRef ? { kind: campaign.clientKind ?? "company", id: campaign.clientRef, name: campaign.clientName ?? campaign.clientRef } : null,
    startAt: params.startAt === undefined ? campaign.startAt : optionalString(params, "startAt") ?? null,
    endAt: params.endAt === undefined ? campaign.endAt : optionalString(params, "endAt") ?? null,
    delivery: params.delivery === undefined ? campaign.delivery : optionalString(params, "delivery"),
    ownerUserId: campaign.ownerUserId,
    ownerAgentId: campaign.ownerAgentId,
    autopilotMode: campaign.autopilotMode,
    icpId: campaign.icpId ?? null,
  });
  assertColdDelivery(edited);
  if (edited.delivery !== "auto") {
    // SMS and WhatsApp are sent by the plugin itself, so a campaign that has such a step cannot go back to a delivery that cannot send them.
    const texted = (await listSteps(ctx, campaign.id)).find((row) => stepChannel(row) !== "email");
    if (texted) throw new CampaignError(`This campaign has a ${stepChannel(texted) === "sms" ? "SMS" : "WhatsApp"} step, so its delivery must be auto.`);
  }
  const next: CampaignDraft = { ...edited, approvalIssueId: campaign.approvalIssueId, winnerVariant: campaign.winnerVariant, pausedBy: campaign.pausedBy ?? null };
  // What goes out, to whom and when changed after approval was asked for: that approval no longer counts.
  const approvalReset = approvalFields(next) !== approvalFields(original)
    ? await invalidateApproval(ctx, companyId, next, "the campaign's audience, sender, delivery or dates changed")
    : false;
  await saveCampaign(ctx, next);
  if (approvalFields(next) !== approvalFields(original) || next.description !== original.description) await markEdited(ctx, next.id);
  await logCampaignActivity(ctx, { companyId, actor, action: "edit", summary: "edited", campaign: next, details: { approvalReset } });
  return { ...publicCampaign(next), approvalReset };
}

/** The parts of a campaign the approver saw. */
function approvalFields(campaign: CampaignDraft): string {
  return JSON.stringify([
    campaign.name, campaign.fromName, campaign.fromLocal, campaign.replyTo, campaign.audienceTags, campaign.audienceMode,
    campaign.clientKind, campaign.clientRef, campaign.startAt, campaign.endAt, campaign.delivery,
  ]);
}

async function addStep(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: CampaignActor | null) {
  const campaign = await requireCampaign(ctx, companyId, requiredString(params, "campaignId"));
  if (campaign.status !== "draft") throw new CampaignError("Steps can only be added to a draft campaign");
  await assertAgentMay(ctx, companyId, campaign, actor, "edit-draft");
  const steps = await listSteps(ctx, campaign.id);
  const channel = assertChannel(params.channel);
  assertIcpChannel(campaign, channel);
  assertColdDelivery(campaign);
  assertStepFitsDelivery(campaign.delivery, channel);
  const body = optionalString(params, "body") ?? "";
  if (channel !== "email" && !body) throw new CampaignError("An SMS or WhatsApp step needs body text.");
  const templateRef = channel === "whatsapp" ? assertTemplateRef(params.templateRef) : null;
  if (channel !== "whatsapp" && (params.templateRef || params.templateVars)) throw new CampaignError("templateRef and templateVars are for WhatsApp steps only.");
  const step: CampaignStepDraft = {
    // After the last step (a B version shares its step's position, so counting rows would skip one).
    position: steps.reduce((last, row) => Math.max(last, row.position), 0) + 1,
    delayDays: params.delayDays == null ? 0 : integer(params.delayDays, "delayDays"),
    subject: channel === "email" ? requiredString(params, "subject") : optionalString(params, "subject") ?? "",
    body,
    htmlBody: null,
    variant: "a",
    channel,
    templateRef,
    templateVars: templateRef ? stringList(params, "templateVars") : [],
  };
  await insertStep(ctx, { companyId, campaignId: campaign.id, step });
  await markEdited(ctx, campaign.id);
  const approvalReset = await invalidateApproval(ctx, companyId, campaign, `step ${step.position} was added`);
  await logCampaignActivity(ctx, { companyId, actor, action: "add-step", summary: `added step ${step.position} to`, campaign, details: { position: step.position, channel, approvalReset } });
  return { campaignId: campaign.id, step, approvalReset };
}

/**
 * `launch-campaign` (tool and page): a paused campaign enrolls its audience
 * again and runs; a draft launches only when a person approved it (normally
 * that already happened by itself when the approval was marked done).
 * Both are a person's click in every mode (plan 5.2): an agent is refused first.
 */
async function launch(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: CampaignActor | null) {
  const campaign = await requireCampaign(ctx, companyId, requiredString(params, "campaignId"));
  assertCanLaunch(campaign.status);
  await assertAgentMay(ctx, companyId, campaign, actor, campaign.status === "paused" ? "launch-paused" : "first-launch");
  if (campaign.status === "draft") {
    if (!campaign.approvalIssueId) {
      throw new CampaignError("Request approval first (request-campaign-approval). It launches by itself once a person marks that issue done.");
    }
    const approval = await ctx.issues.get(campaign.approvalIssueId, companyId);
    if (approval?.status !== "done") throw new CampaignError("The campaign has not been approved yet. It launches by itself once a person marks the approval issue done.");
    // Only a person approves. An approval closed while it still sits with an agent (e.g. the Reviewer) does not count.
    if (approval.assigneeAgentId) {
      throw new CampaignError("The approval issue was closed while assigned to an agent. A person must approve it: reopen it, assign it to the approver and have them mark it done.");
    }
  }
  return launchCampaign(ctx, companyId, campaign, { contactIds: stringList(params, "contactIds"), approvedByUserId: null, actor });
}

export interface LaunchResult {
  campaignId: string;
  status: string;
  enrolled: number;
  /** Left out because the address is on the do-not-email (or do-not-message) list. */
  skippedSuppressed: number;
  /** Left out of a text campaign: no mobile number, or no opt-in on record for this sender. */
  skippedNotReachable?: number;
  /** Left out as current or former clients: a cold campaign never reaches one (W1-23). */
  skippedClients?: number;
  /** Already running in this campaign. */
  skippedRunning: number;
  audience: string;
  /** True when another launch got there first. */
  alreadyLaunched?: boolean;
  /** The first approval of an ICP campaign (W1-21): the approval approved the tranche and criteria; nobody enrolled. */
  trancheApproved?: boolean;
  firstStepAt: string;
}

/**
 * The one launch path (approval, sweep, tool). The caller passes the mode gate
 * (an agent never launches; plan 5.2) and the launch writes one activity entry.
 * Checks: at least one step, a
 * known audience, and an audience of every CRM contact only when the
 * approval said "All contacts (N)". Suppressed addresses are never enrolled.
 * Throws `CampaignError` with what to fix; changes nothing then.
 */
async function launchCampaign(
  ctx: PluginContext,
  companyId: string,
  campaign: CampaignDraft,
  options: { contactIds?: string[]; approvedByUserId: string | null; actor: CampaignActor | null },
): Promise<LaunchResult> {
  assertCanLaunch(campaign.status);
  const from = campaign.status;
  await assertAgentMay(ctx, companyId, campaign, options.actor, from === "paused" ? "launch-paused" : "first-launch");
  // A client's campaign launches the first time only with the client's written yes on record (plan 5.1): a hand-marked issue is not enough.
  // One of our own brands is not a client: it launches like an own campaign.
  const forClient = await isClientCampaign(ctx, companyId, campaign);
  if (campaign.status === "draft" && forClient && !(campaign.clientYesRef && campaign.clientYesAt)) throw new CampaignError(CLIENT_YES_MISSING);
  const cold = isColdCampaign(campaign);
  if (cold) {
    assertColdDelivery(campaign);
    // S5-07: only a launch approval enrolls, whichever route came here; a tranche approval, or an old one with no kind, never does.
    if (approvalKind(campaign) !== "launch") throw new CampaignError(NO_LAUNCH_APPROVAL);
    if (options.contactIds?.length) throw new CampaignError("A campaign built from an ICP launches to the leads its launch approval covers, so contactIds cannot be used. Leave it out.");
  }
  // B1 (W1-27, S5-14): a launch enrolls, and an icp campaign enrolls nobody while the cold lane is closed (no_cold_lane).
  await assertColdEnrolmentAllowed(ctx, companyId, campaign, [], `The campaign "${campaign.name}"`);
  const steps = await listSteps(ctx, campaign.id);
  if (steps.length === 0) throw new CampaignError("A campaign needs at least one step before launch. Add one with add-campaign-step.");
  // Things change between approval and launch (a sender removed, a provider switched off): check again, without the web.
  const checked = await gatherPreflight(ctx, companyId, campaign, steps, { network: false, audience: false, launching: true });
  if (!checked.ok) throw new CampaignError(`It cannot launch yet: ${checked.errors.map((finding) => finding.message).join(" ")}`);
  const explicitIds = options.contactIds ?? [];
  const setup = await messagingSetup(ctx, companyId);
  const { contacts, eligible, suppressedCount, notReachable, clientExcluded, rulesUnreadable } = await launchAudience(ctx, companyId, campaign, steps, explicitIds, setup.config.defaultCountry);
  // Fail closed (S6): an icp campaign whose rules, gate or do-not-email list could not be read is held, not launched to nobody.
  if (rulesUnreadable) throw new CampaignError(RULES_UNREADABLE_MESSAGE);
  if (explicitIds.length > 0 && contacts.length < explicitIds.length) {
    const known = new Set(contacts.map((contact) => contact.id));
    const missing = explicitIds.filter((id) => !known.has(id));
    throw new CampaignError(`Unknown CRM contact ids: ${missing.join(", ")}. The CRM shares new contacts within 15 minutes; launch again after that.`);
  }
  if (!cold && explicitIds.length === 0 && campaign.audienceMode === "client_contact" && contacts.length === 0) {
    throw new CampaignError(`The client contact ${campaign.clientName ?? campaign.clientRef} is not in the Campaigns contact list yet. The CRM shares it within 15 minutes; approve again after that.`);
  }
  // The campaign's own merge fields, on the people it really enrolls: nobody is sent a blank or the token (plan PAR-15826 Q3).
  const mergeValues = await campaignMergeValues(ctx, companyId, campaign.id);
  if (mergeValues.size > 0) {
    const gaps = mergeGaps(steps, eligible, mergeValues);
    if (hasBlockingGap(gaps)) {
      throw new CampaignError(`It cannot launch: ${gapSentences(gaps).join(" ")} Add the missing values with set-campaign-merge-values, or launch with contactIds of the contacts that have values (launch-campaign contactIds) to leave the others out.`);
    }
  }
  if (!cold && isEveryContact(campaign, explicitIds)) {
    // Empty tags means every CRM contact: only when the approval said so and a person approved it.
    const approval = campaign.approvalIssueId ? await ctx.issues.get(campaign.approvalIssueId, companyId).catch(() => null) : null;
    if (!approval?.description?.includes(ALL_CONTACTS_MARK)) {
      throw new CampaignError(`This campaign would email every CRM contact (${contacts.length}), but its approval did not say "${ALL_CONTACTS_MARK}${contacts.length})". Add audience tags, or request approval again so the approver sees who gets it.`);
    }
  }
  // An own or own-brand campaign that reaches a current client is the company owner's decision (Q7), whichever way the
  // approval was given: the Approve button, the approval issue marked done by hand, the catch-up job or the launch tool.
  if (campaign.status === "draft" && !forClient) {
    const customers = await customerCount(ctx, companyId, eligible.map((contact) => contact.id));
    // Unknown (a failed CRM read) is decided like reaching clients: the owner approves (S6).
    if (customers !== 0) {
      const owner = await companyOwnerUserId(ctx, companyId);
      const approval = campaign.approvalIssueId ? await ctx.issues.get(campaign.approvalIssueId, companyId).catch(() => null) : null;
      const decider = options.approvedByUserId ?? approval?.assigneeUserId ?? null;
      const reach = customers === null
        ? "The current clients in this campaign's audience could not be counted (unknown), so only the company owner approves it"
        : `This campaign reaches ${customers} current client${customers === 1 ? "" : "s"}, so only the company owner approves it`;
      if (!owner) throw new CampaignError(`${reach}, and no company owner is known. Set the owner in the Cockpit first.`);
      if (decider !== owner) throw new CampaignError(`${reach}. The owner clicks Approve and launch on the campaign.`);
    }
  }
  // A draft launches only to the people its approval was for (F5): someone tagged since, or an issue marked done by hand
  // after the audience grew, is refused. An approval opened before these columns existed has no hash and is not compared.
  if (campaign.status === "draft" && campaign.approvalIssueId && campaign.approvalAudienceHash) {
    const now = audienceFingerprint(eligible.map((contact) => contact.id));
    if (now.hash !== campaign.approvalAudienceHash) throw new CampaignError(audienceChangedMessage(campaign.approvalAudienceCount, now.count));
  }
  // An ICP campaign launches only with the promoted leads and criteria its launch approval showed (S5-07), whichever way
  // it was approved. Prospecting not answering holds it (S6).
  // A paused one was approved and has nobody to ask again (only a draft can): it runs on for the people already in it, and
  // someone its approval covered who is not in it yet joins only while nothing changed.
  let mayEnroll = true;
  if (cold && from === "draft") await assertLaunchUnchanged(ctx, companyId, campaign);
  else if (cold) mayEnroll = await assertLaunchUnchanged(ctx, companyId, campaign).then(() => true, (error) => { if (error instanceof CampaignError) return false; throw error; });
  const audience = cold ? promotedLine(eligible.length) : audienceLine(campaign, eligible.length);
  const start = enrollmentStart(new Date(), campaign.startAt);
  const claimed = cold
    ? await claimColdLaunch(ctx, campaign, campaign.status, campaign.approvalIssueId!, options.approvedByUserId)
    : await claimLaunch(ctx, campaign, campaign.status, options.approvedByUserId);
  if (!claimed) {
    const current = await getCampaign(ctx, campaign.id);
    if (cold && current?.status === campaign.status) throw new CampaignError("The campaign changed while it was launching, so its launch approval no longer counts. Nobody was enrolled. Ask for the launch approval again (request-campaign-approval).");
    return { campaignId: campaign.id, status: current?.status ?? campaign.status, enrolled: 0, skippedSuppressed: 0, skippedNotReachable: 0, skippedRunning: 0, audience, alreadyLaunched: true, firstStepAt: start.toISOString() };
  }
  let enrolled = 0;
  let skippedRunning = 0;
  for (const contact of mayEnroll ? eligible : []) {
    const existing = await enrollmentsForContact(ctx, campaign.id, contact.id);
    // A cold lead gets the sequence once: launching a paused campaign again never restarts someone who finished or replied.
    if (cold && existing.length > 0) {
      skippedRunning += 1;
      continue;
    }
    try {
      const enrollment = startEnrollment({
        companyId,
        campaignId: campaign.id,
        contactId: contact.id,
        existing,
        steps,
        now: start,
        variant: pickVariant(campaign, steps, contact.id),
      });
      await insertEnrollment(ctx, enrollment);
      enrolled += 1;
    } catch {
      // already running in this campaign
      skippedRunning += 1;
    }
  }
  const again = from === "paused";
  await logCampaignActivity(ctx, {
    companyId,
    actor: options.actor,
    action: again ? "launch-paused" : "launch",
    summary: again ? `launched again (resumed, ${enrolled} enrolled)` : `launched (${enrolled} enrolled)`,
    campaign,
    details: { from, enrolled, ...(again ? { pausedBy: campaign.pausedBy ?? null } : {}) },
  });
  return { campaignId: campaign.id, status: "active", enrolled, skippedSuppressed: suppressedCount ?? 0, skippedNotReachable: notReachable ?? 0, skippedClients: clientExcluded ?? 0, skippedRunning, audience, firstStepAt: start.toISOString() };
}

function launchSummary(result: LaunchResult): string {
  const skipped = [
    result.skippedSuppressed ? `${result.skippedSuppressed} left out (unsubscribed or bounced)` : "",
    result.skippedNotReachable ? `${result.skippedNotReachable} left out (no mobile number or no opt-in on record)` : "",
    result.skippedClients ? `${result.skippedClients} left out (current or former clients)` : "",
    result.skippedRunning ? `${result.skippedRunning} already in it` : "",
  ].filter(Boolean).join(", ");
  const first = Date.parse(result.firstStepAt) > Date.now() + 60_000 ? ` The first step is due ${result.firstStepAt.slice(0, 16).replace("T", " ")} UTC.` : "";
  return `Launched: ${result.enrolled} contact${result.enrolled === 1 ? "" : "s"} enrolled${skipped ? ` (${skipped})` : ""}.${first}`;
}

/** A person marked the approval done: launch now, or hand the approval back with the reason. */
async function launchOnApproval(ctx: PluginContext, companyId: string, campaign: CampaignDraft, issueId: string, approvedByUserId: string | null): Promise<LaunchResult | null> {
  try {
    // An ICP campaign's first approval (W1-21, S5-07) approves the tranche and the criteria and enrolls nobody, cold lane
    // or not. A changed tranche or criteria, or Prospecting not answering, hands the approval back (catch below).
    if (campaign.status === "draft" && isColdCampaign(campaign) && approvalKind(campaign) !== "launch") return await approveTranche(ctx, companyId, campaign, issueId, approvedByUserId);
    // A person approved it (the issue event, the sweep or Approve and launch); an unnamed one is the plugin acting on it.
    const actor: CampaignActor = approvedByUserId ? { kind: "user", id: approvedByUserId } : { kind: "auto" };
    const result = await launchCampaign(ctx, companyId, campaign, { approvedByUserId, actor });
    if (!result.alreadyLaunched) await commentOn(ctx, companyId, issueId, launchSummary(result));
    return result;
  } catch (error) {
    // Only a known problem hands the approval back; a host or database error waits for the next sweep.
    if (!(error instanceof CampaignError)) throw error;
    await setLaunchError(ctx, campaign.id, error.message);
    const userId = approvedByUserId ?? (await approverUserId(ctx, companyId, campaign));
    try {
      await ctx.issues.update(issueId, { status: "todo", assigneeAgentId: null, assigneeUserId: userId }, companyId);
      const next = (await isClientCampaign(ctx, companyId, campaign).catch(() => true))
        ? "Open the campaign, record where the client said yes, then click **Approve and launch** there. Marking this issue done does not launch a client's campaign."
        : needsNewLaunchApproval(error.message)
          ? "Open the campaign and click **Ask for a new launch approval**. Launching this one again fails the same way."
          : `Fix that, then click **${isColdCampaign(campaign) && approvalKind(campaign) !== "launch" ? "Approve the leads" : "Launch"}** on the campaign (or mark this issue **done** again).`;
      await commentOn(ctx, companyId, issueId, `Approved, but the campaign could not launch: ${error.message}\n\n${next} Cancel the issue to drop the launch.`);
    } catch (updateError) {
      ctx.logger.info("Could not hand the approval back after a failed launch", { issueId, error: updateError instanceof Error ? updateError.message : String(updateError) });
    }
    return null;
  }
}

/**
 * Records a tranche approval on the snapshot (who, when, which approval issue). Promotion into the CRM (W1-22) reads
 * it. Idempotent: the catch-up job finds the done issue again and does nothing.
 */
async function approveTranche(ctx: PluginContext, companyId: string, campaign: CampaignDraft, issueId: string, approvedByUserId: string | null): Promise<LaunchResult> {
  const base = { campaignId: campaign.id, status: campaign.status, enrolled: 0, skippedSuppressed: 0, skippedRunning: 0, audience: "the approved tranche", firstStepAt: "", trancheApproved: true };
  const raw = campaign.icpSnapshot ?? {};
  if (raw.approvedAt && raw.approvalIssueId === issueId) return { ...base, alreadyLaunched: true };
  if (!approvedByUserId) throw new CampaignError("A person approves a tranche: open the campaign and click Approve, or mark this issue done yourself.");
  const snapshot = await assertTrancheUnchanged(ctx, companyId, campaign);
  await setIcpSnapshot(ctx, campaign.id, { ...snapshot, kind: "tranche", approvedAt: new Date().toISOString(), approvedByUserId, approvalIssueId: issueId });
  await setLaunchError(ctx, campaign.id, null);
  await logCampaignActivity(ctx, { companyId, actor: { kind: "user", id: approvedByUserId }, action: "approve-tranche", summary: "approved the tranche and ICP criteria of", campaign, details: { approvalIssueId: issueId, tranche: snapshot.tranche.count, criteriaHash: snapshot.icp.criteriaHash, audienceHash: snapshot.audienceHash } });
  await commentOn(ctx, companyId, issueId, `Approved: the copy, the tranche of ${snapshot.tranche.count} lead${snapshot.tranche.count === 1 ? "" : "s"} and the ICP criteria (hash \`${snapshot.icp.criteriaHash}\`). Nobody was enrolled and nothing was sent. Next: add the leads to the CRM on the campaign's Leads tab, then ask for the launch approval (request-campaign-approval). Only that second approval enrolls them.`);
  return base;
}

const APPROVAL_PATHS: ApprovalPaths = { launchOnApproval, onApprovalRefused };

/** A person refused the launch: the draft can be fixed and sent for approval again; its agent gets a task to do that. */
async function onApprovalRefused(ctx: PluginContext, companyId: string, campaign: CampaignDraft, issueId: string, wakeActor?: WakeActor): Promise<void> {
  await clearApproval(ctx, campaign.id);
  const owner = await workOwner(ctx, companyId, campaign);
  await openIssueOnce(ctx, {
    companyId,
    originId: reviseOrigin(campaign.id, issueId),
    title: `${clientPrefix(campaign.clientRef ? campaign.clientName : null)}Revise campaign ${campaign.name}: not approved`,
    description: [
      `A person cancelled the launch approval of campaign **${campaign.name}** (\`${campaign.id}\`), so it did not launch.`,
      "",
      `1. Read their comments on the approval issue ${issueId}.`,
      "2. Fix the draft: update-campaign, add-campaign-step, create-ab-variant or set-step-html.",
      "3. Call request-campaign-approval again, then mark this issue done.",
      "",
      "When you close it, Campaigns checks the draft changed after the refusal and a new approval is open; if it reopens, finish what it lists.",
      "If the comments say to drop the campaign, mark this issue cancelled and leave the draft.",
    ].join("\n"),
    assignee: assigneeFields(owner),
    wakeReason: "A campaign launch was not approved",
    projectId: await projectForCampaign(ctx, companyId, campaign),
    wakeActor,
  });
}

async function commentOn(ctx: PluginContext, companyId: string, issueId: string, body: string): Promise<void> {
  try {
    await ctx.issues.createComment(issueId, body, companyId);
  } catch (error) {
    ctx.logger.info("Campaign comment not added", { issueId, error: error instanceof Error ? error.message : String(error) });
  }
}

/**
 * A draft's content or audience changed after approval was asked for: the
 * approver would not see what goes out, so that approval is cancelled and a
 * new one is needed. True when there was one.
 */
async function invalidateApproval(ctx: PluginContext, companyId: string, campaign: CampaignDraft, what: string): Promise<boolean> {
  const issueId = campaign.approvalIssueId;
  if (!issueId || campaign.status !== "draft") return false;
  const issue = await ctx.issues.get(issueId, companyId).catch(() => null);
  if (issue && issue.status !== "done" && issue.status !== "cancelled") {
    try {
      await ctx.issues.update(issueId, { status: "cancelled" }, companyId);
      await commentOn(ctx, companyId, issueId, `Cancelled: ${what} after this approval was asked for, so this is no longer what would go out. The campaign needs a new approval issue (request-campaign-approval).`);
    } catch (error) {
      ctx.logger.info("Could not cancel the out-of-date approval", { issueId, error: error instanceof Error ? error.message : String(error) });
    }
  }
  await clearApproval(ctx, campaign.id);
  campaign.approvalIssueId = null;
  return true;
}

/** Stop one contact's enrollment, or every campaign of that contact. */
async function stopEnrollmentTool(ctx: PluginContext, companyId: string, params: Record<string, unknown>) {
  const enrollment = await enrollmentById(ctx, requiredString(params, "enrollmentId"));
  if (!enrollment || enrollment.companyId !== companyId) throw new CampaignError("Enrollment was not found");
  const everyCampaign = params.everyCampaign === true;
  if (everyCampaign) await stopEnrollmentsForContact(ctx, companyId, enrollment.contactId);
  else if (enrollment.status === "running") await stopEnrollment(ctx, enrollment.id);
  return { enrollmentId: enrollment.id, contactId: enrollment.contactId, stopped: everyCampaign ? "every campaign" : "this campaign" };
}

/**
 * An agent records an opt-out: the sender's campaigns stop for the address and the
 * CRM and Mailbox are told. `client` names the sender (a client's list, or `own`);
 * without it the opt-out is for every sender.
 */
async function suppressAddressTool(ctx: PluginContext, companyId: string, params: Record<string, unknown>) {
  const email = requiredString(params, "email").toLowerCase();
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) throw new CampaignError("email must be one email address");
  const raw = optionalString(params, "reason") ?? "unsubscribe";
  if (raw !== "unsubscribe" && raw !== "complaint" && raw !== "manual") throw new CampaignError("reason must be unsubscribe, complaint or manual");
  const scope = readClientScope(params);
  const senderKey = scope === undefined ? "" : senderKeyOf(scope ? { clientKind: scope.kind, clientRef: scope.id } : null);
  const outcome = await suppressAddress(ctx, { companyId, email, reason: raw, scope: "marketing", source: PLUGIN_ID, senderKey });
  const announced = await announceSuppression(ctx, companyId, suppressionPayload({ email, reason: raw, scope: "marketing", senderKey, ...(scope ? { clientKind: scope.kind, clientRef: scope.id } : {}) }));
  return { email, reason: raw, scope: "marketing", sender: senderKey || "every sender", added: outcome.created, stoppedContacts: outcome.stoppedContacts, cancelledStepIssues: outcome.cancelledIssues, announced };
}

/** The sender list a domain call names: `client` as on suppress-address; none is every sender (the safe default). */
function domainSenderKey(params: Record<string, unknown>): string {
  const scope = readClientScope(params);
  return scope === undefined ? "" : senderKeyOf(scope ? { clientKind: scope.kind, clientRef: scope.id } : null);
}

function domainActor(context: PluginPerformActionContext): string | null {
  const actor = actionActor(context);
  return actor ? actorRef(actor) : null;
}

async function suppressDomainRecord(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: string | null) {
  try {
    return await suppressDomain(ctx, { companyId, domain: params.domain, reason: params.reason, senderKey: domainSenderKey(params), actor });
  } catch (error) {
    throw error instanceof CampaignError ? error : new CampaignError(error instanceof Error ? error.message : String(error));
  }
}

async function listSuppressedDomainsRecord(ctx: PluginContext, companyId: string) {
  const domains = await suppressedDomainRows(ctx, companyId, null);
  return { domains: domains.map((row) => ({ domain: row.domain, sender: row.senderKey || "every sender", reason: row.reason, source: row.source, createdBy: row.createdBy, createdAt: row.createdAt })) };
}

/** Page action: takes a domain off the list. Only the company owner (or the local board); an agent, and an admin, are refused. */
async function unsuppressDomainAction(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  const companyId = requiredCompany(context);
  const refusal = await ownerOnlyRefusal(ctx, context, "take a domain off the do-not-contact list");
  if (refusal) throw new CampaignError(refusal);
  try {
    return await unsuppressDomain(ctx, { companyId, domain: params.domain, senderKey: domainSenderKey(params) });
  } catch (error) {
    throw error instanceof CampaignError ? error : new CampaignError(error instanceof Error ? error.message : String(error));
  }
}

/** The approval text shows the assessment up to this length, so nothing longer is saved: the approver reads all of it. */
const LI_ASSESSMENT_MAX = 1500;

/** Null when the caller is the company owner in person; an agent is refused even when it carries a user. */
async function liAssessmentRefusal(ctx: PluginContext, context: PluginPerformActionContext): Promise<string | null> {
  const what = "write the legitimate-interest assessment";
  if (actionActor(context)?.kind !== "user") return `Only the company owner can ${what}`;
  return ownerOnlyRefusal(ctx, context, what);
}

/**
 * `campaigns.set-li-assessment` (S5-13). Saving is the owner's approval of the text, logged with who (the host stamps
 * when). A changed text cancels an open approval, which showed the old one. Empty text clears it.
 */
async function saveLiAssessmentAction(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  const companyId = requiredCompany(context);
  const refused = (message: string) => refusalOf({ code: "CAMPAIGN_REFUSED", message });
  const refusal = await liAssessmentRefusal(ctx, context);
  if (refusal) return refused(refusal);
  const campaign = await getCampaign(ctx, requiredString(params, "campaignId"));
  if (!campaign || campaign.companyId !== companyId) return refused("Campaign was not found.");
  if (campaign.status !== "draft" || !isColdCampaign(campaign)) return refused("The assessment is written on a draft campaign built from an ICP.");
  if (typeof params.text !== "string") return refused("text is required.");
  const text = params.text.trim();
  if (text.length > LI_ASSESSMENT_MAX) return refused(`The assessment is ${text.length} characters; the most is ${LI_ASSESSMENT_MAX}.`);
  // Cancel first: if the save then fails, the draft only needs a new approval, never an approval for unseen text.
  const approvalReset = text !== (campaign.liAssessment ?? "")
    ? await invalidateApproval(ctx, companyId, campaign, "the legitimate-interest assessment changed")
    : false;
  if (!(await setLiAssessment(ctx, campaign, text || null))) return refused("Only a draft campaign can be edited.");
  await logCampaignActivity(ctx, {
    companyId,
    actor: actionActor(context),
    action: "set-li-assessment",
    summary: text ? "saved and approved the legitimate-interest assessment of" : "cleared the legitimate-interest assessment of",
    campaign,
    details: { text, approvalReset },
  });
  return { campaignId: campaign.id, liAssessment: text || null, approvalReset };
}

/** An agent records what it did about a reply (answered, or nothing to answer); the reply issue's done check counts it. */
async function logReplyTool(ctx: PluginContext, companyId: string, params: Record<string, unknown>, agentId: string | null) {
  const messageId = requiredString(params, "messageId");
  const outcome = requiredString(params, "outcome");
  if (!(REPLY_OUTCOMES as string[]).includes(outcome)) throw new CampaignError("outcome must be answered or no-reply-needed");
  const note = requiredString(params, "note").slice(0, 1000);
  const mailDraftId = optionalString(params, "mailDraftId")?.slice(0, 200) ?? null;
  const reply = await replyEvent(ctx, companyId, messageId);
  if (!reply) throw new CampaignError(`No campaign reply has Mailbox message id ${messageId}. Use the messageId from the reply issue.`);
  const id = await insertReplyLog(ctx, { companyId, messageId, campaignId: reply.campaignId, enrollmentId: reply.enrollmentId, outcome: outcome as (typeof REPLY_OUTCOMES)[number], note, mailDraftId, createdBy: agentId ? `agent:${agentId}` : null });
  return { logged: true, id, messageId, outcome, campaignId: reply.campaignId, enrollmentId: reply.enrollmentId, next: "Mark the reply issue done." };
}

/**
 * Pause, resume or complete (tool and page action). A pause records who paused it (`paused_by`); a resume clears
 * `paused_by`. A complete keeps it, for the record of the last pause. Each writes one activity entry and one change row.
 * Mode gates (plan 5.2): an agent may always pause; it resumes only its own pause and completes only in Auto.
 */
async function setStatus(ctx: PluginContext, companyId: string, params: Record<string, unknown>, to: "paused" | "active" | "completed", actor: CampaignActor | null) {
  const campaign = await requireCampaign(ctx, companyId, requiredString(params, "campaignId"));
  if (to === "paused") assertCanPause(campaign.status);
  if (to === "active") {
    if (campaign.status !== "paused") throw new CampaignError("Only a paused campaign can be resumed");
  }
  if (to === "completed") assertCanComplete(campaign.status);
  if (to === "active") await assertAgentMay(ctx, companyId, campaign, actor, resumeRule(campaign, actor));
  if (to === "completed") await assertAgentMay(ctx, companyId, campaign, actor, "complete");
  const pausedBy = to === "paused" ? (actor ? actorRef(actor) : null) : to === "active" ? null : campaign.pausedBy ?? null;
  await setCampaignStatus(ctx, campaign, to, pausedBy);
  const verb = { paused: ["pause", "paused"], active: ["resume", "resumed"], completed: ["complete", "completed"] }[to];
  await logCampaignActivity(ctx, { companyId, actor, action: verb[0]!, summary: verb[1]!, campaign, details: { from: campaign.status, ...(to === "active" ? { pausedBy: campaign.pausedBy ?? null } : {}) } });
  await recordCampaignChange(ctx, {
    companyId, campaignId: campaign.id, kind: verb[0] as "pause" | "resume" | "complete", actor, reason: params.reason,
    detail: { from: campaign.status, to, ...(to === "active" ? { pausedBy: campaign.pausedBy ?? null } : {}) },
  });
  return { campaignId: campaign.id, status: to, ...(to === "paused" ? { pausedBy } : {}) };
}

/**
 * `set-campaign-mode` (tool) and `campaigns.set-mode` (page). An agent may keep or lower the mode, never raise it; a
 * person may choose Off, Safe or Auto (`full`, since 0.32.0, Stage 5a). A change applies from now on.
 */
async function setMode(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: CampaignActor | null) {
  const campaign = await requireCampaign(ctx, companyId, requiredString(params, "campaignId"));
  const mode = parseCampaignMode(params.mode);
  if (!mode) throw new CampaignError("mode must be off, safe or full.");
  if (!actor || actor.kind === "auto") throw new CampaignError("Only a signed-in person or an agent changes a campaign's mode.");
  const from = campaign.autopilotMode ?? "safe";
  // Before the agent rule: Auto on a cold campaign is refused for a person and an agent alike (W1-23, B5).
  assertModeAllowed(campaign, mode);
  if (actor.kind === "agent") {
    const rule = agentMaySetMode(from, mode);
    if (!rule.allowed) throw new CampaignError(rule.reason);
  }
  if (mode === from) return { campaignId: campaign.id, mode, previousMode: from, changed: false };
  if (!(await setCampaignMode(ctx, campaign, mode))) throw new CampaignError(`Campaign ${campaign.id} was not found.`);
  await logCampaignActivity(ctx, { companyId, actor, action: "set-mode", summary: `set the mode to ${CAMPAIGN_MODE_LABELS[mode]} (was ${CAMPAIGN_MODE_LABELS[from]}) on`, campaign, mode, details: { from } });
  await recordCampaignChange(ctx, { companyId, campaignId: campaign.id, kind: "mode", actor, reason: params.reason, detail: { from, to: mode } });
  return { campaignId: campaign.id, mode, previousMode: from, changed: true };
}

async function stats(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: CampaignActor | null) {
  const campaign = await requireCampaign(ctx, companyId, requiredString(params, "campaignId"));
  await assertAgentMay(ctx, companyId, campaign, actor, "read-results");
  const counts = await campaignStats(ctx, campaign.id);
  return { campaignId: campaign.id, ...counts };
}

/**
 * Throws `no_cold_lane` (or `cold_gate_not_enforce`) for a cold enrolment: into an icp campaign, or of a contact tagged
 * `outbound:*` (W1-27, B1). An unreadable lane or gate refuses (S6).
 */
async function assertColdEnrolmentAllowed(ctx: PluginContext, companyId: string, campaign: CampaignDraft, tags: readonly string[], who: string): Promise<void> {
  if (!isColdCampaign(campaign) && !isOutboundContact([...tags])) return;
  const gate = await readEmailBasisGate(ctx, companyId, { strict: true }).catch(() => null);
  const refusal = coldEnrolmentRefusal(campaign, tags, gate, await readColdLane(ctx, companyId));
  if (refusal) throw new CampaignError(coldEnrolmentMessage(refusal, who, campaign));
}

/**
 * Enroll one contact (tool and page). Into a draft an agent may in Safe and Auto, not in Off; into a launched campaign
 * a person enrolls, in every mode (plan 5.2, Q4). One entry.
 */
async function enroll(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: CampaignActor | null) {
  const campaign = await requireCampaign(ctx, companyId, requiredString(params, "campaignId"));
  await assertAgentMay(ctx, companyId, campaign, actor, assertCanEnroll(campaign.status));
  const steps = await listSteps(ctx, campaign.id);
  const contactId = requiredString(params, "contactId");
  const [contact] = await crmContactsByIds(ctx, companyId, [contactId]);
  if (!contact) throw new CampaignError(`CRM contact ${contactId} was not found. The CRM shares new contacts within 15 minutes; try again after that.`);
  // B1 (W1-27, S5-14): a contact tagged `outbound:*` is refused in every campaign without an ICP; an icp campaign while the lane is closed.
  await assertColdEnrolmentAllowed(ctx, companyId, campaign, contact.tags, contact.name);
  // S5-07: only the launch approval enrolls into a cold campaign, never one contact by hand.
  if (isColdCampaign(campaign)) throw new CampaignError("A campaign built from an ICP enrolls only the leads its launch approval covers, so a contact cannot be added by hand.");
  const address = campaignAddress(contact.emails);
  if (address && (await isSuppressed(ctx, companyId, address, campaignSenderKey(campaign)))) {
    throw new CampaignError(`${address} unsubscribed or bounced, so it may not get campaigns.`);
  }
  if (campaign.status !== "draft") {
    // Late enrollment: the campaign's own merge fields must have a value for this contact before anything can go out.
    const mergeValues = await campaignMergeValues(ctx, companyId, campaign.id);
    const gaps = mergeValues.size > 0 ? mergeGaps(steps, [contact], mergeValues) : null;
    if (gaps && hasBlockingGap(gaps)) throw new CampaignError(`${contact.name} cannot be enrolled yet: ${gapSentences(gaps).join(" ")} Add the value with set-campaign-merge-values first.`);
  }
  if (isMessagingChannel(firstChannel(steps))) {
    // A text campaign enrolls only people with a mobile number, an opt-in on record for this sender and no block.
    const reach = await launchAudience(ctx, companyId, campaign, steps, [contactId]);
    if (reach.eligible.length === 0) throw new CampaignError(`${contact.name} cannot be enrolled in a ${firstChannel(steps) === "sms" ? "SMS" : "WhatsApp"} campaign: they need a mobile number on the contact, a recorded opt-in for this sender (record-channel-consent) and not be on the do-not-message list.`);
  }
  const existing = await enrollmentsForContact(ctx, campaign.id, contactId);
  const enrollment = startEnrollment({
    companyId,
    campaignId: campaign.id,
    contactId,
    existing,
    steps,
    now: enrollmentStart(new Date(), campaign.startAt),
    variant: pickVariant(campaign, steps, contactId),
  });
  await insertEnrollment(ctx, enrollment);
  await logCampaignActivity(ctx, { companyId, actor, action: "enroll", summary: `enrolled contact ${contactId} in`, campaign, details: { contactId, enrollmentId: enrollment.id, status: campaign.status } });
  return enrollment;
}

async function openDueSteps(ctx: PluginContext) {
  const due = await dueEnrollments(ctx);
  const campaigns = new Map<string, Promise<CampaignDraft | null>>();
  const enabled = new Map<string, Promise<boolean>>();
  const sendable = new Map<string, Promise<boolean>>();
  for (const enrollment of due) {
    try {
      if (!enabled.has(enrollment.companyId)) enabled.set(enrollment.companyId, isModuleEnabled(ctx, enrollment.companyId, PLUGIN_ID));
      if (!(await enabled.get(enrollment.companyId))) continue;
      const steps = await listSteps(ctx, enrollment.campaignId);
      // The contact's A/B arm; a position without a B version sends A.
      const step = stepFor(steps, enrollment.stepPosition, enrollment.variant, enrollment.enrolledAt);
      if (!step) continue;
      if (!campaigns.has(enrollment.campaignId)) campaigns.set(enrollment.campaignId, getCampaign(ctx, enrollment.campaignId));
      const campaign = await campaigns.get(enrollment.campaignId)!;
      // Before the batch: the automatic pause check, once per campaign and run (plan 5.3). A trip pauses it here.
      if (!sendable.has(enrollment.campaignId)) sendable.set(enrollment.campaignId, mayStillSend(ctx, enrollment.companyId, enrollment.campaignId));
      if (!(await sendable.get(enrollment.campaignId))) continue;
      // A cold campaign goes out by email only (S5-07): with another delivery its step stops with the reason, never a hand-send task (S5-06).
      if (campaign && isColdCampaign(campaign) && campaign.delivery !== "email") {
        await stopColdStep(ctx, enrollment, `This campaign has delivery "${campaign.delivery}", and a cold email goes out through the Mailbox only: it is never sent by hand`);
        continue;
      }
      const openIssue = async (note?: string) => {
        const contact = await projectedContact(ctx, ctx.db.namespace, enrollment.companyId, enrollment.contactId);
        // The subject and body with this contact's name and company filled in, and the footer that says who we
        // are and how to opt out (with this contact's own unsubscribe link): an email sent by hand carries it too.
        const email = await handSentEmail(ctx, { companyId: enrollment.companyId, campaign, step, contact });
        if (email.gaps.length > 0) {
          // A value is missing for this contact: no step issue (it would carry the token), the step stays due and opens once the value is added.
          if (firstHeldLog(`${enrollment.campaignId}:merge:${email.gaps[0]}`)) ctx.logger.warn("Campaign step issue held: a merge field has no value for a contact", { campaignId: enrollment.campaignId, gaps: email.gaps });
          return;
        }
        const copy = stepIssueCopy(contact?.name ?? enrollment.contactId, { ...step, subject: email.subject, body: email.text }, campaign?.clientRef ? campaign.clientName : null);
        const to = contact?.emails?.[0] ? `\n\nSend to: ${contact.name} <${contact.emails[0]}>` : "";
        const how = [
          "",
          "---",
          `Campaign step ${step.position}${step.variant === "b" ? " (variant B)" : ""} for \`${recipientRef(enrollment.contactId)}\`. Send this email as written (subject: the issue title before the colon), including the last lines that say who we are and how to unsubscribe: never cut them. Then mark this issue **done**: that moves them to the next step. Cancel the issue to stop the campaign for this contact.`,
        ].join("\n");
        // Explicit companyId: jobs have no invocation scope; the host allows the
        // call only for a company with saved Campaigns settings.
        const projectId = await projectForCampaign(ctx, enrollment.companyId, campaign);
        const issue = await createWorkIssue(ctx, {
          companyId: enrollment.companyId,
          title: copy.title,
          description: `${note ? `${note}\n\n` : ""}${copy.description}${to}${how}`,
          originKind: "plugin:partnersinbiz.campaigns",
          originId: stepOrigin(enrollment.id, step.position),
          ...(projectId ? { projectId } : {}),
          ...(await campaignAssignee(ctx, enrollment.companyId, campaign)),
          wakeReason: "A campaign step is due",
        });
        enrollment.openIssueId = issue.id;
        await saveEnrollment(ctx, enrollment);
      };
      if (campaign && isAutomatic(campaign.delivery)) {
        // Each step goes out on its own channel: email through the Mailbox, SMS and WhatsApp through the provider.
        if (stepChannel(step) === "email") await sendCampaignStep(ctx, { campaign, enrollment, step, issueFallback: (note) => openIssue(note) });
        else await sendMessagingStep(ctx, { campaign, enrollment, step, steps });
        continue;
      }
      // Issue delivery: never ask anyone to email an address that unsubscribed or bounced.
      const contact = await projectedContact(ctx, ctx.db.namespace, enrollment.companyId, enrollment.contactId);
      // A cold step is never sent by hand (S5-06): it stops here, with the reason.
      if (mayBeColdStep(campaign, enrollment.contactId, contact)) {
        await stopColdStep(ctx, enrollment, !contact ? CONTACT_GONE : "This campaign hands its emails to a person, and a cold email is never sent by hand");
        continue;
      }
      const address = campaignAddress(contact?.emails);
      if (address && campaign && (await isSuppressed(ctx, enrollment.companyId, address, campaignSenderKey(campaign)))) {
        await saveEnrollment(ctx, { ...enrollment, status: "stopped", nextDueAt: null });
        continue;
      }
      // The send-time gate (W1-27) holds for a step sent by hand too: left out now stops, a failed read holds (no issue).
      if (campaign && address) {
        const gate = await stepGate(ctx, { companyId: enrollment.companyId, campaign, step, contactId: enrollment.contactId, tags: contact?.tags ?? [] });
        if (gate === "hold") continue;
        if (gate === "stop") {
          await saveEnrollment(ctx, { ...enrollment, status: "stopped", nextDueAt: null });
          continue;
        }
      }
      await openIssue();
    } catch (error) {
      ctx.logger.error("Campaign due step failed", {
        enrollmentId: enrollment.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/** A step issue closed: done moves the contact to the next step; cancelled stops the campaign for them. */
async function closeStep(ctx: PluginContext, enrollment: EnrollmentDraft, status: string): Promise<void> {
  if (status === "cancelled") {
    await saveEnrollment(ctx, { ...enrollment, status: "stopped", nextDueAt: null, openIssueId: null });
    return;
  }
  const steps = await listSteps(ctx, enrollment.campaignId);
  // The agent sent this step by hand: count it, once, so Results and the A/B numbers include emails sent from a task.
  // The version is the one the task carried: a step with no B text sends A, whatever arm the person is on (as an automatic send records it).
  await insertStepEventOnce(ctx, {
    companyId: enrollment.companyId,
    campaignId: enrollment.campaignId,
    enrollmentId: enrollment.id,
    stepPosition: enrollment.stepPosition,
    eventType: "sent",
    variant: stepFor(steps, enrollment.stepPosition, enrollment.variant, enrollment.enrolledAt)?.variant ?? "a",
    sourceKey: handSentKey(enrollment.id, enrollment.stepPosition),
    meta: { by: "task" },
  }).catch((error) => ctx.logger.warn("A hand-sent campaign step could not be counted", { enrollmentId: enrollment.id, error: error instanceof Error ? error.message : String(error) }));
  await saveEnrollment(ctx, advanceEnrollment(enrollment, steps, new Date()));
}

/** Job: step issues closed while we did not hear about it. */
async function catchUpStepIssues(ctx: PluginContext): Promise<number> {
  let closed = 0;
  for (const row of await closedStepIssues(ctx)) {
    try {
      const { issueStatus, ...enrollment } = row;
      await closeStep(ctx, enrollment, issueStatus);
      closed += 1;
    } catch (error) {
      ctx.logger.info("Campaign step catch-up failed", { enrollmentId: row.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return closed;
}

/**
 * Job: drafts whose approval is done but did not launch (the event was
 * missed). A person's approval launches; one closed while an agent held it
 * goes back to a person.
 */
async function catchUpApprovals(ctx: PluginContext): Promise<number> {
  let handled = 0;
  for (const { campaign, issueAgentId, issueUserId } of await approvedDrafts(ctx)) {
    const companyId = campaign.companyId;
    try {
      if (!(await isModuleEnabled(ctx, companyId, PLUGIN_ID))) continue;
      if (!(await configSaved(ctx, companyId))) continue;
      if (!campaign.approvalIssueId) continue;
      if (issueAgentId) {
        await reopenApprovalForPerson(ctx, { issueId: campaign.approvalIssueId, companyId, userId: await approverUserId(ctx, companyId, campaign), what: `launch of campaign ${campaign.name}` });
      } else {
        await launchOnApproval(ctx, companyId, campaign, campaign.approvalIssueId, issueUserId);
      }
      handled += 1;
    } catch (error) {
      ctx.logger.info("Campaign approval catch-up failed", { campaignId: campaign.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return handled;
}

/**
 * `issue.updated`:
 * - a step issue done moves the contact on; cancelled stops it (any actor);
 * - a launch approval marked done by a person launches the campaign at once;
 *   cancelled by a person refuses it; closed by an agent goes back to a person.
 * Our own updates (actor `plugin`) are ignored for approvals.
 */
async function onIssueUpdated(ctx: PluginContext, event: PluginEvent) {
  const issueId = event.entityId;
  const companyId = event.companyId;
  if (!issueId || !companyId) return;
  const issue = await ctx.issues.get(issueId, companyId);
  if (!issue || (issue.status !== "done" && issue.status !== "cancelled")) return;
  const enrollment = await enrollmentByIssue(ctx, issue.id);
  if (enrollment) {
    await closeStep(ctx, enrollment, issue.status);
    return;
  }
  if (event.actorType === "plugin") return;
  const campaign = await campaignByApprovalIssue(ctx, issue.id);
  if (!campaign || campaign.companyId !== companyId || campaign.status !== "draft") return;
  const byPerson = event.actorType === "user" || (!event.actorType && !issue.assigneeAgentId);
  if (!byPerson) {
    await reopenApprovalForPerson(ctx, { issueId: issue.id, companyId, userId: await approverUserId(ctx, companyId, campaign), what: `launch of campaign ${campaign.name}` });
    return;
  }
  if (issue.status === "cancelled") {
    await onApprovalRefused(ctx, companyId, campaign, issue.id);
    return;
  }
  const personId = event.actorType === "user" && event.actorId ? event.actorId : issue.assigneeUserId ?? null;
  await launchOnApproval(ctx, companyId, campaign, issue.id, personId);
}

/** `warn`: the reason the gate would leave this eligible contact out, or null. */
function gateWarningFor(audience: LaunchAudience, contactId: string): LeftOutReason | null {
  return audience.leftOut.find((person) => person.warnOnly && person.contactId === contactId)?.reason ?? null;
}

/** The People tab's left-out rows (first 500), each with its reason. */
function leftOutPeople(audience: LaunchAudience): Array<{ contactId: string; name: string | null; email: string | null; reason: LeftOutReason }> {
  return audience.leftOut
    .filter((person) => !person.warnOnly)
    .slice(0, 500)
    .map((person) => ({ contactId: person.contactId, name: person.name || null, email: person.email, reason: person.reason }));
}

/** Launch and approval refuse an icp campaign whose rules could not be read (S6). */
const RULES_UNREADABLE_MESSAGE = "The email rules, the gate setting or the do-not-email list could not be read just now, so this cold campaign reaches nobody and is held. Nothing was sent. Try again in a few minutes.";

/** The tranche snapshot an ICP campaign's approval is asked for with; refuses an unreadable or empty tranche. */
async function trancheForApproval(ctx: PluginContext, companyId: string, icpId: string, crmAudienceHash: string) {
  const read = await readTranche(ctx, companyId, icpId);
  if (!read.ok) throw new CampaignError(trancheUnreadable(read.reason));
  if (read.reading.tranche.count === 0) throw new CampaignError(trancheEmpty(read.reading.tranche.awaiting));
  return snapshotOf(read.reading, crmAudienceHash);
}

/** The audience hash the page shows and Approve sends back: for an ICP campaign it covers its approval's snapshot too. */
function detailHash(campaign: CampaignDraft, crmHash: string): string {
  return isColdCampaign(campaign) ? shownAudienceHash(campaign, crmHash) : crmHash;
}

const promotedLine = (n: number): string => `the ${n} approved lead${n === 1 ? "" : "s"} added to the CRM`;

/**
 * Which approval an ICP campaign asks for next (S5-07): the launch, once its approved tranche is in the CRM; else the
 * tranche. Refused while leads are pending. Null: the tranche path (no approved tranche, or it changed before anyone was
 * added). The promoted list is read from Prospecting, never from a tag.
 */
async function launchForApproval(ctx: PluginContext, companyId: string, campaign: CampaignDraft): Promise<{ plan: LaunchPlan; icp: TrancheReading["icp"]; trancheApprovalId: string } | null> {
  const approvedId = isColdCampaign(campaign) ? trancheApprovalId(campaign) : null;
  // A client's people never join our CRM, so its tranche has no launch (`promote.ts`).
  if (!approvedId || (await isClientCampaign(ctx, companyId, campaign))) return null;
  const now = await readPromoted(ctx, companyId, campaign.icpId!, approvedId);
  if (now.pending > 0) throw new CampaignError(stillPending(now.pending));
  if (now.contacts.length === 0) {
    if (trancheChange(storedSnapshot(campaign)!, now.reading)) return null;
    throw new CampaignError("The leads are approved but not in the CRM yet. Open the campaign's Leads tab and click Add to the CRM, then ask for the launch approval.");
  }
  const laneOpen = hasColdLane(await readColdLane(ctx, companyId), await readEmailBasisGate(ctx, companyId, { strict: true }).catch(() => null));
  return { plan: await planLaunch(ctx, companyId, now, laneOpen), icp: now.reading.icp, trancheApprovalId: approvedId };
}

async function requestApproval(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: CampaignActor | null) {
  const campaign = await requireCampaign(ctx, companyId, requiredString(params, "campaignId"));
  assertCanRequestApproval(campaign.status);
  await assertAgentMay(ctx, companyId, campaign, actor, "edit-draft");
  assertColdDelivery(campaign);
  const launching = await launchForApproval(ctx, companyId, campaign);
  if (campaign.approvalIssueId) {
    const current = await ctx.issues.get(campaign.approvalIssueId, companyId).catch(() => null);
    // The done tranche approval does not stand in the way of the launch approval; neither does a launch approval that
    // no longer matches (it is cancelled first).
    const trancheDone = isColdCampaign(campaign) && approvalKind(campaign) === "tranche" && trancheApprovalId(campaign) === campaign.approvalIssueId && !(await isClientCampaign(ctx, companyId, campaign));
    const stale = approvalKind(campaign) === "launch" && (!launching || launchChange(launchPlan(campaign)!, launching.plan) !== null);
    if (stale) await invalidateApproval(ctx, companyId, campaign, "the ICP criteria or the leads added to the CRM changed");
    else if (!trancheDone && current && current.status !== "cancelled") throw new CampaignError(`Approval was already requested for this campaign (issue ${campaign.approvalIssueId}). It launches by itself once a person marks that issue done.`);
  }
  // From here on the campaign's audience is the promoted leads of this plan; a tranche approval has no audience yet.
  if (isColdCampaign(campaign)) campaign.icpSnapshot = { ...campaign.icpSnapshot, launch: launching?.plan };
  const steps = await listSteps(ctx, campaign.id);
  if (steps.length === 0) throw new CampaignError("Add at least one step (add-campaign-step) before asking for approval.");
  // The checks first: a client's campaign without its own sender, a channel that is not set up or a broken link never reaches an approver.
  const preflight = await gatherPreflight(ctx, companyId, campaign, steps, { network: true });
  if (!preflight.ok) {
    throw new CampaignError(`Fix these before asking for approval (preflight-campaign shows them again):\n${preflight.errors.map((finding) => `- ${finding.message}${finding.fix ? ` (${finding.fix})` : ""}`).join("\n")}`);
  }
  const setup = await messagingSetup(ctx, companyId);
  const resolved = await launchAudience(ctx, companyId, campaign, steps, [], setup.config.defaultCountry);
  if (resolved.rulesUnreadable) throw new CampaignError(RULES_UNREADABLE_MESSAGE);
  const { contacts, eligible, suppressedCount, notReachable, reach, agentRecorded } = resolved;
  const fingerprint = audienceFingerprint(eligible.map((contact) => contact.id));
  // An ICP campaign's approval also approves its accepted tranche and the ICP criteria (W1-21): read them now.
  const icpSnapshot = isColdCampaign(campaign) && !launching ? await trancheForApproval(ctx, companyId, campaign.icpId!, fingerprint.hash) : null;
  if (launching && eligible.length === 0) throw new CampaignError("None of the leads added to the CRM can be emailed now (opted out, a client, an email rule, or another address in the CRM), so there is nothing to launch.");
  const audience = launching ? promotedLine(contacts.length) : icpSnapshot ? "nobody yet. This approval covers the leads above; a second approval covers the launch" : audienceLine(campaign, contacts.length);
  const start = icpSnapshot ? "not with this approval" : campaign.startAt && Date.parse(campaign.startAt) > Date.now() ? `on ${campaign.startAt.slice(0, 10)}` : "as soon as it is approved";
  const preview = steps
    .map((step) => {
      const channel = stepChannel(step);
      const after = `after ${step.delayDays} day${step.delayDays === 1 ? "" : "s"}`;
      if (channel === "email") return `${step.position}${step.variant === "b" ? "B" : ""}. **${step.subject}** (${after})\n${step.body || "(no body)"}`;
      const text = composeMessage(step, { name: "{{first_name}}" }).text;
      const parts = channel === "sms" ? `, ${smsLength(text).segments} SMS part${smsLength(text).segments === 1 ? "" : "s"}` : step.templateRef ? ", approved template" : ", free-form (only reaches people who wrote in the last 24 hours)";
      return `${step.position}${step.variant === "b" ? "B" : ""}. **${CHANNEL_LABELS[channel]}** (${after}${parts})\n${text}`;
    })
    .join("\n\n");
  const samples = await mergeSamples(ctx, companyId, campaign, steps, eligible);
  const used = channelsUsed(steps);
  const channelLines = used.filter(isMessagingChannel).map((channel) => {
    const info = preflight.channels.find((entry) => entry.channel === channel);
    return `- **${CHANNEL_LABELS[channel]}:** from ${info?.sentFrom ?? "the sender number"}. Only sent ${describeWindows(setup.config.windows)} (${setup.config.timezone}). ${reach[channel]} of ${contacts.length} contacts have a mobile number and a recorded opt-in for this sender; the rest skip these steps.${agentRecorded[channel] ? ` **${agentRecorded[channel]} of those opt-ins were recorded by an agent** (typed-in evidence, not a form or an import): ask to see the evidence before approving.` : ""} Every message says how to opt out (reply STOP).`;
  });
  const postalAddress = String((await readCampaignPreferences(ctx, companyId).catch(() => ({ postalAddress: "" }))).postalAddress ?? "").replace(/\s+/g, " ").trim();
  const postalAddressLine = postalAddress ? `${postalAddress} (and where we got the person's details, from the contact's record)` : "not set";
  const automatic = isAutomatic(campaign.delivery);
  const deliveryLine = campaign.delivery === "auto"
    ? "- **Delivery:** automatic. Each due step goes out on its own channel: email through the Mailbox as marketing mail, SMS and WhatsApp through the messaging provider. {{first_name}} and the other tokens are filled in per contact."
    : campaign.delivery === "email"
      ? "- **Delivery:** email. The Mailbox sends each due step as marketing mail (with an unsubscribe header). {{first_name}} and the other tokens are filled in per contact."
      : "- **Delivery:** issue. Each due step opens an issue and the campaign's agent sends the email.";
  const description = [
    (await isClientCampaign(ctx, companyId, campaign))
      ? `To approve campaign **${campaign.name}**, open it on the Campaigns page, record where the client said yes and click **Approve and launch**. Marking this issue done does not launch a client's campaign. Cancel the issue to refuse it (its agent gets a task to revise it).`
      : icpSnapshot
        ? `Mark this issue **done** to approve the leads of campaign **${campaign.name}**, or click **Approve the leads** on the campaign. This enrolls and emails nobody: the launch has its own approval. Cancel the issue to refuse it.`
        : `Mark this issue **done** to approve campaign **${campaign.name}**, or click **Approve and launch** on the campaign: it then launches by itself. Cancel the issue to refuse it (its agent gets a task to revise it).`,
    "",
    `See every email, who gets it and when on the Campaigns page: [${campaign.name}](${await campaignPageLink(ctx, companyId, campaign)}).`,
    // The tranche and criteria come first: a long body is cut at 3,000 characters and they must stay in view (W1-21).
    ...(icpSnapshot ? trancheApprovalLines(icpSnapshot) : launching ? launchApprovalLines(launching.plan, launching.icp, eligible.length) : []),
    "",
    `- **Audience:** ${audience}${suppressedCount ? `. ${suppressedCount} unsubscribed or bounced address${suppressedCount === 1 ? " is" : "es are"} left out, so ${eligible.length} get it` : ""}${notReachable ? `. ${notReachable} ha${notReachable === 1 ? "s" : "ve"} no mobile number or no opt-in on record and ${notReachable === 1 ? "is" : "are"} left out` : ""}.`,
    ...gateApprovalLines(resolved),
    deliveryLine,
    ...(automatic && preflight.sentAs ? [`- **Sent as:** ${preflight.sentAs}.`] : []),
    ...(automatic && used.includes("email") ? ["- **Added to every email:** who sent it and how to stop (an unsubscribe link and \"reply STOP\"), after the text below."] : []),
    ...(used.includes("email") ? [`- **Footer address:** ${postalAddressLine}.`] : []),
    ...(campaign.liAssessment?.trim() ? [`- **Legitimate-interest assessment (UK):** ${campaign.liAssessment.trim().replace(/\s+/g, " ").slice(0, 1500)}`] : isColdCampaign(campaign) ? ["- **Legitimate-interest assessment (UK):** none written. UK contacts block the launch until there is one."] : []),
    ...(!automatic && used.includes("email") ? ["- **Added to every step issue:** the same footer (who sent it, the person's own unsubscribe link, \"reply STOP\"), after the text below, for the agent to send whole."] : []),
    ...(automatic ? channelLines : []),
    `- **Starts:** ${start}.`,
    "- **Rules:** every email says who we are, why they get it, and how to opt out (reply STOP, or the unsubscribe link). Opt-outs are honoured automatically (POPIA).",
    ...(preflight.warnings.length ? ["", "**Check before approving:**", ...preflightLines({ ...preflight, errors: [] })] : []),
    "",
    "",
    preview,
    ...(samples.length ? ["", "**Filled in for one person** (each person gets their own value of the campaign's own fields):", "", ...samples] : []),
  ].join("\n");
  // A launch is outward-facing: the Reviewer checks it first when the company has one, then a person decides; it never opens unassigned.
  const approval = await openApprovalIssue(ctx, {
    companyId,
    title: `${clientPrefix(campaign.clientRef ? campaign.clientName : null)}${launching ? "Approve the launch of" : "Approve"} campaign ${campaign.name}`,
    description,
    originKind: ORIGIN,
    originId: approvalOrigin(campaign.id),
    projectId: await projectForCampaign(ctx, companyId, campaign),
    outward: true,
    capLongDescription: true,
    actorUserId: campaign.ownerUserId,
    reviewerBrief: (route) =>
      `${launchReviewBrief(campaign, route.approverUserId, icpSnapshot ? "tranche" : launching ? "launch" : null)}\nGive the verdict with the tool \`review-campaign-approval\` (campaignId \`${campaign.id}\`, verdict pass or changes, your note): it comments and reassigns for you.`,
    wakeReason: "Review a campaign launch before a person approves it",
  });
  campaign.approvalIssueId = approval.id;
  if (launching) {
    const saved = await setLaunchApproval(ctx, campaign.id, { approvalIssueId: approval.id, trancheApprovalId: launching.trancheApprovalId, plan: { ...launching.plan, approvalIssueId: approval.id }, audience: fingerprint });
    if (!saved) {
      await ctx.issues.update(approval.id, { status: "cancelled" }, companyId);
      throw new CampaignError("The campaign changed while the launch approval was asked for, so it was cancelled. Ask again.");
    }
  } else {
    await saveCampaign(ctx, campaign);
    await setLaunchError(ctx, campaign.id, null);
    // Who this approval is for: a launch compares against it, so someone added to the audience meanwhile is noticed.
    await setApprovalAudience(ctx, campaign.id, fingerprint);
  }
  // The tranche and criteria this approval showed: approving or launching compares against them (W1-21).
  if (icpSnapshot) await setIcpSnapshot(ctx, campaign.id, icpSnapshot as unknown as Record<string, unknown>);
  await logCampaignActivity(ctx, { companyId, actor, action: "request-approval", summary: "asked for approval of", campaign, details: { approvalIssueId: approval.id, willGet: eligible.length, ...(launching ? { kind: "launch", promoted: launching.plan.promoted, criteriaHash: launching.plan.criteriaHash, promotedHash: launching.plan.promotedHash } : {}), ...(icpSnapshot ? { kind: "tranche", tranche: icpSnapshot.tranche.count, criteriaHash: icpSnapshot.icp.criteriaHash, audienceHash: icpSnapshot.audienceHash } : {}) } });
  return {
    campaignId: campaign.id,
    approvalIssueId: approval.id,
    audience,
    willGet: eligible.length,
    ...(icpSnapshot ? { kind: "tranche", tranche: icpSnapshot.tranche.count, audienceHash: icpSnapshot.audienceHash } : {}),
    ...(launching ? { kind: "launch", promoted: launching.plan.promoted } : {}),
    leftOut: suppressedCount,
    routedTo: approval.assignedTo === "reviewer" ? "reviewer" : approval.assignedTo === "person" ? "approver" : approval.assignedTo === "operator" ? "operator" : "unassigned",
    warnings: preflight.warnings.map((finding) => finding.message),
    next: icpSnapshot
      ? "Wait. A person approves the leads on the issue; nobody is enrolled by that. Then a person adds them to the CRM (Leads tab) and you ask for the launch approval with this same tool."
      : "Wait. A person approves on the issue and the campaign then launches by itself. Editing the draft now cancels this approval.",
  };
}

/** The campaign's detail view on the Campaigns page (`/<prefix>/campaigns?campaign=<id>`, with the client when it has one). */
export async function campaignPageLink(ctx: PluginContext, companyId: string, campaign: CampaignDraft): Promise<string> {
  const prefix = await ctx.companies.get(companyId).then((company) => company?.issuePrefix ?? null).catch(() => null);
  const path = withClientParam(`/campaigns?campaign=${encodeURIComponent(campaign.id)}`, campaignScope(campaign));
  return prefix ? `/${prefix}${path}` : path;
}

/** What the Reviewer checks on a campaign launch. */
export function launchReviewBrief(campaign: Pick<CampaignDraft, "name" | "delivery" | "audienceMode" | "audienceTags" | "clientName" | "clientRef">, approverUserId: string | null, kind: ApprovalKind | null = null): string {
  const audience = kind === "launch"
    ? "the approved leads that were added to the CRM, and nobody else"
    : kind === "tranche"
      ? "nobody yet: this approval covers the leads, and the launch has its own"
    : campaign.audienceMode === "tags"
    ? `contacts tagged ${campaign.audienceTags.length ? campaign.audienceTags.map((tag) => `\`${tag}\``).join(", ") : "(no tags: all contacts)"}`
    : campaign.audienceMode === "client_contact"
      ? `the client contact ${campaign.clientName ?? campaign.clientRef ?? ""}`.trim()
      : campaign.audienceMode === "client_list"
        ? `the people on ${campaign.clientName ?? campaign.clientRef ?? "the client"}'s list`
      : `the contacts at ${campaign.clientName ?? campaign.clientRef ?? "the client"}`;
  return reviewerBrief({
    what: `${kind === "tranche" ? "the copy, the leads and the ICP criteria" : "the launch"} of campaign ${campaign.name} (${campaign.delivery === "email" ? "sent by email through the Mailbox" : "each step opens an issue"})`,
    checks: [
      "Subject and body of every step and every A/B variant: clear, on brand, no typos, and every {{token}} reads well when filled in (use {{first_name|there}} where a name may be missing).",
      `Audience matches the intent: this campaign goes to ${audience}. Nobody who should not get it (existing clients mid-project, partners, staff).`,
      "Suppressions: unsubscribed and bounced addresses are left out automatically; flag any contact in the audience who asked not to be emailed.",
      "Links: every link works and points to the right page, with no test or staging URLs.",
      "Sender: the 'Sent as' line is who the recipient sees (a client's campaign goes out as the client, never from PiB's own Gmail or number), and the reply-to is right.",
      "Texts: an SMS or WhatsApp step only reaches people with a recorded opt-in; check the wording makes sense in a few characters and says who we are.",
      "Compliance (POPIA): says who we are, why they get it, and how to opt out (reply STOP or unsubscribe); makes no claims we cannot back up.",
      ...(kind === "tranche" ? ["Tranche and ICP criteria: the criteria say who we mean, the sample leads fit them, no sample is a client or a sole trader without a basis, and the country and basis breakdown has no surprise. Approving approves the criteria too."] : []),
    ],
    handTo: approverUserId ? { userId: approverUserId, label: `the approver (user \`${approverUserId}\`)` } : { label: "a board member (unassign the agent so the board sees it)" },
  });
}

async function createAbVariant(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: CampaignActor | null) {
  const campaign = await requireCampaign(ctx, companyId, requiredString(params, "campaignId"));
  // Stage 5b: on an active or paused campaign the B version reaches only people enrolled from then on.
  if (isRunning(campaign)) return addRunningVariant(ctx, companyId, campaign, params, actor);
  if (campaign.status !== "draft") throw new CampaignError("A/B variants can only be added to a draft, active or paused campaign");
  await assertAgentMay(ctx, companyId, campaign, actor, "edit-draft");
  const position = integer(params.position, "position");
  // A B version goes out on the same channel as its A version.
  const step = bVersionStep(await listSteps(ctx, campaign.id), position, params);
  await insertStep(ctx, { companyId, campaignId: campaign.id, step });
  await markEdited(ctx, campaign.id);
  const approvalReset = await invalidateApproval(ctx, companyId, campaign, `a B version of step ${position} was added`);
  await logCampaignActivity(ctx, { companyId, actor, action: "add-variant", summary: `added a B version of step ${position} to`, campaign, details: { position, approvalReset } });
  return { campaignId: campaign.id, step, approvalReset };
}

async function funnel(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: CampaignActor | null) {
  const campaign = await requireCampaign(ctx, companyId, requiredString(params, "campaignId"));
  await assertAgentMay(ctx, companyId, campaign, actor, "read-results");
  const funnel = await campaignFunnel(ctx, campaign.id);
  return { campaignId: campaign.id, ...funnel };
}

async function recordStepEvent(ctx: PluginContext, companyId: string, params: Record<string, unknown>) {
  const enrollment = await enrollmentById(ctx, requiredString(params, "enrollmentId"));
  if (!enrollment || enrollment.companyId !== companyId) throw new CampaignError("Enrollment was not found");
  const eventType = assertEventType(requiredString(params, "eventType"));
  const stepPosition = params.stepPosition == null ? enrollment.stepPosition : integer(params.stepPosition, "stepPosition");
  await insertStepEvent(ctx, {
    companyId,
    campaignId: enrollment.campaignId,
    enrollmentId: enrollment.id,
    stepPosition,
    eventType,
  });
  return { enrollmentId: enrollment.id, stepPosition, eventType };
}

async function stepAnalytics(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: CampaignActor | null) {
  const campaign = await requireCampaign(ctx, companyId, requiredString(params, "campaignId"));
  await assertAgentMay(ctx, companyId, campaign, actor, "read-results");
  const byStep = await stepEventStats(ctx, campaign.id);
  return { campaignId: campaign.id, byStep };
}

/** Read-only: every step row of a campaign (all versions) with its text and html. Not for an agent in Off. */
async function getCampaignSteps(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: CampaignActor | null) {
  const campaign = await requireCampaign(ctx, companyId, requiredString(params, "campaignId"));
  await assertAgentMay(ctx, companyId, campaign, actor, "read-results");
  const steps = (await listSteps(ctx, campaign.id)).map((step) => ({
    step: step.position,
    variant: step.variant,
    channel: stepChannel(step),
    delayDays: step.delayDays,
    subject: step.subject,
    body: step.body,
    html: step.htmlBody,
    templateRef: step.templateRef ?? null,
    templateVars: step.templateVars ?? [],
  }));
  return { campaignId: campaign.id, name: campaign.name, status: campaign.status, steps };
}

/** Results read: per step and version counts for a date range. Reads existing events only. Not for an agent in Off. */
async function campaignResults(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: CampaignActor | null) {
  const campaign = await requireCampaign(ctx, companyId, requiredString(params, "campaignId"));
  await assertAgentMay(ctx, companyId, campaign, actor, "read-results");
  const from = optionalString(params, "from");
  const to = optionalString(params, "to");
  for (const [key, value] of [["from", from], ["to", to]] as const) {
    if (value && Number.isNaN(Date.parse(value))) throw new CampaignError(`${key} must be a date like 2026-11-01`);
  }
  const range = { from, to };
  const byVersion = await stepEventStatsByVersion(ctx, campaign.id, range);
  const byStep = await stepEventStats(ctx, campaign.id, range);
  return { campaignId: campaign.id, from: from ?? null, to: to ?? null, byStep, byVersion };
}

async function setStepHtmlAction(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: CampaignActor | null) {
  const campaign = await requireCampaign(ctx, companyId, requiredString(params, "campaignId"));
  // The approver saw the copy: what goes out may only change on a draft.
  if (campaign.status !== "draft") throw new CampaignError("Only a draft campaign's steps can change. Pause it and create a new draft instead.");
  await assertAgentMay(ctx, companyId, campaign, actor, "edit-draft");
  const position = integer(params.position, "position");
  const variant = params.variant == null ? "a" : assertVariant(requiredString(params, "variant"));
  const html = requiredString(params, "html");
  const steps = await listSteps(ctx, campaign.id);
  const target = steps.find((step) => step.position === position && step.variant === variant);
  if (!target) throw new CampaignError("No step found at that position and variant");
  if (stepChannel(target) !== "email") throw new CampaignError("Only an email step has an HTML body.");
  await setStepHtml(ctx, { companyId, campaignId: campaign.id, position, variant, html });
  await markEdited(ctx, campaign.id);
  const approvalReset = await invalidateApproval(ctx, companyId, campaign, `the HTML of step ${position}${variant === "b" ? "B" : ""} changed`);
  await logCampaignActivity(ctx, { companyId, actor, action: "set-step-html", summary: `set the HTML of step ${position}${variant === "b" ? "B" : ""} on`, campaign, details: { position, variant, approvalReset } });
  return { campaignId: campaign.id, position, variant, htmlSet: true, approvalReset };
}

async function editCampaignStepAction(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: CampaignActor | null) {
  const campaign = await requireCampaign(ctx, companyId, requiredString(params, "campaignId"));
  if (campaign.status !== "draft") throw new CampaignError("Only a draft campaign's steps can change. Pause it and create a new draft instead.");
  await assertAgentMay(ctx, companyId, campaign, actor, "edit-draft");
  const position = integer(params.position, "position");
  const variant = params.variant == null ? "a" : assertVariant(requiredString(params, "variant"));
  const subject = params.subject == null ? undefined : requiredString(params, "subject");
  const text = params.body == null ? undefined : requiredString(params, "body");
  if (subject === undefined && text === undefined) throw new CampaignError("Give a subject, a body, or both.");
  const steps = await listSteps(ctx, campaign.id);
  const target = steps.find((step) => step.position === position && step.variant === variant);
  if (!target) throw new CampaignError("No step found at that position and variant");
  await updateStepText(ctx, { companyId, campaignId: campaign.id, position, variant, subject, body: text });
  await markEdited(ctx, campaign.id);
  const approvalReset = await invalidateApproval(ctx, companyId, campaign, `the text of step ${position}${variant === "b" ? "B" : ""} changed`);
  await logCampaignActivity(ctx, { companyId, actor, action: "edit-step", summary: `edited the text of step ${position}${variant === "b" ? "B" : ""} on`, campaign, details: { position, variant, approvalReset } });
  // Preflight on the edited steps (no link check over the network), so the writer sees at once whether the fix holds.
  const result = await gatherPreflight(ctx, companyId, campaign, await listSteps(ctx, campaign.id), { network: false });
  return {
    campaignId: campaign.id, position, variant, subjectSet: subject !== undefined, bodySet: text !== undefined, approvalReset,
    preflight: { ok: result.ok, errors: result.errors, warnings: result.warnings, sentAs: result.sentAs, channels: result.channels },
  };
}

async function createTemplateAction(ctx: PluginContext, companyId: string, params: Record<string, unknown>) {
  const template = createCampaignTemplate({
    companyId,
    name: requiredString(params, "name"),
    description: optionalString(params, "description"),
    steps: templateSteps(params),
  });
  await insertCampaignTemplate(ctx, {
    id: template.id,
    company_id: template.companyId,
    name: template.name,
    description: template.description,
    steps: template.steps,
  });
  return template;
}

async function listTemplatesAction(ctx: PluginContext, companyId: string) {
  const rows = await listCampaignTemplates(ctx, companyId);
  return rows.map((row) => ({ id: row.id, name: row.name, description: row.description }));
}

async function createFromTemplate(ctx: PluginContext, companyId: string, params: Record<string, unknown>, owner: Owner, actor: CampaignActor | null) {
  const template = await getCampaignTemplate(ctx, requiredString(params, "templateId"));
  if (!template || template.company_id !== companyId) throw new CampaignError("Template was not found");
  const steps = parseSteps(template.steps);
  const client = await requireClient(ctx, companyId, readClientScope(params) ?? null);
  if (client && !client.id.startsWith("canary-")) {
    const enabled = await hasCrmClientService(ctx, ctx.db.namespace, companyId, { kind: client.kind, id: client.id }, "campaigns");
    if (!enabled) throw new CampaignError(clientServiceRefusal(client.name, { kind: client.kind, id: client.id }, "campaigns", "Email campaigns"));
  }
  const campaign = createCampaign({
    companyId,
    name: requiredString(params, "name"),
    client,
    audienceMode: optionalString(params, "audienceMode"),
    delivery: optionalString(params, "delivery"),
    ownerUserId: owner.userId ?? null,
    ownerAgentId: owner.agentId ?? null,
  });
  for (const step of steps) assertStepFitsDelivery(campaign.delivery, stepChannel(step));
  await assertAgentMay(ctx, companyId, campaign, actor, "edit-draft");
  await insertCampaign(ctx, campaign);
  for (const step of steps) {
    await insertStep(ctx, { companyId, campaignId: campaign.id, step });
  }
  await logCampaignActivity(ctx, { companyId, actor, action: "create", summary: "created", campaign, details: { templateId: template.id, stepCount: steps.length } });
  return { campaignId: campaign.id, stepCount: steps.length, client: publicCampaign(campaign).client };
}

function parseSteps(value: unknown): CampaignStepDraft[] {
  if (!Array.isArray(value)) return [];
  const result: CampaignStepDraft[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const step = item as Record<string, unknown>;
    const channel = step.channel === "sms" || step.channel === "whatsapp" ? step.channel : "email";
    result.push({
      position: result.length + 1,
      delayDays: typeof step.delayDays === "number" ? step.delayDays : 0,
      subject: String(step.subject ?? ""),
      body: typeof step.body === "string" ? step.body : "",
      htmlBody: null,
      variant: "a",
      channel,
      templateRef: channel === "whatsapp" && typeof step.templateRef === "string" ? step.templateRef : null,
      templateVars: [],
    });
  }
  return result;
}

function templateSteps(params: Record<string, unknown>): Array<{ subject: string; body: string; delayDays: number; channel?: ReturnType<typeof assertChannel>; templateRef?: string | null }> {
  if (!Array.isArray(params.steps)) return [];
  const result: Array<{ subject: string; body: string; delayDays: number; channel?: ReturnType<typeof assertChannel>; templateRef?: string | null }> = [];
  for (const item of params.steps) {
    if (!item || typeof item !== "object") continue;
    const step = item as Record<string, unknown>;
    const channel = assertChannel(step.channel);
    if (channel === "email" && typeof step.subject !== "string") continue;
    result.push({
      subject: typeof step.subject === "string" ? step.subject.trim() : "",
      body: typeof step.body === "string" ? step.body.trim() : "",
      delayDays: typeof step.delayDays === "number" ? step.delayDays : 0,
      channel,
      templateRef: channel === "whatsapp" ? assertTemplateRef(step.templateRef) : null,
    });
  }
  return result;
}

/** A person picks the A/B winner in Off and Safe; in Auto an agent may when the significance rule names it (plan 5.2). One entry. */
async function declareWinner(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: CampaignActor | null) {
  const campaign = await requireCampaign(ctx, companyId, requiredString(params, "campaignId"));
  assertCanDeclareWinner(campaign.status);
  const winner = assertVariant(requiredString(params, "winner"));
  await assertAgentMay(ctx, companyId, campaign, actor, "declare-winner", { winner });
  const suggestion = await abSuggestionFor(ctx, campaign.id);
  const before = campaign.winnerVariant ?? null;
  campaign.winnerVariant = winner;
  await saveCampaign(ctx, campaign);
  await logCampaignActivity(ctx, { companyId, actor, action: "declare-winner", summary: `declared version ${winner.toUpperCase()} the winner of`, campaign, details: { winner, before, suggestion: suggestion.suggestion } });
  // The numbers it rested on: the reply-rate suggestion at the moment of the decision.
  await recordCampaignChange(ctx, { companyId, campaignId: campaign.id, kind: "winner", actor, reason: params.reason, evidence: { ...suggestion }, detail: { winner, before } });
  return { campaignId: campaign.id, winner, suggestion };
}

/** Reply-rate verdict per variant (kit `experimentVerdict`); a person still declares with declare-ab-winner. */
async function suggestWinner(ctx: PluginContext, companyId: string, params: Record<string, unknown>, actor: CampaignActor | null) {
  const campaign = await requireCampaign(ctx, companyId, requiredString(params, "campaignId"));
  await assertAgentMay(ctx, companyId, campaign, actor, "read-results");
  const suggestion = await abSuggestionFor(ctx, campaign.id);
  return { campaignId: campaign.id, winnerVariant: campaign.winnerVariant, ...suggestion };
}

async function requireCampaign(ctx: PluginContext, companyId: string, id: string): Promise<CampaignDraft> {
  const campaign = await getCampaign(ctx, id);
  if (!campaign || campaign.companyId !== companyId) throw new CampaignError("Campaign was not found");
  return campaign;
}

function publicCampaign(campaign: CampaignDraft) {
  const scope = campaignScope(campaign);
  return {
    id: campaign.id,
    name: campaign.name,
    description: campaign.description,
    status: campaign.status,
    fromName: campaign.fromName,
    fromLocal: campaign.fromLocal,
    replyTo: campaign.replyTo,
    audienceTags: campaign.audienceTags,
    audienceMode: campaign.audienceMode,
    client: scope ? { kind: scope.kind, id: scope.id, name: campaign.clientName } : null,
    startAt: isoTime(campaign.startAt),
    endAt: isoTime(campaign.endAt),
    approvalIssueId: campaign.approvalIssueId,
    delivery: campaign.delivery,
    winnerVariant: campaign.winnerVariant,
    ownerAgentId: campaign.ownerAgentId,
    approvedByUserId: campaign.approvedByUserId ?? null,
    launchedAt: isoTime(campaign.launchedAt),
    launchError: campaign.launchError ?? null,
    autopilotMode: campaign.autopilotMode ?? "safe",
    pausedBy: campaign.pausedBy ?? null,
    icpId: campaign.icpId ?? null,
    // What its current approval approves (S5-07): the leads (`tranche`) or the launch. Null for an ordinary campaign.
    approvalKind: isColdCampaign(campaign) ? approvalKind(campaign) : null,
    // When a person approved this ICP campaign's tranche (W1-21): the Leads tab then offers Add to the CRM (W1-22).
    trancheApprovedAt: typeof campaign.icpSnapshot?.approvedAt === "string" ? campaign.icpSnapshot.approvedAt : null,
  };
}

/**
 * The client named by `client` / `clientKind`+`clientRef`. `undefined` when the
 * input does not mention a client; a malformed value is an error rather than
 * silently becoming own work.
 */
function readClientScope(params: Record<string, unknown>): ClientScope | undefined {
  const scope = clientScopeFromInput(params);
  if (scope !== undefined) return scope;
  const raw = "client" in params ? params.client : "clientRef" in params ? params.clientRef : undefined;
  if (raw === undefined) return undefined;
  throw new CampaignError("client must be company:<crm company id> or contact:<crm contact id>. Omit it for PiB's own work.");
}

/** The CRM record behind a client scope. Client work must name a client the CRM knows. */
async function requireClient(ctx: PluginContext, companyId: string, scope: ClientScope): Promise<CampaignClient | null> {
  if (!scope) return null;
  const client = await resolveCrmClient(ctx, ctx.db.namespace, companyId, scope);
  if (!client) {
    throw new CampaignError(`CRM ${scope.kind} ${scope.id} was not found. Run the CRM "resync" action if it was just created.`);
  }
  return { kind: client.kind, id: client.id, name: client.name };
}

// ── Cross-plugin summary for the CRM client workspace ───────────────────────

async function handleApiRoute(ctx: PluginContext, input: PluginApiRequestInput): Promise<PluginApiResponse> {
  if (input.routeKey !== "client-summary") return { status: 404, body: { error: "Not found" } };
  try {
    const kind = firstQuery(input.query.kind);
    const id = firstQuery(input.query.id);
    const scope = parseClientParam(`${kind}:${id}`);
    if (!scope) return { status: 400, body: { error: "kind (company or contact) and a valid id are required" } };
    return { status: 200, body: await clientSummary(ctx, input.companyId, scope) };
  } catch (error) {
    ctx.logger.info("Campaigns client summary failed", { error: error instanceof Error ? error.message : String(error) });
    return { status: 500, body: { error: error instanceof Error ? error.message : "Summary failed" } };
  }
}

async function clientSummary(ctx: PluginContext, companyId: string, scope: NonNullable<ClientScope>): Promise<ClientSummary> {
  return campaignClientSummary(await clientCampaignCounts(ctx, companyId, scope));
}

function firstQuery(value: string | string[] | undefined): string {
  const first = Array.isArray(value) ? value[0] : value;
  return typeof first === "string" ? first.trim() : "";
}

function requiredCompany(context: PluginPerformActionContext): string {
  if (!context.companyId) throw new CampaignError("Company is required");
  return context.companyId;
}
