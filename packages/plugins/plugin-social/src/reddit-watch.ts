/**
 * Per-scope Reddit watch rules and discovered thread opportunities (0.21.0).
 *
 * Works identically for an org's own scope (`scope_key = 'own'`) and any CRM client
 * (`scope_key = 'company:<id>' | 'contact:<id>'`). Enabling a watch rule is a person-only
 * action (`requireUser`); agents read rules and queue/link opportunities for review.
 */
import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { jobCompanyIds } from "@partnersinbiz/pib-plugin-kit";
import { openToken } from "./accounts.js";
import { scopeFromParams, scopeOfRow, type ClientScope } from "./clients.js";
import { loadSocialConfig } from "./config.js";
import { getAccount, iso, table } from "./db.js";
import { clip, normalizeSubreddit, SocialError } from "./domain.js";
import { socialOn } from "./modules.js";
import { REDDIT_USER_AGENT } from "./oauth/providers/reddit.js";
import { parseRedditUrl } from "./post-target.js";
import type { Viewer } from "./service.js";

export type OpportunitySource = "reddit_search" | "google_p1";
export type OpportunityStatus = "new" | "drafted" | "replied" | "dismissed";

export interface RedditWatchRule {
  id: string;
  companyId: string;
  clientKind: "company" | "contact" | null;
  clientRef: string | null;
  scopeKey: string;
  enabled: boolean;
  accountId: string | null;
  subreddits: string[];
  keywords: string[];
  productPitch: string | null;
  maxDraftsPerDay: number;
  updatedAt: string | null;
}

export interface RedditOpportunity {
  id: string;
  companyId: string;
  clientKind: "company" | "contact" | null;
  clientRef: string | null;
  scopeKey: string;
  thingId: string;
  subreddit: string;
  threadUrl: string;
  title: string;
  snippet: string | null;
  source: OpportunitySource;
  googleQuery: string | null;
  googlePosition: number | null;
  matchScore: number;
  status: OpportunityStatus;
  postId: string | null;
  discoveredAt: string | null;
  updatedAt: string | null;
}

export function scopeKeyFor(scope: ClientScope): string {
  return scope ? `${scope.kind}:${scope.id}` : "own";
}

function parseJsonList(value: unknown): string[] {
  let raw = value;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      raw = [];
    }
  }
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim());
}

function ruleFrom(row: Record<string, unknown>): RedditWatchRule {
  return {
    id: String(row.id),
    companyId: String(row.company_id),
    clientKind: row.client_kind === "company" || row.client_kind === "contact" ? row.client_kind : null,
    clientRef: typeof row.client_ref === "string" && row.client_ref ? row.client_ref : null,
    scopeKey: String(row.scope_key ?? "own"),
    enabled: row.enabled === true || row.enabled === "t" || row.enabled === "true",
    accountId: typeof row.account_id === "string" && row.account_id ? row.account_id : null,
    subreddits: parseJsonList(row.subreddits),
    keywords: parseJsonList(row.keywords),
    productPitch: typeof row.product_pitch === "string" && row.product_pitch ? row.product_pitch : null,
    maxDraftsPerDay: Number(row.max_drafts_per_day ?? 3) || 3,
    updatedAt: row.updated_at ? iso(row.updated_at) : null,
  };
}

function oppFrom(row: Record<string, unknown>): RedditOpportunity {
  return {
    id: String(row.id),
    companyId: String(row.company_id),
    clientKind: row.client_kind === "company" || row.client_kind === "contact" ? row.client_kind : null,
    clientRef: typeof row.client_ref === "string" && row.client_ref ? row.client_ref : null,
    scopeKey: String(row.scope_key ?? "own"),
    thingId: String(row.thing_id),
    subreddit: String(row.subreddit),
    threadUrl: String(row.thread_url),
    title: String(row.title),
    snippet: typeof row.snippet === "string" && row.snippet ? row.snippet : null,
    source: row.source === "google_p1" ? "google_p1" : "reddit_search",
    googleQuery: typeof row.google_query === "string" && row.google_query ? row.google_query : null,
    googlePosition: row.google_position == null ? null : Number(row.google_position),
    matchScore: Number(row.match_score ?? 0) || 0,
    status: (["new", "drafted", "replied", "dismissed"].includes(String(row.status)) ? String(row.status) : "new") as OpportunityStatus,
    postId: typeof row.post_id === "string" && row.post_id ? row.post_id : null,
    discoveredAt: row.discovered_at ? iso(row.discovered_at) : null,
    updatedAt: row.updated_at ? iso(row.updated_at) : null,
  };
}

