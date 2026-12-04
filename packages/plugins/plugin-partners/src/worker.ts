import { normalizeToolResult } from "@partnersinbiz/pib-plugin-kit";
import { randomUUID } from "node:crypto";
import {
  definePlugin,
  runWorker,
  type PluginContext,
  type PluginPerformActionContext,
  type ToolResult,
  type ToolRunContext,
} from "@paperclipai/plugin-sdk";
import {
  acceptGrant,
  acceptHandoff,
  assertHandoffPriority,
  assertRecordType,
  cancelHandoff,
  linkStatus,
  orderCompanies,
  PartnerError,
  proposeGrant,
  proposeHandoff,
  type HandoffStatus,
  type LinkStatus,
} from "./domain.js";
import { PARTNER_TOOLS } from "./tools.js";
import { SKILLS } from "./skills.js";
import {
  COCKPIT_ROUTE,
  createAccessGuard,
  createSkillSyncer,
  registerModuleWatch,
  registerRoleWatch,
  rememberPluginUiBase,
  SETUP_STATUS_ROUTE,
  trackJob,
  type AccessGuard,
} from "@partnersinbiz/pib-plugin-kit";
import { ACCESS_TABLE } from "./access-table.js";
import { PLUGIN_ID } from "./namespace.js";
import { cockpitSnapshot, publishAllCockpit } from "./cockpit.js";
import { publishAllSetupStatus, rememberCompany, setupStatus } from "./setup-status.js";

let skillSync: ReturnType<typeof createSkillSyncer> | null = null;
let pluginCtx: PluginContext | null = null;
let guard: AccessGuard | null = null;

interface LinkRow {
  id: string;
  company_a_id: string;
  company_b_id: string;
  accepted_a: boolean;
  accepted_b: boolean;
  status: LinkStatus;
  created_at?: unknown;
}

interface GrantRow {
  id: string;
  link_id: string;
  record_type: string;
  record_id: string;
  source_company_id: string;
  grantee_company_id: string;
  status: "proposed" | "active" | "revoked";
  created_at?: unknown;
}

interface HandoffRow {
  id: string;
  link_id: string;
  requester_company_id: string;
  provider_company_id: string;
  source_issue_id: string | null;
  target_issue_id: string | null;
  target_project_id: string | null;
  target_assignee_agent_id: string | null;
  title: string;
  description: string;
  priority: string;
  status: HandoffStatus;
  last_target_status: string | null;
  created_by_agent_id: string | null;
  accepted_by_user_id: string | null;
  created_at?: unknown;
  updated_at?: unknown;
}

const plugin = definePlugin({
  async setup(ctx) {
    pluginCtx = ctx;
    skillSync = createSkillSyncer(ctx, SKILLS);
    registerModuleWatch(ctx);
    registerRoleWatch(ctx);
    // Every action, tool and API route goes through the access guard (PAR-12681). With the switch off it is a pass-through.
    const g = createAccessGuard(ctx, { pluginKey: PLUGIN_ID, table: ACCESS_TABLE });
    guard = g;
    for (const tool of PARTNER_TOOLS) {
      g.tool(tool.name, tool, async (params, run) => {
        // A tool call never waits long for the skill sync (kit `soon`).
        await skillSync?.soon(run.companyId);
        return runTool(ctx, tool.name, params, run).then(normalizeToolResult);
      });
    }
    g.action("partners.load", async (params, context) => {
      const companyId = requiredCompany(context);
      // The page never waits long for the skill sync (kit `soon`).
      await skillSync?.soon(companyId);
      // The page reports /_plugins/<installation uuid>/ui/ so Setup can link the settings page.
      await rememberPluginUiBase(ctx, params.uiBase);
      await rememberCompany(ctx, companyId);
      return load(ctx, companyId);
    });
    g.action("partners.sync-skills", async (_params, context) => ({ results: await skillSync?.force(requiredCompany(context)) }));
    g.action("partners.propose-link", async (params, context) => proposeLink(ctx, requiredCompany(context), params));
    g.action("partners.accept-link", async (params, context) => acceptLink(ctx, requiredCompany(context), params));
    g.action("partners.propose-grant", async (params, context) => proposeNamedGrant(ctx, requiredCompany(context), params));
    g.action("partners.accept-grant", async (params, context) => acceptNamedGrant(ctx, context, params));
    g.action("partners.revoke-grant", async (params, context) => revokeGrant(ctx, requiredCompany(context), params));
    g.action("partners.propose-handoff", async (params, context) => proposeWorkHandoff(ctx, requiredCompany(context), params, context.actor.type === "agent" ? context.actor.agentId ?? null : null));
    g.action("partners.accept-handoff", async (params, context) => acceptWorkHandoff(ctx, context, params));
    g.action("partners.post-handoff-update", async (params, context) => postHandoffUpdate(ctx, requiredCompany(context), params));
    g.action("partners.cancel-handoff", async (params, context) => cancelWorkHandoff(ctx, requiredCompany(context), params));
    g.apiRoute(SETUP_STATUS_ROUTE.routeKey, async (input) => ({ status: 200, body: await setupStatus(ctx, input.companyId) }));
    g.apiRoute(COCKPIT_ROUTE.routeKey, async (input) => ({ status: 200, body: await cockpitSnapshot(ctx, input.companyId) }));
    ctx.events.on("company.created", async (event) => {
      if (event.companyId) await skillSync?.ensure(event.companyId);
    });
    ctx.events.on("issue.updated", async (event) => {
      try {
        await onPartnerIssueUpdated(ctx, event);
      } catch (error) {
        ctx.logger.error("Partner handoff issue sync failed", { issueId: event.entityId, error: error instanceof Error ? error.message : String(error) });
      }
    });
    ctx.jobs.register("setup-status", async () => {
      await trackJob(ctx, "setup-status", async () => {
        await publishAllSetupStatus(ctx);
        await publishAllCockpit(ctx);
      });
    });
  },
  async onHealth() {
    return { status: "ok", message: "Partners plugin ready" };
  },
  async onApiRequest(input) {
    if (!pluginCtx || !guard) return { status: 503, body: { error: "Partners plugin is not ready" } };
    // An unknown key under the switch `off` answers as before (404); under report and enforce the guard refuses it.
    return guard.handleApiRequest(input, async () => ({ status: 404, body: { error: "Not found" } }));
  },
});

