/**
 * The owner's rules editor (plan PAR-20807 rev 3, W1-10; S5, S6).
 *
 * - Only a signed-in company owner changes a country's rule (`outreach_rules`) or the email gate (`emailBasisGate`).
 *   An agent (agent key or run JWT: actor type `agent`) and an admin are refused before anything is read.
 * - Tightening (a stricter regime, a row back to a stricter default, the gate up to `warn` or `enforce`) applies at once.
 * - Loosening (a looser regime, a country opened, the gate down from `enforce` or `warn`) is stored as a `pending`
 *   `outreach_audit` row and announced to the Cockpit (`outreach.loosen.requested`), which opens one owner card. Only a
 *   yes on that card applies it (ask effect `campaigns.outreach-loosen`); a no declines it. A change whose starting
 *   point moved meanwhile is not applied (`stale`): the owner asks again.
 * - Every change writes an `outreach_audit` row (direction `tighten` or `loosen`).
 * - DE, AT and CH stay blocked: no row can open them, so asking to is refused.
 *
 * The warn report: per running campaign, how many of its running people `enforce` would leave out. A failed read is
 * `null` and shown as unknown, never 0 (S6).
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import {
  checkEffectParams,
  DEFAULT_REGIME_BY_COUNTRY,
  HARD_BLOCKED_COUNTRIES,
  isLooserRegime,
  OUTREACH_AUDIT_ID,
  OUTREACH_LOOSEN_EFFECT,
  OUTREACH_LOOSEN_EVENT,
  OUTREACH_REGIMES,
  regimeFor,
  savePreferences,
  textArrayParam,
  type AskEffectHandler,
  type AskEffectInput,
  type OutreachLoosenRequest,
  type OutreachRegime,
  type PreferencesActionContext,
} from "@partnersinbiz/pib-plugin-kit";
import { randomBytes } from "node:crypto";
import { mapOutreachAudit, table, type OutreachAudit, type OutreachAuditRow } from "./db.js";
import { campaignSenderKey, CampaignError, type CampaignDraft } from "./domain.js";
import { basisVerdicts, readRegimeOverrides } from "./outreach-rules.js";
import { campaignsPreferences, EMAIL_BASIS_GATES, ownerOnlyRefusal, parseEmailBasisGate, readEmailBasisGate, type EmailBasisGate } from "./preferences.js";

export type RuleChange = { kind: "rule"; country: string; regime: OutreachRegime | null } | { kind: "gate"; gate: EmailBasisGate };
export type ChangeOutcome =
  | { status: "applied"; direction: "tighten"; auditId: string | null; detail: string }
  | { status: "pending"; direction: "loosen"; auditId: string; detail: string };

const GATE_RANK: Record<EmailBasisGate, number> = { off: 0, warn: 1, enforce: 2 };
/** Pending loosenings re-announced hourly (events are at-most-once; the Cockpit keeps one card per audit id). */
const REANNOUNCE_DAYS = 3;

const newAuditId = () => `oa_${randomBytes(12).toString("hex")}`;

function userOf(context: PreferencesActionContext): string {
  return context.actor?.type === "user" && typeof context.actor.userId === "string" ? context.actor.userId.trim() : "";
}

/** A gate move down (enforce to warn or off, warn to off) is a loosening: fewer people are checked or left out. */
export function gateDirection(from: EmailBasisGate, to: EmailBasisGate): "tighten" | "loosen" | "same" {
  return from === to ? "same" : GATE_RANK[to] < GATE_RANK[from] ? "loosen" : "tighten";
}

/** What a rule row change does to the country's effective regime. */
export function ruleDirection(overrides: Readonly<Record<string, OutreachRegime>>, country: string, regime: OutreachRegime | null): { from: OutreachRegime; to: OutreachRegime; direction: "tighten" | "loosen" | "same" } {
  const from = regimeFor(country, overrides);
  const next = { ...overrides };
  if (regime) next[country] = regime;
  else delete next[country];
  const to = regimeFor(country, next);
  return { from, to, direction: from === to ? "same" : isLooserRegime(from, to) ? "loosen" : "tighten" };
}

