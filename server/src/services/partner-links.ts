import { and, eq, inArray, sql } from "drizzle-orm";
import { companies, pluginCompanySettings, pluginDatabaseNamespaces, plugins, type Db } from "@paperclipai/db";
import { logger } from "../middleware/logger.js";

/**
 * Core's read of the Partners plugin links (epic PAR-16409; M5 PAR-16414).
 * Links live in the plugin's own namespace (`<namespace>.links`); core never
 * writes them. A link counts only when it is `active`, both companies
 * accepted it, the Partners plugin is installed and ready, and neither
 * company switched the plugin off. Any failed read answers "no link": cross
 * company access fails closed.
 */

export const PARTNERS_PLUGIN_KEY = "partnersinbiz.partners";
const SAFE_NAMESPACE = /^[a-z0-9_]{1,63}$/;

export interface ActivePartnerLink {
  linkId: string;
  /** The other company of the link. */
  partnerCompanyId: string;
}

type Reader = Pick<Db, "select" | "execute">;

async function partnersPlugin(db: Reader): Promise<{ pluginId: string; namespace: string } | null> {
  const [row] = await db
    .select({ pluginId: plugins.id, namespace: pluginDatabaseNamespaces.namespaceName })
    .from(plugins)
    .innerJoin(pluginDatabaseNamespaces, eq(pluginDatabaseNamespaces.pluginId, plugins.id))
    .where(and(eq(plugins.pluginKey, PARTNERS_PLUGIN_KEY), eq(plugins.status, "ready"), eq(pluginDatabaseNamespaces.status, "active")))
    .limit(1);
  if (!row || !SAFE_NAMESPACE.test(row.namespace)) return null;
  return row;
}

/** Companies (of `companyIds`) that switched the Partners plugin off. */
async function disabledFor(db: Reader, pluginId: string, companyIds: string[]) {
  if (companyIds.length === 0) return new Set<string>();
  const rows = await db
    .select({ companyId: pluginCompanySettings.companyId })
    .from(pluginCompanySettings)
    .where(
      and(
        eq(pluginCompanySettings.pluginId, pluginId),
        inArray(pluginCompanySettings.companyId, companyIds),
        eq(pluginCompanySettings.enabled, false),
      ),
    );
  return new Set(rows.map((row) => row.companyId));
}

function rowsOf(result: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(result)) return result as Array<Record<string, unknown>>;
  const rows = (result as { rows?: unknown } | null)?.rows;
  return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
}

/**
 * Active links of `companyId`, optionally only with `partnerCompanyIds`.
 * Returns one entry per partner company.
 */
export async function activePartnerLinks(
  db: Reader,
  companyId: string,
  partnerCompanyIds?: string[],
): Promise<ActivePartnerLink[]> {
  if (partnerCompanyIds && partnerCompanyIds.length === 0) return [];
  try {
    const plugin = await partnersPlugin(db);
    if (!plugin) return [];
    const links = sql.raw(`"${plugin.namespace}".links`);
    const result = await db.execute(sql`
      SELECT id, CASE WHEN company_a_id = ${companyId} THEN company_b_id ELSE company_a_id END AS partner_company_id
      FROM ${links}
      WHERE status = 'active' AND accepted_a AND accepted_b
        AND (company_a_id = ${companyId} OR company_b_id = ${companyId})
    `);
    const wanted = partnerCompanyIds ? new Set(partnerCompanyIds) : null;
    const found = rowsOf(result)
      .map((row) => ({ linkId: String(row.id), partnerCompanyId: String(row.partner_company_id) }))
      .filter((link) => link.partnerCompanyId !== companyId && (!wanted || wanted.has(link.partnerCompanyId)));
    if (found.length === 0) return [];
    const disabled = await disabledFor(db, plugin.pluginId, [companyId, ...found.map((link) => link.partnerCompanyId)]);
    if (disabled.has(companyId)) return [];
    const seen = new Set<string>();
    return found.filter((link) => {
      if (disabled.has(link.partnerCompanyId) || seen.has(link.partnerCompanyId)) return false;
      seen.add(link.partnerCompanyId);
      return true;
    });
  } catch (err) {
    logger.warn({ err, companyId }, "partner links unreadable; treating them as inactive");
    return [];
  }
}

/** The active link between two companies, or null. */
export async function activePartnerLink(db: Reader, companyId: string, partnerCompanyId: string) {
  if (companyId === partnerCompanyId) return null;
  const [link] = await activePartnerLinks(db, companyId, [partnerCompanyId]);
  return link ?? null;
}

/** Active partners of `companyId` with their names (for pickers). */
export async function activePartnerCompanies(db: Reader, companyId: string) {
  const links = await activePartnerLinks(db, companyId);
  if (links.length === 0) return [];
  const rows = await db
    .select({ id: companies.id, name: companies.name })
    .from(companies)
    .where(inArray(companies.id, links.map((link) => link.partnerCompanyId)));
  const names = new Map(rows.map((row) => [row.id, row.name]));
  return links
    .filter((link) => names.has(link.partnerCompanyId))
    .map((link) => ({ companyId: link.partnerCompanyId, name: names.get(link.partnerCompanyId)!, linkId: link.linkId }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