export default plugin;
runWorker(plugin, import.meta.url);

async function runTool(ctx: PluginContext, name: string, params: unknown, run: ToolRunContext): Promise<ToolResult> {
  try {
    const body = objectParams(params);
    if (name === "list-links") {
      const data = await listLinks(ctx, run.companyId, body);
      return { content: `${data.links.length} partner link(s)`, data };
    }
    if (name === "list-grants") {
      const data = await listGrants(ctx, run.companyId, body);
      return { content: `${data.grants.length} grant(s)`, data };
    }
    if (name === "propose-link") {
      const link = await proposeLink(ctx, run.companyId, body);
      return { content: link.status === "active" ? "Link is already active" : "Link proposed", data: { ...link, next: link.status === "active" ? "Share a record with propose-grant." : "A person at each company accepts it on the Partners page (Partner links tab)." } };
    }
    if (name === "propose-grant") {
      const grant = await proposeNamedGrant(ctx, run.companyId, body);
      return { content: grant.status === "active" ? "Already shared" : "Grant proposed", data: grant };
    }
    if (name === "revoke-grant") return { content: "Grant revoked", data: await revokeGrant(ctx, run.companyId, body) };
    if (name === "list-handoffs") {
      const data = await listHandoffs(ctx, run.companyId, body);
      return { content: `${data.handoffs.length} work handoff(s)`, data };
    }
    if (name === "propose-handoff") {
      const handoff = await proposeWorkHandoff(ctx, run.companyId, body, run.agentId ?? null);
      return { content: "Work handoff proposed", data: handoff };
    }
    if (name === "post-handoff-update") {
      const relayed = await postHandoffUpdate(ctx, run.companyId, body);
      return { content: relayed.delivered ? "Update relayed to partner task" : "Update recorded (no linked task on the other side)", data: relayed };
    }
    if (name === "cancel-handoff") {
      const cancelled = await cancelWorkHandoff(ctx, run.companyId, body);
      return { content: "Work handoff cancelled", data: cancelled };
    }
    return { error: "Unknown partners tool" };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Partners tool failed" };
  }
}

/**
 * The Partners page: links and grants (times as ISO), and the name of every
 * company on them, so a person can judge a link proposed by a company they
 * are not a member of.
 */