/** The change from page params, or a refusal. */
export function parseRuleChange(params: Record<string, unknown>): RuleChange {
  if (params.gate !== undefined) {
    if (!(EMAIL_BASIS_GATES as readonly unknown[]).includes(params.gate)) throw new CampaignError("gate must be off, warn or enforce");
    return { kind: "gate", gate: params.gate as EmailBasisGate };
  }
  const country = typeof params.country === "string" ? params.country.trim().toUpperCase() : "";
  if (!/^[A-Z]{2}$/.test(country)) throw new CampaignError("country must be a two-letter code, e.g. ZA");
  const regime = params.regime === null || params.regime === "" || params.regime === "default" ? null : params.regime;
  if (regime !== null && !(OUTREACH_REGIMES as readonly unknown[]).includes(regime)) throw new CampaignError("regime must be consent_required, corporate_only, opt_out, blocked or default");
  return { kind: "rule", country, regime: regime as OutreachRegime | null };
}

async function insertAudit(ctx: PluginContext, row: { id: string; companyId: string; actor: string; change: Record<string, unknown>; direction: "tighten" | "loosen"; askRef: string | null; status: string }): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "outreach_audit")} (id, company_id, actor, change, direction, ask_ref, status) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7)`,
    [row.id, row.companyId, row.actor, JSON.stringify(row.change), row.direction, row.askRef, row.status],
  );
}

/** Sets or clears one country's row. */
async function writeRule(ctx: PluginContext, companyId: string, country: string, regime: OutreachRegime | null, actor: string): Promise<void> {
  const rules = table(ctx, "outreach_rules");
  if (regime) {
    await ctx.db.execute(
      `INSERT INTO ${rules} (company_id, country, regime, updated_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (company_id, country) DO UPDATE SET regime = EXCLUDED.regime, updated_by = EXCLUDED.updated_by, updated_at = now()`,
      [companyId, country, regime, actor],
    );
  } else {
    await ctx.db.execute(`DELETE FROM ${rules} WHERE company_id = $1 AND country = $2`, [companyId, country]);
  }
}

/**
 * A change applied at once, audited either way: the audit row is written first (`applying`), then the change, then
 * the row says `applied`, or `failed` when the change threw (the host runs one statement per call, no transaction).
 */
async function applyAudited(ctx: PluginContext, companyId: string, actor: string, change: Record<string, unknown>, run: () => Promise<void>): Promise<string> {
  const id = newAuditId();
  await insertAudit(ctx, { id, companyId, actor, change, direction: "tighten", askRef: null, status: "applying" });
  try {
    await run();
  } catch (error) {
    await setStatus(ctx, companyId, id, "failed", ["applying"], { error: (error instanceof Error ? error.message : String(error)).slice(0, 200) }).catch(() => false);
    throw error;
  }
  await setStatus(ctx, companyId, id, "applied", ["applying"], {});
  return id;
}

function describe(change: { kind: string; country?: string; from: string; to: string }): string {
  return change.kind === "gate" ? `Email gate ${change.from} to ${change.to}` : `${change.country}: ${change.from.replace(/_/g, " ")} to ${change.to.replace(/_/g, " ")}`;
}

/** Stores a loosening as pending (once: the same open request is reused) and asks the Cockpit for the owner's card. */
async function requestLoosening(ctx: PluginContext, companyId: string, actor: string, change: Record<string, unknown> & { kind: "rule" | "gate"; from: string; to: string }): Promise<ChangeOutcome> {
  const audit = table(ctx, "outreach_audit");
  const same = await ctx.db.query<{ id: string }>(
    `SELECT id FROM ${audit} WHERE company_id = $1 AND status = 'pending' AND direction = 'loosen' AND change ->> 'kind' = $2 AND coalesce(change ->> 'country', '') = $3 AND change ->> 'to' = $4 LIMIT 1`,
    [companyId, change.kind, String(change.country ?? ""), change.to],
  );
  const id = same[0]?.id ?? newAuditId();
  if (!same[0]) await insertAudit(ctx, { id, companyId, actor, change, direction: "loosen", askRef: `${OUTREACH_LOOSEN_EFFECT}:${id}`, status: "pending" });
  await announce(ctx, companyId, id, actor, change, new Date().toISOString());
  return { status: "pending", direction: "loosen", auditId: id, detail: `${describe(change)} waits for the owner's yes on a Cockpit card. Nothing changed yet.` };
}

