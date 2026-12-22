/**
 * Prospecting worker (W1-11 skeleton, plan PAR-20807 Stage 2). It keeps the CRM projection and the suppression copy,
 * answers erasure requests and reports its counts. ICP tools (W1-12), source runs (W1-16), the filter (W1-18) and the
 * scorer (W1-19) build on this. It never sends mail, never writes the CRM and never spends.
 */
import { registerDecisionsRollupJob } from "@partnersinbiz/pib-plugin-kit";
import { definePlugin, runWorker, type PluginContext, type PluginPerformActionContext } from "@paperclipai/plugin-sdk";
import { createAccessGuard, createSkillSyncer, registerCompanyBootstrap, registerCrmProjection, trackJob } from "@partnersinbiz/pib-plugin-kit";
import { PROSPECTING_ACCESS_TABLE } from "./access-table.js";
import { PROSPECTING_TOOLS, runProspectingTool } from "./tools.js";
import { registerProspectingErasure } from "./erase.js";
import { NAMESPACE, PLUGIN_ID, PLUGIN_VERSION } from "./namespace.js";
import { registerSuppressionCopy } from "./suppressions.js";
import { registerCampaignsClient } from "./campaigns-client.js";
import { SKILLS } from "./skills.js";
import { acceptTranche, LeadsError, listLeads, rejectLeads } from "./leads.js";
import { registerTrancheRoute } from "./tranche.js";
import { registerPromoteRoute } from "./promote.js";
import { purgeCandidates } from "./retention.js";
import { FIND_EMAILS_JOB_KEY, NATIVE_RUN_JOB_KEY, PURGE_JOB_KEY } from "./jobs.js";
import { runFinderTick } from "./email/finder.js";
import { runNativeTick } from "./native-runs.js";
import { PolicyWriteError, setSourcePolicy } from "./policy.js";
import { prepareRollback, RollbackError, ROLLBACK_PERSON_ONLY } from "./rollback.js";
import { NOTICE_WINDOW_PERSON_ONLY, NoticeWindowError, setNoticeWindow } from "./notice-window.js";
import { NATIVE_DISCOVERY_PERSON_ONLY, NativeDiscoveryError, setNativeDiscovery } from "./native-discovery.js";
import { ADAPTER_SETTING_PERSON_ONLY, setAdapterSetting } from "./vendors/settings.js";
import { VendorError } from "./vendors/registry.js";
import { settingsView } from "./settings-view.js";
import { recordManualSpend, setSpendCap, SPEND_CAP_OWNER_ONLY, SPEND_RECORD_PERSON_ONLY, SPEND_SWEEP_JOB_KEY, SpendError, sweepSpend } from "./spend.js";

function requiredCompany(context: PluginPerformActionContext): string {
  const companyId = context.companyId;
  if (!companyId) throw new Error("companyId is required");
  return companyId;
}

export const SOURCE_POLICY_PERSON_ONLY = "Only a signed-in person can change a source policy. An agent cannot.";

/** The signed-in person behind an action, or null for an agent key, a run token or anything else. */
function signedInUserId(context: PluginPerformActionContext): string | null {
  const actor = context.actor;
  return actor && actor.type === "user" && !actor.agentId && typeof actor.userId === "string" && actor.userId.trim() ? actor.userId.trim() : null;
}

/**
 * Null when the caller is a signed-in owner of the company; else why not. The role read fails closed: an error refuses.
 * Owner only (17.4): the pilot cap is money, which Peet may raise and an agent never.
 */
export async function spendCapRefusal(ctx: PluginContext, context: PluginPerformActionContext): Promise<string | null> {
  const userId = signedInUserId(context);
  const companyId = context.companyId;
  if (!userId || !companyId) return SPEND_CAP_OWNER_ONLY;
  try {
    const members = await ctx.access.members.list({ companyId });
    const role = members.find((m) => m.principalType === "user" && m.principalId === userId && m.status === "active")?.membershipRole;
    return role === "owner" ? null : SPEND_CAP_OWNER_ONLY;
  } catch {
    return "Your role could not be read, so the spend cap was not changed.";
  }
}

export interface ProspectingStatus {
  version: string;
  icps: number;
  candidates: number;
  tombstones: number;
  suppressedAddresses: number;
  suppressedDomains: number;
  crmContacts: number;
}

/** Counts for one company: the install proof on a staging company, and the base of later status pages. */
export async function prospectingStatus(ctx: PluginContext, companyId: string): Promise<ProspectingStatus> {
  const rows = await ctx.db.query<{ icps: number; candidates: number; tombstones: number; suppressed: number; domains: number; contacts: number }>(
    `SELECT (SELECT count(*)::int FROM ${NAMESPACE}.icps WHERE company_id = $1) AS icps,
            (SELECT count(*)::int FROM ${NAMESPACE}.candidates WHERE company_id = $1) AS candidates,
            (SELECT count(*)::int FROM ${NAMESPACE}.tombstones WHERE company_id = $1) AS tombstones,
            (SELECT count(*)::int FROM ${NAMESPACE}.suppressed_addresses WHERE company_id = $1) AS suppressed,
            (SELECT count(*)::int FROM ${NAMESPACE}.suppressed_domains WHERE company_id = $1) AS domains,
            (SELECT count(*)::int FROM ${NAMESPACE}.crm_contacts WHERE company_id = $1 AND NOT deleted) AS contacts`,
    [companyId],
  );
  const r = rows[0];
  return { version: PLUGIN_VERSION, icps: r?.icps ?? 0, candidates: r?.candidates ?? 0, tombstones: r?.tombstones ?? 0, suppressedAddresses: r?.suppressed ?? 0, suppressedDomains: r?.domains ?? 0, crmContacts: r?.contacts ?? 0 };
}