/** Score how strongly a Reddit post title/body matches a target keyword phrase (0..100). Pure. */
export function scoreRedditMatch(title: string, body: string, keyword: string): number {
  const hay = `${title} ${body}`.toLowerCase();
  const titleLow = title.toLowerCase();
  const phrase = keyword.trim().toLowerCase();
  if (!phrase) return 0;
  if (titleLow.includes(phrase)) return 95;
  if (hay.includes(phrase)) return 85;
  const words = phrase.split(/\s+/).filter((w) => w.length >= 3);
  if (words.length === 0) return 0;
  const titleHits = words.filter((w) => titleLow.includes(w)).length;
  const bodyHits = words.filter((w) => hay.includes(w)).length;
  const intentBonus = /\b(best|recommend|alternative|tool|looking for|which|help|suggest)\b/i.test(titleLow) ? 10 : 0;
  return Math.min(98, Math.round((bodyHits / words.length) * 65 + (titleHits / words.length) * 20 + intentBonus));
}

export async function getRedditWatchRecord(ctx: PluginContext, viewer: Viewer, params: Record<string, unknown>) {
  const resolved = await scopeFromParams(ctx, viewer.companyId, params);
  const key = scopeKeyFor(resolved.scope);
  const rows = await ctx.db.query<Record<string, unknown>>(
    `SELECT * FROM ${table(ctx, "reddit_watch_rules")} WHERE company_id = $1 AND scope_key = $2 LIMIT 1`,
    [viewer.companyId, key],
  );
  return {
    scope: key,
    rule: rows[0] ? ruleFrom(rows[0]) : null,
  };
}

