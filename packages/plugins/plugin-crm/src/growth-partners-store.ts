/**
 * Growth Partner storage, tools and the board route (PAR-19347 T1, migration 027).
 *
 * One row per client (`growth_partners`) with a fixed stage 0..9, a level and an exit; every stage move and exit is
 * also written to `growth_partner_stage_events`. `GET /growth-partners` answers with the frozen contract the Cockpit's
 * Growth Partners tab reads (`GrowthPartnersResponse`): do not rename its fields.
 */
import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { iso } from "./care-store.js";
import { table } from "./db.js";
import { CrmError, type Viewer } from "./domain.js";
import {
  capState,
  isStage,
  LEVELS,
  ONBOARDING_CAP,
  ONBOARDING_STAGE,
  QUEUED_STAGE,
  reportTimeliness,
  STAGES,
  stageName,
  type CapState,
  type GrowthPartnerReport,
  type Level,
  type Stage,
} from "./growth-partners.js";
import { GROWTH_PARTNER_TOOLS } from "./growth-partner-tools.js";
import { parseClientRef, requireClient, visibleClients } from "./lookup.js";
import { previousPeriod } from "./report-render.js";
import type { ClientKind } from "./refs.js";

export interface GrowthPartnerRow {
  clientKind: "company" | "contact";
  clientRef: string;
  name: string;
  level: Level | null;
  stage: Stage;
  stageName: string;
  stageSince: string;
  deliverySince: string | null;
  exitedAt: string | null;
  projectIds: string[];
  report: GrowthPartnerReport;
}

export interface GrowthPartnersResponse {
  generatedAt: string;
  cap: 3;
  onboardingCount: number;
  queuedCount: number;
  capState: CapState;
  stages: { stage: number; name: string }[];
  partners: GrowthPartnerRow[];
}

interface PartnerDbRow {
  client_kind: string;
  client_ref: string;
  level: string | null;
  stage: number | string;
  stage_since: string;
  delivery_since: string | null;
  exited_at: string | null;
  exit_reason: string | null;
}

const COLUMNS = "client_kind, client_ref, level, stage, stage_since, delivery_since, exited_at, exit_reason";

async function getPartner(ctx: PluginContext, companyId: string, client: { kind: ClientKind; id: string }): Promise<PartnerDbRow | null> {
  const rows = await ctx.db.query<PartnerDbRow>(
    `SELECT ${COLUMNS} FROM ${table(ctx, "growth_partners")} WHERE company_id = $1 AND client_kind = $2 AND client_ref = $3 LIMIT 1`,
    [companyId, client.kind, client.id],
  );
  return rows[0] ?? null;
}

