/**
 * Data access for the social namespace.
 *
 * Host SQL guard rules (server/src/services/plugin-database.ts):
 * - every table is written as `${namespace}.table`;
 * - one statement per call;
 * - `query` is SELECT/WITH only and never contains the words
 *   insert/update/delete/alter/create/drop/truncate outside string literals;
 * - `execute` is INSERT/UPDATE/DELETE into the namespace only;
 * - JS arrays must never be passed as params (the host spreads them into
 *   `(a, b)`), so arrays travel as JSON and are expanded in SQL.
 */
import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { clientWhere, textArrayParam, type ClientScope } from "@partnersinbiz/pib-plugin-kit";
import type { DestinationStatus, PlatformOverride, PostStatus, SocialPlatform } from "./platforms.js";

/** SQL fragment turning a JSON-array param (`JSON.stringify(list)`) into text[]. */
export { textArrayParam };

export function table(ctx: PluginContext, name: string): string {
  if (!/^plugin_[a-z0-9_]+$/.test(ctx.db.namespace) || !/^[a-z_]+$/.test(name)) throw new Error("Unsafe identifier");
  return `${ctx.db.namespace}.${name}`;
}

export function iso(value: unknown): string | null {
  if (value == null || value === "") return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString();
}

function json<T>(value: unknown, fallback: T): T {
  if (value == null) return fallback;
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return value as T;
}

/**
 * `AND <scope filter>` for a query whose params already hold `params`.
 * `undefined` scope means no filter (jobs); `null` is own work.
 */
function scopeClause(scope: ClientScope | undefined, params: unknown[], alias = ""): string {
  if (scope === undefined) return "";
  const w = clientWhere(scope, params.length + 1, alias);
  params.push(...w.params);
  return ` AND ${w.sql}`;
}

/**
 * Personal scope filter: `AND scope='personal' AND owner_user_id=$N`.
 * Used for personal data queries when viewer is a user actor.
 */
export function personalScopeClause(viewerUserId: string | null, params: unknown[], alias = ""): string {
  if (!viewerUserId) return "";
  const pre = alias ? `${alias}.` : "";
  params.push(viewerUserId);
  return ` AND ${pre}scope = 'personal' AND ${pre}owner_user_id = $${params.length}`;
}

/**
 * Org-only filter: `AND scope='org'` (exclude personal).
 * Used for company/agent views to prevent personal data leakage.
 */
function orgOnlyClause(alias = ""): string {
  const pre = alias ? `${alias}.` : "";
  return ` AND ${pre}scope = 'org'`;
}

function num(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// ── Accounts ────────────────────────────────────────────────────────────────

export interface AccountRow {
  id: string;
  company_id: string;
  platform: string;
  scope: "org" | "personal";
  owner_user_id: string | null;
  status: string;
  secret_ref: string | null;
  display_name: string;
  external_id: string | null;
  handle: string | null;
  avatar_url: string | null;
  token_enc: string | null;
  refresh_token_enc: string | null;
  token_expires_at: unknown;
  scopes: unknown;
  client_kind: string | null;
  client_ref: string | null;
  client_name: string | null;
  last_error: string | null;
  meta: unknown;
  key_version: number | null;
  created_by_user_id: string | null;
  reconnect_issue_id: string | null;
  last_refreshed_at: unknown;
  /** No API link: a person posts for this account by hand (`isManual`). It never holds a token. */
  manual: boolean;
  created_at: unknown;
  updated_at: unknown;
}

/** A manual account: posts to it wait for a person, who posts them by hand from the post page. */
export function isManual(row: Pick<AccountRow, "manual">): boolean {
  return row.manual === true;
}

/** Usable as a destination: a live token, or a manual account that is not switched off. */
export function accountUsable(row: Pick<AccountRow, "manual" | "token_enc" | "status">): boolean {
  if (row.status === "disabled") return false;
  return isManual(row) || Boolean(row.token_enc);
}

const ACCOUNT_COLS = [
  "id", "company_id", "platform", "scope", "owner_user_id", "status", "secret_ref", "display_name", "external_id", "handle",
  "avatar_url", "token_enc", "refresh_token_enc", "token_expires_at", "scopes", "client_kind", "client_ref", "client_name", "last_error", "meta",
  "key_version", "created_by_user_id", "reconnect_issue_id", "last_refreshed_at", "manual", "created_at", "updated_at",
].join(", ");

export function accountMeta(row: AccountRow): Record<string, unknown> {
  const meta = json<Record<string, unknown>>(row.meta, {});
  return meta && typeof meta === "object" && !Array.isArray(meta) ? meta : {};
}

/** Accounts of a company; pass a scope to keep only own work (null) or one client. Excludes personal accounts. */
export async function listAccounts(ctx: PluginContext, companyId: string, scope?: ClientScope): Promise<AccountRow[]> {
  const params: unknown[] = [companyId];
  const where = scopeClause(scope, params);
  return ctx.db.query<AccountRow>(
    `SELECT ${ACCOUNT_COLS} FROM ${table(ctx, "accounts")} WHERE company_id = $1${where}${orgOnlyClause()} ORDER BY platform, display_name`,
    params,
  );
}

/** Personal accounts of a user. */
export async function listPersonalAccounts(ctx: PluginContext, companyId: string, viewerUserId: string): Promise<AccountRow[]> {
  const params: unknown[] = [companyId];
  const personalFilter = personalScopeClause(viewerUserId, params);
  return ctx.db.query<AccountRow>(
    `SELECT ${ACCOUNT_COLS} FROM ${table(ctx, "accounts")} WHERE company_id = $1${personalFilter} ORDER BY platform, display_name`,
    params,
  );
}

/** Unfiltered by owner/scope; callers must go through requireAccount or visibility helpers. */
export async function getAccountsByIds(ctx: PluginContext, companyId: string, ids: string[]): Promise<AccountRow[]> {
  if (ids.length === 0) return [];
  return ctx.db.query<AccountRow>(
    `SELECT ${ACCOUNT_COLS} FROM ${table(ctx, "accounts")} WHERE company_id = $1 AND id = ANY(${textArrayParam(2)})`,
    [companyId, JSON.stringify(ids)],
  );
}

/** Unfiltered by owner/scope; callers must go through requireAccount or visibility helpers. */
export async function getAccount(ctx: PluginContext, companyId: string, id: string): Promise<AccountRow | null> {
  const rows = await ctx.db.query<AccountRow>(
    `SELECT ${ACCOUNT_COLS} FROM ${table(ctx, "accounts")} WHERE id = $1 AND company_id = $2 LIMIT 1`,
    [id, companyId],
  );
  return rows[0] ?? null;
}

export async function findAccountByExternal(
  ctx: PluginContext,
  companyId: string,
  platform: string,
  externalId: string,
  /** The space the account is being saved in. The same login can be a company account AND a personal one: they are separate rows. */
  space?: { scope: "org" | "personal"; ownerUserId: string | null },
): Promise<AccountRow | null> {
  const params: unknown[] = [companyId, platform, externalId];
  let spaceFilter = "";
  if (space) {
    params.push(space.scope);
    spaceFilter = ` AND scope = $${params.length}`;
    if (space.scope === "personal") {
      params.push(space.ownerUserId);
      spaceFilter += ` AND owner_user_id = $${params.length}`;
    }
  }
  const rows = await ctx.db.query<AccountRow>(
    `SELECT ${ACCOUNT_COLS} FROM ${table(ctx, "accounts")}
      WHERE company_id = $1 AND platform = $2 AND external_id = $3${spaceFilter}
      ORDER BY created_at LIMIT 1`,
    params,
  );
  return rows[0] ?? null;
}

/** Company ids with accounts that hold tokens (job fan-out). */
export async function companiesWithAccounts(ctx: PluginContext): Promise<string[]> {
  const rows = await ctx.db.query<{ company_id: string }>(
    `SELECT DISTINCT company_id FROM ${table(ctx, "accounts")} WHERE token_enc IS NOT NULL`,
  );
  return rows.map((row) => row.company_id);
}

/** Accounts whose tokens expire before `horizonIso` (refresh job). */
export async function accountsExpiringBefore(ctx: PluginContext, companyId: string, horizonIso: string): Promise<AccountRow[]> {
  return ctx.db.query<AccountRow>(
    `SELECT ${ACCOUNT_COLS} FROM ${table(ctx, "accounts")}
      WHERE company_id = $1 AND token_enc IS NOT NULL AND status <> 'disabled'
        AND token_expires_at IS NOT NULL AND token_expires_at <= $2::timestamptz
      ORDER BY token_expires_at`,
    [companyId, horizonIso],
  );
}

/** Connected accounts that can still ask their platform for things, with a saved picture link. */
export async function accountsWithAvatar(ctx: PluginContext, companyId: string): Promise<AccountRow[]> {
  return ctx.db.query<AccountRow>(
    `SELECT ${ACCOUNT_COLS} FROM ${table(ctx, "accounts")}
      WHERE company_id = $1 AND token_enc IS NOT NULL AND status NOT IN ('disabled', 'needs_reconnect')
        AND avatar_url IS NOT NULL`,
    [companyId],
  );
}

export async function setAccountAvatar(ctx: PluginContext, id: string, avatarUrl: string | null): Promise<void> {
  await ctx.db.execute(`UPDATE ${table(ctx, "accounts")} SET avatar_url = $2, updated_at = now() WHERE id = $1`, [id, avatarUrl]);
}

export interface AccountWrite {
  company_id: string;
  platform: SocialPlatform;
  display_name: string;
  external_id: string;
  handle: string | null;
  avatar_url: string | null;
  token_enc: string;
  token_expires_at: string | null;
  scopes: string[];
  meta: Record<string, unknown>;
  key_version: number;
  scope: "org" | "personal";
  owner_user_id: string | null;
  client_kind: string | null;
  client_ref: string | null;
  client_name: string | null;
  created_by_user_id: string | null;
}

/**
 * Insert or refresh an account keyed by (company, platform, external id, scope, owner_user_id).
 * Keeps the row id stable across reconnects. The caller decides the scope
 * (flow.saveCandidate keeps it on reconnect and checks moves).
 */
export async function upsertAccount(ctx: PluginContext, input: AccountWrite): Promise<{ id: string; created: boolean }> {
  const existing = await findAccountByExternal(ctx, input.company_id, input.platform, input.external_id, { scope: input.scope, ownerUserId: input.owner_user_id });
  if (existing) {
    await ctx.db.execute(
      `UPDATE ${table(ctx, "accounts")}
          SET display_name = $2, handle = $3, avatar_url = $4, token_enc = $5, refresh_token_enc = NULL,
              token_expires_at = $6::timestamptz, scopes = $7::jsonb, meta = $8::jsonb, key_version = $9,
              scope = $10, owner_user_id = $11,
              client_kind = $12, client_ref = $13, client_name = $14,
              status = 'connected', last_error = NULL, reconnect_issue_id = NULL, refresh_lock_until = NULL,
              last_refreshed_at = now(), updated_at = now()
        WHERE id = $1`,
      [
        existing.id, input.display_name, input.handle, input.avatar_url, input.token_enc, input.token_expires_at,
        JSON.stringify(input.scopes), JSON.stringify({ ...accountMeta(existing), ...input.meta }), input.key_version,
        input.scope, input.owner_user_id,
        input.client_kind, input.client_ref, input.client_name,
      ],
    );
    return { id: existing.id, created: false };
  }
  const id = randomUUID();
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "accounts")}
      (id, company_id, platform, scope, owner_user_id, status, secret_ref, display_name, external_id, handle, avatar_url,
       token_enc, refresh_token_enc, token_expires_at, scopes, meta, key_version, client_kind, client_ref, client_name,
       created_by_user_id, last_refreshed_at)
     VALUES ($1, $2, $3, $4, $5, 'connected', NULL, $6, $7, $8, $9, $10, NULL, $11::timestamptz, $12::jsonb, $13::jsonb, $14, $15, $16, $17, $18, now())`,
    [
      id, input.company_id, input.platform, input.scope, input.owner_user_id, input.display_name, input.external_id, input.handle, input.avatar_url, input.token_enc,
      input.token_expires_at, JSON.stringify(input.scopes), JSON.stringify(input.meta), input.key_version, input.client_kind,
      input.client_ref, input.client_name, input.created_by_user_id,
    ],
  );
  return { id, created: true };
}

export interface ManualAccountWrite {
  company_id: string;
  platform: SocialPlatform;
  display_name: string;
  external_id: string;
  handle: string;
  meta: Record<string, unknown>;
  scope: "org" | "personal";
  owner_user_id: string | null;
  client_kind: string | null;
  client_ref: string | null;
  client_name: string | null;
  created_by_user_id: string | null;
}

/**
 * Add a manual account (no token). `secret_ref = 'manual'` is a second marker beside the `manual` column: code from
 * before 0.11.0 deletes a row with neither a token nor a secret ref, so a rolled-back deploy leaves these rows alone.
 */
export async function insertManualAccount(ctx: PluginContext, input: ManualAccountWrite): Promise<{ id: string }> {
  const id = randomUUID();
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "accounts")}
      (id, company_id, platform, scope, owner_user_id, status, secret_ref, display_name, external_id, handle, avatar_url,
       token_enc, refresh_token_enc, token_expires_at, scopes, meta, key_version, client_kind, client_ref, client_name,
       created_by_user_id, manual)
     VALUES ($1, $2, $3, $4, $5, 'connected', 'manual', $6, $7, $8, NULL, NULL, NULL, NULL, '[]'::jsonb, $9::jsonb, NULL, $10, $11, $12, $13, true)`,
    [
      id, input.company_id, input.platform, input.scope, input.owner_user_id, input.display_name, input.external_id, input.handle,
      JSON.stringify(input.meta), input.client_kind, input.client_ref, input.client_name, input.created_by_user_id,
    ],
  );
  return { id };
}

