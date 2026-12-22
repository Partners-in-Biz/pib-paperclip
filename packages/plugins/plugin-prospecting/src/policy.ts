/**
 * Source policy (G1, W2-06, PAR-21557; plan PAR-20807 17.2 and PAR-21470 17.12). Every native fetch asks `assertSourceAllowed`
 * first, and nothing fetches without it. The rule is default deny:
 *
 * - A source with no global row is refused (`unknown_source`). A company row cannot create a source.
 * - A `refused` source is refused, global or company.
 * - A company row only narrows a global row. The effective status is the lower of the two (allowed > limited > refused), the
 *   interval the longer, the page cap the lower, the stored fields the intersection. A company row that says `allowed` over a
 *   `refused` global row is refused, at write and again at read.
 * - `terms_checked_on` missing, in the future or older than 180 days is refused until a person re-checks the terms. A company
 *   row with its own date is that company owner re-check; without one the global date applies.
 * - The read throws, so refused: a policy that cannot be read is `policy_unreadable`, never an empty list or an allow.
 *
 * Global rows (company_id NULL) come from migration 004 and are never written here. A company row is written only through
 * `setSourcePolicy`, which the worker offers to a signed-in person only, and writes one `source_policy_audit` row per write.
 */
import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { NAMESPACE } from "./namespace.js";

export const TERMS_MAX_AGE_DAYS = 180;
export type PolicyStatus = "allowed" | "limited" | "refused";
export type RefusalCode = "invalid_key" | "unknown_source" | "refused" | "terms_unchecked" | "terms_stale" | "policy_unreadable";

const RANK: Record<PolicyStatus, number> = { refused: 0, limited: 1, allowed: 2 };
const KEY = /^[a-z0-9_:-]{1,80}$/;
const FIELD = /^[a-z0-9_]{1,40}$/;
const DAY = 86_400_000;

export class SourceRefusedError extends Error {
  constructor(readonly code: RefusalCode, readonly sourceKey: string, message: string) {
    super(message);
    this.name = "SourceRefusedError";
  }
}

/** A person-facing refusal of a policy write (bad input, or a widening). Nothing was written. */
export class PolicyWriteError extends Error {}

export interface PolicyRow {
  id: string;
  company_id: string | null;
  source_key: string;
  status: string;
  min_interval_ms: number | null;
  max_pages: number | null;
  may_store_fields: unknown;
  terms_checked_on: string | null;
  checked_by: string | null;
  notes: string | null;
}

export interface EffectivePolicy {
  sourceKey: string;
  status: PolicyStatus;
  /** True for `allowed` and `limited` with fresh terms. */
  allowed: boolean;
  code: RefusalCode | null;
  reason: string;
  minIntervalMs: number | null;
  maxPages: number | null;
  mayStoreFields: string[];
  termsCheckedOn: string | null;
  termsAgeDays: number | null;
  hasCompanyRow: boolean;
  /** The global row's status: the widest a company row may choose. */
  globalStatus: PolicyStatus;
}

const COLUMNS = `id, company_id, source_key, status, min_interval_ms, max_pages, may_store_fields, to_char(terms_checked_on, 'YYYY-MM-DD') AS terms_checked_on, checked_by, notes`;

const asStatus = (value: unknown): PolicyStatus => (value === "allowed" || value === "limited" ? value : "refused");
const fieldsOf = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);
const dayNumber = (iso: string): number | null => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const d = new Date(t);
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]) ? Math.floor(t / DAY) : null;
};
const today = (now: Date): number => Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) / DAY);

/** Normalises a source key; null when it cannot be a key. */
export function normaliseSourceKey(value: unknown): string | null {
  const key = typeof value === "string" ? value.trim().toLowerCase() : "";
  return KEY.test(key) ? key : null;
}

