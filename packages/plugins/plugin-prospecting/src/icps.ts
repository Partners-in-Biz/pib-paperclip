/**
 * The ICP store (W1-12, plan PAR-20807 section 5.1). An ICP is the profile a source run and the scorer work against.
 *
 * - No version rows and no separate ICP approval: the first tranche approval approves the criteria. W1-21 stores the
 *   criteria and `criteriaHash` in the approval and refuses it when the hash changed since the tranche was built.
 * - `criteriaHash` is a sha256 over the criteria only (not name, status or scope). Lists are trimmed, de-duplicated and
 *   sorted first, so a save that changes nothing, or only the order or the case of a country code, keeps the hash.
 * - `markets` and `excludedCountries` only list countries. They never widen the legal gate (`outreach_rules` in
 *   Campaigns decides per country); nothing here reads or writes it.
 * - Text is data: it is stored and returned as given (trimmed, length capped), never interpreted.
 */
import { createHash, randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { NAMESPACE } from "./namespace.js";

export const ICP_STATUSES = ["draft", "active", "retired"] as const;
export type IcpStatus = (typeof ICP_STATUSES)[number];

export const MAX_NAME = 200;
export const MAX_TEXT = 2000;
export const MAX_ITEM = 500;
export const MAX_LIST = 50;

const SCOPE = /^(own|company:[^\s]{1,100})$/;
/** Control characters (NUL included, which Postgres refuses) are dropped; tab and newline stay. */
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const COUNTRY = /^[A-Z]{2}$/;

export interface IcpCriteria {
  useCase: string | null;
  pain: string | null;
  decisionMaker: string | null;
  positive: string[];
  negative: string[];
  exampleClients: string[];
  keywords: string[];
  markets: string[];
  excludedCountries: string[];
  sizeBands: string[];
}

export interface Icp extends IcpCriteria {
  id: string;
  companyId: string;
  scope: string;
  name: string;
  status: IcpStatus;
  criteriaHash: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export class IcpError extends Error {}

const LIST_FIELDS = ["positive", "negative", "exampleClients", "keywords", "markets", "excludedCountries", "sizeBands"] as const;
const TEXT_FIELDS = ["useCase", "pain", "decisionMaker"] as const;

function text(value: unknown, field: string, max: number): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new IcpError(`${field} must be text`);
  const v = value.replace(CONTROL, "").trim();
  if (v.length > max) throw new IcpError(`${field} is longer than ${max} characters`);
  return v || null;
}

function list(value: unknown, field: string, country = false): string[] {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) throw new IcpError(`${field} must be a list`);
  const out = new Set<string>();
  for (const raw of value) {
    if (typeof raw !== "string") throw new IcpError(`${field} must hold text only`);
    let v = raw.replace(CONTROL, "").trim();
    if (!v) continue;
    if (country) {
      v = v.toUpperCase();
      if (!COUNTRY.test(v)) throw new IcpError(`${field} lists two-letter country codes only (got "${raw.slice(0, 20)}")`);
    } else if (v.length > MAX_ITEM) throw new IcpError(`${field} has an entry longer than ${MAX_ITEM} characters`);
    out.add(v);
  }
  if (out.size > MAX_LIST) throw new IcpError(`${field} holds more than ${MAX_LIST} entries`);
  return [...out].sort();
}

/** The criteria of a call, normalised. Only the fields present are returned (for an update). */
export function parseCriteria(input: Record<string, unknown>): Partial<IcpCriteria> {
  const out: Partial<IcpCriteria> = {};
  for (const f of TEXT_FIELDS) if (f in input) out[f] = text(input[f], f, MAX_TEXT);
  for (const f of LIST_FIELDS) if (f in input) out[f] = list(input[f], f, f === "markets" || f === "excludedCountries");
  return out;
}

const EMPTY: IcpCriteria = { useCase: null, pain: null, decisionMaker: null, positive: [], negative: [], exampleClients: [], keywords: [], markets: [], excludedCountries: [], sizeBands: [] };

/** Stable over the criteria: fixed key order, normalised lists. A change to any criterion changes it; nothing else does. */
export function criteriaHash(criteria: IcpCriteria): string {
  const canonical = JSON.stringify([
    criteria.useCase, criteria.pain, criteria.decisionMaker, criteria.positive, criteria.negative,
    criteria.exampleClients, criteria.keywords, criteria.markets, criteria.excludedCountries, criteria.sizeBands,
  ]);
  return createHash("sha256").update(canonical).digest("hex");
}

export function parseScope(value: unknown): string {
  if (value === undefined || value === null || value === "") return "own";
  if (typeof value !== "string" || !SCOPE.test(value.trim())) throw new IcpError('scope is "own" or "company:<brand id>"');
  return value.trim();
}

function parseStatus(value: unknown): IcpStatus {
  if (typeof value !== "string" || !(ICP_STATUSES as readonly string[]).includes(value)) throw new IcpError(`status is one of ${ICP_STATUSES.join(", ")}`);
  return value as IcpStatus;
}

function parseName(value: unknown): string {
  const v = text(value, "name", MAX_NAME);
  if (!v) throw new IcpError("name is required");
  return v;
}

interface Row {
  id: string; company_id: string; scope: string; name: string; status: IcpStatus; use_case: string | null; pain: string | null;
  decision_maker: string | null; positive: string[]; negative: string[]; example_clients: string[]; keywords: string[]; markets: string[];
  excluded_countries: string[]; size_bands: string[]; criteria_hash: string | null; created_by: string; created_at: string | Date; updated_at: string | Date;
}