/** Switch a manual account off (it has no token to remove). It can then be deleted like any disabled account. */
export async function disableManualAccount(ctx: PluginContext, companyId: string, id: string, note: string): Promise<number> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "accounts")} SET status = 'disabled', last_error = $3, updated_at = now()
      WHERE id = $1 AND company_id = $2 AND manual = true`,
    [id, companyId, note],
  );
  return result.rowCount;
}

export async function saveAccountToken(ctx: PluginContext, id: string, fields: {
  tokenEnc: string;
  keyVersion: number;
  expiresAt: string | null;
  status?: string;
  meta?: Record<string, unknown>;
}): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "accounts")}
        SET token_enc = $2, key_version = $3, token_expires_at = $4::timestamptz,
            status = COALESCE($5, status), meta = CASE WHEN $6::jsonb IS NULL THEN meta ELSE meta || $6::jsonb END,
            last_error = NULL, last_refreshed_at = now(), refresh_lock_until = NULL, updated_at = now()
      WHERE id = $1`,
    [id, fields.tokenEnc, fields.keyVersion, fields.expiresAt, fields.status ?? null, fields.meta ? JSON.stringify(fields.meta) : null],
  );
}

export async function setAccountState(ctx: PluginContext, id: string, fields: {
  status?: string;
  lastError?: string | null;
  reconnectIssueId?: string | null;
}): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "accounts")}
        SET status = COALESCE($2, status),
            last_error = CASE WHEN $3::boolean THEN $4 ELSE last_error END,
            reconnect_issue_id = CASE WHEN $5::boolean THEN $6 ELSE reconnect_issue_id END,
            updated_at = now()
      WHERE id = $1`,
    [
      id, fields.status ?? null,
      fields.lastError !== undefined, fields.lastError ?? null,
      fields.reconnectIssueId !== undefined, fields.reconnectIssueId ?? null,
    ],
  );
}

export async function updateAccountSettings(ctx: PluginContext, companyId: string, id: string, fields: {
  meta?: Record<string, unknown>;
  status?: string;
}): Promise<number> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "accounts")}
        SET meta = CASE WHEN $3::jsonb IS NULL THEN meta ELSE meta || $3::jsonb END,
            status = COALESCE($4, status),
            updated_at = now()
      WHERE id = $1 AND company_id = $2`,
    [id, companyId, fields.meta ? JSON.stringify(fields.meta) : null, fields.status ?? null],
  );
  return result.rowCount;
}

export interface ScopeWrite {
  client_kind: string | null;
  client_ref: string | null;
  client_name: string | null;
}

/** Move an account to another scope (own work or one client). */
export async function setAccountScope(ctx: PluginContext, companyId: string, id: string, scope: ScopeWrite): Promise<number> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "accounts")} SET client_kind = $3, client_ref = $4, client_name = $5, updated_at = now()
      WHERE id = $1 AND company_id = $2`,
    [id, companyId, scope.client_kind, scope.client_ref, scope.client_name],
  );
  return result.rowCount;
}

/** Inbox items follow the account they arrived on. */
export async function setInboxScopeForAccount(ctx: PluginContext, companyId: string, accountId: string, scope: ScopeWrite): Promise<number> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "inbox_items")} SET client_kind = $3, client_ref = $4, client_name = $5
      WHERE account_id = $1 AND company_id = $2`,
    [accountId, companyId, scope.client_kind, scope.client_ref, scope.client_name],
  );
  return result.rowCount;
}

/** Drop an account from RSS feeds outside `scope` (feeds only draft to accounts of their own scope). */
export async function detachAccountFromOtherFeeds(ctx: PluginContext, companyId: string, accountId: string, scope: ClientScope): Promise<number> {
  const params: unknown[] = [accountId, companyId];
  const w = clientWhere(scope, params.length + 1);
  params.push(...w.params);
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "rss_feeds")}
        SET account_ids = array_remove(account_ids, $1),
            account_id = CASE WHEN account_id = $1 THEN NULL ELSE account_id END
      WHERE company_id = $2 AND ($1 = ANY(account_ids) OR account_id = $1) AND NOT COALESCE((${w.sql}), false)`,
    params,
  );
  return result.rowCount;
}

/** Unpublished destinations of an account on posts outside `scope` (these block a move). */
export async function unpublishedDestinationsOutside(
  ctx: PluginContext,
  companyId: string,
  accountId: string,
  scope: ClientScope,
): Promise<Array<{ post_id: string; post_status: string; client_ref: string | null; client_name: string | null }>> {
  const params: unknown[] = [accountId, companyId];
  const w = clientWhere(scope, params.length + 1, "p");
  params.push(...w.params);
  return ctx.db.query(
    `SELECT p.id AS post_id, p.status AS post_status, p.client_ref, p.client_name
       FROM ${table(ctx, "destinations")} d
       JOIN ${table(ctx, "posts")} p ON p.id = d.post_id
      WHERE d.account_id = $1 AND d.company_id = $2 AND d.status IN ('pending', 'retrying', 'publishing', 'awaiting_manual')
        AND NOT COALESCE((${w.sql}), false)
      ORDER BY p.created_at DESC
      LIMIT 50`,
    params,
  );
}

/** Disconnect keeps the row (publish history) but drops the tokens. */
export async function disconnectAccount(ctx: PluginContext, companyId: string, id: string, note: string): Promise<number> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "accounts")}
        SET token_enc = NULL, refresh_token_enc = NULL, token_expires_at = NULL, status = 'disabled', last_error = $3,
            updated_at = now()
      WHERE id = $1 AND company_id = $2`,
    [id, companyId, note],
  );
  return result.rowCount;
}

/** SQL: the post (`post` = its table name or alias) has a destination that was not skipped. A stored `scheduled` without one publishes nothing (PAR-22500). */
export const hasDestinationSql = (ctx: PluginContext, post: string) => `EXISTS (SELECT 1 FROM ${table(ctx, "destinations")} pd WHERE pd.post_id = ${post}.id AND pd.status <> 'skipped')`;

/** SQL: the account (`accounts` row aliased `a`) has a published destination, so deleting it would cascade away a post's record. */
const HAS_PUBLISHED = (ctx: PluginContext, alias: string) =>
  `EXISTS (SELECT 1 FROM ${table(ctx, "destinations")} d WHERE d.account_id = ${alias}.id AND d.status = 'published')`;

/** How many destinations of this account are published (a post's record of what went out). */
export async function publishedDestinationCount(ctx: PluginContext, companyId: string, accountId: string): Promise<number> {
  const rows = await ctx.db.query<{ n: number | string }>(
    `SELECT count(*) AS n FROM ${table(ctx, "destinations")} WHERE company_id = $1 AND account_id = $2 AND status = 'published'`,
    [companyId, accountId],
  );
  return Number(rows[0]?.n ?? 0);
}

/**
 * Before accounts are deleted (`deletable`: SQL on `accounts` aliased `a`, `$1` = company): their destinations go by cascade. A
 * `scheduled` or `approved` post that would keep none goes back to `draft` with its time kept, and client links made for the old
 * set of accounts are closed, as `detach-destination` does (PAR-22500). It runs before the delete, so a failure in between leaves
 * a draft and never a scheduled post with nowhere to go.
 */
async function releasePostsOfAccounts(ctx: PluginContext, deletable: string, params: unknown[]): Promise<void> {
  const posts = table(ctx, "posts");
  const from = `${table(ctx, "destinations")} d JOIN ${table(ctx, "accounts")} a ON a.id = d.account_id`;
  await ctx.db.execute(
    `UPDATE ${table(ctx, "client_approvals")} SET status = 'superseded'
      WHERE company_id = $1 AND status = 'pending' AND post_id IN (SELECT d.post_id FROM ${from} WHERE ${deletable})`,
    params,
  );
  await ctx.db.execute(
    `UPDATE ${posts} SET status = 'draft', drafted_at = now(), updated_at = now()
      WHERE company_id = $1 AND status IN ('scheduled', 'approved')
        AND EXISTS (SELECT 1 FROM ${from} WHERE d.post_id = ${posts}.id AND ${deletable})
        AND NOT EXISTS (SELECT 1 FROM ${from} WHERE d.post_id = ${posts}.id AND d.status <> 'skipped' AND NOT (${deletable}))`,
    params,
  );
}

/**
 * Delete a disconnected account for good (a wrong account connected by mistake). Its inbox items, metrics and RSS feed links go; its
 * destinations on posts (and their scores) go by cascade, so the posts stay but no longer list it (a post left with none goes back to draft). Only a disabled row with no
 * published destination is removed: the cascade would erase what a post published there and its metrics (PAR-10115).
 */
export async function deleteDisabledAccount(ctx: PluginContext, companyId: string, id: string): Promise<number> {
  if ((await publishedDestinationCount(ctx, companyId, id)) > 0) return 0;
  await ctx.db.execute(`DELETE FROM ${table(ctx, "inbox_items")} WHERE company_id = $1 AND account_id = $2`, [companyId, id]);
  await ctx.db.execute(`DELETE FROM ${table(ctx, "post_metrics")} WHERE company_id = $1 AND account_id = $2`, [companyId, id]);
  await ctx.db.execute(
    `UPDATE ${table(ctx, "rss_feeds")}
        SET account_ids = array_remove(account_ids, $2),
            account_id = CASE WHEN account_id = $2 THEN NULL ELSE account_id END
      WHERE company_id = $1 AND ($2 = ANY(account_ids) OR account_id = $2)`,
    [companyId, id],
  );
  const deletable = `a.company_id = $1 AND a.id = $2 AND a.status = 'disabled' AND NOT ${HAS_PUBLISHED(ctx, "a")}`;
  await releasePostsOfAccounts(ctx, deletable, [companyId, id]);
  const result = await ctx.db.execute(`DELETE FROM ${table(ctx, "accounts")} a WHERE ${deletable}`, [companyId, id]);
  return result.rowCount;
}

/** Take a short lock before refreshing (refresh tokens may rotate). */
export async function lockAccountRefresh(ctx: PluginContext, id: string, seconds = 120): Promise<boolean> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "accounts")}
        SET refresh_lock_until = now() + make_interval(secs => $2)
      WHERE id = $1 AND (refresh_lock_until IS NULL OR refresh_lock_until < now())`,
    [id, seconds],
  );
  return result.rowCount === 1;
}

export async function unlockAccountRefresh(ctx: PluginContext, id: string): Promise<void> {
  await ctx.db.execute(`UPDATE ${table(ctx, "accounts")} SET refresh_lock_until = NULL WHERE id = $1`, [id]);
}

/** Tokens sealed by the pre-kit code (no `v<version>.` prefix) cannot be opened; ask for a reconnect. */
export async function flagLegacyTokens(ctx: PluginContext, companyId: string): Promise<number> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "accounts")}
        SET status = 'needs_reconnect',
            last_error = 'Connected before the token security upgrade. Reconnect this account.',
            updated_at = now()
      WHERE company_id = $1 AND token_enc IS NOT NULL AND token_enc !~ '^v[0-9]+[.]'
        AND status IN ('connected', 'expiring')`,
    [companyId],
  );
  return result.rowCount;
}