/** Pure: the effective policy of one source from its global row and the company's own row. Default deny. */
export function resolvePolicy(sourceKey: string, global: PolicyRow | null, company: PolicyRow | null, now: Date = new Date()): EffectivePolicy {
  const base = { sourceKey, minIntervalMs: null, maxPages: null, mayStoreFields: [] as string[], termsCheckedOn: null, termsAgeDays: null, hasCompanyRow: company !== null, globalStatus: asStatus(global?.status) };
  const refuse = (code: RefusalCode, reason: string, extra: Partial<EffectivePolicy> = {}): EffectivePolicy => ({ ...base, status: "refused", allowed: false, code, reason, ...extra });
  if (!global) return refuse("unknown_source", "No policy row for this source: an unknown source is refused.");
  const status = company ? (RANK[asStatus(company.status)] < RANK[asStatus(global.status)] ? asStatus(company.status) : asStatus(global.status)) : asStatus(global.status);
  const intervals = [global.min_interval_ms, company?.min_interval_ms].filter((v): v is number => typeof v === "number");
  const pages = [global.max_pages, company?.max_pages].filter((v): v is number => typeof v === "number");
  const globalFields = fieldsOf(global.may_store_fields);
  const mayStoreFields = company ? globalFields.filter((f) => fieldsOf(company.may_store_fields).includes(f)) : globalFields;
  const limits = { minIntervalMs: intervals.length ? Math.max(...intervals) : null, maxPages: pages.length ? Math.min(...pages) : null, mayStoreFields };
  const termsCheckedOn = company?.terms_checked_on ?? global.terms_checked_on ?? null;
  const checked = termsCheckedOn ? dayNumber(termsCheckedOn) : null;
  const age = checked === null ? null : today(now) - checked;
  const common = { ...limits, termsCheckedOn, termsAgeDays: age };
  if (status === "refused") return refuse("refused", "This source is refused.", common);
  if (age === null || age < 0) return refuse("terms_unchecked", "The terms of this source have not been checked: a person must confirm them.", { ...common, status });
  if (age > TERMS_MAX_AGE_DAYS) return refuse("terms_stale", `The terms were checked ${age} days ago (limit ${TERMS_MAX_AGE_DAYS}): a person must check them again.`, { ...common, status });
  return { ...base, ...common, status, allowed: true, code: null, reason: status === "limited" ? "Allowed within the stated limits." : "Allowed." };
}