const iso = (v: string | Date) => (v instanceof Date ? v.toISOString() : new Date(v).toISOString());

function fromRow(r: Row): Icp {
  const criteria: IcpCriteria = {
    useCase: r.use_case, pain: r.pain, decisionMaker: r.decision_maker, positive: r.positive ?? [], negative: r.negative ?? [],
    exampleClients: r.example_clients ?? [], keywords: r.keywords ?? [], markets: r.markets ?? [], excludedCountries: r.excluded_countries ?? [], sizeBands: r.size_bands ?? [],
  };
  // Recomputed on read: the answer is right even for a row written before the hash was kept.
  return { id: r.id, companyId: r.company_id, scope: r.scope, name: r.name, status: r.status, ...criteria, criteriaHash: criteriaHash(criteria), createdBy: r.created_by, createdAt: iso(r.created_at), updatedAt: iso(r.updated_at) };
}

const COLUMNS = `id, company_id, scope, name, status, use_case, pain, decision_maker, positive, negative, example_clients, keywords, markets, excluded_countries, size_bands, criteria_hash, created_by, created_at, updated_at`;
const json = (v: unknown) => JSON.stringify(v);

export async function createIcp(ctx: PluginContext, companyId: string, actor: string, input: Record<string, unknown>): Promise<Icp> {
  const criteria: IcpCriteria = { ...EMPTY, ...parseCriteria(input) };
  const scope = parseScope(input.scope);
  const status = "status" in input ? parseStatus(input.status) : "draft";
  const name = parseName(input.name);
  const id = randomUUID();
  const hash = criteriaHash(criteria);
  await ctx.db.execute(
    `INSERT INTO ${NAMESPACE}.icps (id, company_id, scope, name, status, use_case, pain, decision_maker, positive, negative, example_clients, keywords, markets, excluded_countries, size_bands, criteria_hash, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11::jsonb, $12::jsonb, $13::jsonb, $14::jsonb, $15::jsonb, $16, $17)`,
    [id, companyId, scope, name, status, criteria.useCase, criteria.pain, criteria.decisionMaker, json(criteria.positive), json(criteria.negative), json(criteria.exampleClients), json(criteria.keywords), json(criteria.markets), json(criteria.excludedCountries), json(criteria.sizeBands), hash, actor],
  );
  return (await getIcp(ctx, companyId, id)) as Icp;
}

export async function getIcp(ctx: PluginContext, companyId: string, id: string): Promise<Icp | null> {
  if (typeof id !== "string" || !id) throw new IcpError("icpId is required");
  const rows = await ctx.db.query<Row>(`SELECT ${COLUMNS} FROM ${NAMESPACE}.icps WHERE company_id = $1 AND id = $2`, [companyId, id]);
  return rows[0] ? fromRow(rows[0]) : null;
}

/** Omitted fields stay. The scope never changes: an ICP belongs to one brand (or to the company) for good. */
export async function updateIcp(ctx: PluginContext, companyId: string, id: string, input: Record<string, unknown>): Promise<Icp | null> {
  if ("scope" in input) throw new IcpError("scope cannot change: create a new ICP for the other brand");
  const current = await getIcp(ctx, companyId, id);
  if (!current) return null;
  const patch = parseCriteria(input);
  const next: IcpCriteria = {
    useCase: current.useCase, pain: current.pain, decisionMaker: current.decisionMaker, positive: current.positive, negative: current.negative,
    exampleClients: current.exampleClients, keywords: current.keywords, markets: current.markets, excludedCountries: current.excludedCountries, sizeBands: current.sizeBands,
    ...patch,
  };
  const name = "name" in input ? parseName(input.name) : current.name;
  const status = "status" in input ? parseStatus(input.status) : current.status;
  const { rowCount } = await ctx.db.execute(
    `UPDATE ${NAMESPACE}.icps SET name = $3, status = $4, use_case = $5, pain = $6, decision_maker = $7, positive = $8::jsonb, negative = $9::jsonb,
       example_clients = $10::jsonb, keywords = $11::jsonb, markets = $12::jsonb, excluded_countries = $13::jsonb, size_bands = $14::jsonb, criteria_hash = $15,
       updated_at = now()
     WHERE company_id = $1 AND id = $2`,
    [companyId, id, name, status, next.useCase, next.pain, next.decisionMaker, json(next.positive), json(next.negative), json(next.exampleClients), json(next.keywords), json(next.markets), json(next.excludedCountries), json(next.sizeBands), criteriaHash(next)],
  );
  return rowCount ? getIcp(ctx, companyId, id) : null;
}

export async function listIcps(ctx: PluginContext, companyId: string, filter: { scope?: unknown; status?: unknown }): Promise<Icp[]> {
  const where = ["company_id = $1"];
  const params: unknown[] = [companyId];
  if (filter.scope !== undefined && filter.scope !== null && filter.scope !== "") {
    params.push(parseScope(filter.scope));
    where.push(`scope = $${params.length}`);
  }
  if (filter.status !== undefined && filter.status !== null && filter.status !== "") {
    params.push(parseStatus(filter.status));
    where.push(`status = $${params.length}`);
  }
  const rows = await ctx.db.query<Row>(`SELECT ${COLUMNS} FROM ${NAMESPACE}.icps WHERE ${where.join(" AND ")} ORDER BY created_at, id LIMIT 200`, params);
  return rows.map(fromRow);
}