/** Remove leftover rows that never had a credential (e.g. the fake LinkedIn row). */
export async function deleteJunkAccounts(ctx: PluginContext, companyId: string): Promise<number> {
  const deletable = `a.company_id = $1 AND a.token_enc IS NULL AND a.secret_ref IS NULL AND a.manual = false AND a.status <> 'disabled' AND NOT ${HAS_PUBLISHED(ctx, "a")}`;
  await releasePostsOfAccounts(ctx, deletable, [companyId]);
  const result = await ctx.db.execute(`DELETE FROM ${table(ctx, "accounts")} a WHERE ${deletable}`, [companyId]);
  return result.rowCount;
}

// ── OAuth sessions ──────────────────────────────────────────────────────────

export interface OauthSessionRow {
  state: string;
  company_id: string;
  platform: string;
  account_label: string | null;
  extra: unknown;
  pending_options: string | null;
  created_by_user_id: string | null;
  picker_id: string | null;
  status: string;
  expires_at: unknown;
}

const SESSION_COLS = "state, company_id, platform, account_label, extra, pending_options, created_by_user_id, picker_id, status, expires_at";

export function sessionExtra(row: OauthSessionRow): Record<string, unknown> {
  return json<Record<string, unknown>>(row.extra, {}) ?? {};
}

export async function createOauthSession(ctx: PluginContext, session: {
  state: string;
  companyId: string;
  platform: string;
  label: string | null;
  extra: Record<string, unknown>;
  createdByUserId: string | null;
  ttlSeconds: number;
}): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "oauth_sessions")}
      (state, company_id, platform, account_label, extra, created_by_user_id, status, expires_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'started', now() + make_interval(secs => $7))`,
    [session.state, session.companyId, session.platform, session.label, JSON.stringify(session.extra), session.createdByUserId, session.ttlSeconds],
  );
}

export async function getOauthSession(ctx: PluginContext, state: string): Promise<OauthSessionRow | null> {
  const rows = await ctx.db.query<OauthSessionRow>(
    `SELECT ${SESSION_COLS} FROM ${table(ctx, "oauth_sessions")} WHERE state = $1 AND expires_at > now() LIMIT 1`,
    [state],
  );
  return rows[0] ?? null;
}

export async function getPickerSession(ctx: PluginContext, companyId: string, pickerId: string): Promise<OauthSessionRow | null> {
  const rows = await ctx.db.query<OauthSessionRow>(
    `SELECT ${SESSION_COLS} FROM ${table(ctx, "oauth_sessions")}
      WHERE picker_id = $1 AND company_id = $2 AND status = 'pending_selection' AND expires_at > now() LIMIT 1`,
    [pickerId, companyId],
  );
  return rows[0] ?? null;
}

/** Account choices waiting for this user (fallback when the bridge could not redirect to the picker). */
export async function listPendingPickers(ctx: PluginContext, companyId: string, userId: string | null): Promise<Array<{ picker_id: string; platform: string; extra: unknown }>> {
  return ctx.db.query<{ picker_id: string; platform: string; extra: unknown }>(
    `SELECT picker_id, platform, extra FROM ${table(ctx, "oauth_sessions")}
      WHERE company_id = $1 AND status = 'pending_selection' AND expires_at > now() AND picker_id IS NOT NULL
        AND ($2::text IS NULL OR created_by_user_id IS NULL OR created_by_user_id = $2)
      ORDER BY created_at DESC LIMIT 5`,
    [companyId, userId],
  );
}

/** Mark a started session as consumed; returns false if another request got there first. */
export async function consumeOauthSession(ctx: PluginContext, state: string): Promise<boolean> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "oauth_sessions")} SET status = 'exchanging' WHERE state = $1 AND status = 'started' AND expires_at > now()`,
    [state],
  );
  return result.rowCount === 1;
}

export async function setSessionPending(ctx: PluginContext, state: string, pickerId: string, pendingOptions: string, ttlSeconds = 1800): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "oauth_sessions")}
        SET status = 'pending_selection', picker_id = $2, pending_options = $3, expires_at = now() + make_interval(secs => $4)
      WHERE state = $1`,
    [state, pickerId, pendingOptions, ttlSeconds],
  );
}

export async function deleteOauthSession(ctx: PluginContext, state: string): Promise<void> {
  await ctx.db.execute(`DELETE FROM ${table(ctx, "oauth_sessions")} WHERE state = $1`, [state]);
}

export async function deleteExpiredOauthSessions(ctx: PluginContext): Promise<void> {
  await ctx.db.execute(`DELETE FROM ${table(ctx, "oauth_sessions")} WHERE expires_at < now() - interval '1 day'`);
}

// ── Mastodon apps ───────────────────────────────────────────────────────────

export interface MastodonAppRow {
  id: string;
  instance_url: string;
  client_id: string;
  client_secret_enc: string;
  redirect_uri: string;
}

export async function getMastodonApp(ctx: PluginContext, companyId: string, instanceUrl: string): Promise<MastodonAppRow | null> {
  const rows = await ctx.db.query<MastodonAppRow>(
    `SELECT id, instance_url, client_id, client_secret_enc, redirect_uri FROM ${table(ctx, "mastodon_apps")}
      WHERE company_id = $1 AND instance_url = $2 LIMIT 1`,
    [companyId, instanceUrl],
  );
  return rows[0] ?? null;
}

export async function saveMastodonApp(ctx: PluginContext, input: {
  companyId: string;
  instanceUrl: string;
  clientId: string;
  clientSecretEnc: string;
  redirectUri: string;
  keyVersion: number;
}): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "mastodon_apps")} (id, company_id, instance_url, client_id, client_secret_enc, redirect_uri, key_version)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (company_id, instance_url) DO UPDATE
       SET client_id = EXCLUDED.client_id, client_secret_enc = EXCLUDED.client_secret_enc,
           redirect_uri = EXCLUDED.redirect_uri, key_version = EXCLUDED.key_version, updated_at = now()`,
    [randomUUID(), input.companyId, input.instanceUrl, input.clientId, input.clientSecretEnc, input.redirectUri, input.keyVersion],
  );
}

// ── Posts ───────────────────────────────────────────────────────────────────

export interface MediaRef {
  assetId: string | null;
  url: string;
  kind: "image" | "video";
  mime: string | null;
  width: number | null;
  height: number | null;
  durationS: number | null;
  altText: string | null;
  bytes: number | null;
}

export interface PostRow {
  id: string;
  company_id: string;
  body: string;
  overrides: unknown;
  media: unknown;
  status: PostStatus;
  scheduled_at: unknown;
  scope: "org" | "personal";
  owner_user_id: string | null;
  client_kind: string | null;
  client_ref: string | null;
  client_name: string | null;
  first_comment: string | null;
  /** X post this draft replies to / quotes (canonical x.com link); an internal note that is never published. */
  reply_to_url?: string | null;
  quote_url?: string | null;
  note?: string | null;
  source: string | null;
  source_ref: string | null;
  failure_issue_id: string | null;
  published_at: unknown;
  error: string | null;
  created_by_agent_id: string | null;
  /** Growth Lab: the experiment and arm this post tests (null when untagged). */
  experiment_id?: string | null;
  experiment_arm?: string | null;
  /** The Social agent task that picks a time for this approved post (none when it had a time). */
  schedule_issue_id?: string | null;
  /** Set when the post is archived (soft delete); null otherwise. */
  archived_at?: unknown;
  /** When the post last went back to draft; null when it never did. A TikTok consent from before it no longer counts. */
  drafted_at?: unknown;
  created_at: unknown;
  updated_at: unknown;
}

export const POST_COLS = [
  "id", "company_id", "body", "overrides", "media", "status", "scheduled_at", "scope", "owner_user_id", "client_kind", "client_ref", "client_name",
  "first_comment", "source", "source_ref", "failure_issue_id", "published_at", "error", "created_by_agent_id", "experiment_id", "experiment_arm",
  "schedule_issue_id", "reply_to_url", "quote_url", "note", "archived_at", "drafted_at", "created_at", "updated_at",
].join(", ");

export function postMedia(row: Pick<PostRow, "media">): MediaRef[] {
  const raw = json<unknown[]>(row.media, []);
  if (!Array.isArray(raw)) return [];
  const out: MediaRef[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      out.push({ assetId: null, url: item, kind: /\.(mp4|mov|m4v|webm)(\?|$)/i.test(item) ? "video" : "image", mime: null, width: null, height: null, durationS: null, altText: null, bytes: null });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const m = item as Record<string, unknown>;
    if (typeof m.url !== "string" || !m.url) continue;
    out.push({
      assetId: typeof m.assetId === "string" ? m.assetId : null,
      url: m.url,
      kind: m.kind === "video" ? "video" : "image",
      mime: typeof m.mime === "string" ? m.mime : null,
      width: num(m.width),
      height: num(m.height),
      durationS: num(m.durationS),
      altText: typeof m.altText === "string" ? m.altText : null,
      bytes: num(m.bytes),
    });
  }
  return out;
}

export function postOverrides(row: Pick<PostRow, "overrides">): Partial<Record<SocialPlatform, PlatformOverride>> {
  const raw = json<Record<string, unknown>>(row.overrides, {});
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return raw as Partial<Record<SocialPlatform, PlatformOverride>>;
}

/** Posts, newest first. `scope` undefined = every scope (jobs); null = own work. Excludes personal posts unless includePersonal (own work is the company's posts, never a person's My Social drafts). */
export async function listPosts(ctx: PluginContext, companyId: string, filter: { status?: string; scope?: ClientScope; limit?: number; includePersonal?: boolean; q?: string } = {}): Promise<PostRow[]> {
  const params: unknown[] = [companyId];
  let where = "company_id = $1";
  if (filter.status) {
    params.push(filter.status);
    where += ` AND status = $${params.length}`;
  }
  // Text search (board cards): the words are matched in the body, case-insensitive; % _ and \ in the text are literal.
  const q = filter.q?.trim();
  if (q) {
    params.push(`%${q.replace(/[\\%_]/g, "\\$&")}%`);
    where += ` AND body ILIKE $${params.length}`;
  }
  where += scopeClause(filter.scope, params);
  if (!filter.includePersonal) where += orgOnlyClause();
  where += " AND archived_at IS NULL";
  params.push(Math.min(Math.max(filter.limit ?? 500, 1), 1000));
  return ctx.db.query<PostRow>(
    `SELECT ${POST_COLS} FROM ${table(ctx, "posts")} WHERE ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
    params,
  );
}

/**
 * Posts that are not scheduled (draft, review, approved) and due in the next 72 h: the Posts tab badge (PAR-18001).
 * An uncapped count in SQL, not taken from the 300-post snapshot, so an older future-dated draft is never dropped.
 * `me` set = that user's personal posts; otherwise the company's org posts in `scope`.
 */
export async function countNotScheduledDue72h(ctx: PluginContext, companyId: string, scope: ClientScope, me: string | null = null): Promise<number> {
  const params: unknown[] = [companyId];
  let where = "company_id = $1";
  if (me) where += personalScopeClause(me, params);
  else where += scopeClause(scope, params) + orgOnlyClause();
  const rows = await ctx.db.query<{ n: string | number }>(
    `SELECT count(*) AS n FROM ${table(ctx, "posts")} WHERE ${where} AND archived_at IS NULL AND (status IN ('draft', 'review', 'approved') ` +
      `OR (status = 'scheduled' AND NOT ${hasDestinationSql(ctx, table(ctx, "posts"))})) ` +
      `AND scheduled_at > now() AND scheduled_at <= now() + interval '72 hours'`,
    params,
  );
  return Number(rows[0]?.n ?? 0) || 0;
}

/** Personal posts of a user. */
export async function listPersonalPosts(ctx: PluginContext, companyId: string, viewerUserId: string, filter: { status?: string; limit?: number } = {}): Promise<PostRow[]> {
  const params: unknown[] = [companyId];
  const personalFilter = personalScopeClause(viewerUserId, params);
  let where = `company_id = $1 AND archived_at IS NULL${personalFilter}`;
  if (filter.status) {
    params.push(filter.status);
    where += ` AND status = $${params.length}`;
  }
  params.push(Math.min(Math.max(filter.limit ?? 500, 1), 1000));
  return ctx.db.query<PostRow>(
    `SELECT ${POST_COLS} FROM ${table(ctx, "posts")} WHERE ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
    params,
  );
}