async function insertEvent(
  ctx: PluginContext,
  companyId: string,
  client: { kind: ClientKind; id: string },
  event: { kind: "stage" | "exit"; from: number | null; to: number | null; reason: string | null; actor: string | null },
): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "growth_partner_stage_events")} (id, company_id, client_kind, client_ref, from_stage, to_stage, kind, reason, actor, at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())`,
    [randomUUID(), companyId, client.kind, client.id, event.from, event.to, event.kind, event.reason, event.actor],
  );
}

async function activeCountAt(ctx: PluginContext, companyId: string, stage: number): Promise<number> {
  const rows = await ctx.db.query<{ n: number | string }>(
    `SELECT count(*) AS n FROM ${table(ctx, "growth_partners")} WHERE company_id = $1 AND stage = $2 AND exited_at IS NULL`,
    [companyId, stage],
  );
  return Number(rows[0]?.n ?? 0);
}

function levelParam(value: unknown): Level | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value === "string" && (LEVELS as readonly string[]).includes(value.toUpperCase())) return value.toUpperCase() as Level;
  throw new CrmError("level must be A, B or C (or empty to clear it)");
}

function stageParam(value: unknown): Stage | undefined {
  if (value === undefined || value === null) return undefined;
  const n = typeof value === "string" && /^\d$/.test(value) ? Number(value) : value;
  if (!isStage(n)) throw new CrmError(`stage must be a whole number 0 to 9: ${STAGES.map((name, i) => `${i} ${name}`).join(", ")}`);
  return n;
}

const CHANGED_MEANWHILE = "This Growth Partner changed while saving (someone else moved it). Read it with growth-partner-list and try again.";

/**
 * `growth-partner-set { client, stage?, level?, exit?, reason? }` (plan Q8, Q19, Q20).
 * - stage: moves the client (a new row when it has none; re-entry when it had exited) and writes a stage event.
 * - level only, or the same stage with a new level: updates the level, keeps stage_since, writes no event.
 * - same stage and level: no write.
 * - exit: marks the row exited (leaves the counts) and writes an exit event.
 * A move to stage 6 that makes 4 or more partners in onboarding is saved with a warning (the software never refuses).
 * Race: every write is conditional on the row read (stage / exited state), so two people moving the same client at once
 * cannot both write an event; the loser is told to try again.
 */
export async function growthPartnerSet(ctx: PluginContext, viewer: Viewer, params: Record<string, unknown>) {
  const client = parseClientRef(params.client);
  const name = await requireClient(ctx, viewer, client);
  const stage = stageParam(params.stage);
  const level = levelParam(params.level);
  const exit = params.exit === true;
  const reason = typeof params.reason === "string" && params.reason.trim() ? params.reason.trim().slice(0, 500) : null;
  const actor = viewer.agentId ? `agent:${viewer.agentId}` : viewer.userId ? `user:${viewer.userId}` : null;
  const companyId = viewer.companyId;
  const gp = table(ctx, "growth_partners");
  if (exit && stage !== undefined) throw new CrmError("Give either exit or a stage, not both (a stage after an exit re-enters the client).");

  const existing = await getPartner(ctx, companyId, client);
  let changed = false;
  let event: "stage" | "exit" | null = null;
  let movedToOnboarding = false;

  if (exit) {
    if (!existing) throw new CrmError(`${name} is not a Growth Partner, so there is nothing to exit.`);
    if (!existing.exited_at) {
      const res = await ctx.db.execute(
        `UPDATE ${gp} SET exited_at = now(), exit_reason = $4, updated_at = now() WHERE company_id = $1 AND client_kind = $2 AND client_ref = $3 AND exited_at IS NULL`,
        [companyId, client.kind, client.id, reason],
      );
      if ((res.rowCount ?? 0) === 0) throw new CrmError(CHANGED_MEANWHILE);
      await insertEvent(ctx, companyId, client, { kind: "exit", from: Number(existing.stage), to: null, reason, actor });
      changed = true;
      event = "exit";
    }
  } else if (stage !== undefined) {
    if (!existing) {
      const res = await ctx.db.execute(
        `INSERT INTO ${gp} (company_id, client_kind, client_ref, level, stage, stage_since, delivery_since, updated_at)
         VALUES ($1, $2, $3, $4, $5, now(), CASE WHEN $5 >= 7 THEN now() ELSE NULL END, now())
         ON CONFLICT (company_id, client_kind, client_ref) DO NOTHING`,
        [companyId, client.kind, client.id, level ?? null, stage],
      );
      if ((res.rowCount ?? 0) === 0) throw new CrmError(CHANGED_MEANWHILE);
      await insertEvent(ctx, companyId, client, { kind: "stage", from: null, to: stage, reason, actor });
      changed = true;
      event = "stage";
      movedToOnboarding = stage === ONBOARDING_STAGE;
    } else if (existing.exited_at || Number(existing.stage) !== stage) {
      // A move, or re-entry after an exit (even to the stage it left from).
      const from = Number(existing.stage);
      const res = await ctx.db.execute(
        `UPDATE ${gp} SET stage = $4, stage_since = now(), exited_at = NULL, exit_reason = NULL,
                delivery_since = CASE WHEN delivery_since IS NULL AND $4 >= 7 THEN now() ELSE delivery_since END,
                level = CASE WHEN $5 THEN $6 ELSE level END, updated_at = now()
          WHERE company_id = $1 AND client_kind = $2 AND client_ref = $3 AND stage = $7 AND (exited_at IS NULL) = $8`,
        [companyId, client.kind, client.id, stage, level !== undefined, level ?? null, from, !existing.exited_at],
      );
      if ((res.rowCount ?? 0) === 0) throw new CrmError(CHANGED_MEANWHILE);
      await insertEvent(ctx, companyId, client, { kind: "stage", from, to: stage, reason, actor });
      changed = true;
      event = "stage";
      movedToOnboarding = stage === ONBOARDING_STAGE;
    } else if (level !== undefined && level !== (existing.level ?? null)) {
      await updateLevel(ctx, companyId, client, level);
      changed = true;
    }
  } else if (level !== undefined) {
    if (!existing) throw new CrmError(`${name} is not a Growth Partner yet: give a stage (0 to 9) first.`);
    if (level !== (existing.level ?? null)) {
      await updateLevel(ctx, companyId, client, level);
      changed = true;
    }
  } else {
    throw new CrmError("Give a stage, a level or exit: true.");
  }

  const row = (await getPartner(ctx, companyId, client))!;
  const onboardingCount = await activeCountAt(ctx, companyId, ONBOARDING_STAGE);
  const warning =
    movedToOnboarding && onboardingCount > ONBOARDING_CAP
      ? `Saved, but ${onboardingCount} partners are now in Onboarding; the cap is ${ONBOARDING_CAP} (playbook 4.1: a fourth waits and its start date moves). Check capacity with the owner.`
      : null;
  return {
    client: `${client.kind}:${client.id}`,
    name,
    stage: Number(row.stage),
    stageName: stageName(Number(row.stage)),
    level: row.level ?? null,
    stageSince: iso(row.stage_since),
    deliverySince: iso(row.delivery_since),
    exitedAt: iso(row.exited_at),
    exitReason: row.exit_reason ?? null,
    changed,
    event,
    onboardingCount,
    capState: capState(onboardingCount),
    ...(warning ? { warning } : {}),
  };
}

async function updateLevel(ctx: PluginContext, companyId: string, client: { kind: ClientKind; id: string }, level: Level | null): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "growth_partners")} SET level = $4, updated_at = now() WHERE company_id = $1 AND client_kind = $2 AND client_ref = $3`,
    [companyId, client.kind, client.id, level],
  );
}