async function load(ctx: PluginContext, companyId: string) {
  const links = await ctx.db.query<LinkRow>(
    `SELECT id, company_a_id, company_b_id, accepted_a, accepted_b, status, created_at
       FROM ${table(ctx, "links")}
      WHERE company_a_id = $1 OR company_b_id = $1
      ORDER BY created_at DESC`,
    [companyId],
  );
  const grants = await ctx.db.query<GrantRow>(
    `SELECT id, link_id, record_type, record_id, source_company_id, grantee_company_id, status, created_at
       FROM ${table(ctx, "grants")}
      WHERE source_company_id = $1 OR grantee_company_id = $1
      ORDER BY created_at DESC`,
    [companyId],
  );
  const handoffs = await queryCompanyHandoffs(ctx, companyId);
  const ids = new Set<string>([companyId]);
  for (const link of links) ids.add(link.company_a_id).add(link.company_b_id);
  for (const grant of grants) ids.add(grant.source_company_id).add(grant.grantee_company_id);
  for (const handoff of handoffs) ids.add(handoff.requester_company_id).add(handoff.provider_company_id);
  return {
    links: links.map((row) => ({ ...row, created_at: isoTime(row.created_at) })),
    grants: grants.map((row) => ({ ...row, created_at: isoTime(row.created_at) })),
    handoffs: handoffs.map((row) => ({ ...row, created_at: isoTime(row.created_at), updated_at: isoTime(row.updated_at) })),
    companies: await companyNames(ctx, [...ids]),
  };
}

/** `{ id, name, prefix }` for each company the host knows; unknown ones are left out. */
async function companyNames(ctx: PluginContext, ids: string[]): Promise<Array<{ id: string; name: string; prefix: string | null }>> {
  const out: Array<{ id: string; name: string; prefix: string | null }> = [];
  for (const id of ids.slice(0, 100)) {
    try {
      const company = await ctx.companies.get(id);
      if (company?.name) out.push({ id, name: company.name, prefix: company.issuePrefix ?? null });
    } catch {
      // not visible to the plugin: the page falls back to "Partner company"
    }
  }
  return out;
}

async function proposeLink(ctx: PluginContext, companyId: string, params: Record<string, unknown>) {
  const [companyA, companyB] = orderCompanies(companyId, requiredString(params, "otherCompanyId"));
  const id = randomUUID();
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "links")} (id, company_a_id, company_b_id, accepted_a, accepted_b, status)
     VALUES ($1, $2, $3, false, false, 'pending')
     ON CONFLICT (company_a_id, company_b_id) DO NOTHING`,
    [id, companyA, companyB],
  );
  return requireLinkPair(ctx, companyA, companyB);
}

async function acceptLink(ctx: PluginContext, companyId: string, params: Record<string, unknown>) {
  const link = await requireLink(ctx, requiredString(params, "linkId"));
  if (link.company_a_id === companyId) link.accepted_a = true;
  else if (link.company_b_id === companyId) link.accepted_b = true;
  else throw new PartnerError("This workspace is not on that link");
  link.status = linkStatus(link.accepted_a, link.accepted_b);
  await ctx.db.execute(
    `UPDATE ${table(ctx, "links")}
        SET accepted_a = $2, accepted_b = $3, status = $4
      WHERE id = $1`,
    [link.id, link.accepted_a, link.accepted_b, link.status],
  );
  return link;
}

async function proposeNamedGrant(ctx: PluginContext, companyId: string, params: Record<string, unknown>) {
  const link = await requireLink(ctx, requiredString(params, "linkId"));
  if (link.company_a_id !== companyId && link.company_b_id !== companyId) {
    throw new PartnerError("This workspace is not on that link");
  }
  const recordType = assertRecordType(requiredString(params, "recordType"));
  const recordId = requiredString(params, "recordId");
  const granteeCompanyId = requiredString(params, "granteeCompanyId");
  const other = link.company_a_id === companyId ? link.company_b_id : link.company_a_id;
  if (granteeCompanyId !== other) throw new PartnerError("The grantee must be the other company on the link");
  proposeGrant({ linkStatus: link.status, recordId, recordType });
  const id = randomUUID();
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "grants")}
      (id, link_id, record_type, record_id, source_company_id, grantee_company_id, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'proposed')
     ON CONFLICT (record_type, record_id, grantee_company_id) DO NOTHING`,
    [id, link.id, recordType, recordId, companyId, granteeCompanyId],
  );
  // One grant per record and partner: report the real row (a revoked one is proposed again).
  const [existing] = await ctx.db.query<GrantRow>(
    `SELECT id, link_id, record_type, record_id, source_company_id, grantee_company_id, status
       FROM ${table(ctx, "grants")} WHERE record_type = $1 AND record_id = $2 AND grantee_company_id = $3 LIMIT 1`,
    [recordType, recordId, granteeCompanyId],
  );
  if (!existing) throw new PartnerError("The grant could not be saved");
  if (existing.source_company_id !== companyId) throw new PartnerError("That record is shared with this partner by another company");
  if (existing.status === "revoked") {
    await ctx.db.execute(`UPDATE ${table(ctx, "grants")} SET status = 'proposed', link_id = $2 WHERE id = $1`, [existing.id, link.id]);
    existing.status = "proposed";
  }
  return {
    grantId: existing.id,
    linkId: link.id,
    recordType,
    recordId,
    granteeCompanyId,
    status: existing.status,
    copiedRecord: null,
    next: existing.status === "active"
      ? "Already shared with this partner."
      : "A person at this company accepts it on the Partners page (Shared records tab); only then does the partner see the record.",
  };
}