/**
 * The newest 100 posts with a skipped copy, archived ones included: a post whose every copy was skipped is archived
 * and would otherwise be out of reach. `me` set = that user's personal posts; otherwise the org posts in `scope`.
 */
export async function listSkippedPosts(ctx: PluginContext, companyId: string, scope: ClientScope, me: string | null = null): Promise<PostRow[]> {
  const params: unknown[] = [companyId];
  let where = "company_id = $1";
  if (me) where += personalScopeClause(me, params);
  else where += scopeClause(scope, params) + orgOnlyClause();
  return ctx.db.query<PostRow>(
    `SELECT ${POST_COLS} FROM ${table(ctx, "posts")} WHERE ${where} AND EXISTS (SELECT 1 FROM ${table(ctx, "destinations")} sd WHERE sd.post_id = ${table(ctx, "posts")}.id AND sd.status = 'skipped') ORDER BY created_at DESC LIMIT 100`,
    params,
  );
}

export async function getPost(ctx: PluginContext, companyId: string, id: string): Promise<PostRow | null> {
  const rows = await ctx.db.query<PostRow>(
    `SELECT ${POST_COLS} FROM ${table(ctx, "posts")} WHERE id = $1 AND company_id = $2 LIMIT 1`,
    [id, companyId],
  );
  return rows[0] ?? null;
}

/** Full post id from a full id or an unambiguous prefix (the 8-char short id). Null when none or several match. */
export async function resolvePostId(ctx: PluginContext, companyId: string, idOrPrefix: string): Promise<string | null> {
  const key = idOrPrefix.trim();
  if (!key) return null;
  const exact = await getPost(ctx, companyId, key);
  if (exact) return exact.id;
  if (!/^[A-Za-z0-9-]{4,}$/.test(key)) return null;
  const rows = await ctx.db.query<{ id: string }>(
    `SELECT id FROM ${table(ctx, "posts")} WHERE company_id = $1 AND id LIKE $2 LIMIT 2`,
    [companyId, `${key}%`],
  );
  return rows.length === 1 ? rows[0].id : null;
}

/** Sets or clears archived_at. True when a row changed (false: already in that state). */
export async function setPostArchived(ctx: PluginContext, companyId: string, id: string, archived: boolean): Promise<boolean> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "posts")} SET archived_at = ${archived ? "now()" : "NULL"}, updated_at = now()
      WHERE id = $1 AND company_id = $2 AND (archived_at IS NULL) = $3::boolean AND status NOT IN ('published', 'partially_published', 'publishing', 'scheduled')`,
    [id, companyId, archived],
  );
  return result.rowCount === 1;
}

export interface PostWrite {
  id: string;
  company_id: string;
  body: string;
  status: PostStatus;
  /** A draft's proposed publish time (ISO); approval schedules the post for it. */
  scheduled_at?: string | null;
  scope: "org" | "personal";
  owner_user_id: string | null;
  media: MediaRef[];
  overrides: Partial<Record<SocialPlatform, PlatformOverride>>;
  first_comment: string | null;
  reply_to_url?: string | null;
  quote_url?: string | null;
  note?: string | null;
  client_kind: string | null;
  client_ref: string | null;
  client_name: string | null;
  source: string;
  source_ref: string | null;
  created_by_agent_id: string | null;
}

export async function insertPost(ctx: PluginContext, row: PostWrite): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "posts")}
      (id, company_id, body, overrides, media, status, scheduled_at, scope, owner_user_id, first_comment, client_kind, client_ref,
       client_name, source, source_ref, created_by_agent_id, reply_to_url, quote_url, note)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $16::timestamptz, $7, $8, $9, $10, $11, $12, $13, $14, $15, $17, $18, $19)`,
    [
      row.id, row.company_id, row.body, JSON.stringify(row.overrides), JSON.stringify(row.media), row.status, row.scope, row.owner_user_id,
      row.first_comment, row.client_kind, row.client_ref, row.client_name, row.source, row.source_ref, row.created_by_agent_id,
      row.scheduled_at ?? null, row.reply_to_url ?? null, row.quote_url ?? null, row.note ?? null,
    ],
  );
}

export async function updatePostContent(ctx: PluginContext, companyId: string, id: string, fields: {
  body?: string;
  media?: MediaRef[];
  overrides?: Partial<Record<SocialPlatform, PlatformOverride>>;
  firstComment?: string | null;
  scope?: ScopeWrite;
  /** The proposed publish time; null clears it, undefined keeps it. */
  scheduledAt?: string | null;
  /** Reply / quote target and internal note; null clears, undefined keeps. */
  replyToUrl?: string | null;
  quoteUrl?: string | null;
  note?: string | null;
  /** Write only while the post still has this status (0 rows when it moved on). */
  onlyStatus?: PostStatus;
}): Promise<number> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "posts")}
        SET body = COALESCE($3, body),
            media = COALESCE($4::jsonb, media),
            overrides = COALESCE($5::jsonb, overrides),
            first_comment = CASE WHEN $6::boolean THEN $7 ELSE first_comment END,
            client_kind = CASE WHEN $8::boolean THEN $9 ELSE client_kind END,
            client_ref = CASE WHEN $8::boolean THEN $10 ELSE client_ref END,
            client_name = CASE WHEN $8::boolean THEN $11 ELSE client_name END,
            scheduled_at = CASE WHEN $12::boolean THEN $13::timestamptz ELSE scheduled_at END,
            reply_to_url = CASE WHEN $14::boolean THEN $15 ELSE reply_to_url END,
            quote_url = CASE WHEN $16::boolean THEN $17 ELSE quote_url END,
            note = CASE WHEN $18::boolean THEN $19 ELSE note END,
            updated_at = now()
      WHERE id = $1 AND company_id = $2 AND ($20::text IS NULL OR status = $20::text)`,
    [
      id, companyId, fields.body ?? null,
      fields.media ? JSON.stringify(fields.media) : null,
      fields.overrides ? JSON.stringify(fields.overrides) : null,
      fields.firstComment !== undefined, fields.firstComment ?? null,
      fields.scope !== undefined, fields.scope?.client_kind ?? null, fields.scope?.client_ref ?? null, fields.scope?.client_name ?? null,
      fields.scheduledAt !== undefined, fields.scheduledAt ?? null,
      fields.replyToUrl !== undefined, fields.replyToUrl ?? null,
      fields.quoteUrl !== undefined, fields.quoteUrl ?? null,
      fields.note !== undefined, fields.note ?? null,
      fields.onlyStatus ?? null,
    ],
  );
  return result.rowCount;
}

/** Remember (or clear) the agent task that picks a time for an approved post. */
export async function setPostScheduleIssue(ctx: PluginContext, companyId: string, id: string, issueId: string | null): Promise<void> {
  await ctx.db.execute(`UPDATE ${table(ctx, "posts")} SET schedule_issue_id = $3 WHERE id = $1 AND company_id = $2`, [id, companyId, issueId]);
}

/**
 * Guarded status change: only applies when the post is still in one of `from`. A post that goes back to work or towards
 * publishing is no longer archived, in the same statement: an archived post is on no list, so it would go out unseen.
 */
export async function setPostStatus(
  ctx: PluginContext,
  companyId: string,
  id: string,
  from: PostStatus[],
  to: PostStatus,
  scheduledAt?: string | null,
): Promise<boolean> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "posts")}
        SET status = $3,
            scheduled_at = CASE WHEN $4::boolean THEN $5::timestamptz ELSE scheduled_at END,
            drafted_at = CASE WHEN $3::text = 'draft' THEN now() ELSE drafted_at END,
            archived_at = CASE WHEN $3::text IN ('draft', 'scheduled', 'publishing') THEN NULL ELSE archived_at END,
            updated_at = now()
      WHERE id = $1 AND company_id = $2 AND status = ANY(${textArrayParam(6)})`,
    [id, companyId, to, scheduledAt !== undefined, scheduledAt ?? null, JSON.stringify(from)],
  );
  return result.rowCount === 1;
}

/**
 * Settle a post. Its publish date is the date of its first published copy, not the moment it settles: a post can be
 * held open for days by a copy that waits. `now()` is only for a post marked as posted that has no published copy.
 * `unarchive` is part of the same statement, so an archive that was already on its way cannot land after it.
 */
export async function setPostOutcome(ctx: PluginContext, id: string, fields: {
  status: PostStatus;
  error: string | null;
  publishedAt: boolean;
  unarchive?: boolean;
}): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "posts")}
        SET status = $2, error = $3,
            drafted_at = CASE WHEN $2::text = 'draft' THEN now() ELSE drafted_at END,
            published_at = CASE WHEN $4::boolean THEN COALESCE(
              published_at,
              (SELECT min(COALESCE(d.published_at, d.updated_at)) FROM ${table(ctx, "destinations")} d WHERE d.post_id = $1 AND d.status = 'published'),
              now()
            ) ELSE published_at END,
            archived_at = CASE WHEN $5::boolean THEN NULL ELSE archived_at END,
            updated_at = now()
      WHERE id = $1`,
    [id, fields.status, fields.error, fields.publishedAt, fields.unarchive === true],
  );
}

/** A copy was marked as posted, or a new copy was added: the post is live again, whatever archived it. */
export async function clearPostArchived(ctx: PluginContext, companyId: string, id: string): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "posts")} SET archived_at = NULL, updated_at = now() WHERE id = $1 AND company_id = $2 AND archived_at IS NOT NULL`,
    [id, companyId],
  );
}

/**
 * Every copy was skipped: back to `approved` and archived. "Every copy is skipped" is checked inside the UPDATE, so a
 * person's mark that lands after the caller read the copies is never hidden. False: the post is not in that state.
 */
export async function archiveSkippedPost(ctx: PluginContext, companyId: string, id: string): Promise<boolean> {
  const destinations = table(ctx, "destinations");
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "posts")} p
        SET status = 'approved', archived_at = now(), error = NULL, updated_at = now()
      WHERE p.id = $1 AND p.company_id = $2 AND p.status IN ('publishing', 'scheduled')
        AND EXISTS (SELECT 1 FROM ${destinations} d WHERE d.post_id = p.id)
        AND NOT EXISTS (SELECT 1 FROM ${destinations} d WHERE d.post_id = p.id AND d.status <> 'skipped')`,
    [id, companyId],
  );
  return result.rowCount === 1;
}

/** Tag (or untag with nulls) the experiment arm a post tests. */
export async function setPostExperiment(ctx: PluginContext, companyId: string, id: string, experimentId: string | null, arm: string | null): Promise<boolean> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "posts")} SET experiment_id = $3, experiment_arm = $4, updated_at = now() WHERE id = $1 AND company_id = $2`,
    [id, companyId, experimentId, arm],
  );
  return result.rowCount === 1;
}

export async function setPostFailureIssue(ctx: PluginContext, id: string, issueId: string): Promise<void> {
  await ctx.db.execute(`UPDATE ${table(ctx, "posts")} SET failure_issue_id = $2, updated_at = now() WHERE id = $1`, [id, issueId]);
}

export async function deletePost(ctx: PluginContext, companyId: string, id: string): Promise<number> {
  const result = await ctx.db.execute(
    `DELETE FROM ${table(ctx, "posts")} WHERE id = $1 AND company_id = $2 AND status IN ('draft', 'review', 'approved', 'failed')`,
    [id, companyId],
  );
  return result.rowCount;
}

