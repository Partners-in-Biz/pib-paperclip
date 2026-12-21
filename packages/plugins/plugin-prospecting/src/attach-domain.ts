/**
 * `attach-org-domain` (W2-10, PAR-21562; plan PAR-21470 17.12 item 1). An agent or a person tells us the domain of one
 * `org_prospect` and the URL it was found at; we store both on the row and queue a `native:site` run that reads the site.
 *
 * - The URL is required (POPIA: we must be able to say where the domain came from). No URL, or one that is not plain
 *   http(s), is refused and nothing is written.
 * - The source policy is read first and fails closed: a domain (or a URL host) that belongs to a source we list is refused when
 *   that source is `refused`, unknown, unchecked or stale, and a domain that is itself a listed source's host is refused whatever
 *   its status (a register is not a company's own site). `native:site` itself must be allowed. A policy that cannot be
 *   read refuses.
 * - A prospect keeps one domain: attaching another is refused; the same one again returns the run already queued.
 * - Nothing is fetched here. The gate, robots.txt and the page cap are the job's (`native-runs.ts`).
 */
import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { cleanText } from "./adapters/normalize.js";
import { normaliseDomain, SiteError, SITE_SOURCE_KEY } from "./adapters/native/site.js";
import { sourceForHost } from "./fetcher.js";
import { NAMESPACE } from "./namespace.js";
import { assertSourceAllowed } from "./policy.js";

export class AttachError extends Error {}

export interface AttachResult {
  orgProspectId: string;
  domain: string;
  domainUrl: string;
  runId: string;
  /** True when a run for this domain was already queued or running. */
  existing: boolean;
}

interface ProspectRow {
  id: string;
  icp_id: string | null;
  domain: string | null;
  domain_url: string | null;
}

/** The URL a domain was found at: plain http(s), no credentials, no control characters, 2000 characters at most. */
function parseSourceUrl(raw: unknown): URL {
  if (typeof raw !== "string" || !raw.trim()) throw new AttachError("url is required: the page the domain was found at");
  const text = raw.trim();
  if (text.length > 2000 || /[\s\u0000-\u001f\u007f]/.test(text)) throw new AttachError("url must be a plain http or https address");
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new AttachError("url must be a plain http or https address");
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || !url.hostname) throw new AttachError("url must be a plain http or https address");
  url.hash = "";
  return url;
}

/** Refuses a host that belongs to a source we list when that source is not usable (`SourceRefusedError`, also when the policy cannot be read). */
async function assertHostSource(ctx: PluginContext, companyId: string, host: string): Promise<string | null> {
  const key = sourceForHost(host);
  if (key) await assertSourceAllowed(ctx, companyId, key);
  return key;
}

export async function attachOrgDomain(ctx: PluginContext, companyId: string, actor: string, input: Record<string, unknown>): Promise<AttachResult> {
  const id = typeof input.orgProspectId === "string" ? input.orgProspectId.trim() : "";
  if (!id) throw new AttachError("orgProspectId is required");
  let domain: string;
  try {
    domain = normaliseDomain(input.domain);
  } catch (error) {
    throw error instanceof SiteError ? new AttachError(error.message) : error;
  }
  const url = parseSourceUrl(input.url);

  // Policy first (fail closed): nothing is read or written about the prospect before the sources are known to be usable.
  if (await assertHostSource(ctx, companyId, domain)) throw new AttachError(`${domain} is the address of a data source, not the organisation's own site.`);
  await assertHostSource(ctx, companyId, url.hostname);
  await assertSourceAllowed(ctx, companyId, SITE_SOURCE_KEY);

  const rows = await ctx.db.query<ProspectRow>(`SELECT id, icp_id, domain, domain_url FROM ${NAMESPACE}.org_prospects WHERE company_id = $1 AND id = $2`, [companyId, id]);
  const prospect = rows[0];
  if (!prospect) throw new AttachError("Organisation not found");
  if (prospect.domain && prospect.domain !== domain) throw new AttachError(`This organisation already has the domain ${prospect.domain}.`);
  if (!prospect.icp_id) throw new AttachError("This organisation has no ICP, so there is nowhere to put the people found.");

  // Two concurrent attaches could both miss an open run and queue two. Harmless: the second run finds only duplicates (single-assignee model).
  const open = await ctx.db.query<{ id: string }>(
    `SELECT id FROM ${NAMESPACE}.source_runs WHERE company_id = $1 AND adapter = $2 AND status IN ('queued', 'running') AND query->>'orgProspectId' = $3 ORDER BY created_at LIMIT 1`,
    [companyId, SITE_SOURCE_KEY, id],
  );
  if (!prospect.domain) {
    await ctx.db.execute(
      `UPDATE ${NAMESPACE}.org_prospects SET domain = $3, domain_url = $4, domain_set_by = $5, domain_set_at = now(), updated_at = now() WHERE company_id = $1 AND id = $2 AND domain IS NULL`,
      [companyId, id, domain, url.href, actor],
    );
  }
  if (open[0]) return { orgProspectId: id, domain, domainUrl: prospect.domain_url ?? url.href, runId: open[0].id, existing: true };
  const runId = randomUUID();
  await ctx.db.execute(
    `INSERT INTO ${NAMESPACE}.source_runs (id, company_id, icp_id, adapter, query, status, requested, created_by) VALUES ($1, $2, $3, $4, $5::jsonb, 'queued', $6, $7)`,
    [runId, companyId, prospect.icp_id, SITE_SOURCE_KEY, JSON.stringify({ orgProspectId: id, domain }), 1, cleanText(actor, 120)],
  );
  return { orgProspectId: id, domain, domainUrl: prospect.domain_url ?? url.href, runId, existing: false };
}