const plugin = definePlugin({
  async setup(ctx) {
    // The pib-prospecting skill (W1-15): synced for a new company, and soon (never waiting long) before a tool runs.
    const skillSync = createSkillSyncer(ctx, SKILLS);
    registerCompanyBootstrap(ctx, { syncer: skillSync });
    // Every action goes through the access guard. With the switch off it is a pass-through.
    const guard = createAccessGuard(ctx, { pluginKey: PLUGIN_ID, table: PROSPECTING_ACCESS_TABLE });
    // The client check (W1-18) reads the CRM locally: lifecycle, domain, account_ids, and the outreach facts.
    registerCrmProjection(ctx, NAMESPACE, { companies: true, contacts: true, outreach: true });
    registerSuppressionCopy(ctx);
    registerProspectingErasure(ctx);
    // Campaigns' replies (W1-14): propose-campaign waits for the draft it asked for.
    registerCampaignsClient(ctx);
    // The tranche snapshot Campaigns stores with a tranche approval and checks again before it launches (W1-21).
    registerTrancheRoute(ctx);
    // Promotion of an approved tranche into the CRM (W1-22): Campaigns asks, the person's page sends the CRM import.
    registerPromoteRoute(ctx);
    // The daily purge of unpromoted candidates (W1-24): 30 days, a tombstone hash stays.
    registerDecisionsRollupJob(ctx, PLUGIN_ID);
    ctx.jobs.register(PURGE_JOB_KEY, async (job) => {
      const result = await trackJob(ctx, PURGE_JOB_KEY, () => purgeCandidates(ctx));
      ctx.logger.info("Prospecting purge finished", { purged: result.purged, more: result.more, trigger: job.trigger });
    });
    // Queued native source runs (W2-08): claimed under a lease, 4 minutes a tick at most.
    ctx.jobs.register(NATIVE_RUN_JOB_KEY, async (job) => {
      const result = await trackJob(ctx, NATIVE_RUN_JOB_KEY, () => runNativeTick(ctx));
      if (result.claimed) ctx.logger.info("Prospecting native runs tick", { ...result, trigger: job.trigger });
    });
    // Spend reservations older than 15 minutes (W2-16): released; the counter gives back only what it counted.
    ctx.jobs.register(SPEND_SWEEP_JOB_KEY, async (job) => {
      const result = await trackJob(ctx, SPEND_SWEEP_JOB_KEY, () => sweepSpend(ctx));
      if (result.swept || result.counted) ctx.logger.info("Prospecting spend sweep", { ...result, trigger: job.trigger });
    });
    // The email finder (W2-13): accepted rows only, frozen ICPs skipped, every live check reserves a credit first.
    ctx.jobs.register(FIND_EMAILS_JOB_KEY, async (job) => {
      const result = await trackJob(ctx, FIND_EMAILS_JOB_KEY, () => runFinderTick(ctx));
      if (result.companies) ctx.logger.info("Prospecting email finder tick", { ...result, trigger: job.trigger });
    });
    for (const tool of PROSPECTING_TOOLS) {
      guard.tool(tool.name, tool, async (params, run) => {
        await skillSync.soon(run.companyId);
        return runProspectingTool(ctx, tool.name, params, run);
      });
    }
    guard.action("prospecting.status", async (_params, context) => prospectingStatus(ctx, requiredCompany(context)));
    // The owner settings panel (W2-19): read only. An agent gets the same data with no rights; the writes below refuse it.
    guard.action("prospecting.settings-view", async (_params, context) => {
      const canSetCap = (await spendCapRefusal(ctx, context)) === null;
      return settingsView(ctx, requiredCompany(context), { canEdit: signedInUserId(context) !== null, canSetCap });
    });
    // The Campaigns Leads tab (W1-20): list, reject, accept a tranche. A refusal is an answer, never a thrown 500.
    const leadsAction = (name: string, run: (companyId: string, params: Record<string, unknown>) => Promise<unknown>) =>
      guard.action(name, async (params, context) => {
        try {
          return { ok: true, ...(await run(requiredCompany(context), params && typeof params === "object" ? (params as Record<string, unknown>) : {}) as object) };
        } catch (error) {
          if (error instanceof LeadsError) return { ok: false, error: error.message };
          throw error;
        }
      });
    leadsAction("prospecting.leads-list", (companyId, params) => listLeads(ctx, companyId, params));
    leadsAction("prospecting.leads-reject", (companyId, params) => rejectLeads(ctx, companyId, params));
    leadsAction("prospecting.leads-accept", (companyId, params) => acceptTranche(ctx, companyId, params));
    // The migration 003 rollback executor (W2-05): a signed-in person only, export first, then delete that batch.
    guard.action("prospecting.prepare-rollback", async (params, context) => {
      const userId = signedInUserId(context);
      if (!userId) return { ok: false, error: ROLLBACK_PERSON_ONLY };
      try {
        return { ok: true, ...(await prepareRollback(ctx, requiredCompany(context), userId, params && typeof params === "object" ? (params as Record<string, unknown>) : {})) };
      } catch (error) {
        if (error instanceof RollbackError) return { ok: false, error: error.message };
        throw error;
      }
    });
    // Source policy (W2-06, G1): a signed-in person writes this company's row; it can only narrow the global row. Every agent is refused.
    guard.action("prospecting.set-source-policy", async (params, context) => {
      const userId = signedInUserId(context);
      if (!userId) return { ok: false, error: SOURCE_POLICY_PERSON_ONLY };
      try {
        const { policy, auditId } = await setSourcePolicy(ctx, requiredCompany(context), `user:${userId}`, params && typeof params === "object" ? (params as Record<string, unknown>) : {});
        return { ok: true, policy, auditId };
      } catch (error) {
        if (error instanceof PolicyWriteError) return { ok: false, error: error.message };
        throw error;
      }
    });
    // The nativeDiscovery gate (W2-07, G5): off, fixtures or live. A signed-in person only; off also refuses queued native runs.
    guard.action("prospecting.set-native-discovery", async (params, context) => {
      const userId = signedInUserId(context);
      if (!userId) return { ok: false, error: NATIVE_DISCOVERY_PERSON_ONLY };
      try {
        return { ok: true, ...(await setNativeDiscovery(ctx, requiredCompany(context), `user:${userId}`, params && typeof params === "object" ? (params as Record<string, unknown>) : {})) };
      } catch (error) {
        if (error instanceof NativeDiscoveryError) return { ok: false, error: error.message };
        throw error;
      }
    });
    // The s18 notice window (W2-15): a signed-in person may lower it, never above RETENTION_DAYS. Every agent is refused.
    guard.action("prospecting.set-notice-window", async (params, context) => {
      const userId = signedInUserId(context);
      if (!userId) return { ok: false, error: NOTICE_WINDOW_PERSON_ONLY };
      try {
        return { ok: true, ...(await setNoticeWindow(ctx, requiredCompany(context), `user:${userId}`, params && typeof params === "object" ? (params as Record<string, unknown>) : {})) };
      } catch (error) {
        if (error instanceof NoticeWindowError) return { ok: false, error: error.message };
        throw error;
      }
    });
    // The pilot spend cap (W2-16): the company owner only; the role read fails closed. Every agent is refused.
    guard.action("prospecting.set-spend-cap", async (params, context) => {
      const refusal = await spendCapRefusal(ctx, context);
      if (refusal) return { ok: false, error: refusal };
      try {
        const pilot = await setSpendCap(ctx, requiredCompany(context), `user:${signedInUserId(context)}`, params && typeof params === "object" ? (params as Record<string, unknown>) : {});
        ctx.logger.info("Prospecting spend cap set", { companyId: context.companyId, capCents: pilot.capCents, setBy: pilot.setBy });
        return { ok: true, pilot };
      } catch (error) {
        if (error instanceof SpendError) return { ok: false, error: error.message };
        throw error;
      }
    });
    // The vendor slot (W2-18, G3): a signed-in person turns a vendor on or off and sets its cap per run. Every agent is refused.
    guard.action("prospecting.set-adapter-setting", async (params, context) => {
      const userId = signedInUserId(context);
      if (!userId) return { ok: false, error: ADAPTER_SETTING_PERSON_ONLY };
      try {
        const setting = await setAdapterSetting(ctx, requiredCompany(context), `user:${userId}`, params && typeof params === "object" ? (params as Record<string, unknown>) : {});
        ctx.logger.info("Prospecting vendor setting set", { companyId: context.companyId, adapterKey: setting.adapterKey, enabled: setting.enabled, capCents: setting.capCents, setBy: setting.setBy });
        return { ok: true, setting };
      } catch (error) {
        if (error instanceof VendorError) return { ok: false, error: error.message };
        throw error;
      }
    });
    // A purchase a person already paid (a CIPC extract, W2-16): counted on the pilot counter at once. Every agent is refused.
    guard.action("prospecting.record-spend", async (params, context) => {
      const userId = signedInUserId(context);
      if (!userId) return { ok: false, error: SPEND_RECORD_PERSON_ONLY };
      try {
        return { ok: true, ...(await recordManualSpend(ctx, requiredCompany(context), `user:${userId}`, params && typeof params === "object" ? (params as Record<string, unknown>) : {})) };
      } catch (error) {
        if (error instanceof SpendError) return { ok: false, error: error.message };
        throw error;
      }
    });
  },
  async onHealth() {
    return { status: "ok", message: `Prospecting ${PLUGIN_VERSION}` };
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