/** Posts that are due (scheduled and past time) or already publishing with destinations due now. */
export async function duePostRefs(ctx: PluginContext, limit = 200): Promise<Array<{ id: string; company_id: string }>> {
  return ctx.db.query<{ id: string; company_id: string }>(
    `SELECT p.id, p.company_id
       FROM ${table(ctx, "posts")} p
      WHERE p.scheduled_at IS NOT NULL AND p.scheduled_at <= now()
        AND p.status IN ('scheduled', 'publishing')
        AND EXISTS (
          SELECT 1 FROM ${table(ctx, "destinations")} d
           WHERE d.post_id = p.id AND d.status IN ('pending', 'retrying')
             AND (d.next_attempt_at IS NULL OR d.next_attempt_at <= now())
        )
      ORDER BY p.scheduled_at
      LIMIT $1`,
    [limit],
  );
}

/** Scheduled posts that have no destinations left to try (fail them instead of leaving them stuck). */
export async function scheduledPostsWithoutWork(ctx: PluginContext): Promise<Array<{ id: string; company_id: string }>> {
  return ctx.db.query<{ id: string; company_id: string }>(
    `SELECT p.id, p.company_id
       FROM ${table(ctx, "posts")} p
      WHERE p.status IN ('scheduled', 'publishing') AND p.scheduled_at IS NOT NULL AND p.scheduled_at <= now() - interval '2 minutes'
        AND NOT EXISTS (
          SELECT 1 FROM ${table(ctx, "destinations")} d
           WHERE d.post_id = p.id AND d.status IN ('pending', 'retrying', 'publishing', 'awaiting_manual')
        )
      LIMIT 200`,
  );
}

// ── Destinations ────────────────────────────────────────────────────────────

export interface DestinationRow {
  id: string;
  company_id: string;
  post_id: string;
  account_id: string;
  status: DestinationStatus;
  result: unknown;
  attempts: number;
  next_attempt_at: unknown;
  external_id: string | null;
  external_url: string | null;
  last_error: string | null;
  published_at: unknown;
  issue_id: string | null;
  metric_windows: string[] | null;
  /** Set only while `status` is `skipped`. */
  skipped_at: unknown;
  skipped_by_kind: SkippedByKind | null;
  skipped_by_id: string | null;
  skip_reason: string | null;
  created_at: unknown;
  updated_at: unknown;
}

export type SkippedByKind = "person" | "agent" | "auto";

const DEST_COLS = [
  "id", "company_id", "post_id", "account_id", "status", "result", "attempts", "next_attempt_at", "external_id", "external_url",
  "last_error", "published_at", "issue_id", "metric_windows",
  "skipped_at", "skipped_by_kind", "skipped_by_id", "skip_reason", "created_at", "updated_at",
].join(", ");

export async function destinationsForPost(ctx: PluginContext, postId: string): Promise<DestinationRow[]> {
  return ctx.db.query<DestinationRow>(
    `SELECT ${DEST_COLS} FROM ${table(ctx, "destinations")} WHERE post_id = $1 ORDER BY created_at`,
    [postId],
  );
}

export async function destinationsForPosts(ctx: PluginContext, companyId: string, postIds: string[]): Promise<DestinationRow[]> {
  if (postIds.length === 0) return [];
  return ctx.db.query<DestinationRow>(
    `SELECT ${DEST_COLS} FROM ${table(ctx, "destinations")} WHERE company_id = $1 AND post_id = ANY(${textArrayParam(2)}) ORDER BY created_at`,
    [companyId, JSON.stringify(postIds)],
  );
}

export async function destinationsForCompany(ctx: PluginContext, companyId: string): Promise<DestinationRow[]> {
  return ctx.db.query<DestinationRow>(
    `SELECT ${DEST_COLS} FROM ${table(ctx, "destinations")} WHERE company_id = $1 ORDER BY created_at`,
    [companyId],
  );
}

/** Destinations of the posts in one scope. */
export async function destinationsForScope(ctx: PluginContext, companyId: string, scope: ClientScope): Promise<DestinationRow[]> {
  const params: unknown[] = [companyId];
  const w = clientWhere(scope, params.length + 1, "p");
  params.push(...w.params);
  return ctx.db.query<DestinationRow>(
    `SELECT ${DEST_COLS.split(", ").map((c) => `d.${c}`).join(", ")}
       FROM ${table(ctx, "destinations")} d
       JOIN ${table(ctx, "posts")} p ON p.id = d.post_id
      WHERE d.company_id = $1 AND ${w.sql}${orgOnlyClause("p")}
      ORDER BY d.created_at`,
    params,
  );
}

/** Destinations of the personal posts a user owns. */
export async function destinationsForPersonal(ctx: PluginContext, companyId: string, viewerUserId: string): Promise<DestinationRow[]> {
  return ctx.db.query<DestinationRow>(
    `SELECT ${DEST_COLS.split(", ").map((c) => `d.${c}`).join(", ")}
       FROM ${table(ctx, "destinations")} d
       JOIN ${table(ctx, "posts")} p ON p.id = d.post_id
      WHERE d.company_id = $1 AND p.scope = 'personal' AND p.owner_user_id = $2
      ORDER BY d.created_at`,
    [companyId, viewerUserId],
  );
}

export async function insertDestination(ctx: PluginContext, input: { companyId: string; postId: string; accountId: string }): Promise<{ id: string; created: boolean }> {
  const id = randomUUID();
  const result = await ctx.db.execute(
    `INSERT INTO ${table(ctx, "destinations")} (id, company_id, post_id, account_id, status, result)
     VALUES ($1, $2, $3, $4, 'pending', '{}'::jsonb)
     ON CONFLICT (post_id, account_id) DO NOTHING`,
    [id, input.companyId, input.postId, input.accountId],
  );
  const created = result.rowCount === 1;
  if (created) await clearPostArchived(ctx, input.companyId, input.postId);
  return { id, created };
}

export async function deleteDestination(ctx: PluginContext, companyId: string, postId: string, accountId: string): Promise<number> {
  const result = await ctx.db.execute(
    `DELETE FROM ${table(ctx, "destinations")}
      WHERE post_id = $1 AND account_id = $2 AND company_id = $3 AND status IN ('pending', 'failed')`,
    [postId, accountId, companyId],
  );
  return result.rowCount;
}

/** Atomically claim due destinations of one post for this run; attempts is incremented here. */
export async function claimDestinations(ctx: PluginContext, postId: string, claimToken: string): Promise<DestinationRow[]> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "destinations")}
        SET status = 'publishing', claim_token = $2, claimed_at = now(), attempts = attempts + 1, updated_at = now()
      WHERE post_id = $1 AND status IN ('pending', 'retrying')
        AND (next_attempt_at IS NULL OR next_attempt_at <= now())`,
    [postId, claimToken],
  );
  return ctx.db.query<DestinationRow>(
    `SELECT ${DEST_COLS} FROM ${table(ctx, "destinations")} WHERE claim_token = $1 AND post_id = $2 AND status = 'publishing'`,
    [claimToken, postId],
  );
}

/** Give back claims abandoned by a crashed run. */
export async function releaseStaleClaims(ctx: PluginContext, staleMinutes = 120): Promise<number> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "destinations")}
        SET status = 'retrying', next_attempt_at = now(), claim_token = NULL,
            last_error = COALESCE(last_error, 'Publish run did not finish; retrying'), updated_at = now()
      WHERE status = 'publishing' AND claimed_at < now() - make_interval(mins => $1)`,
    [staleMinutes],
  );
  return result.rowCount;
}

export async function saveDestinationOutcome(ctx: PluginContext, id: string, fields: {
  status: DestinationStatus;
  nextAttemptAt: string | null;
  externalId: string | null;
  externalUrl: string | null;
  lastError: string | null;
  result: Record<string, unknown>;
}): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "destinations")}
        SET status = $2, next_attempt_at = $3::timestamptz,
            external_id = COALESCE($4, external_id), external_url = COALESCE($5, external_url),
            last_error = $6, result = $7::jsonb, claim_token = NULL,
            published_at = CASE WHEN $2 = 'published' THEN COALESCE(published_at, now()) ELSE published_at END,
            skipped_at = NULL, skipped_by_kind = NULL, skipped_by_id = NULL, skip_reason = NULL,
            updated_at = now()
      WHERE id = $1 AND status <> 'published'`,
    [id, fields.status, fields.nextAttemptAt, fields.externalId, fields.externalUrl, fields.lastError, JSON.stringify(fields.result)],
  );
}

/** Published YouTube videos due a visibility read: never checked, or (a day on) not public or still recent. */
export async function youtubeVisibilityDue(ctx: PluginContext, checkedBefore: string, limit = 200): Promise<DestinationRow[]> {
  const cols = DEST_COLS.split(", ").map((c) => `d.${c}`).join(", ");
  return ctx.db.query<DestinationRow>(
    `SELECT ${cols}
       FROM ${table(ctx, "destinations")} d
       JOIN ${table(ctx, "accounts")} a ON a.id = d.account_id
      WHERE d.status = 'published' AND d.external_id IS NOT NULL AND a.platform = 'youtube'
        AND a.token_enc IS NOT NULL AND a.status <> 'disabled'
        AND COALESCE(d.result->>'manual', '') <> 'true'
        AND (d.result->>'privacyCheckedAt' IS NULL
          OR (d.result->>'privacyCheckedAt' < $1
            AND (COALESCE(d.result->>'actualPrivacy', '') <> 'public' OR d.published_at >= now() - interval '32 days')))
      ORDER BY d.result->>'privacyCheckedAt' NULLS FIRST, d.published_at DESC
      LIMIT $2`,
    [checkedBefore, limit],
  );
}

/** Merge visibility fields into a destination's result. `updated_at` stays: the 7-day publish counts read it. */
export async function saveDestinationVisibility(ctx: PluginContext, id: string, fields: Record<string, unknown>): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "destinations")} SET result = result || $2::jsonb WHERE id = $1 AND status = 'published'`,
    [id, JSON.stringify(fields)],
  );
}

export async function setDestinationIssue(ctx: PluginContext, postId: string, issueId: string): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "destinations")} SET issue_id = $2, updated_at = now() WHERE post_id = $1 AND status = 'failed' AND issue_id IS NULL`,
    [postId, issueId],
  );
}

/**
 * Park a claimed destination for a person to post by hand. Its issue id is cleared: an id left from an earlier
 * failure issue or a closed card must not stand in for a live one. The job then puts the copy on its daily card.
 */
export async function parkForHand(ctx: PluginContext, id: string): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "destinations")}
        SET status = 'awaiting_manual', next_attempt_at = NULL, last_error = NULL, claim_token = NULL, issue_id = NULL, hand_card_key = NULL,
            result = $2::jsonb, updated_at = now()
      WHERE id = $1 AND status <> 'published'`,
    [id, JSON.stringify({ ok: false, manual: true, awaiting: true, at: new Date().toISOString() })],
  );
}

/**
 * Skip a copy that waits to be posted by hand, and keep who, when and why. The copy must belong to `postId`: that is
 * the post the caller's access was checked on. False: it no longer waits (or is not on this post), nothing changed.
 */