async function announce(ctx: PluginContext, companyId: string, auditId: string, actor: string, change: Record<string, unknown>, at: string): Promise<boolean> {
  const payload = { companyId, auditId, kind: change.kind, ...(change.kind === "rule" ? { country: change.country } : {}), from: change.from, to: change.to, requestedByUserId: actor, requestedAt: at } as OutreachLoosenRequest;
  try {
    await ctx.events.emit(OUTREACH_LOOSEN_EVENT, companyId, payload as unknown as Record<string, unknown>);
    return true;
  } catch (error) {
    ctx.logger.info("Outreach loosening not announced; the hourly job sends it again", { companyId, auditId, error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

/** Page action: one change by the owner. Refuses anyone else before reading anything. */
export async function changeOutreachRule(ctx: PluginContext, context: PreferencesActionContext, params: Record<string, unknown>): Promise<ChangeOutcome> {
  const refusal = await ownerOnlyRefusal(ctx, context, "change the outreach rules");
  if (refusal) throw new CampaignError(refusal);
  const companyId = String(context.companyId);
  const actor = userOf(context);
  const change = parseRuleChange(params);
  if (change.kind === "gate") return changeGate(ctx, context, change.gate);
  if (HARD_BLOCKED_COUNTRIES.has(change.country) && change.regime !== null && change.regime !== "blocked") {
    throw new CampaignError(`${change.country} stays blocked: email marketing there needs prior consent, B2B too, and no rule opens it`);
  }
  const overrides = await readRegimeOverrides(ctx, companyId);
  const { from, to, direction } = ruleDirection(overrides, change.country, change.regime);
  const record = { kind: "rule" as const, country: change.country, regime: change.regime ?? "default", from, to };
  if (direction === "loosen") return requestLoosening(ctx, companyId, actor, record);
  // Tighter, or the same effective rule (a row that only restates the default): applied at once, with its audit row.
  const auditId = await applyAudited(ctx, companyId, actor, record, () => writeRule(ctx, companyId, change.country, change.regime, actor));
  return { status: "applied", direction: "tighten", auditId, detail: direction === "same" ? `${change.country} stays ${to.replace(/_/g, " ")}.` : `${describe(record)}: applied.` };
}

/** The gate: tighter applies at once (audit row); looser waits for the owner's card. The caller has checked the owner. */
async function changeGate(ctx: PluginContext, context: PreferencesActionContext, gate: EmailBasisGate): Promise<ChangeOutcome> {
  const companyId = String(context.companyId);
  const actor = userOf(context);
  const from = await readEmailBasisGate(ctx, companyId, { strict: true });
  const direction = gateDirection(from, gate);
  if (direction === "same") return { status: "applied", direction: "tighten", auditId: null, detail: `The email gate is already ${gate}.` };
  const record = { kind: "gate" as const, from, to: gate };
  if (direction === "loosen") return requestLoosening(ctx, companyId, actor, record);
  const auditId = await applyAudited(ctx, companyId, actor, record, async () => {
    const saved = await savePreferences(ctx, context, campaignsPreferences, { emailBasisGate: gate });
    if (!saved.ok) throw new CampaignError(saved.error);
  });
  return { status: "applied", direction: "tighten", auditId, detail: `${describe(record)}: applied.` };
}

/**
 * The preferences form saves `emailBasisGate` through the same rule: owner only, and a loosening is taken out of the
 * patch and asked for. Returns the patch left to save, or a refusal.
 */
export async function gateFromPreferences(ctx: PluginContext, context: PreferencesActionContext, patch: Record<string, unknown>): Promise<{ rest: Record<string, unknown>; outcome: ChangeOutcome } | { error: string }> {
  const raw = patch.emailBasisGate;
  if (raw !== null && !(EMAIL_BASIS_GATES as readonly unknown[]).includes(raw)) return { error: "Email gate must be one of off, warn, enforce" };
  const { emailBasisGate: _gate, ...rest } = patch;
  try {
    return { rest, outcome: await changeGate(ctx, context, parseEmailBasisGate(raw ?? "off")) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

export interface RulesView {
  canEdit: boolean;
  gate: EmailBasisGate | null;
  countries: Array<{ country: string; defaultRegime: OutreachRegime; override: OutreachRegime | null; effective: OutreachRegime; hardBlocked: boolean }>;
  pending: OutreachAudit[];
  recent: OutreachAudit[];
}

/** Page action: the rules as they stand, the pending loosenings and the last changes. Any member may read. */
export async function outreachRulesView(ctx: PluginContext, context: PreferencesActionContext): Promise<RulesView> {
  const companyId = typeof context.companyId === "string" ? context.companyId : "";
  if (!companyId) throw new CampaignError("A company is required");
  const [canEdit, overrides, gate, audit] = await Promise.all([
    ownerOnlyRefusal(ctx, context).then((r) => r === null),
    readRegimeOverrides(ctx, companyId),
    readEmailBasisGate(ctx, companyId, { strict: true }).catch(() => null),
    ctx.db.query<OutreachAuditRow>(`SELECT * FROM ${table(ctx, "outreach_audit")} WHERE company_id = $1 ORDER BY at DESC LIMIT 50`, [companyId]),
  ]);
  const codes = [...new Set([...Object.keys(DEFAULT_REGIME_BY_COUNTRY), ...Object.keys(overrides)])].sort();
  const rows = audit.map(mapOutreachAudit);
  return {
    canEdit,
    gate,
    countries: codes.map((country) => ({
      country,
      defaultRegime: DEFAULT_REGIME_BY_COUNTRY[country] ?? "blocked",
      override: overrides[country] ?? null,
      effective: regimeFor(country, overrides),
      hardBlocked: HARD_BLOCKED_COUNTRIES.has(country),
    })),
    pending: rows.filter((row) => row.status === "pending" || row.status === "approved"),
    recent: rows.slice(0, 20),
  };
}

/** Hourly: announces again the pending loosenings of the last days, every company (the Cockpit keeps one card each). */
export async function reannounceLoosenings(ctx: PluginContext): Promise<number> {
  const since = new Date(Date.now() - REANNOUNCE_DAYS * 86_400_000).toISOString();
  const rows = await ctx.db.query<OutreachAuditRow>(`SELECT * FROM ${table(ctx, "outreach_audit")} WHERE status = 'pending' AND direction = 'loosen' AND at >= $1 LIMIT 200`, [since]);
  let sent = 0;
  for (const row of rows.map(mapOutreachAudit)) if (await announce(ctx, row.companyId, row.id, row.actor, row.change, row.at ?? since)) sent += 1;
  return sent;
}

// ---------------------------------------------------------------------------
// The owner's answer (ask effect)
// ---------------------------------------------------------------------------

async function auditRow(ctx: PluginContext, companyId: string, id: string): Promise<OutreachAudit | null> {
  const rows = await ctx.db.query<OutreachAuditRow>(`SELECT * FROM ${table(ctx, "outreach_audit")} WHERE company_id = $1 AND id = $2`, [companyId, id]);
  return rows[0] ? mapOutreachAudit(rows[0]) : null;
}

async function setStatus(ctx: PluginContext, companyId: string, id: string, status: string, from: string[], extra: Record<string, unknown>): Promise<boolean> {
  const res = await ctx.db.execute(
    `UPDATE ${table(ctx, "outreach_audit")} SET status = $3, change = change || $4::jsonb WHERE company_id = $1 AND id = $2 AND status = ANY(${textArrayParam(5)})`,
    [companyId, id, status, JSON.stringify(extra), JSON.stringify(from)],
  );
  return Number((res as { rowCount?: unknown } | undefined)?.rowCount ?? 0) > 0;
}

/** The starting point a pending change was asked from still holds (else applying it would undo a later change). */
async function stillFrom(ctx: PluginContext, companyId: string, row: OutreachAudit): Promise<boolean> {
  if (row.change.kind === "gate") return (await readEmailBasisGate(ctx, companyId, { strict: true })) === row.change.from;
  const country = String(row.change.country ?? "");
  return regimeFor(country, await readRegimeOverrides(ctx, companyId)) === row.change.from;
}

const auditIdOf = (input: AskEffectInput) => String(input.ask.effect.params?.auditId ?? "");

/** `campaigns.outreach-loosen`: a yes applies the pending change, a no declines it. Only the company owner's answer counts. */
export function loosenEffect(): AskEffectHandler {
  return {
    runOn: ["approve", "decline"],
    async validate(input) {
      const checked = checkEffectParams(input.ask.effect.params, { auditId: { required: true, type: "string", pattern: OUTREACH_AUDIT_ID } });
      if (!checked.ok) return checked.problems.join("; ");
      const row = await auditRow(input.ctx, input.companyId, auditIdOf(input));
      if (!row || row.direction !== "loosen") return "no such loosening request in this company";
      if (row.status !== "pending" && row.status !== "approved") return `that request is already ${row.status}`;
      const refusal = await ownerOnlyRefusal(input.ctx, { companyId: input.companyId, actor: { type: "user", userId: input.ask.answeredByUserId } }, "approve a looser outreach rule");
      if (refusal) return refusal;
      if (input.decision === "approve" && !(await stillFrom(input.ctx, input.companyId, row))) {
        await setStatus(input.ctx, input.companyId, row.id, "stale", ["pending", "approved"], { decidedBy: input.ask.answeredByUserId, decidedAt: new Date().toISOString() });
        return "the rule changed after this was asked, so it was not applied; ask again from the Campaigns page";
      }
      return null;
    },
    async apply(input) {
      const { ctx, companyId } = input;
      const id = auditIdOf(input);
      const stamp = { decidedBy: input.ask.answeredByUserId, decidedAt: new Date().toISOString() };
      if (input.decision === "decline") {
        await setStatus(ctx, companyId, id, "declined", ["pending"], stamp);
        return { detail: "The owner said no: the rule stays as it is." };
      }
      // Claim it first (a second delivery finds it approved and applies the same thing again: idempotent).
      if (!(await setStatus(ctx, companyId, id, "approved", ["pending", "approved"], stamp))) throw new Error("the request is no longer pending");
      const row = (await auditRow(ctx, companyId, id))!;
      if (row.change.kind === "gate") {
        const saved = await savePreferences(ctx, { companyId, actor: { type: "user", userId: input.ask.answeredByUserId } }, campaignsPreferences, { emailBasisGate: parseEmailBasisGate(row.change.to) });
        if (!saved.ok) throw new Error(saved.error);
      } else {
        const regime = row.change.regime === "default" ? null : (row.change.regime as OutreachRegime);
        await writeRule(ctx, companyId, String(row.change.country), regime, row.actor);
      }
      await setStatus(ctx, companyId, id, "applied", ["approved"], {});
      return { detail: `${describe(row.change as { kind: string; country?: string; from: string; to: string })}: applied after the owner's yes.` };
    },
    async verify(input) {
      const row = await auditRow(input.ctx, input.companyId, auditIdOf(input));
      if (!row) return { ok: false, detail: "the request row is gone" };
      if (input.decision === "decline") return row.status === "declined";
      if (row.status !== "applied") return { ok: false, detail: `the request is ${row.status}` };
      if (row.change.kind === "gate") return (await readEmailBasisGate(input.ctx, input.companyId, { strict: true })) === row.change.to;
      return regimeFor(String(row.change.country), await readRegimeOverrides(input.ctx, input.companyId)) === row.change.to;
    },
  };
}

// ---------------------------------------------------------------------------
// The warn report (S6: unknown, never 0)
// ---------------------------------------------------------------------------

/**
 * Under `warn`: per running campaign, how many of its running people `enforce` would leave out. Null for a campaign
 * whose people or rules could not be read. Empty when the gate is not `warn` or could not be read.
 */
export async function gateWarnReport(ctx: PluginContext, companyId: string, campaigns: ReadonlyArray<Pick<CampaignDraft, "id" | "status" | "clientKind" | "clientRef">>): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  const gate = await readEmailBasisGate(ctx, companyId, { strict: true }).catch(() => null);
  if (gate !== "warn") return out;
  for (const campaign of campaigns) {
    if (campaign.status !== "active") continue;
    try {
      const rows = await ctx.db.query<{ contact_id: string }>(
        `SELECT contact_id FROM ${table(ctx, "campaign_enrollments")} WHERE company_id = $1 AND campaign_id = $2 AND status = 'running'`,
        [companyId, campaign.id],
      );
      const verdicts = await basisVerdicts(ctx, companyId, rows.map((r) => r.contact_id), campaignSenderKey(campaign));
      out.set(campaign.id, [...verdicts.values()].filter((v) => !v.allowed).length);
    } catch (error) {
      ctx.logger.info("Warn report: a read failed; the count shows unknown", { companyId, campaignId: campaign.id, error: error instanceof Error ? error.message : String(error) });
      out.set(campaign.id, null);
    }
  }
  return out;
}