export async function saveRedditWatchRecord(ctx: PluginContext, viewer: Viewer, params: Record<string, unknown>) {
  if (viewer.isAgent || !viewer.userId) {
    throw new SocialError("Only a signed-in person can change Reddit Watch settings or switch it on.");
  }
  const resolved = await scopeFromParams(ctx, viewer.companyId, params);
  const key = scopeKeyFor(resolved.scope);
  const enabled = params.enabled === true;
  const accountId = typeof params.accountId === "string" && params.accountId.trim() ? params.accountId.trim() : null;
  if (accountId) {
    const account = await getAccount(ctx, viewer.companyId, accountId);
    if (!account || account.platform !== "reddit") throw new SocialError("accountId must be a connected Reddit account in this scope");
    const accScope = scopeKeyFor(scopeOfRow(account));
    if (accScope !== key) throw new SocialError("That Reddit account belongs to another scope");
  }
  const subreddits = parseJsonList(params.subreddits)
    .map((s) => normalizeSubreddit(s))
    .filter((s): s is string => Boolean(s))
    .slice(0, 30);
  const keywords = parseJsonList(params.keywords).slice(0, 40);
  const productPitch = typeof params.productPitch === "string" && params.productPitch.trim() ? clip(params.productPitch.trim(), 600) : null;
  const maxDraftsPerDay = Math.min(Math.max(Number(params.maxDraftsPerDay ?? 3) || 3, 1), 15);
  const id = randomUUID();
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "reddit_watch_rules")}
      (id, company_id, client_kind, client_ref, scope_key, enabled, account_id, subreddits, keywords, product_pitch, max_drafts_per_day)
     VALUES ($1, $2, $3, $4, $5, $6::boolean, $7, $8::jsonb, $9::jsonb, $10, $11::int)
     ON CONFLICT (company_id, scope_key) DO UPDATE SET
       enabled = EXCLUDED.enabled,
       account_id = EXCLUDED.account_id,
       subreddits = EXCLUDED.subreddits,
       keywords = EXCLUDED.keywords,
       product_pitch = EXCLUDED.product_pitch,
       max_drafts_per_day = EXCLUDED.max_drafts_per_day,
       updated_at = now()`,
    [
      id,
      viewer.companyId,
      resolved.scope ? resolved.scope.kind : null,
      resolved.scope ? resolved.scope.id : null,
      key,
      enabled,
      accountId,
      JSON.stringify(subreddits),
      JSON.stringify(keywords),
      productPitch,
      maxDraftsPerDay,
    ],
  );
  return getRedditWatchRecord(ctx, viewer, params);
}

export async function listRedditOpportunitiesRecord(ctx: PluginContext, viewer: Viewer, params: Record<string, unknown>) {
  const resolved = await scopeFromParams(ctx, viewer.companyId, params);
  const key = scopeKeyFor(resolved.scope);
  const where = ["company_id = $1", "scope_key = $2"];
  const args: unknown[] = [viewer.companyId, key];
  if (typeof params.status === "string" && ["new", "drafted", "replied", "dismissed"].includes(params.status)) {
    args.push(params.status);
    where.push(`status = $${args.length}`);
  }
  if (typeof params.source === "string" && (params.source === "reddit_search" || params.source === "google_p1")) {
    args.push(params.source);
    where.push(`source = $${args.length}`);
  }
  const limit = Math.min(Math.max(Number(params.limit ?? 30) || 30, 1), 100);
  args.push(limit);
  const rows = await ctx.db.query<Record<string, unknown>>(
    `SELECT * FROM ${table(ctx, "reddit_opportunities")}
      WHERE ${where.join(" AND ")}
      ORDER BY CASE WHEN source = 'google_p1' THEN 0 ELSE 1 END, match_score DESC, discovered_at DESC
      LIMIT $${args.length}::int`,
    args,
  );
  return { scope: key, count: rows.length, opportunities: rows.map(oppFrom) };
}

export async function upsertRedditOpportunityRecord(ctx: PluginContext, viewer: Viewer, params: Record<string, unknown>) {
  const resolved = await scopeFromParams(ctx, viewer.companyId, params);
  const key = scopeKeyFor(resolved.scope);
  const rawUrl = typeof params.threadUrl === "string" ? params.threadUrl.trim() : "";
  const ref = parseRedditUrl(rawUrl);
  if (!ref) throw new SocialError("threadUrl must be a valid reddit.com thread or comment URL");
  const title = typeof params.title === "string" && params.title.trim() ? clip(params.title.trim(), 300) : `Thread in r/${ref.subreddit}`;
  const snippet = typeof params.snippet === "string" && params.snippet.trim() ? clip(params.snippet.trim(), 600) : null;
  const source: OpportunitySource = params.source === "google_p1" ? "google_p1" : "reddit_search";
  const googleQuery = typeof params.googleQuery === "string" && params.googleQuery.trim() ? clip(params.googleQuery.trim(), 200) : null;
  const googlePosition = params.googlePosition == null ? null : Math.min(Math.max(Math.round(Number(params.googlePosition)), 1), 100);
  const matchScore = Math.min(Math.max(Math.round(Number(params.matchScore ?? (source === "google_p1" ? 95 : 70))), 0), 100);
  const id = randomUUID();
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "reddit_opportunities")}
      (id, company_id, client_kind, client_ref, scope_key, thing_id, subreddit, thread_url, title, snippet, source, google_query, google_position, match_score)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::int, $14::int)
     ON CONFLICT (company_id, scope_key, thing_id) DO UPDATE SET
       source = CASE WHEN EXCLUDED.source = 'google_p1' THEN 'google_p1' ELSE ${table(ctx, "reddit_opportunities")}.source END,
       google_query = COALESCE(EXCLUDED.google_query, ${table(ctx, "reddit_opportunities")}.google_query),
       google_position = COALESCE(EXCLUDED.google_position, ${table(ctx, "reddit_opportunities")}.google_position),
       match_score = GREATEST(${table(ctx, "reddit_opportunities")}.match_score, EXCLUDED.match_score),
       updated_at = now()`,
    [
      id,
      viewer.companyId,
      resolved.scope ? resolved.scope.kind : null,
      resolved.scope ? resolved.scope.id : null,
      key,
      ref.thingId,
      ref.subreddit,
      ref.url,
      title,
      snippet,
      source,
      googleQuery,
      googlePosition,
      matchScore,
    ],
  );
  const rows = await ctx.db.query<Record<string, unknown>>(
    `SELECT * FROM ${table(ctx, "reddit_opportunities")} WHERE company_id = $1 AND scope_key = $2 AND thing_id = $3 LIMIT 1`,
    [viewer.companyId, key, ref.thingId],
  );
  return { opportunity: rows[0] ? oppFrom(rows[0]) : null };
}

export async function dismissRedditOpportunityRecord(ctx: PluginContext, viewer: Viewer, params: Record<string, unknown>) {
  const id = typeof params.opportunityId === "string" ? params.opportunityId.trim() : "";
  if (!id) throw new SocialError("opportunityId is required");
  const res = await ctx.db.execute(
    `UPDATE ${table(ctx, "reddit_opportunities")} SET status = 'dismissed', updated_at = now() WHERE id = $1 AND company_id = $2`,
    [id, viewer.companyId],
  );
  if ((res.rowCount ?? 0) === 0) throw new SocialError("Reddit opportunity not found");
  return { opportunityId: id, status: "dismissed" };
}