export async function skipAwaitingDestination(ctx: PluginContext, input: {
  companyId: string;
  postId: string;
  destinationId: string;
  by: { kind: SkippedByKind; id: string | null };
  reason: string;
}): Promise<boolean> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "destinations")}
        SET status = 'skipped', skipped_at = now(), skipped_by_kind = $4, skipped_by_id = $5, skip_reason = $6,
            next_attempt_at = NULL, claim_token = NULL, updated_at = now()
      WHERE id = $1 AND post_id = $2 AND company_id = $3 AND status = 'awaiting_manual'`,
    [input.destinationId, input.postId, input.companyId, input.by.kind, input.by.id, input.reason],
  );
  return result.rowCount === 1;
}

/** A hand-post copy with what its card shows. Account columns are null when the account is gone. */
export interface HandCopyRow {
  id: string;
  post_id: string;
  status: DestinationStatus;
  issue_id: string | null;
  external_url: string | null;
  skipped_by_kind: SkippedByKind | null;
  skipped_by_id: string | null;
  skip_reason: string | null;
  /** The post's time; for a post published without one, when the copy started to wait. */
  slot: unknown;
  body: string;
  scope: PostRow["scope"];
  owner_user_id: string | null;
  client_kind: PostRow["client_kind"];
  client_ref: string | null;
  client_name: string | null;
  platform: string | null;
  account_name: string | null;
  added_by: string | null;
}

/** When the copy started to wait (`parkForHand`); null on a row without it. */
const HAND_SINCE = "CASE WHEN d.result->>'at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T' THEN (d.result->>'at')::timestamptz END";
const HAND_SLOT = `COALESCE(p.scheduled_at, ${HAND_SINCE}, d.updated_at)`;

/** `where` is fixed SQL of this file; `$1` is the company. Oldest slot first. */
function handCopies(ctx: PluginContext, where: string, params: unknown[]): Promise<HandCopyRow[]> {
  return ctx.db.query<HandCopyRow>(
    `SELECT d.id, d.post_id, d.status, d.issue_id, d.external_url, d.skipped_by_kind, d.skipped_by_id, d.skip_reason, ${HAND_SLOT} AS slot,
            p.body, p.scope, p.owner_user_id, p.client_kind, p.client_ref, p.client_name,
            a.platform, a.display_name AS account_name, a.created_by_user_id AS added_by
       FROM ${table(ctx, "destinations")} d
       JOIN ${table(ctx, "posts")} p ON p.id = d.post_id
       LEFT JOIN ${table(ctx, "accounts")} a ON a.id = d.account_id
      WHERE d.company_id = $1 AND ${where}`,
    params,
  );
}

/** Copies that still wait more than `hours` after their slot, or after they started to wait when that was later (a late approval). */
export function expiredHandCopies(ctx: PluginContext, companyId: string, hours: number, limit: number): Promise<HandCopyRow[]> {
  return handCopies(ctx, `d.status = 'awaiting_manual' AND GREATEST(${HAND_SLOT}, ${HAND_SINCE}) < now() - make_interval(hours => $2::int) ORDER BY slot, d.id LIMIT $3`, [companyId, hours, limit]);
}

/**
 * Waiting copies that are not on a daily card yet: new ones, and those from before 0.40.0 (no `hand_card_key`). Copies
 * whose card failed go last, the longest-untried first, so they cannot use up the limit of every run.
 */
export function handCopiesWithoutCard(ctx: PluginContext, companyId: string, limit: number): Promise<HandCopyRow[]> {
  return handCopies(ctx, "d.status = 'awaiting_manual' AND (d.hand_card_key IS NULL OR d.issue_id IS NULL) ORDER BY d.result->>'cardFailedAt' NULLS FIRST, slot, d.id LIMIT $2", [companyId, limit]);
}

/** Remember that the card of these copies failed just now: they go to the back of the queue. */
export async function markHandCardFailed(ctx: PluginContext, companyId: string, ids: string[]): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "destinations")} SET result = COALESCE(result, '{}'::jsonb) || $2::jsonb
      WHERE company_id = $1 AND status = 'awaiting_manual' AND id = ANY(${textArrayParam(3)})`,
    [companyId, JSON.stringify({ cardFailedAt: new Date().toISOString() }), JSON.stringify(ids)],
  );
}

/** Every copy on one card, waiting or settled. */
export function handCopiesOfCard(ctx: PluginContext, companyId: string, issueId: string): Promise<HandCopyRow[]> {
  return handCopies(ctx, "d.issue_id = $2 AND d.status IN ('awaiting_manual', 'published', 'skipped') ORDER BY slot, d.id", [companyId, issueId]);
}

/** The cards that waiting copies point to. */
export async function waitingHandCardIds(ctx: PluginContext, companyId: string): Promise<string[]> {
  const rows = await ctx.db.query<{ issue_id: string }>(
    `SELECT DISTINCT issue_id FROM ${table(ctx, "destinations")} WHERE company_id = $1 AND status = 'awaiting_manual' AND issue_id IS NOT NULL`,
    [companyId],
  );
  return rows.map((r) => r.issue_id);
}

/** Put waiting copies on a daily card. A copy settled in the meantime keeps what it had. */
export async function setHandCard(ctx: PluginContext, companyId: string, ids: string[], issueId: string, key: string): Promise<number> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "destinations")} SET issue_id = $2, hand_card_key = $3, updated_at = now()
      WHERE company_id = $1 AND status = 'awaiting_manual' AND id = ANY(${textArrayParam(4)})`,
    [companyId, issueId, key, JSON.stringify(ids)],
  );
  return result.rowCount;
}

/** Reset failed destinations of a post for a manual retry. Published ones are never touched. */
export async function resetFailedDestinations(ctx: PluginContext, companyId: string, postId: string): Promise<number> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "destinations")}
        SET status = 'pending', attempts = 0, next_attempt_at = NULL, last_error = NULL, claim_token = NULL, updated_at = now()
      WHERE post_id = $1 AND company_id = $2 AND status IN ('failed', 'retrying')`,
    [postId, companyId],
  );
  return result.rowCount;
}

export async function publishedDestinationsForMetrics(ctx: PluginContext, sinceDays = 32, limit = 500): Promise<Array<DestinationRow & { platform: string }>> {
  return ctx.db.query<DestinationRow & { platform: string }>(
    `SELECT d.id, d.company_id, d.post_id, d.account_id, d.status, d.result, d.attempts, d.next_attempt_at, d.external_id, d.external_url,
            d.last_error, d.published_at, d.issue_id, d.metric_windows, d.created_at, d.updated_at, a.platform
       FROM ${table(ctx, "destinations")} d
       JOIN ${table(ctx, "accounts")} a ON a.id = d.account_id
      WHERE d.status = 'published' AND d.external_id IS NOT NULL AND d.published_at IS NOT NULL
        AND d.published_at >= now() - make_interval(days => $1)
        AND cardinality(d.metric_windows) < 4
        AND a.token_enc IS NOT NULL
      ORDER BY d.published_at
      LIMIT $2`,
    [sinceDays, limit],
  );
}

/** Backfill selection: the company's published destinations with an external id and a token, newest first. Includes fully-marked ones. */
export async function recollectDestinations(ctx: PluginContext, companyId: string, sinceDays: number, limit: number, destinationId?: string): Promise<Array<DestinationRow & { platform: string }>> {
  const params: unknown[] = [companyId, sinceDays, limit];
  let only = "";
  if (destinationId) {
    params.push(destinationId);
    only = ` AND d.id = $${params.length}`;
  }
  return ctx.db.query<DestinationRow & { platform: string }>(
    `SELECT d.id, d.company_id, d.post_id, d.account_id, d.status, d.result, d.attempts, d.next_attempt_at, d.external_id, d.external_url,
            d.last_error, d.published_at, d.issue_id, d.metric_windows, d.created_at, d.updated_at, a.platform
       FROM ${table(ctx, "destinations")} d
       JOIN ${table(ctx, "accounts")} a ON a.id = d.account_id
      WHERE d.company_id = $1 AND d.status = 'published' AND d.external_id IS NOT NULL AND d.published_at IS NOT NULL
        AND d.published_at >= now() - make_interval(days => $2)
        AND a.token_enc IS NOT NULL${only}
      ORDER BY d.published_at DESC
      LIMIT $3`,
    params,
  );
}

export async function recentPublishedForAccount(ctx: PluginContext, accountId: string, days = 14, limit = 20): Promise<DestinationRow[]> {
  return ctx.db.query<DestinationRow>(
    `SELECT ${DEST_COLS} FROM ${table(ctx, "destinations")}
      WHERE account_id = $1 AND status = 'published' AND external_id IS NOT NULL
        AND published_at >= now() - make_interval(days => $2)
      ORDER BY published_at DESC
      LIMIT $3`,
    [accountId, days, limit],
  );
}

export async function markMetricWindows(ctx: PluginContext, destinationId: string, windows: string[]): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "destinations")}
        SET metric_windows = ARRAY(SELECT DISTINCT unnest(metric_windows || ${textArrayParam(2)})), updated_at = now()
      WHERE id = $1`,
    [destinationId, JSON.stringify(windows)],
  );
}

export async function setDestinationExternal(ctx: PluginContext, id: string, externalId: string, externalUrl: string | null): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "destinations")} SET external_id = $2, external_url = COALESCE($3, external_url), updated_at = now() WHERE id = $1`,
    [id, externalId, externalUrl],
  );
}

/** Attach a link to a hand-marked destination; clears metric_windows so the collector takes the latest due window. */
export async function attachDestinationLink(ctx: PluginContext, id: string, externalId: string, externalUrl: string): Promise<number> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "destinations")}
        SET external_id = $2, external_url = $3, metric_windows = '{}', updated_at = now()
      WHERE id = $1 AND status = 'published' AND external_id IS NULL AND result->>'manual' = 'true'`,
    [id, externalId, externalUrl],
  );
  return result.rowCount;
}

// ── Templates ───────────────────────────────────────────────────────────────

export interface TemplateRow {
  id: string;
  company_id: string;
  name: string;
  body: string;
  platform: string | null;
  scope: "org" | "personal";
  owner_user_id: string | null;
}

export async function listTemplates(ctx: PluginContext, companyId: string, scope?: ClientScope): Promise<TemplateRow[]> {
  const params: unknown[] = [companyId];
  const where = scopeClause(scope, params);
  return ctx.db.query<TemplateRow>(
    `SELECT id, company_id, name, body, platform, scope, owner_user_id FROM ${table(ctx, "templates")} WHERE company_id = $1${where}${orgOnlyClause()} ORDER BY name`,
    params,
  );
}

export async function listPersonalTemplates(ctx: PluginContext, companyId: string, viewerUserId: string): Promise<TemplateRow[]> {
  const params: unknown[] = [companyId];
  const personalFilter = personalScopeClause(viewerUserId, params);
  return ctx.db.query<TemplateRow>(
    `SELECT id, company_id, name, body, platform, scope, owner_user_id FROM ${table(ctx, "templates")} WHERE company_id = $1${personalFilter} ORDER BY name`,
    params,
  );
}

export async function insertTemplate(ctx: PluginContext, template: TemplateRow): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "templates")} (id, company_id, name, body, platform, scope, owner_user_id) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [template.id, template.company_id, template.name, template.body, template.platform, template.scope, template.owner_user_id],
  );
}

// ── Metrics ─────────────────────────────────────────────────────────────────

export interface MetricsRow {
  id: string;
  company_id: string;
  post_id: string;
  destination_id: string | null;
  account_id: string | null;
  platform: string | null;
  metric_window: string | null;
  views: number | string;
  likes: number | string;
  comments: number | string;
  shares: number | string;
  impressions: number | string | null;
  reach: number | string | null;
  saves: number | string | null;
  clicks: number | string | null;
  recorded_at: unknown;
}

const METRIC_COLS = "id, company_id, post_id, destination_id, account_id, platform, metric_window, views, likes, comments, shares, impressions, reach, saves, clicks, recorded_at";

export async function insertMetrics(ctx: PluginContext, input: {
  companyId: string;
  postId: string;
  destinationId?: string | null;
  accountId?: string | null;
  platform?: string | null;
  window?: string | null;
  views: number;
  likes: number;
  comments: number;
  shares: number;
  impressions?: number | null;
  reach?: number | null;
  saves?: number | null;
  clicks?: number | null;
  raw?: Record<string, unknown>;
}): Promise<MetricsInsertOutcome> {
  // ctx.db.execute has no RETURNING, so a pre-read tells "inserted" from "filled" (informational only).
  // A fill keeps the first raw but takes the newest per-call insights detail, so a recollect shows what Graph said now.
  // When the newest reply carries insights, its insights/viewsSource/viewsUnavailable replace the old set as a whole
  // (a key that is now null or absent is dropped, so no stale viewsSource sits next to newer calls).
  let existed = false;
  if (input.destinationId && input.window) {
    const found = await ctx.db.query<{ id: string }>(
      `SELECT id FROM ${table(ctx, "post_metrics")} WHERE destination_id = $1 AND metric_window = $2 LIMIT 1`,
      [input.destinationId, input.window],
    );
    existed = found.length > 0;
  }
  const result = await ctx.db.execute(
    `INSERT INTO ${table(ctx, "post_metrics")}
      (id, company_id, post_id, destination_id, account_id, platform, metric_window, views, likes, comments, shares,
       impressions, reach, saves, clicks, raw)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb)
     ON CONFLICT (destination_id, metric_window) DO UPDATE SET
       impressions = COALESCE(post_metrics.impressions, EXCLUDED.impressions),
       reach = COALESCE(post_metrics.reach, EXCLUDED.reach),
       clicks = COALESCE(post_metrics.clicks, EXCLUDED.clicks),
       saves = COALESCE(post_metrics.saves, EXCLUDED.saves),
       views = CASE WHEN post_metrics.views = 0 THEN EXCLUDED.views ELSE post_metrics.views END,
       raw = (CASE WHEN EXCLUDED.raw ? 'insights' THEN post_metrics.raw - 'insights' - 'viewsSource' - 'viewsUnavailable' ELSE post_metrics.raw END)
         || jsonb_build_object('filledAt', now())
         || (SELECT COALESCE(jsonb_object_agg(e.key, e.value), '{}'::jsonb) FROM jsonb_each(EXCLUDED.raw) e
              WHERE e.key IN ('insights', 'viewsSource', 'viewsUnavailable') AND e.value <> 'null'::jsonb)
     WHERE post_metrics.impressions IS NULL OR post_metrics.reach IS NULL OR post_metrics.clicks IS NULL OR post_metrics.saves IS NULL`,
    [
      randomUUID(), input.companyId, input.postId, input.destinationId ?? null, input.accountId ?? null, input.platform ?? null,
      input.window ?? null, input.views, input.likes, input.comments, input.shares, input.impressions ?? null, input.reach ?? null,
      input.saves ?? null, input.clicks ?? null, JSON.stringify(input.raw ?? {}),
    ],
  );
  if (result.rowCount !== 1) return "unchanged";
  return existed ? "filled" : "inserted";
}

export type MetricsInsertOutcome = "inserted" | "filled" | "unchanged";

export interface MetricsErrorRecord {
  at: string;
  window: string;
  kind: "provider" | "insights" | "unsupported" | "unavailable";
  status?: number;
  message: string;
  /** Per-call insights results (label, path, status, Graph code, metric names returned) so no failure is hidden. */
  calls?: unknown[];
}

/** Atomic jsonb merge: never read-modify-write `result` (publish.ts keeps firstCommentId/firstCommentError there). */
export async function setDestinationMetricsError(ctx: PluginContext, destinationId: string, error: MetricsErrorRecord): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "destinations")}
        SET result = COALESCE(result, '{}'::jsonb) || jsonb_build_object('metricsError', $2::jsonb), updated_at = now()
      WHERE id = $1`,
    [destinationId, JSON.stringify(error)],
  );
}