/** ISO time from a driver value (Date or Postgres text); null when unreadable. */
function isoTime(value: unknown): string | null {
  if (value == null) return null;
  const time = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function optionalChoice<T extends string>(params: Record<string, unknown>, key: string, choices: readonly T[]): T | null {
  const value = params[key];
  if (value == null || value === "") return null;
  if (typeof value !== "string" || !(choices as readonly string[]).includes(value)) throw new PartnerError(`${key} must be ${choices.join(" or ")}`);
  return value as T;
}

/** `list-links`: this company's partner links, with the other company and who still has to accept. */
async function listLinks(ctx: PluginContext, companyId: string, params: Record<string, unknown>) {
  const status = optionalChoice(params, "status", ["pending", "active"] as const);
  const rows = await ctx.db.query<LinkRow>(
    `SELECT id, company_a_id, company_b_id, accepted_a, accepted_b, status, created_at
       FROM ${table(ctx, "links")}
      WHERE company_a_id = $1 OR company_b_id = $1
      ORDER BY created_at DESC
      LIMIT 200`,
    [companyId],
  );
  const links = rows
    .filter((row) => !status || row.status === status)
    .map((row) => {
      const weAreA = row.company_a_id === companyId;
      const otherId = weAreA ? row.company_b_id : row.company_a_id;
      const acceptedByUs = weAreA ? row.accepted_a : row.accepted_b;
      const acceptedByThem = weAreA ? row.accepted_b : row.accepted_a;
      return {
        linkId: row.id,
        otherCompanyId: otherId,
        status: row.status,
        acceptedByUs: Boolean(acceptedByUs),
        acceptedByThem: Boolean(acceptedByThem),
        createdAt: isoTime(row.created_at),
        next: row.status === "active"
          ? "Share one record with propose-grant."
          : acceptedByUs
            ? "Waiting for the other company to accept."
            : "A person here accepts it on the Partners page (Partner links tab).",
      };
    });
  return { links };
}

const CRM_REF_TYPES = new Set(["company", "contact"]);

/** `list-grants`: named records shared out (outgoing) and in (incoming). */
async function listGrants(ctx: PluginContext, companyId: string, params: Record<string, unknown>) {
  const direction = optionalChoice(params, "direction", ["outgoing", "incoming"] as const);
  const status = optionalChoice(params, "status", ["proposed", "active", "revoked"] as const);
  const recordType = params.recordType == null || params.recordType === "" ? null : assertRecordType(requiredString(params, "recordType"));
  const rows = await ctx.db.query<GrantRow>(
    `SELECT id, link_id, record_type, record_id, source_company_id, grantee_company_id, status, created_at
       FROM ${table(ctx, "grants")}
      WHERE source_company_id = $1 OR grantee_company_id = $1
      ORDER BY created_at DESC
      LIMIT 500`,
    [companyId],
  );
  const grants = rows
    .map((row) => ({ row, outgoing: row.source_company_id === companyId }))
    .filter(({ row, outgoing }) => (!direction || (direction === "outgoing") === outgoing) && (!status || row.status === status) && (!recordType || row.record_type === recordType))
    .map(({ row, outgoing }) => {
      const otherId = outgoing ? row.grantee_company_id : row.source_company_id;
      return {
        grantId: row.id,
        linkId: row.link_id,
        direction: outgoing ? "outgoing" : "incoming",
        recordType: row.record_type,
        recordId: row.record_id,
        record: CRM_REF_TYPES.has(row.record_type) ? `${row.record_type}:${row.record_id}` : null,
        otherCompanyId: otherId,
        status: row.status,
        createdAt: isoTime(row.created_at),
        next: row.status === "revoked"
          ? "No longer shared."
          : outgoing
            ? row.status === "proposed" ? "A person here accepts it on the Partners page (Shared records tab)." : "Shared. revoke-grant stops it."
            : row.status === "proposed" ? "Waiting for the owner company to accept." : "You can see this record.",
      };
    });
  return { grants };
}

async function acceptNamedGrant(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  if (context.actor.type !== "user") throw new PartnerError("A person accepts a grant");
  const companyId = requiredCompany(context);
  const grant = await requireGrant(ctx, requiredString(params, "grantId"));
  const link = await requireLink(ctx, grant.link_id);
  const accepted = acceptGrant({
    linkStatus: link.status,
    sourceCompanyId: grant.source_company_id,
    actorCompanyId: companyId,
    recordId: grant.record_id,
    recordType: assertRecordType(grant.record_type),
  });
  await ctx.db.execute(
    `UPDATE ${table(ctx, "grants")} SET status = 'active' WHERE id = $1`,
    [grant.id],
  );
  return {
    ...accepted,
    grantId: grant.id,
    granteeCompanyId: grant.grantee_company_id,
    share: grant.record_type === "invoice"
      ? { plugin: "billing" as const, invoiceId: grant.record_id, granteeCompanyId: grant.grantee_company_id }
      : { plugin: "crm" as const, recordType: grant.record_type, recordId: grant.record_id, granteeCompanyId: grant.grantee_company_id },
  };
}

async function revokeGrant(ctx: PluginContext, companyId: string, params: Record<string, unknown>) {
  const grant = await requireGrant(ctx, requiredString(params, "grantId"));
  if (grant.source_company_id !== companyId) throw new PartnerError("Only the company that owns the record can revoke the grant");
  if (grant.status === "revoked") throw new PartnerError("This grant is already revoked");
  await ctx.db.execute(
    `UPDATE ${table(ctx, "grants")} SET status = 'revoked' WHERE id = $1`,
    [grant.id],
  );
  // CRM and Billing listen for this and remove the share they wrote on accept.
  let propagated = true;
  try {
    await ctx.events.emit("grant.revoked", companyId, {
      grantId: grant.id,
      recordType: grant.record_type,
      recordId: grant.record_id,
      sourceCompanyId: grant.source_company_id,
      granteeCompanyId: grant.grantee_company_id,
    });
  } catch (error) {
    propagated = false;
    ctx.logger.error("Partner grant revoke broadcast failed", { grantId: grant.id, error: error instanceof Error ? error.message : String(error) });
  }
  return { grantId: grant.id, recordType: grant.record_type, recordId: grant.record_id, status: "revoked", propagated };
}

async function requireLink(ctx: PluginContext, id: string): Promise<LinkRow> {
  const rows = await ctx.db.query<LinkRow>(
    `SELECT id, company_a_id, company_b_id, accepted_a, accepted_b, status
       FROM ${table(ctx, "links")} WHERE id = $1 LIMIT 1`,
    [id],
  );
  const link = rows[0];
  if (!link) throw new PartnerError("Link was not found");
  return link;
}

async function requireLinkPair(ctx: PluginContext, companyA: string, companyB: string): Promise<LinkRow> {
  const rows = await ctx.db.query<LinkRow>(
    `SELECT id, company_a_id, company_b_id, accepted_a, accepted_b, status
       FROM ${table(ctx, "links")} WHERE company_a_id = $1 AND company_b_id = $2 LIMIT 1`,
    [companyA, companyB],
  );
  const link = rows[0];
  if (!link) throw new PartnerError("Link was not found");
  return link;
}

async function requireGrant(ctx: PluginContext, id: string): Promise<GrantRow> {
  const rows = await ctx.db.query<GrantRow>(
    `SELECT id, link_id, record_type, record_id, source_company_id, grantee_company_id, status
       FROM ${table(ctx, "grants")} WHERE id = $1 LIMIT 1`,
    [id],
  );
  const grant = rows[0];
  if (!grant) throw new PartnerError("Grant was not found");
  return grant;
}

const HANDOFF_COLS = "id, link_id, requester_company_id, provider_company_id, source_issue_id, target_issue_id, target_project_id, target_assignee_agent_id, title, description, priority, status, last_target_status, created_by_agent_id, accepted_by_user_id, created_at, updated_at";

async function queryCompanyHandoffs(ctx: PluginContext, companyId: string): Promise<HandoffRow[]> {
  const [outgoing, incoming] = await Promise.all([
    ctx.db.query<HandoffRow>(
      `SELECT ${HANDOFF_COLS} FROM ${table(ctx, "handoffs")} WHERE requester_company_id = $1 ORDER BY created_at DESC LIMIT 250`,
      [companyId],
    ),
    ctx.db.query<HandoffRow>(
      `SELECT ${HANDOFF_COLS} FROM ${table(ctx, "handoffs")} WHERE provider_company_id = $1 ORDER BY created_at DESC LIMIT 250`,
      [companyId],
    ),
  ]);
  const byId = new Map<string, HandoffRow>();
  for (const row of [...outgoing, ...incoming]) byId.set(row.id, row);
  return [...byId.values()].sort((a, b) => (Date.parse(String(b.created_at ?? "")) || 0) - (Date.parse(String(a.created_at ?? "")) || 0));
}

async function listHandoffs(ctx: PluginContext, companyId: string, params: Record<string, unknown>) {
  const direction = optionalChoice(params, "direction", ["outgoing", "incoming"] as const);
  const status = optionalChoice(params, "status", ["proposed", "active", "completed", "cancelled"] as const);
  const rows = await queryCompanyHandoffs(ctx, companyId);
  const handoffs = rows
    .map((row) => ({ row, outgoing: row.requester_company_id === companyId }))
    .filter(({ row, outgoing }) => (!direction || (direction === "outgoing") === outgoing) && (!status || row.status === status))
    .map(({ row, outgoing }) => ({
      handoffId: row.id,
      linkId: row.link_id,
      direction: outgoing ? "outgoing" : "incoming",
      otherCompanyId: outgoing ? row.provider_company_id : row.requester_company_id,
      title: row.title,
      description: row.description,
      priority: row.priority,
      status: row.status,
      sourceIssueId: row.source_issue_id,
      targetIssueId: row.target_issue_id,
      targetProjectId: row.target_project_id,
      targetAssigneeAgentId: row.target_assignee_agent_id,
      lastTargetStatus: row.last_target_status,
      createdAt: isoTime(row.created_at),
      updatedAt: isoTime(row.updated_at),
      next: row.status === "completed"
        ? "Completed by the partner company."
        : row.status === "cancelled"
          ? "Cancelled."
          : row.status === "active"
            ? "Use post-handoff-update to relay progress or deliverables across the link."
            : outgoing
              ? "Waiting for a person at the partner company to accept on their Partners page."
              : "A person here accepts it on the Partners page (Work handoffs tab) to create the task.",
    }));
  return { handoffs };
}

async function proposeWorkHandoff(ctx: PluginContext, companyId: string, params: Record<string, unknown>, createdByAgentId: string | null) {
  const link = await requireLink(ctx, requiredString(params, "linkId"));
  if (link.company_a_id !== companyId && link.company_b_id !== companyId) {
    throw new PartnerError("This workspace is not on that link");
  }
  const providerCompanyId = requiredString(params, "providerCompanyId");
  const other = link.company_a_id === companyId ? link.company_b_id : link.company_a_id;
  if (providerCompanyId !== other) throw new PartnerError("The provider must be the other company on the link");
  const checked = proposeHandoff({ linkStatus: link.status, title: requiredString(params, "title") });
  const description = optionalString(params, "description") ?? "";
  const sourceIssueId = optionalString(params, "sourceIssueId");
  const priority = params.priority == null || params.priority === "" ? "medium" : assertHandoffPriority(requiredString(params, "priority"));
  const id = randomUUID();
  const now = new Date().toISOString();
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "handoffs")}
      (id, link_id, requester_company_id, provider_company_id, source_issue_id, title, description, priority, status, created_by_agent_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'proposed', $9, $10, $10)`,
    [id, link.id, companyId, providerCompanyId, sourceIssueId, checked.title, description, priority, createdByAgentId, now],
  );
  return {
    handoffId: id,
    linkId: link.id,
    requesterCompanyId: companyId,
    providerCompanyId,
    sourceIssueId,
    title: checked.title,
    priority,
    status: "proposed" as const,
    next: "A person at the receiving partner company accepts it on the Partners page (Work handoffs tab), which creates the linked task in their workspace.",
  };
}

async function companyLabel(ctx: PluginContext, companyId: string): Promise<string> {
  try {
    const company = await ctx.companies.get(companyId);
    if (company?.name) return company.issuePrefix ? `${company.name} (${company.issuePrefix})` : company.name;
  } catch {
    // fall back to id
  }
  return companyId;
}

async function acceptWorkHandoff(ctx: PluginContext, context: PluginPerformActionContext, params: Record<string, unknown>) {
  if (context.actor.type !== "user") throw new PartnerError("A person accepts a work handoff");
  const companyId = requiredCompany(context);
  const handoff = await requireHandoff(ctx, requiredString(params, "handoffId"));
  const link = await requireLink(ctx, handoff.link_id);
  acceptHandoff({
    linkStatus: link.status,
    providerCompanyId: handoff.provider_company_id,
    actorCompanyId: companyId,
    status: handoff.status,
  });
  const targetProjectId = optionalString(params, "targetProjectId");
  const targetAssigneeAgentId = optionalString(params, "targetAssigneeAgentId");
  const requesterName = await companyLabel(ctx, handoff.requester_company_id);
  const providerName = await companyLabel(ctx, handoff.provider_company_id);
  const headerLines = [
    `> **Partner work handoff from ${requesterName}**`,
    `> Handoff ID: \`${handoff.id}\` · Use \`post-handoff-update\` to relay deliverables or questions back to ${requesterName}.`,
  ];
  const issueBody = handoff.description ? `${headerLines.join("\n")}\n\n${handoff.description}` : headerLines.join("\n");
  const created = await ctx.issues.create({
    companyId: handoff.provider_company_id,
    title: handoff.title,
    description: issueBody,
    priority: assertHandoffPriority(handoff.priority),
    status: "todo",
    ...(targetProjectId ? { projectId: targetProjectId } : {}),
    ...(targetAssigneeAgentId ? { assigneeAgentId: targetAssigneeAgentId } : {}),
    originKind: `plugin:${PLUGIN_ID}`,
    originId: handoff.id,
  });
  const now = new Date().toISOString();
  await ctx.db.execute(
    `UPDATE ${table(ctx, "handoffs")}
        SET status = 'active',
            target_issue_id = $2,
            target_project_id = $3,
            target_assignee_agent_id = $4,
            last_target_status = $5,
            accepted_by_user_id = $6,
            updated_at = $7
      WHERE id = $1`,
    [handoff.id, created.id, targetProjectId, targetAssigneeAgentId, created.status, context.actor.userId ?? null, now],
  );
  if (handoff.source_issue_id) {
    try {
      const ref = created.identifier ? `${created.identifier} (${created.title})` : created.title;
      await ctx.issues.createComment(
        handoff.source_issue_id,
        `<!-- partner-handoff-sync:${handoff.id} -->\n**Partner handoff accepted by ${providerName}**\n\nCreated partner task **${ref}** (\`${created.status}\`). Status updates will sync back here automatically.`,
        handoff.requester_company_id,
      );
    } catch (error) {
      ctx.logger.warn("Partner handoff accept could not comment on source issue", { handoffId: handoff.id, sourceIssueId: handoff.source_issue_id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return {
    handoffId: handoff.id,
    status: "active" as const,
    targetIssueId: created.id,
    targetIssueIdentifier: created.identifier ?? null,
    targetProjectId,
    targetAssigneeAgentId,
  };
}

async function postHandoffUpdate(ctx: PluginContext, companyId: string, params: Record<string, unknown>) {
  const handoff = await requireHandoff(ctx, requiredString(params, "handoffId"));
  const outgoing = handoff.requester_company_id === companyId;
  const incoming = handoff.provider_company_id === companyId;
  if (!outgoing && !incoming) throw new PartnerError("This workspace is not on that handoff");
  if (handoff.status !== "active") throw new PartnerError("Updates can only be posted on an active handoff");
  const message = requiredString(params, "message");
  const senderName = await companyLabel(ctx, companyId);
  const destCompanyId = outgoing ? handoff.provider_company_id : handoff.requester_company_id;
  const destIssueId = outgoing ? handoff.target_issue_id : handoff.source_issue_id;
  let delivered = false;
  if (destIssueId) {
    await ctx.issues.createComment(
      destIssueId,
      `<!-- partner-handoff-sync:${handoff.id} -->\n**Partner update from ${senderName}** (handoff \`${handoff.id}\`):\n\n${message}`,
      destCompanyId,
    );
    delivered = true;
  }
  const now = new Date().toISOString();
  await ctx.db.execute(`UPDATE ${table(ctx, "handoffs")} SET updated_at = $2 WHERE id = $1`, [handoff.id, now]);
  return { handoffId: handoff.id, delivered, destinationCompanyId: destCompanyId, destinationIssueId: destIssueId };
}

async function cancelWorkHandoff(ctx: PluginContext, companyId: string, params: Record<string, unknown>) {
  const handoff = await requireHandoff(ctx, requiredString(params, "handoffId"));
  cancelHandoff({
    requesterCompanyId: handoff.requester_company_id,
    providerCompanyId: handoff.provider_company_id,
    actorCompanyId: companyId,
    status: handoff.status,
  });
  const now = new Date().toISOString();
  await ctx.db.execute(`UPDATE ${table(ctx, "handoffs")} SET status = 'cancelled', updated_at = $2 WHERE id = $1`, [handoff.id, now]);
  const actorName = await companyLabel(ctx, companyId);
  const notifyCompanyId = companyId === handoff.requester_company_id ? handoff.provider_company_id : handoff.requester_company_id;
  const notifyIssueId = companyId === handoff.requester_company_id ? handoff.target_issue_id : handoff.source_issue_id;
  if (notifyIssueId) {
    try {
      await ctx.issues.createComment(
        notifyIssueId,
        `<!-- partner-handoff-sync:${handoff.id} -->\n**Partner handoff cancelled by ${actorName}** (handoff \`${handoff.id}\`).`,
        notifyCompanyId,
      );
    } catch (error) {
      ctx.logger.warn("Partner handoff cancel comment failed", { handoffId: handoff.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { handoffId: handoff.id, status: "cancelled" as const };
}

async function onPartnerIssueUpdated(ctx: PluginContext, event: { entityId?: string; companyId: string; payload?: unknown }) {
  const issueId = event.entityId;
  if (!issueId) return;
  const rows = await ctx.db.query<HandoffRow>(
    `SELECT ${HANDOFF_COLS} FROM ${table(ctx, "handoffs")} WHERE target_issue_id = $1 LIMIT 5`,
    [issueId],
  );
  const active = rows.filter((row) => row.status === "active");
  if (active.length === 0) return;
  const payload = event.payload && typeof event.payload === "object" && !Array.isArray(event.payload)
    ? (event.payload as Record<string, unknown>)
    : {};
  let newStatus = typeof payload.status === "string" ? payload.status : null;
  let identifier = typeof payload.identifier === "string" ? payload.identifier : null;
  if (!newStatus) {
    const issue = await ctx.issues.get(issueId, active[0]!.provider_company_id);
    newStatus = issue?.status ?? null;
    identifier = issue?.identifier ?? identifier;
  }
  if (!newStatus) return;
  const now = new Date().toISOString();
  for (const handoff of active) {
    if (handoff.last_target_status === newStatus) continue;
    const nextHandoffStatus: HandoffStatus =
      newStatus === "done" ? "completed" : newStatus === "cancelled" ? "cancelled" : "active";
    await ctx.db.execute(
      `UPDATE ${table(ctx, "handoffs")} SET status = $2, last_target_status = $3, updated_at = $4 WHERE id = $1`,
      [handoff.id, nextHandoffStatus, newStatus, now],
    );
    if (handoff.source_issue_id) {
      const providerName = await companyLabel(ctx, handoff.provider_company_id);
      const ref = identifier ? `${identifier} (${handoff.title})` : handoff.title;
      await ctx.issues.createComment(
        handoff.source_issue_id,
        `<!-- partner-handoff-sync:${handoff.id} -->\n**Partner handoff status update from ${providerName}:** **${ref}** is now \`${newStatus}\`${nextHandoffStatus === "completed" ? " (handoff completed)" : nextHandoffStatus === "cancelled" ? " (handoff cancelled)" : ""}.`,
        handoff.requester_company_id,
      );
    }
  }
}

async function requireHandoff(ctx: PluginContext, id: string): Promise<HandoffRow> {
  const rows = await ctx.db.query<HandoffRow>(
    `SELECT ${HANDOFF_COLS} FROM ${table(ctx, "handoffs")} WHERE id = $1 LIMIT 1`,
    [id],
  );
  const handoff = rows[0];
  if (!handoff) throw new PartnerError("Work handoff was not found");
  return handoff;
}

function optionalString(params: Record<string, unknown>, key: string): string | null {
  const value = params[key];
  if (value == null || value === "") return null;
  if (typeof value !== "string") throw new PartnerError(`${key} must be a string`);
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function table(ctx: PluginContext, name: string): string {
  if (!/^plugin_[a-z0-9_]+$/.test(ctx.db.namespace) || !/^[a-z_]+$/.test(name)) throw new PartnerError("Unsafe identifier");
  return `${ctx.db.namespace}.${name}`;
}

function requiredCompany(context: PluginPerformActionContext): string {
  if (!context.companyId) throw new PartnerError("Company is required");
  return context.companyId;
}

function objectParams(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PartnerError("Parameters must be an object");
  return value as Record<string, unknown>;
}

function requiredString(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== "string" || !value.trim()) throw new PartnerError(`${key} is required`);
  return value.trim();
}