export async function linkRedditReplyRecord(ctx: PluginContext, viewer: Viewer, params: Record<string, unknown>) {
  const id = typeof params.opportunityId === "string" ? params.opportunityId.trim() : "";
  const postId = typeof params.postId === "string" ? params.postId.trim() : "";
  if (!id || !postId) throw new SocialError("opportunityId and postId are required");
  const status: OpportunityStatus = params.replied === true ? "replied" : "drafted";
  const res = await ctx.db.execute(
    `UPDATE ${table(ctx, "reddit_opportunities")} SET status = $3, post_id = $4, updated_at = now() WHERE id = $1 AND company_id = $2`,
    [id, viewer.companyId, status, postId],
  );
  if ((res.rowCount ?? 0) === 0) throw new SocialError("Reddit opportunity not found");
  return { opportunityId: id, postId, status };
}

interface RedditListingChild {
  data?: {
    name?: string;
    id?: string;
    subreddit?: string;
    title?: string;
    selftext?: string;
    permalink?: string;
    archived?: boolean;
    locked?: boolean;
  };
}

/** Scheduled job (every 4h): scans configured subreddits & keywords for each enabled watch rule using its scope's Reddit token. */
export async function scanRedditJob(ctx: PluginContext, fetchImpl: typeof fetch = fetch): Promise<{ scannedRules: number; upserted: number; errors: number }> {
  const summary = { scannedRules: 0, upserted: 0, errors: 0 };
  const ruleCompanyRows = await ctx.db.query<{ company_id: string }>(`SELECT DISTINCT company_id FROM ${table(ctx, "reddit_watch_rules")} WHERE enabled = true LIMIT 100`);
  const companies = await jobCompanyIds(ctx, ruleCompanyRows.map((r) => String(r.company_id)));
  for (const companyId of companies) {
    if (!(await socialOn(ctx, companyId))) continue;
    let config;
    try {
      config = await loadSocialConfig(ctx, companyId);
    } catch {
      continue;
    }
    const rules = await ctx.db.query<Record<string, unknown>>(
      `SELECT * FROM ${table(ctx, "reddit_watch_rules")} WHERE company_id = $1 AND enabled = true`,
      [companyId],
    );
    for (const row of rules) {
      const rule = ruleFrom(row);
      if (!rule.accountId || rule.keywords.length === 0 || rule.subreddits.length === 0) continue;
      summary.scannedRules += 1;
      try {
        const account = await getAccount(ctx, companyId, rule.accountId);
        if (!account || account.platform !== "reddit" || account.status === "disabled" || !account.token_enc) continue;
        const token = openToken(account, await config.keyring());
        for (const sr of rule.subreddits.slice(0, 10)) {
          for (const kw of rule.keywords.slice(0, 5)) {
            const url = `https://oauth.reddit.com/r/${encodeURIComponent(sr)}/search.json?q=${encodeURIComponent(kw)}&restrict_sr=1&sort=new&t=week&limit=10`;
            const res = await fetchImpl(url, {
              headers: { Authorization: `Bearer ${token.accessToken}`, "User-Agent": REDDIT_USER_AGENT },
            });
            if (!res.ok) continue;
            const json = (await res.json()) as { data?: { children?: RedditListingChild[] } };
            for (const child of json.data?.children ?? []) {
              const d = child.data;
              if (!d || d.archived || d.locked || !d.id || !d.title) continue;
              const thingId = d.name ?? `t3_${d.id}`;
              const sub = d.subreddit ?? sr;
              const threadUrl = d.permalink ? `https://www.reddit.com${d.permalink}` : `https://www.reddit.com/r/${sub}/comments/${d.id}/`;
              const score = scoreRedditMatch(d.title, d.selftext ?? "", kw);
              if (score < 45) continue;
              await ctx.db.execute(
                `INSERT INTO ${table(ctx, "reddit_opportunities")}
                  (id, company_id, client_kind, client_ref, scope_key, thing_id, subreddit, thread_url, title, snippet, source, match_score)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'reddit_search', $11::int)
                 ON CONFLICT (company_id, scope_key, thing_id) DO UPDATE SET
                   match_score = GREATEST(${table(ctx, "reddit_opportunities")}.match_score, EXCLUDED.match_score),
                   updated_at = now()`,
                [
                  randomUUID(),
                  companyId,
                  rule.clientKind,
                  rule.clientRef,
                  rule.scopeKey,
                  thingId,
                  sub,
                  threadUrl,
                  clip(d.title, 300),
                  d.selftext ? clip(d.selftext, 500) : null,
                  score,
                ],
              );
              summary.upserted += 1;
            }
          }
        }
      } catch (error) {
        summary.errors += 1;
        ctx.logger.info("Reddit scan skipped for rule", { companyId, scope: rule.scopeKey, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  return summary;
}