export async function clearDestinationMetricsError(ctx: PluginContext, destinationId: string): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "destinations")}
        SET result = result - 'metricsError', updated_at = now()
      WHERE id = $1 AND result ? 'metricsError'`,
    [destinationId],
  );
}

export async function metricsForPost(ctx: PluginContext, companyId: string, postId: string): Promise<MetricsRow[]> {
  return ctx.db.query<MetricsRow>(
    `SELECT ${METRIC_COLS} FROM ${table(ctx, "post_metrics")} WHERE post_id = $1 AND company_id = $2 ORDER BY recorded_at`,
    [postId, companyId],
  );
}

/** Metric snapshots of a company; with a scope, only posts of own work (null) or one client. */
export async function metricsForCompany(ctx: PluginContext, companyId: string, scope?: ClientScope): Promise<MetricsRow[]> {
  if (scope === undefined) {
    return ctx.db.query<MetricsRow>(
      `SELECT ${METRIC_COLS} FROM ${table(ctx, "post_metrics")} WHERE company_id = $1 ORDER BY recorded_at`,
      [companyId],
    );
  }
  const params: unknown[] = [companyId];
  const w = clientWhere(scope, params.length + 1, "p");
  params.push(...w.params);
  return ctx.db.query<MetricsRow>(
    `SELECT ${METRIC_COLS.split(", ").map((c) => `m.${c}`).join(", ")}
       FROM ${table(ctx, "post_metrics")} m
       JOIN ${table(ctx, "posts")} p ON p.id = m.post_id
      WHERE m.company_id = $1 AND ${w.sql}${orgOnlyClause("p")}
      ORDER BY m.recorded_at`,
    params,
  );
}

/** Latest snapshot per destination, summed per account. */
export async function accountMetrics(ctx: PluginContext, companyId: string): Promise<Array<{ accountId: string; views: number; likes: number; comments: number; shares: number }>> {
  const rows = await ctx.db.query<{ account_id: string; views: string | number; likes: string | number; comments: string | number; shares: string | number }>(
    `WITH latest AS (
       SELECT DISTINCT ON (COALESCE(m.destination_id, m.id)) m.account_id, m.post_id, m.views, m.likes, m.comments, m.shares
         FROM ${table(ctx, "post_metrics")} m
        WHERE m.company_id = $1
        ORDER BY COALESCE(m.destination_id, m.id), m.recorded_at DESC
     )
     SELECT COALESCE(l.account_id, d.account_id) AS account_id,
            sum(l.views) AS views, sum(l.likes) AS likes, sum(l.comments) AS comments, sum(l.shares) AS shares
       FROM latest l
       LEFT JOIN ${table(ctx, "destinations")} d ON d.post_id = l.post_id AND l.account_id IS NULL AND d.status <> 'skipped'
      GROUP BY COALESCE(l.account_id, d.account_id)`,
    [companyId],
  );
  return rows
    .filter((row) => row.account_id)
    .map((row) => ({
      accountId: row.account_id,
      views: Number(row.views ?? 0),
      likes: Number(row.likes ?? 0),
      comments: Number(row.comments ?? 0),
      shares: Number(row.shares ?? 0),
    }));
}

// ── Media ───────────────────────────────────────────────────────────────────

export interface MediaAssetRow {
  id: string;
  company_id: string;
  name: string;
  url: string;
  kind: string;
  r2_key: string | null;
  mime: string | null;
  bytes: number | string | null;
  width: number | null;
  height: number | null;
  duration_s: number | string | null;
  alt_text: string | null;
  client_kind: string | null;
  client_ref: string | null;
  client_name: string | null;
  scope: "org" | "personal";
  owner_user_id: string | null;
  created_at: unknown;
}

const MEDIA_COLS = "id, company_id, name, url, kind, r2_key, mime, bytes, width, height, duration_s, alt_text, client_kind, client_ref, client_name, scope, owner_user_id, created_at";

export async function insertMediaAsset(ctx: PluginContext, asset: Omit<MediaAssetRow, "created_at"> & { source_url?: string | null }): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "media_assets")}
      (id, company_id, name, url, kind, r2_key, mime, bytes, width, height, duration_s, alt_text, client_kind, client_ref, client_name, scope, owner_user_id, source_url)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
    [
      asset.id, asset.company_id, asset.name, asset.url, asset.kind, asset.r2_key, asset.mime, asset.bytes == null ? null : Number(asset.bytes),
      asset.width, asset.height, asset.duration_s == null ? null : Number(asset.duration_s), asset.alt_text, asset.client_kind, asset.client_ref,
      asset.client_name, asset.scope, asset.owner_user_id, asset.source_url ?? null,
    ],
  );
}

export async function listMediaAssets(ctx: PluginContext, companyId: string, scope?: ClientScope): Promise<MediaAssetRow[]> {
  const params: unknown[] = [companyId];
  const where = scopeClause(scope, params);
  return ctx.db.query<MediaAssetRow>(
    `SELECT ${MEDIA_COLS} FROM ${table(ctx, "media_assets")} WHERE company_id = $1${where}${orgOnlyClause()} ORDER BY created_at DESC`,
    params,
  );
}

export async function listPersonalMediaAssets(ctx: PluginContext, companyId: string, viewerUserId: string): Promise<MediaAssetRow[]> {
  const params: unknown[] = [companyId];
  const personalFilter = personalScopeClause(viewerUserId, params);
  return ctx.db.query<MediaAssetRow>(
    `SELECT ${MEDIA_COLS} FROM ${table(ctx, "media_assets")} WHERE company_id = $1${personalFilter} ORDER BY created_at DESC`,
    params,
  );
}

export async function getMediaAssets(ctx: PluginContext, companyId: string, ids: string[]): Promise<MediaAssetRow[]> {
  if (ids.length === 0) return [];
  return ctx.db.query<MediaAssetRow>(
    `SELECT ${MEDIA_COLS} FROM ${table(ctx, "media_assets")} WHERE company_id = $1 AND id = ANY(${textArrayParam(2)})`,
    [companyId, JSON.stringify(ids)],
  );
}

/** An asset already imported from this source (an issue attachment), in this scope: importing the same file twice gives the same asset. */
export async function findMediaBySource(ctx: PluginContext, companyId: string, sourceUrl: string, scope: ClientScope): Promise<MediaAssetRow | null> {
  const params: unknown[] = [companyId, sourceUrl];
  const where = scopeClause(scope, params);
  const rows = await ctx.db.query<MediaAssetRow>(
    `SELECT ${MEDIA_COLS} FROM ${table(ctx, "media_assets")} WHERE company_id = $1 AND source_url = $2${where} ORDER BY created_at DESC LIMIT 1`,
    params,
  );
  return rows[0] ?? null;
}

export function mediaRefFromAsset(asset: MediaAssetRow): MediaRef {
  return {
    assetId: asset.id,
    url: asset.url,
    kind: asset.kind === "video" ? "video" : "image",
    mime: asset.mime,
    width: asset.width == null ? null : Number(asset.width),
    height: asset.height == null ? null : Number(asset.height),
    durationS: num(asset.duration_s),
    altText: asset.alt_text,
    bytes: num(asset.bytes),
  };
}

// ── RSS ─────────────────────────────────────────────────────────────────────

export interface RssFeedRow {
  id: string;
  company_id: string;
  url: string;
  title: string | null;
  account_id: string | null;
  account_ids: string[] | null;
  is_active: boolean;
  last_checked_at: unknown;
  last_error: string | null;
  last_item_at: unknown;
  client_kind: string | null;
  client_ref: string | null;
  client_name: string | null;
  created_by_user_id: string | null;
  scope: "org" | "personal";
  owner_user_id: string | null;
}

const FEED_COLS = "id, company_id, url, title, account_id, account_ids, is_active, last_checked_at, last_error, last_item_at, client_kind, client_ref, client_name, created_by_user_id, scope, owner_user_id";

export async function insertRssFeed(ctx: PluginContext, feed: {
  id: string;
  company_id: string;
  url: string;
  account_id: string | null;
  account_ids: string[];
  client_kind: string | null;
  client_ref: string | null;
  client_name: string | null;
  created_by_user_id: string | null;
  scope?: "org" | "personal";
  owner_user_id?: string | null;
}): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "rss_feeds")} (id, company_id, url, account_id, account_ids, is_active, client_kind, client_ref, client_name, created_by_user_id, scope, owner_user_id)
     VALUES ($1, $2, $3, $4, ${textArrayParam(5)}, true, $6, $7, $8, $9, $10, $11)`,
    [
      feed.id, feed.company_id, feed.url, feed.account_id, JSON.stringify(feed.account_ids), feed.client_kind, feed.client_ref, feed.client_name,
      feed.created_by_user_id, feed.scope ?? "org", feed.owner_user_id ?? null,
    ],
  );
}

export async function listRssFeeds(ctx: PluginContext, companyId: string, scope?: ClientScope): Promise<RssFeedRow[]> {
  const params: unknown[] = [companyId];
  const where = scopeClause(scope, params);
  return ctx.db.query<RssFeedRow>(
    `SELECT ${FEED_COLS} FROM ${table(ctx, "rss_feeds")} WHERE company_id = $1${where}${orgOnlyClause()} ORDER BY created_at DESC`,
    params,
  );
}

/** RSS feeds a user owns in their personal space. */
export async function listPersonalRssFeeds(ctx: PluginContext, companyId: string, viewerUserId: string): Promise<RssFeedRow[]> {
  const params: unknown[] = [companyId];
  const personalFilter = personalScopeClause(viewerUserId, params);
  return ctx.db.query<RssFeedRow>(
    `SELECT ${FEED_COLS} FROM ${table(ctx, "rss_feeds")} WHERE company_id = $1${personalFilter} ORDER BY created_at DESC`,
    params,
  );
}