interface SnapshotDbRow extends PartnerDbRow {
  name: string;
  report_status: string | null;
  report_sent_at: string | null;
  report_created_at: string | null;
  approval_status: string | null;
  approval_decided_at: string | null;
}

/**
 * The route body (frozen contract). Partners whose CRM company or contact was deleted are left out. Counts are over
 * active rows only, even with `includeExited`. `keep` narrows the partners to the clients a viewer may see (tool).
 */
export async function growthPartnersSnapshot(
  ctx: PluginContext,
  companyId: string,
  options: { includeExited?: boolean; now?: Date; keep?: (kind: ClientKind, id: string) => boolean } = {},
): Promise<GrowthPartnersResponse> {
  const now = options.now ?? new Date();
  const period = previousPeriod(now);
  const rows = await ctx.db.query<SnapshotDbRow>(
    `SELECT gp.client_kind, gp.client_ref, gp.level, gp.stage, gp.stage_since, gp.delivery_since, gp.exited_at, gp.exit_reason,
            COALESCE(c.name, ct.name) AS name,
            r.status AS report_status, r.sent_at AS report_sent_at, r.created_at AS report_created_at,
            a.status AS approval_status, a.decided_at AS approval_decided_at
       FROM ${table(ctx, "growth_partners")} gp
       LEFT JOIN ${table(ctx, "companies")} c ON gp.client_kind = 'company' AND c.id = gp.client_ref AND c.company_id = gp.company_id
       LEFT JOIN ${table(ctx, "contacts")} ct ON gp.client_kind = 'contact' AND ct.id = gp.client_ref AND ct.company_id = gp.company_id
       LEFT JOIN ${table(ctx, "client_reports")} r
              ON r.company_id = gp.company_id AND r.client_kind = gp.client_kind AND r.client_ref = gp.client_ref AND r.period = $2
       LEFT JOIN ${table(ctx, "care_approvals")} a ON a.company_id = gp.company_id AND a.id = r.approval_id
      WHERE gp.company_id = $1 AND COALESCE(c.name, ct.name) IS NOT NULL
      ORDER BY gp.stage DESC, COALESCE(c.name, ct.name), gp.client_ref`,
    [companyId, period],
  );
  const links = await ctx.db.query<{ client_kind: string; client_ref: string; project_id: string }>(
    `SELECT client_kind, client_ref, project_id FROM ${table(ctx, "client_projects")} WHERE company_id = $1 ORDER BY created_at, project_id`,
    [companyId],
  );
  const projects = new Map<string, string[]>();
  for (const link of links) {
    const key = `${link.client_kind}:${link.client_ref}`;
    projects.set(key, [...(projects.get(key) ?? []), link.project_id]);
  }
  const visible = rows.filter((row) => !options.keep || options.keep(row.client_kind as ClientKind, row.client_ref));
  const active = visible.filter((row) => !row.exited_at);
  const onboardingCount = active.filter((row) => Number(row.stage) === ONBOARDING_STAGE).length;
  const queuedCount = active.filter((row) => Number(row.stage) === QUEUED_STAGE).length;
  const partners = (options.includeExited ? visible : active).map((row): GrowthPartnerRow => {
    const stage = Number(row.stage) as Stage;
    const deliverySince = iso(row.delivery_since);
    return {
      clientKind: row.client_kind === "contact" ? "contact" : "company",
      clientRef: row.client_ref,
      name: row.name,
      level: (row.level as Level | null) ?? null,
      stage,
      stageName: stageName(stage),
      stageSince: iso(row.stage_since) ?? now.toISOString(),
      deliverySince,
      exitedAt: iso(row.exited_at),
      projectIds: projects.get(`${row.client_kind}:${row.client_ref}`) ?? [],
      report: reportTimeliness({
        stage: row.exited_at ? -1 : stage,
        deliverySince,
        report: row.report_status ? { status: row.report_status, sentAt: iso(row.report_sent_at), createdAt: iso(row.report_created_at) } : null,
        approval: row.approval_status ? { status: row.approval_status, decidedAt: iso(row.approval_decided_at) } : null,
        now,
      }),
    };
  });
  return {
    generatedAt: now.toISOString(),
    cap: ONBOARDING_CAP,
    onboardingCount,
    queuedCount,
    capState: capState(onboardingCount),
    stages: STAGES.map((name, stage) => ({ stage, name })),
    partners,
  };
}

const truthy = (value: unknown) => value === true || value === 1 || value === "1" || value === "true";

/** `growth-partner-list { includeExited? }`: the route body, limited to the clients this viewer may see. */
export async function growthPartnerList(ctx: PluginContext, viewer: Viewer, params: Record<string, unknown>) {
  const clients = await visibleClients(ctx, viewer);
  return growthPartnersSnapshot(ctx, viewer.companyId, { includeExited: truthy(params.includeExited), keep: clients.has });
}

/** The query flag of `GET /growth-partners?includeExited=1`. */
export const includeExitedQuery = (query: Record<string, unknown> | undefined) => truthy(query?.includeExited);

export const GROWTH_PARTNER_TOOL_NAMES: readonly string[] = GROWTH_PARTNER_TOOLS.map((tool) => tool.name);

export function runGrowthPartnerTool(ctx: PluginContext, viewer: Viewer, name: string, params: Record<string, unknown>): Promise<unknown> {
  if (name === "growth-partner-set") return growthPartnerSet(ctx, viewer, params);
  if (name === "growth-partner-list") return growthPartnerList(ctx, viewer, params);
  throw new CrmError(`Unknown Growth Partner tool ${name}`);
}