async function readRows(ctx: PluginContext, companyId: string, sourceKey?: string): Promise<PolicyRow[]> {
  try {
    return await ctx.db.query<PolicyRow>(
      `SELECT ${COLUMNS} FROM ${NAMESPACE}.source_policies WHERE (company_id IS NULL OR company_id = $1)${sourceKey ? " AND source_key = $2" : ""} ORDER BY source_key`,
      sourceKey ? [companyId, sourceKey] : [companyId],
    );
  } catch (error) {
    throw new SourceRefusedError("policy_unreadable", sourceKey ?? "*", `The source policy could not be read, so it is refused: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const split = (rows: PolicyRow[]) => ({ global: rows.find((r) => r.company_id === null) ?? null, company: rows.find((r) => r.company_id !== null) ?? null });

/** The effective policy of one source. Never throws for a refusal (it is the answer); throws `policy_unreadable` when the read fails. */
export async function checkSourcePolicy(ctx: PluginContext, companyId: string, rawKey: unknown, now: Date = new Date()): Promise<EffectivePolicy> {
  const key = normaliseSourceKey(rawKey);
  if (!key) return resolvePolicy(String(rawKey ?? "").slice(0, 80), null, null, now);
  const rows = await readRows(ctx, companyId, key);
  const { global, company } = split(rows);
  return resolvePolicy(key, global, company, now);
}

/** The one gate every native fetch passes. Returns the policy when the source may be used, otherwise throws `SourceRefusedError`. */
export async function assertSourceAllowed(ctx: PluginContext, companyId: string, rawKey: unknown, now: Date = new Date()): Promise<EffectivePolicy> {
  const policy = await checkSourcePolicy(ctx, companyId, rawKey, now);
  if (!policy.allowed) throw new SourceRefusedError(policy.code ?? "refused", policy.sourceKey, `Source ${policy.sourceKey || "(none)"} is refused: ${policy.reason}`);
  return policy;
}

/** Every source with a global row (and any company row), effective for this company. Throws `policy_unreadable`, never returns a partial list. */
export async function listSourcePolicies(ctx: PluginContext, companyId: string, now: Date = new Date()): Promise<EffectivePolicy[]> {
  const rows = await readRows(ctx, companyId);
  const keys = [...new Set(rows.map((r) => r.source_key))].sort();
  return keys.map((key) => {
    const { global, company } = split(rows.filter((r) => r.source_key === key));
    return resolvePolicy(key, global, company, now);
  });
}

export interface SetPolicyInput {
  sourceKey?: unknown;
  status?: unknown;
  minIntervalMs?: unknown;
  maxPages?: unknown;
  mayStoreFields?: unknown;
  termsCheckedOn?: unknown;
  notes?: unknown;
}

const summary = (row: PolicyRow | null) => (row ? { status: row.status, minIntervalMs: row.min_interval_ms, maxPages: row.max_pages, mayStoreFields: fieldsOf(row.may_store_fields), termsCheckedOn: row.terms_checked_on, notes: row.notes } : null);
const optInt = (value: unknown, name: string): number | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > 2_000_000_000) throw new PolicyWriteError(`${name} must be a whole number of 0 or more.`);
  return value;
};

/**
 * Writes this company's row for a source (a signed-in person only; the worker checks that). The row can only narrow the
 * global row: a wider status, a shorter interval, more pages or a field the global row does not allow is refused and
 * nothing is written. One audit row per write.
 */
export async function setSourcePolicy(ctx: PluginContext, companyId: string, actor: string, input: SetPolicyInput, now: Date = new Date()): Promise<{ policy: EffectivePolicy; auditId: string }> {
  const key = normaliseSourceKey(input.sourceKey);
  if (!key) throw new PolicyWriteError("sourceKey is required: lower-case letters, digits, underscore, colon or dash.");
  if (input.status !== "allowed" && input.status !== "limited" && input.status !== "refused") throw new PolicyWriteError("status must be allowed, limited or refused.");
  const status: PolicyStatus = input.status;
  let rows: PolicyRow[];
  try {
    rows = await readRows(ctx, companyId, key);
  } catch (error) {
    throw new PolicyWriteError(error instanceof Error ? error.message : "The source policy could not be read, so nothing was written.");
  }
  const { global, company } = split(rows);
  if (!global) throw new PolicyWriteError(`Unknown source ${key}: a company cannot add a source.`);
  if (RANK[status] > RANK[asStatus(global.status)]) throw new PolicyWriteError(`A company row can only narrow the global row: ${key} is ${asStatus(global.status)}, so ${status} is refused.`);
  const minIntervalMs = optInt(input.minIntervalMs, "minIntervalMs");
  if (minIntervalMs !== null && global.min_interval_ms !== null && minIntervalMs < global.min_interval_ms) throw new PolicyWriteError(`minIntervalMs cannot be below the global ${global.min_interval_ms}.`);
  const maxPages = optInt(input.maxPages, "maxPages");
  if (maxPages !== null && global.max_pages !== null && maxPages > global.max_pages) throw new PolicyWriteError(`maxPages cannot be above the global ${global.max_pages}.`);
  const globalFields = fieldsOf(global.may_store_fields);
  let fields = globalFields;
  if (input.mayStoreFields !== undefined) {
    if (!Array.isArray(input.mayStoreFields) || input.mayStoreFields.some((f) => typeof f !== "string" || !FIELD.test(f))) throw new PolicyWriteError("mayStoreFields must be a list of field names.");
    fields = [...new Set(input.mayStoreFields as string[])];
    const extra = fields.filter((f) => !globalFields.includes(f));
    if (extra.length) throw new PolicyWriteError(`mayStoreFields cannot add ${extra.join(", ")}: the global row does not allow it.`);
  }
  let termsCheckedOn: string | null = company?.terms_checked_on ?? null;
  if (input.termsCheckedOn !== undefined) {
    const day = typeof input.termsCheckedOn === "string" ? dayNumber(input.termsCheckedOn) : null;
    if (day === null || day > today(now)) throw new PolicyWriteError("termsCheckedOn must be a real date (YYYY-MM-DD), not in the future.");
    termsCheckedOn = input.termsCheckedOn as string;
  }
  const notes = typeof input.notes === "string" ? input.notes.trim().slice(0, 500) || null : company?.notes ?? null;

  const next: PolicyRow = { id: company?.id ?? `${companyId}:${key}`, company_id: companyId, source_key: key, status, min_interval_ms: minIntervalMs, max_pages: maxPages, may_store_fields: fields, terms_checked_on: termsCheckedOn, checked_by: actor, notes };
  const auditId = randomUUID();
  // The audit row goes first: a write with no audit row never exists. If the write then fails, the audit row is removed again.
  await ctx.db.execute(
    `INSERT INTO ${NAMESPACE}.source_policy_audit (id, company_id, source_key, actor, before, after) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)`,
    [auditId, companyId, key, actor, company ? JSON.stringify(summary(company)) : null, JSON.stringify(summary(next))],
  );
  try {
    await ctx.db.execute(
      `INSERT INTO ${NAMESPACE}.source_policies (id, company_id, source_key, status, min_interval_ms, max_pages, may_store_fields, terms_checked_on, checked_by, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::date, $9, $10)
       ON CONFLICT ((coalesce(company_id, '')), source_key) DO UPDATE SET status = EXCLUDED.status, min_interval_ms = EXCLUDED.min_interval_ms, max_pages = EXCLUDED.max_pages,
         may_store_fields = EXCLUDED.may_store_fields, terms_checked_on = EXCLUDED.terms_checked_on, checked_by = EXCLUDED.checked_by, notes = EXCLUDED.notes, updated_at = now()`,
      [next.id, companyId, key, status, minIntervalMs, maxPages, JSON.stringify(fields), termsCheckedOn, actor, notes],
    );
  } catch (error) {
    await ctx.db.execute(`DELETE FROM ${NAMESPACE}.source_policy_audit WHERE id = $1`, [auditId]).catch(() => undefined);
    throw error;
  }
  return { policy: await checkSourcePolicy(ctx, companyId, key, now), auditId };
}