export async function getRssFeed(ctx: PluginContext, companyId: string, id: string): Promise<RssFeedRow | null> {
  const rows = await ctx.db.query<RssFeedRow>(
    `SELECT ${FEED_COLS} FROM ${table(ctx, "rss_feeds")} WHERE id = $1 AND company_id = $2 LIMIT 1`,
    [id, companyId],
  );
  return rows[0] ?? null;
}

export async function activeRssFeeds(ctx: PluginContext, limit = 100): Promise<RssFeedRow[]> {
  return ctx.db.query<RssFeedRow>(
    `SELECT ${FEED_COLS} FROM ${table(ctx, "rss_feeds")}
      WHERE is_active = true AND (last_checked_at IS NULL OR last_checked_at < now() - interval '10 minutes')
      ORDER BY last_checked_at NULLS FIRST
      LIMIT $1`,
    [limit],
  );
}

export async function setRssFeedActive(ctx: PluginContext, companyId: string, id: string, active: boolean): Promise<boolean> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "rss_feeds")} SET is_active = $3 WHERE id = $1 AND company_id = $2`,
    [id, companyId, active],
  );
  return result.rowCount === 1;
}

export async function markRssFeedChecked(ctx: PluginContext, id: string, fields: { title?: string | null; error: string | null; lastItemAt?: string | null }): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "rss_feeds")}
        SET last_checked_at = now(), last_error = $2, title = COALESCE($3, title),
            last_item_at = COALESCE($4::timestamptz, last_item_at)
      WHERE id = $1`,
    [id, fields.error, fields.title ?? null, fields.lastItemAt ?? null],
  );
}

export async function seenRssKeys(ctx: PluginContext, feedId: string, keys: string[]): Promise<Set<string>> {
  if (keys.length === 0) return new Set();
  const rows = await ctx.db.query<{ item_key: string }>(
    `SELECT item_key FROM ${table(ctx, "rss_seen_items")} WHERE feed_id = $1 AND item_key = ANY(${textArrayParam(2)})`,
    [feedId, JSON.stringify(keys)],
  );
  return new Set(rows.map((row) => row.item_key));
}

export async function insertRssSeen(ctx: PluginContext, input: {
  companyId: string;
  feedId: string;
  itemKey: string;
  title: string | null;
  link: string | null;
  publishedAt: string | null;
  postId: string | null;
}): Promise<boolean> {
  const result = await ctx.db.execute(
    `INSERT INTO ${table(ctx, "rss_seen_items")} (id, company_id, feed_id, item_key, title, link, published_at, post_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8)
     ON CONFLICT (feed_id, item_key) DO NOTHING`,
    [randomUUID(), input.companyId, input.feedId, input.itemKey, input.title, input.link, input.publishedAt, input.postId],
  );
  return result.rowCount === 1;
}

// ── Inbox ───────────────────────────────────────────────────────────────────

export interface InboxItemRow {
  id: string;
  company_id: string;
  account_id: string | null;
  platform: string | null;
  kind: string;
  author: string;
  body: string;
  status: string;
  external_id: string | null;
  parent_external_id: string | null;
  permalink: string | null;
  destination_id: string | null;
  post_id: string | null;
  reply_draft: string | null;
  reply_body: string | null;
  reply_external_id: string | null;
  replied_at: unknown;
  received_at: unknown;
  scope: "org" | "personal";
  owner_user_id: string | null;
  client_kind: string | null;
  client_ref: string | null;
  client_name: string | null;
  /** Jev triage (see triage.ts); null until triaged. */
  triage?: unknown;
  triaged_at?: unknown;
  triage_attempts?: number | null;
  triage_issue_id?: string | null;
  created_at: unknown;
}

const INBOX_COLS = [
  "id", "company_id", "account_id", "platform", "kind", "author", "body", "status", "external_id", "parent_external_id", "permalink",
  "destination_id", "post_id", "reply_draft", "reply_body", "reply_external_id", "replied_at", "received_at", "scope", "owner_user_id", "client_kind", "client_ref",
  "client_name", "triage", "triaged_at", "triage_attempts", "triage_issue_id", "created_at",
].join(", ");

export async function insertInboxItem(ctx: PluginContext, item: {
  id: string;
  company_id: string;
  account_id: string | null;
  platform: string | null;
  kind: string;
  author: string;
  body: string;
  status: string;
  external_id?: string | null;
  parent_external_id?: string | null;
  permalink?: string | null;
  destination_id?: string | null;
  post_id?: string | null;
  received_at?: string | null;
  scope?: "org" | "personal";
  owner_user_id?: string | null;
  client_kind?: string | null;
  client_ref?: string | null;
  client_name?: string | null;
}): Promise<boolean> {
  const result = await ctx.db.execute(
    `INSERT INTO ${table(ctx, "inbox_items")}
      (id, company_id, account_id, platform, kind, author, body, status, external_id, parent_external_id, permalink, destination_id,
       post_id, received_at, scope, owner_user_id, client_kind, client_ref, client_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::timestamptz, $15, $16, $17, $18, $19)
     ON CONFLICT (account_id, external_id) DO NOTHING`,
    [
      item.id, item.company_id, item.account_id, item.platform, item.kind, item.author, item.body, item.status, item.external_id ?? null,
      item.parent_external_id ?? null, item.permalink ?? null, item.destination_id ?? null, item.post_id ?? null, item.received_at ?? null,
      item.scope ?? "org", item.owner_user_id ?? null,
      item.client_ref ? item.client_kind ?? "company" : null, item.client_ref ?? null, item.client_ref ? item.client_name ?? null : null,
    ],
  );
  return result.rowCount === 1;
}

export async function listInboxItems(ctx: PluginContext, companyId: string, limit = 50, status?: string, scope?: ClientScope): Promise<InboxItemRow[]> {
  const params: unknown[] = [companyId];
  let where = "company_id = $1";
  if (status) {
    params.push(status);
    where += ` AND status = $${params.length}`;
  }
  where += scopeClause(scope, params);
  where += orgOnlyClause();
  params.push(Math.min(Math.max(limit, 1), 500));
  return ctx.db.query<InboxItemRow>(
    `SELECT ${INBOX_COLS} FROM ${table(ctx, "inbox_items")} WHERE ${where}
      ORDER BY COALESCE(received_at, created_at) DESC LIMIT $${params.length}`,
    params,
  );
}

export async function listPersonalInboxItems(ctx: PluginContext, companyId: string, viewerUserId: string, limit = 50, status?: string): Promise<InboxItemRow[]> {
  const params: unknown[] = [companyId];
  const personalFilter = personalScopeClause(viewerUserId, params);
  let where = `company_id = $1${personalFilter}`;
  if (status) {
    params.push(status);
    where += ` AND status = $${params.length}`;
  }
  params.push(Math.min(Math.max(limit, 1), 500));
  return ctx.db.query<InboxItemRow>(
    `SELECT ${INBOX_COLS} FROM ${table(ctx, "inbox_items")} WHERE ${where}
      ORDER BY COALESCE(received_at, created_at) DESC LIMIT $${params.length}`,
    params,
  );
}

export async function getInboxItem(ctx: PluginContext, companyId: string, id: string): Promise<InboxItemRow | null> {
  const rows = await ctx.db.query<InboxItemRow>(
    `SELECT ${INBOX_COLS} FROM ${table(ctx, "inbox_items")} WHERE id = $1 AND company_id = $2 LIMIT 1`,
    [id, companyId],
  );
  return rows[0] ?? null;
}

export async function setInboxItemStatus(ctx: PluginContext, companyId: string, id: string, status: string): Promise<boolean> {
  const result = await ctx.db.execute(
    `UPDATE ${table(ctx, "inbox_items")} SET status = $3 WHERE id = $1 AND company_id = $2`,
    [id, companyId, status],
  );
  return result.rowCount === 1;
}

export async function saveInboxReply(ctx: PluginContext, companyId: string, id: string, fields: {
  status: string;
  replyDraft?: string | null;
  replyBody?: string | null;
  replyExternalId?: string | null;
  replied: boolean;
}): Promise<void> {
  await ctx.db.execute(
    `UPDATE ${table(ctx, "inbox_items")}
        SET status = $3, reply_draft = $4, reply_body = COALESCE($5, reply_body), reply_external_id = COALESCE($6, reply_external_id),
            replied_at = CASE WHEN $7::boolean THEN now() ELSE replied_at END
      WHERE id = $1 AND company_id = $2`,
    [id, companyId, fields.status, fields.replyDraft ?? null, fields.replyBody ?? null, fields.replyExternalId ?? null, fields.replied],
  );
}

/** New items Jev has not triaged yet (recent, fewer than `maxAttempts` failed tries). */
export async function untriagedInboxItems(ctx: PluginContext, companyId: string, limit = 100, maxAttempts = 3): Promise<InboxItemRow[]> {
  return ctx.db.query<InboxItemRow>(
    `SELECT ${INBOX_COLS} FROM ${table(ctx, "inbox_items")}
      WHERE company_id = $1 AND status = 'new' AND triaged_at IS NULL AND triage_attempts < $2
        AND created_at >= now() - interval '3 days'
      ORDER BY created_at
      LIMIT $3`,
    [companyId, maxAttempts, Math.min(Math.max(limit, 1), 500)],
  );
}

/** Store the triage on the item, or count a failed try. */
export async function saveInboxTriage(ctx: PluginContext, companyId: string, id: string, input: { triage: unknown; issueId?: string | null; failed?: boolean }): Promise<void> {
  if (input.failed) {
    await ctx.db.execute(
      `UPDATE ${table(ctx, "inbox_items")} SET triage_attempts = triage_attempts + 1 WHERE id = $1 AND company_id = $2`,
      [id, companyId],
    );
    return;
  }
  await ctx.db.execute(
    `UPDATE ${table(ctx, "inbox_items")}
        SET triage = $3::jsonb, triaged_at = COALESCE(triaged_at, now()), triage_issue_id = COALESCE($4, triage_issue_id)
      WHERE id = $1 AND company_id = $2`,
    [id, companyId, JSON.stringify(input.triage ?? null), input.issueId ?? null],
  );
}

/** Mark logged Jev decisions as acted on (the kit logs them before the caller knows). */
export async function markDecisionsActed(ctx: PluginContext, companyId: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await ctx.db.execute(
    `UPDATE ${table(ctx, "decisions")} SET acted = true WHERE company_id = $1 AND id = ANY(${textArrayParam(2)})`,
    [companyId, JSON.stringify(ids)],
  );
}

// ── Client summary (CRM workspace) ──────────────────────────────────────────

export interface ScopeSummaryRow {
  connected: number | string;
  needs_reconnect: number | string;
  scheduled_week: number | string;
  failed: number | string;
  last_published: unknown;
}

/** Counts for one scope, in one read. */
export async function scopeSummary(ctx: PluginContext, companyId: string, scope: ClientScope): Promise<ScopeSummaryRow> {
  const params: unknown[] = [companyId];
  const w = clientWhere(scope, params.length + 1);
  params.push(...w.params);
  // Own work is the company's rows: a person's My Social accounts and posts never count.
  w.sql += orgOnlyClause();
  const accounts = table(ctx, "accounts");
  const posts = table(ctx, "posts");
  const rows = await ctx.db.query<ScopeSummaryRow>(
    `SELECT
       (SELECT count(*) FROM ${accounts} WHERE company_id = $1 AND ${w.sql}
          AND (token_enc IS NOT NULL OR manual = true) AND status IN ('connected', 'expiring')) AS connected,
       (SELECT count(*) FROM ${accounts} WHERE company_id = $1 AND ${w.sql} AND status = 'needs_reconnect') AS needs_reconnect,
       (SELECT count(*) FROM ${posts} WHERE company_id = $1 AND ${w.sql} AND status = 'scheduled' AND ${hasDestinationSql(ctx, posts)}
          AND scheduled_at >= now() AND scheduled_at < now() + interval '7 days') AS scheduled_week,
       (SELECT count(*) FROM ${posts} WHERE company_id = $1 AND ${w.sql} AND status IN ('failed', 'partially_published') AND archived_at IS NULL
          AND updated_at >= now() - interval '30 days') AS failed,
       (SELECT max(published_at) FROM ${posts} WHERE company_id = $1 AND ${w.sql}) AS last_published`,
    params,
  );
  return rows[0] ?? { connected: 0, needs_reconnect: 0, scheduled_week: 0, failed: 0, last_published: null };
}
