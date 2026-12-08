/**
 * A client's websites and projects (migration 007).
 *
 * - Sites: several per client (CRM company or contact). Each says what it is
 *   built on and how agents reach it (repo project, PiB Connector, SFTP).
 *   The CRM keeps the Connector key; other plugins get a projection without
 *   it through `site.upserted` / `site.deleted`.
 * - Connector tools (`wp-*`): signed calls to the WordPress plugin, each write
 *   logged in `site_changes` (the site keeps its own log with undo).
 * - Projects: the Paperclip projects (code folders) that belong to a client,
 *   shown on the client's CRM page.
 *
 * One statement per call, writes only to the CRM namespace, lists as JSON text.
 */
import { SITE_CHANGED_EVENT, signoffCheck, type SiteChangedPayload } from "./site-signoff.js";
import { randomUUID } from "node:crypto";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import {
  CONNECTOR_STATUSES,
  pluginUiBase,
  readConfig,
  requirePublicBaseUrl,
  SITE_ACCESS_KINDS,
  SITE_PLATFORMS,
  SITE_SEO_PLUGINS,
  siteKey,
  siteSummary,
  type ConnectorStatus,
  type CrmSiteEvent,
  type SiteAccessKind,
  type SitePlatform,
  type SiteSeoPlugin,
} from "@partnersinbiz/pib-plugin-kit";
import {
  BUNDLED_CONNECTOR_SHA256,
  BUNDLED_CONNECTOR_VERSION,
  callConnector,
  compareVersions,
  CONNECTOR_ENDPOINTS,
  CONNECTOR_SELF_UPDATE_MIN_VERSION,
  CONNECTOR_V11_ENDPOINTS,
  CONNECTOR_V12_ENDPOINTS,
  CONNECTOR_V13_ENDPOINTS,
  ConnectorError,
  connectorKeyId,
  isConnectionFailure,
  newConnectorKey,
  parseVersion,
  type ConnectorEndpoint,
} from "./connector.js";
import { asRecord, asStringList, table } from "./db.js";
import { CrmError, type Viewer } from "./domain.js";
import { sendHandoff } from "./handoffs.js";
import { deleteSiteMonitorOf } from "./monitor.js";
import { parseClientRef, requireClient, requireClientOfRecord } from "./lookup.js";
import { companyPrefix, pagePath, refOf, type ClientKind } from "./refs.js";
import { emitClientProjects } from "./client-projects-emit.js";
import { CLIENT_PROJECT_KINDS, type ClientProjectKind } from "./project-groups.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export { CLIENT_PROJECT_KINDS, type ClientProjectKind };

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

export interface SiteRecord {
  id: string;
  companyId: string;
  clientKind: ClientKind;
  clientRef: string;
  label: string | null;
  url: string;
  platform: SitePlatform;
  seoPlugin: SiteSeoPlugin | null;
  hosting: string | null;
  access: SiteAccessKind[];
  projectId: string | null;
  webRoot: string | null;
  notes: string | null;
  connectorKey: string | null;
  connectorStatus: ConnectorStatus;
  connectorVersion: string | null;
  connectorSeenAt: string | null;
  connectorError: string | null;
  health: Record<string, unknown>;
  createdAt: string | null;
  updatedAt: string;
}

interface SiteRow {
  id: string;
  company_id: string;
  client_kind: string;
  client_ref: string;
  label: string | null;
  url: string;
  platform: string;
  seo_plugin: string | null;
  hosting: string | null;
  access: unknown;
  project_id: string | null;
  web_root: string | null;
  notes: string | null;
  connector_key: string | null;
  connector_status: string;
  connector_version: string | null;
  connector_seen_at: unknown;
  connector_error: string | null;
  health: unknown;
  created_at: unknown;
  updated_at: unknown;
}

const SITE_SELECT = `id, company_id, client_kind, client_ref, label, url, platform, seo_plugin, hosting, access, project_id, web_root, notes,
  connector_key, connector_status, connector_version, connector_seen_at, connector_error, health, created_at, updated_at`;

function iso(value: unknown): string | null {
  if (value == null || value === "") return null;
  if (value instanceof Date) return value.toISOString();
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function member<T extends string>(values: readonly T[], value: unknown): T | null {
  return typeof value === "string" && (values as readonly string[]).includes(value) ? (value as T) : null;
}

function mapSite(row: SiteRow): SiteRecord {
  return {
    id: row.id,
    companyId: row.company_id,
    clientKind: row.client_kind === "contact" ? "contact" : "company",
    clientRef: row.client_ref,
    label: row.label ?? null,
    url: row.url,
    platform: member(SITE_PLATFORMS, row.platform) ?? "other",
    seoPlugin: member(SITE_SEO_PLUGINS, row.seo_plugin),
    hosting: row.hosting ?? null,
    access: asStringList(row.access).filter((kind): kind is SiteAccessKind => (SITE_ACCESS_KINDS as readonly string[]).includes(kind)),
    projectId: row.project_id ?? null,
    webRoot: row.web_root ?? null,
    notes: row.notes ?? null,
    connectorKey: row.connector_key ?? null,
    connectorStatus: member(CONNECTOR_STATUSES, row.connector_status) ?? "none",
    connectorVersion: row.connector_version ?? null,
    connectorSeenAt: iso(row.connector_seen_at),
    connectorError: row.connector_error ?? null,
    health: asRecord(row.health),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at) ?? new Date().toISOString(),
  };
}

export async function listSites(ctx: PluginContext, companyId: string, kind: ClientKind, ref: string): Promise<SiteRecord[]> {
  const rows = await ctx.db.query<SiteRow>(
    `SELECT ${SITE_SELECT} FROM ${table(ctx, "client_sites")}
      WHERE company_id = $1 AND client_kind = $2 AND client_ref = $3
      ORDER BY created_at`,
    [companyId, kind, ref],
  );
  return rows.map(mapSite);
}

export async function getSite(ctx: PluginContext, companyId: string, id: string): Promise<SiteRecord | null> {
  const rows = await ctx.db.query<SiteRow>(`SELECT ${SITE_SELECT} FROM ${table(ctx, "client_sites")} WHERE company_id = $1 AND id = $2`, [companyId, id]);
  return rows[0] ? mapSite(rows[0]) : null;
}

async function siteByKey(ctx: PluginContext, companyId: string, key: string): Promise<SiteRecord | null> {
  const rows = await ctx.db.query<SiteRow>(`SELECT ${SITE_SELECT} FROM ${table(ctx, "client_sites")} WHERE company_id = $1 AND site_key = $2`, [companyId, key]);
  return rows[0] ? mapSite(rows[0]) : null;
}

/** Sites changed in the last `sinceSeconds` seconds (all when null), for the emit jobs. */
export async function sitesChangedSince(ctx: PluginContext, companyId: string, sinceSeconds: number | null): Promise<SiteRecord[]> {
  const rows = await ctx.db.query<SiteRow>(
    `SELECT ${SITE_SELECT} FROM ${table(ctx, "client_sites")}
      WHERE company_id = $1 AND ($2::int IS NULL OR updated_at > now() - make_interval(secs => $2::int))
      ORDER BY updated_at`,
    [companyId, sinceSeconds == null ? null : Math.max(1, Math.floor(sinceSeconds))],
  );
  return rows.map(mapSite);
}

/** Connector sites nobody has heard from in `staleHours` (the hourly check refreshes them). */
export async function staleConnectorSites(ctx: PluginContext, staleHours: number, limit: number): Promise<SiteRecord[]> {
  const rows = await ctx.db.query<SiteRow>(
    `SELECT ${SITE_SELECT} FROM ${table(ctx, "client_sites")}
      WHERE connector_key IS NOT NULL AND connector_status IN ('connected', 'error')
        AND (connector_seen_at IS NULL OR connector_seen_at < now() - make_interval(hours => $1::int))
      ORDER BY connector_seen_at NULLS FIRST
      LIMIT $2`,
    [Math.max(1, Math.floor(staleHours)), Math.max(1, Math.floor(limit))],
  );
  return rows.map(mapSite);
}

async function writeSite(ctx: PluginContext, site: SiteRecord, createdBy: string | null): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "client_sites")}
      (id, company_id, client_kind, client_ref, label, url, site_key, platform, seo_plugin, hosting, access, project_id, web_root, notes,
       connector_key, connector_status, connector_version, connector_seen_at, connector_error, health, created_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14, $15, $16, $17, $18, $19, $20::jsonb, $21, now())
     ON CONFLICT (id) DO UPDATE SET
       client_kind = EXCLUDED.client_kind, client_ref = EXCLUDED.client_ref, label = EXCLUDED.label, url = EXCLUDED.url,
       site_key = EXCLUDED.site_key, platform = EXCLUDED.platform, seo_plugin = EXCLUDED.seo_plugin, hosting = EXCLUDED.hosting,
       access = EXCLUDED.access, project_id = EXCLUDED.project_id, web_root = EXCLUDED.web_root, notes = EXCLUDED.notes,
       connector_key = EXCLUDED.connector_key, connector_status = EXCLUDED.connector_status,
       connector_version = EXCLUDED.connector_version, connector_seen_at = EXCLUDED.connector_seen_at,
       connector_error = EXCLUDED.connector_error, health = EXCLUDED.health, updated_at = EXCLUDED.updated_at`,
    [
      site.id,
      site.companyId,
      site.clientKind,
      site.clientRef,
      site.label,
      site.url,
      siteKey(site.url),
      site.platform,
      site.seoPlugin,
      site.hosting,
      JSON.stringify(site.access),
      site.projectId,
      site.webRoot,
      site.notes,
      site.connectorKey,
      site.connectorStatus,
      site.connectorVersion,
      site.connectorSeenAt,
      site.connectorError,
      JSON.stringify(site.health ?? {}),
      createdBy,
    ],
  );
}

async function removeSite(ctx: PluginContext, companyId: string, id: string): Promise<void> {
  // The site's monitoring row and uptime history go with it: left behind, a removed site would still be counted (and shown) as down.
  await deleteSiteMonitorOf(ctx, companyId, [id]);
  await ctx.db.execute(`DELETE FROM ${table(ctx, "client_sites")} WHERE company_id = $1 AND id = $2`, [companyId, id]);
}

/** Every website of one client with its change log, sign-off state and monitoring (a client being erased). Returns how many sites went. */
export async function deleteSitesOfClient(ctx: PluginContext, companyId: string, kind: ClientKind, ref: string): Promise<number> {
  const sites = await ctx.db.query<{ id: string }>(`SELECT id FROM ${table(ctx, "client_sites")} WHERE company_id = $1 AND client_kind = $2 AND client_ref = $3 LIMIT 200`, [companyId, kind, ref]);
  for (const site of sites) {
    await ctx.db.execute(`DELETE FROM ${table(ctx, "site_changes")} WHERE company_id = $1 AND site_id = $2`, [companyId, site.id]);
    await ctx.db.execute(`DELETE FROM ${table(ctx, "site_signoff")} WHERE company_id = $1 AND site_id = $2`, [companyId, site.id]);
    await removeSite(ctx, companyId, site.id);
  }
  return sites.length;
}

async function recordChange(
  ctx: PluginContext,
  input: { companyId: string; siteId: string; endpoint: string; target: string | null; reason: string | null; changeRef: string | null; ok: boolean; error: string | null; actor: string | null; pageUrl?: string | null; at?: string },
): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "site_changes")} (id, company_id, site_id, endpoint, target, reason, change_ref, ok, error, actor, page_url, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [randomUUID(), input.companyId, input.siteId, input.endpoint, input.target, input.reason, input.changeRef, input.ok, input.error, input.actor, input.pageUrl ?? null, input.at ?? new Date().toISOString()],
  );
}

interface ChangeRow {
  id: string;
  endpoint: string;
  target: string | null;
  reason: string | null;
  change_ref: string | null;
  ok: boolean;
  error: string | null;
  actor: string | null;
  created_at: unknown;
}

async function recentChanges(ctx: PluginContext, companyId: string, siteId: string, limit: number) {
  const rows = await ctx.db.query<ChangeRow>(
    `SELECT id, endpoint, target, reason, change_ref, ok, error, actor, created_at
       FROM ${table(ctx, "site_changes")}
      WHERE company_id = $1 AND site_id = $2
      ORDER BY created_at DESC
      LIMIT $3`,
    [companyId, siteId, limit],
  );
  return rows.map((row) => ({
    endpoint: row.endpoint,
    target: row.target,
    reason: row.reason,
    changeId: row.change_ref,
    ok: row.ok,
    error: row.error,
    actor: row.actor,
    at: iso(row.created_at),
  }));
}

// ---------------------------------------------------------------------------
// Sharing with the other plugins
// ---------------------------------------------------------------------------

export function siteEvent(site: SiteRecord): CrmSiteEvent {
  return {
    id: site.id,
    clientKind: site.clientKind,
    clientRef: site.clientRef,
    label: site.label,
    url: site.url,
    platform: site.platform,
    seoPlugin: site.seoPlugin,
    hosting: site.hosting,
    access: site.access,
    projectId: site.projectId,
    connectorStatus: site.connectorStatus,
    connectorVersion: site.connectorVersion,
    connectorSeenAt: site.connectorSeenAt,
    updatedAt: site.updatedAt,
  };
}

async function emitSite(ctx: PluginContext, companyId: string, id: string): Promise<void> {
  const fresh = await getSite(ctx, companyId, id);
  if (!fresh) return;
  try {
    await ctx.events.emit("site.upserted", companyId, siteEvent(fresh));
  } catch (error) {
    ctx.logger.info("CRM site emit failed; re-sent by the emit jobs", { siteId: id, error: error instanceof Error ? error.message : String(error) });
  }
}

export async function emitSites(ctx: PluginContext, companyId: string, sinceSeconds: number | null): Promise<number> {
  const sites = await sitesChangedSince(ctx, companyId, sinceSeconds);
  for (const site of sites) await ctx.events.emit("site.upserted", companyId, siteEvent(site));
  return sites.length;
}

// ---------------------------------------------------------------------------
// What people and agents see (never the key)
// ---------------------------------------------------------------------------

export function siteOut(site: SiteRecord, prefix: string | null) {
  const health = site.health;
  return {
    id: site.id,
    client: refOf(site.clientKind, site.clientRef),
    label: site.label,
    url: site.url,
    platform: site.platform,
    seoPlugin: site.seoPlugin,
    hosting: site.hosting,
    access: site.access,
    projectId: site.projectId,
    projectLink: site.projectId ? pagePath(prefix, `/projects/${site.projectId}`) : null,
    webRoot: site.webRoot,
    notes: site.notes,
    summary: siteSummary(site),
    connector: {
      status: site.connectorStatus,
      keyId: site.connectorKey ? connectorKeyId(site.connectorKey) : null,
      version: site.connectorVersion,
      protocol: typeof health.connectorProtocol === "string" ? health.connectorProtocol : null,
      bundledVersion: BUNDLED_CONNECTOR_VERSION,
      updateAvailable: connectorUpdateVia(site.connectorVersion) !== null,
      updateVia: connectorUpdateVia(site.connectorVersion),
      seenAt: site.connectorSeenAt,
      error: site.connectorError,
    },
    health: Object.keys(health).length > 0 ? health : null,
    updatedAt: site.updatedAt,
  };
}

// ---------------------------------------------------------------------------
// The bundled Connector: version checks and where the zip is served
// ---------------------------------------------------------------------------

/** Where the CRM serves its own Connector zip from when the settings do not say otherwise (also the Connector's self-update host allow-list default). */
export const DEFAULT_PUBLIC_ORIGIN = "https://paperclip.partnersinbiz.online";

/**
 * How an out-of-date Connector gets the bundled version: `wp-connector` (the site is 1.1+ and updates itself),
 * `wp-admin upload` (1.0.x has no update route: a person uploads the zip once) or null (current, or version unknown).
 */
export function connectorUpdateVia(installed: string | null | undefined, bundled: string = BUNDLED_CONNECTOR_VERSION): "wp-connector" | "wp-admin upload" | null {
  if (compareVersions(installed, bundled) !== -1) return null;
  return compareVersions(installed, CONNECTOR_SELF_UPDATE_MIN_VERSION) === -1 ? "wp-admin upload" : "wp-connector";
}

/**
 * The address a site downloads the bundled Connector from: this plugin's public static file
 * `<origin>/_plugins/<installation uuid>/ui/pib-connector.zip` (the uuid is learned when the CRM page is opened).
 * The origin is the CRM setting publicBaseUrl, else DEFAULT_PUBLIC_ORIGIN. Null until the page has been opened once.
 */
export async function connectorZipUrl(ctx: PluginContext, companyId: string): Promise<string | null> {
  const base = await pluginUiBase(ctx);
  if (!base) return null;
  let origin = DEFAULT_PUBLIC_ORIGIN;
  try {
    const configured = (await readConfig(ctx, companyId)).publicBaseUrl;
    if (typeof configured === "string" && configured.trim()) origin = new URL(requirePublicBaseUrl(configured)).origin;
  } catch {
    // An unusable setting falls back to the default origin.
  }
  return `${origin}${base}pib-connector.zip`;
}

/** The health line about the installed Connector version, or null when it is current or unknown. */
export function connectorVersionWarning(installed: string | null | undefined, zipUrl: string | null, bundled: string = BUNDLED_CONNECTOR_VERSION): string | null {
  const via = connectorUpdateVia(installed, bundled);
  if (via === "wp-connector") return `Connector ${installed} is out of date (bundled ${bundled}): run wp-connector update.`;
  if (via === "wp-admin upload") {
    return `Connector ${installed} is out of date (bundled ${bundled}) and this version cannot update itself (it has no 1.1 routes): a person uploads the new zip once in wp-admin → Plugins → Add New → Upload Plugin (replace the current one). Put that on Needs you with the download link${zipUrl ? `: ${zipUrl}` : " (the CRM client page, Websites)"}. After that, wp-connector update works.`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function str(params: Record<string, unknown>, key: string, max = 500): string | null | undefined {
  const value = params[key];
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string") throw new CrmError(`${key} must be text`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new CrmError(`${key} is too long (max ${max} characters)`);
  return trimmed || null;
}

/** `acme.co.za` / `https://www.acme.co.za/` → `https://www.acme.co.za` (scheme and host only). */
export function normalizeSiteUrl(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new CrmError("url is required, e.g. https://acme.co.za");
  const trimmed = value.trim();
  let parsed: URL;
  try {
    parsed = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
  } catch {
    throw new CrmError(`${trimmed} is not a website address`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new CrmError("The site must use http or https");
  if (!parsed.hostname.includes(".") || parsed.username || parsed.password) throw new CrmError(`${trimmed} is not a public website address`);
  return `${parsed.protocol}//${parsed.hostname.toLowerCase()}${parsed.port ? `:${parsed.port}` : ""}`;
}

function accessList(value: unknown): SiteAccessKind[] {
  if (!Array.isArray(value)) throw new CrmError(`access must be a list: ${SITE_ACCESS_KINDS.join(", ")}`);
  const unknown = value.filter((item) => !(SITE_ACCESS_KINDS as readonly unknown[]).includes(item));
  if (unknown.length > 0) throw new CrmError(`Unknown access: ${unknown.join(", ")}. Use ${SITE_ACCESS_KINDS.join(", ")}.`);
  return SITE_ACCESS_KINDS.filter((kind) => value.includes(kind));
}

function actorOf(viewer: Viewer): string | null {
  return viewer.agentId ? `agent:${viewer.agentId}` : viewer.userId ? `user:${viewer.userId}` : null;
}

async function requireProject(ctx: PluginContext, companyId: string, projectId: string): Promise<{ id: string; name: string; privacyOwnerUserId: string | null }> {
  const project = await ctx.projects.get(projectId, companyId).catch(() => null);
  if (!project) throw new CrmError(`Project ${projectId} was not found in this company (list-client-projects shows the projects)`);
  const owner = (project as { privacyOwnerUserId?: unknown }).privacyOwnerUserId;
  return { id: String(project.id), name: String((project as { name?: unknown }).name ?? "Project"), privacyOwnerUserId: typeof owner === "string" && owner ? owner : null };
}

/** The project must be linked to this client (`client_projects`); else the same answer as an unknown project. */
async function requireProjectOfClient(ctx: PluginContext, companyId: string, projectId: string, client: { kind: ClientKind; id: string }): Promise<void> {
  const links = await projectLinks(ctx, companyId);
  if (!links.some((link) => link.project_id === projectId && link.client_kind === client.kind && link.client_ref === client.id)) {
    throw new CrmError(`Project ${projectId} was not found in this company (list-client-projects shows the projects)`);
  }
}

async function requireSite(ctx: PluginContext, viewer: Viewer, params: Record<string, unknown>): Promise<SiteRecord> {
  const id = typeof params.siteId === "string" ? params.siteId.trim() : "";
  if (!id) throw new CrmError("siteId is required (list-client-sites shows the ids)");
  const site = await getSite(ctx, viewer.companyId, id);
  const notFound = `Site ${id} was not found (list-client-sites shows the ids)`;
  if (!site) throw new CrmError(notFound);
  await requireClientOfRecord(ctx, viewer, { kind: site.clientKind, id: site.clientRef }, notFound);
  return site;
}

function requirePerson(viewer: Viewer, source: "agent" | "human", what: string): void {
  if (source !== "human" || viewer.agentId) throw new CrmError(`Only a person can ${what}. Ask them on the CRM client page (Websites).`);
}

// ---------------------------------------------------------------------------
// Sites: tools and actions
// ---------------------------------------------------------------------------

export async function listClientSitesTool(ctx: PluginContext, viewer: Viewer, params: Record<string, unknown>) {
  const client = parseClientRef(params.client);
  const name = await requireClient(ctx, viewer, client);
  const prefix = await companyPrefix(ctx, viewer.companyId);
  const sites = await listSites(ctx, viewer.companyId, client.kind, client.id);
  return {
    client: refOf(client.kind, client.id),
    name,
    sites: sites.map((site) => siteOut(site, prefix)),
    ...(sites.length === 0 ? { next: "No websites yet. Add each one with save-client-site (url, platform, and for WordPress the SEO plugin)." } : {}),
  };
}

export async function saveClientSite(ctx: PluginContext, viewer: Viewer, params: Record<string, unknown>, source: "agent" | "human") {
  const siteId = typeof params.siteId === "string" && params.siteId.trim() ? params.siteId.trim() : null;
  const existing = siteId ? await requireSite(ctx, viewer, { siteId }) : null;
  let clientKind: ClientKind;
  let clientRef: string;
  if (existing) {
    clientKind = existing.clientKind;
    clientRef = existing.clientRef;
    if (params.client !== undefined) {
      const moved = parseClientRef(params.client);
      if (moved.kind !== clientKind || moved.id !== clientRef) {
        requirePerson(viewer, source, "move a website to another client");
        await requireClient(ctx, viewer, moved);
        clientKind = moved.kind;
        clientRef = moved.id;
      }
    }
  } else {
    const client = parseClientRef(params.client);
    await requireClient(ctx, viewer, client);
    clientKind = client.kind;
    clientRef = client.id;
  }

  const url = params.url !== undefined || !existing ? normalizeSiteUrl(params.url) : existing.url;
  const key = siteKey(url);
  if (!key) throw new CrmError(`${url} is not a website address`);
  const clash = await siteByKey(ctx, viewer.companyId, key);
  if (clash && clash.id !== existing?.id) {
    throw new CrmError(`${key} is already saved as a website of ${refOf(clash.clientKind, clash.clientRef)} (site ${clash.id}). Change that one instead.`);
  }
  if (existing && existing.connectorKey && siteKey(existing.url) !== key) {
    requirePerson(viewer, source, "change the address of a connected WordPress site");
  }

  const platform = params.platform !== undefined ? member(SITE_PLATFORMS, params.platform) : existing?.platform ?? "other";
  if (!platform) throw new CrmError(`platform must be one of ${SITE_PLATFORMS.join(", ")}`);
  let seoPlugin: SiteSeoPlugin | null = existing?.seoPlugin ?? null;
  if (params.seoPlugin !== undefined) {
    if (params.seoPlugin === null || params.seoPlugin === "") seoPlugin = null;
    else {
      seoPlugin = member(SITE_SEO_PLUGINS, params.seoPlugin);
      if (!seoPlugin) throw new CrmError(`seoPlugin must be one of ${SITE_SEO_PLUGINS.join(", ")}`);
    }
  }
  if (platform !== "wordpress") seoPlugin = null;
  let access = params.access !== undefined ? accessList(params.access) : existing?.access ?? [];
  if (existing?.connectorKey && !access.includes("connector")) {
    // The key stays until a person disconnects the site; keep the access in step with it.
    access = SITE_ACCESS_KINDS.filter((kind) => kind === "connector" || access.includes(kind));
  }
  if (access.includes("connector") && platform !== "wordpress") throw new CrmError("The PiB Connector only works on WordPress sites (set platform: wordpress)");

  let projectId = existing?.projectId ?? null;
  if (params.projectId !== undefined) {
    const raw = str(params, "projectId", 100);
    projectId = raw ? (await requireProject(ctx, viewer.companyId, raw)).id : null;
    // Stage B-3: under a `linked` decision only a project of this same client (its workspace and env are the client's).
    if (projectId && viewer.linkedCompanyIds && raw !== existing?.projectId) await requireProjectOfClient(ctx, viewer.companyId, projectId, { kind: clientKind, id: clientRef });
  }
  if ((access.includes("repo") || access.includes("sftp")) && !projectId) {
    throw new CrmError("repo and sftp access need the site's Paperclip project (projectId): its workspace holds the code, and its env holds the SFTP login");
  }

  const next: SiteRecord = {
    id: existing?.id ?? randomUUID(),
    companyId: viewer.companyId,
    clientKind,
    clientRef,
    label: params.label !== undefined ? str(params, "label", 80) ?? null : existing?.label ?? null,
    url,
    platform,
    seoPlugin,
    hosting: params.hosting !== undefined ? str(params, "hosting", 60) ?? null : existing?.hosting ?? null,
    access,
    projectId,
    webRoot: params.webRoot !== undefined ? webRoot(params.webRoot) : existing?.webRoot ?? null,
    notes: params.notes !== undefined ? str(params, "notes", 2000) ?? null : existing?.notes ?? null,
    connectorKey: existing?.connectorKey ?? null,
    connectorStatus: existing?.connectorStatus ?? "none",
    connectorVersion: existing?.connectorVersion ?? null,
    connectorSeenAt: existing?.connectorSeenAt ?? null,
    connectorError: existing?.connectorError ?? null,
    health: existing?.health ?? {},
    createdAt: existing?.createdAt ?? null,
    updatedAt: new Date().toISOString(),
  };
  await writeSite(ctx, next, existing ? null : actorOf(viewer));
  await emitSite(ctx, viewer.companyId, next.id);
  const prefix = await companyPrefix(ctx, viewer.companyId);
  const saved = (await getSite(ctx, viewer.companyId, next.id))!;
  return {
    site: siteOut(saved, prefix),
    created: !existing,
    ...(saved.platform === "wordpress" && !saved.connectorKey
      ? { next: "WordPress site: a person connects the PiB Connector on the CRM client page (Websites → Connect WordPress). Until then SEO changes go through Needs you." }
      : {}),
  };
}

/** A path under the SFTP home, e.g. `public_html`. No `..`, no shell characters. */
function webRoot(value: unknown): string | null {
  if (value === null || value === "") return null;
  if (typeof value !== "string") throw new CrmError("webRoot must be text, e.g. public_html");
  const trimmed = value.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  if (trimmed.length > 200 || trimmed.split("/").includes("..") || !/^[A-Za-z0-9._\-/~]+$/.test(trimmed)) {
    throw new CrmError("webRoot must be a plain folder path, e.g. public_html or /usr/www/users/acme/public_html");
  }
  return trimmed;
}

export async function deleteClientSite(ctx: PluginContext, viewer: Viewer, params: Record<string, unknown>, source: "agent" | "human") {
  requirePerson(viewer, source, "remove a website");
  const site = await requireSite(ctx, viewer, params);
  await removeSite(ctx, viewer.companyId, site.id);
  await sendHandoff(ctx, viewer.companyId, "site.deleted", { key: `site:${site.id}:deleted`, id: site.id });
  return { removed: site.id, note: site.connectorKey ? "The Connector plugin is still installed on the site. Deactivate it in wp-admin → Plugins if it is no longer needed." : undefined };
}

/**
 * A person starts (or restarts) pairing: a new key, shown once. The old key
 * stops working as soon as the site has the new one.
 */
export async function connectClientSite(ctx: PluginContext, viewer: Viewer, params: Record<string, unknown>, source: "agent" | "human") {
  const site = await requireSite(ctx, viewer, params);
  const byAgent = source !== "human" || Boolean(viewer.agentId);
  // An agent may pair only a site it can already change over SFTP: the key gives it nothing new.
  if (byAgent && !(site.access.includes("sftp") && site.projectId)) {
    requirePerson(viewer, source, "connect a WordPress site without SFTP access");
  }
  if (site.platform !== "wordpress") throw new CrmError("Only WordPress sites use the PiB Connector. Set the platform to WordPress first.");
  const key = newConnectorKey();
  const next: SiteRecord = {
    ...site,
    connectorKey: key,
    connectorStatus: "pending",
    connectorError: null,
    access: SITE_ACCESS_KINDS.filter((kind) => kind === "connector" || site.access.includes(kind)),
    updatedAt: new Date().toISOString(),
  };
  await writeSite(ctx, next, null);
  await emitSite(ctx, viewer.companyId, site.id);
  const base = await pluginUiBase(ctx);
  if (byAgent) {
    const root = site.webRoot ?? "<webRoot>";
    return {
      siteId: site.id,
      key,
      keyId: connectorKeyId(key),
      download: base ? `${base}pib-connector.zip` : null,
      steps: [
        "Download pib-connector.zip: `download` is a path on this Paperclip server, so fetch the origin of $PAPERCLIP_API_URL plus that path (curl -fsSLO), then unzip it.",
        `Upload the pib-connector folder to ${root}/wp-content/plugins/pib-connector/ over SFTP (pib-wp-deploy skill: backup, upload, sha256 readback).`,
        `Write ${root}/wp-content/pib-connector-key.php with exactly: <?php return '<the key>'; (never print the key in comments or logs).`,
        `Copy pib-connector/mu-loader/pib-connector-loader.php to ${root}/wp-content/mu-plugins/ so it loads without activation.`,
        "Call check-client-site. Connected: note it on the issue; the key id must match.",
      ],
      note: "Treat the key like a password: it is only in this result and in the key file on the site.",
    };
  }
  return {
    siteId: site.id,
    key,
    keyId: connectorKeyId(key),
    download: base ? `${base}pib-connector.zip` : null,
    steps: [
      "Download pib-connector.zip (the link on this panel).",
      `In ${site.url}/wp-admin → Plugins → Add New → Upload Plugin, upload the zip and activate it.`,
      "Open Settings → PiB Connector, paste the key and save. The page then shows the same key id as here.",
      "Come back here and press Check.",
    ],
    note: "The key is shown only now. If you lose it, press Connect again for a new one.",
  };
}

/** Ping and read health; records the result on the site. People and agents may check. */
export async function checkClientSite(ctx: PluginContext, viewer: Viewer, params: Record<string, unknown>) {
  const site = await requireSite(ctx, viewer, params);
  return refreshSite(ctx, site, actorOf(viewer));
}

export async function refreshSite(ctx: PluginContext, site: SiteRecord, actor: string | null) {
  const prefix = await companyPrefix(ctx, site.companyId);
  if (!site.connectorKey) {
    return { site: siteOut(site, prefix), connected: false, error: "No Connector key yet: a person presses Connect WordPress on the CRM client page." };
  }
  try {
    const ping = await callConnector(ctx, site, "ping", {}, { actor });
    const health = await callConnector(ctx, site, "health", {}, { actor });
    await saveHealth(ctx, site, health, ping);
    const zipUrl = await connectorZipUrl(ctx, site.companyId);
    return { site: siteOut((await getSite(ctx, site.companyId, site.id))!, prefix), connected: true, warnings: healthWarnings(health, zipUrl) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await markConnectorError(ctx, site, message);
    return { site: siteOut((await getSite(ctx, site.companyId, site.id))!, prefix), connected: false, error: message };
  }
}

/** Stores a successful health read on the site (status, installed Connector version, snapshot) and tells the other modules. */
async function saveHealth(ctx: PluginContext, site: SiteRecord, health: Record<string, unknown>, ping: Record<string, unknown> = {}): Promise<void> {
  const detected = member(SITE_SEO_PLUGINS, asRecord(health.seoPlugin).key);
  const connector = asRecord(health.connector);
  const next: SiteRecord = {
    ...site,
    seoPlugin: detected ?? site.seoPlugin,
    connectorStatus: "connected",
    connectorVersion: typeof connector.version === "string" ? connector.version : typeof asRecord(ping.connector).version === "string" ? String(asRecord(ping.connector).version) : site.connectorVersion,
    connectorSeenAt: new Date().toISOString(),
    connectorError: null,
    health: healthSnapshot(health),
    updatedAt: new Date().toISOString(),
  };
  await writeSite(ctx, next, null);
  await emitSite(ctx, site.companyId, site.id);
}

async function markConnectorError(ctx: PluginContext, site: SiteRecord, message: string): Promise<void> {
  // A pending site stays pending until it has answered once.
  const status: ConnectorStatus = site.connectorStatus === "pending" ? "pending" : "error";
  if (site.connectorStatus === status && site.connectorError === message) return;
  await writeSite(ctx, { ...site, connectorStatus: status, connectorError: message.slice(0, 500), updatedAt: new Date().toISOString() }, null);
  await emitSite(ctx, site.companyId, site.id);
}

/** The parts of `health` worth keeping on the record (small, no plugin list beyond names and versions). */
function healthSnapshot(health: Record<string, unknown>): Record<string, unknown> {
  const plugins = Array.isArray(health.plugins) ? health.plugins.slice(0, 80) : [];
  return {
    checkedAt: new Date().toISOString(),
    wordpress: asRecord(health.wordpress).version ?? null,
    php: asRecord(health.php).version ?? null,
    theme: asRecord(health.theme).name ?? null,
    seoPlugin: health.seoPlugin ?? null,
    sitemap: health.sitemap ?? null,
    redirectsProvider: health.redirectsProvider ?? null,
    blogPublic: asRecord(health.site).blogPublic ?? null,
    features: asRecord(health.connector).features ?? null,
    connectorProtocol: asRecord(health.connector).protocol ?? null,
    selfUpdate: Array.isArray(asRecord(health.connector).endpoints) ? (asRecord(health.connector).endpoints as unknown[]).includes("self/update") : null,
    updates: health.updates ?? null,
    plugins: plugins.map((p) => {
      const row = asRecord(p);
      return { name: row.name ?? row.file ?? null, version: row.version ?? null, active: row.active ?? null };
    }),
  };
}

const OG_PLUGIN = /open ?graph|og tags|social meta/i;
const MAINTENANCE_PLUGIN = /maintenance|coming soon/i;

/** Active plugins that fight the SEO setup: duplicate og: tags, or a maintenance mode that can answer crawlers with 503. */
export function pluginConflictWarnings(plugins: unknown): string[] {
  const out: string[] = [];
  const active = (Array.isArray(plugins) ? plugins : []).map(asRecord).filter((p) => p.active === true && p.mustUse !== true);
  const nameOf = (p: Record<string, unknown>) => String(p.name ?? p.file ?? "").trim();
  const og = active.map(nameOf).filter((n) => OG_PLUGIN.test(n));
  if (og.length > 0) {
    out.push(
      `${og.join(", ")} is active next to the SEO plugin and can print duplicate og: tags (check-meta on a page shows two of each). Set the share title, description and image with wp-seo (ogTitle, ogDescription, ogImage), then check-meta. If the tags are still doubled, put "deactivate ${og[0]}" on Needs you for a person (plugins are deactivated, never deleted, and only by a person).`,
    );
  }
  const maintenance = active.map(nameOf).filter((n) => MAINTENANCE_PLUGIN.test(n));
  if (maintenance.length > 0) {
    out.push(
      `${maintenance.join(", ")} is active. Maintenance or coming-soon mode can answer crawlers with 503 or a holding page: run crawler-sim on the home page and a deep page as Googlebot. If it does not return 200 with the real content, put "switch off maintenance mode or deactivate ${maintenance[0]}" on Needs you for a person (deactivate, never delete).`,
    );
  }
  return out;
}

function healthWarnings(health: Record<string, unknown>, zipUrl: string | null = null): string[] {
  const out: string[] = [];
  const versionWarning = connectorVersionWarning(asRecord(health.connector).version as string | undefined, zipUrl);
  if (versionWarning) out.push(versionWarning);
  const site = asRecord(health.site);
  if (site.blogPublic === false || site.blogPublic === 0 || site.blogPublic === "0") {
    out.push("Search engines are discouraged on this site (Settings → Reading). Nothing will rank until that is switched off: wp-robots allowSearchEngines: true.");
  }
  const seo = asRecord(health.seoPlugin);
  if (seo.key === "none") out.push("No SEO plugin: the Connector prints titles, descriptions and schema itself.");
  out.push(...pluginConflictWarnings(health.plugins));
  const updates = asRecord(health.updates);
  if (Number(updates.plugins ?? 0) > 5) out.push(`${updates.plugins} plugin updates are waiting.`);
  return out;
}

// ---------------------------------------------------------------------------
// Connector tools (wp-*)
// ---------------------------------------------------------------------------

/** Tool name → op → endpoint. */
const WP_TOOLS: Record<string, Record<string, ConnectorEndpoint>> = {
  "wp-health": { get: "health" },
  "wp-seo": { get: "seo/get", set: "seo/set", list: "seo/list" },
  "wp-schema": { get: "schema/get", set: "schema/set" },
  "wp-redirects": { list: "redirects/list", set: "redirects/set", delete: "redirects/delete" },
  "wp-robots": { get: "robots/get", set: "robots/set" },
  "wp-sitemap": { get: "sitemap/get", set: "sitemap/set" },
  "wp-plugins": { list: "plugins/list", backups: "plugins/backups", install: "plugins/install", rollback: "plugins/rollback" },
  "wp-media": { list: "media/list", sideload: "media/sideload", "set-featured": "media/set-featured", alt: "media/alt" },
  "wp-content": {
    get: "posts/get",
    images: "posts/images",
    "img-alt": "posts/img-alt",
    update: "posts/update",
    create: "posts/create",
    publish: "posts/publish",
  },
  "wp-verify": { get: "verify/get", set: "verify/set" },
  "wp-archive": { get: "archive/get", set: "archive/set" },
  "wp-connector": { update: "self/update", rollback: "self/rollback" },
  "wp-log": { get: "log" },
  "wp-undo": { set: "undo" },
};

export const WP_TOOL_NAMES = Object.keys(WP_TOOLS);

const SEO_TARGET = ["url", "postId", "termId", "taxonomy", "postTypeArchive"];
const SEO_FIELDS = ["title", "description", "canonical", "noindex", "nofollow", "focusKeyword", "ogTitle", "ogDescription", "ogImage"];

/**
 * Parameters each endpoint passes through to the site (everything else is dropped).
 * `self/update` passes nothing from the caller: the CRM sets zipUrl and sha256 itself (see planConnectorUpdate).
 */
export const PASS: Partial<Record<ConnectorEndpoint, string[]>> = {
  "seo/get": SEO_TARGET,
  "seo/set": [...SEO_TARGET, ...SEO_FIELDS, "reason"],
  "seo/list": ["postType", "status", "search", "page", "perPage", "missing"],
  "schema/get": ["url", "postId", "site"],
  "schema/set": ["url", "postId", "site", "id", "piece", "remove", "reason"],
  "redirects/set": ["from", "to", "code", "reason"],
  "redirects/delete": ["from", "reason"],
  "robots/set": ["extraLines", "allowSearchEngines", "reason"],
  "sitemap/set": ["seoPluginSitemap", "excludePostIds", "reason"],
  "plugins/install": ["zipUrl", "sha256", "slug", "reason"],
  "plugins/rollback": ["backupId", "reason"],
  "media/list": ["search", "postId", "missingAlt", "mime", "page", "perPage"],
  "media/sideload": ["imageUrl", "title", "alt", "filename", "postId", "reason"],
  "media/set-featured": ["postId", "attachmentId", "imageUrl", "alt", "title", "reason"],
  "media/alt": ["items", "reason"],
  "posts/get": ["postId", "url"],
  "posts/images": ["postId", "url"],
  "posts/img-alt": ["postId", "url", "alts", "reason"],
  "posts/update": ["postId", "url", "title", "content", "excerpt", "slug", "reason"],
  "posts/create": ["postType", "title", "content", "excerpt", "slug", "parentId", "reason"],
  "posts/publish": ["postId", "reason"],
  "verify/get": [],
  "verify/set": ["metaTags", "files", "reason"],
  "archive/get": ["url", "termId", "taxonomy"],
  "archive/set": ["url", "termId", "taxonomy", "html", "position", "reason"],
  "self/update": [],
  "self/rollback": ["backupId", "reason"],
  log: ["limit"],
  undo: ["changeId", "reason"],
};

function targetOf(params: Record<string, unknown>): string | null {
  for (const key of ["url", "from", "postTypeArchive", "slug", "imageUrl", "backupId", "changeId"]) {
    if (typeof params[key] === "string" && params[key]) return String(params[key]).slice(0, 300);
  }
  if (typeof params.postId === "number") return `post:${params.postId}`;
  if (typeof params.termId === "number") return `term:${params.termId}`;
  if (typeof params.attachmentId === "number") return `media:${params.attachmentId}`;
  if (Array.isArray(params.metaTags) || Array.isArray(params.files)) {
    const tags = Array.isArray(params.metaTags) ? params.metaTags.length : null;
    const files = Array.isArray(params.files) ? params.files.length : null;
    return `verify: ${[tags !== null ? `${tags} meta tag${tags === 1 ? "" : "s"}` : null, files !== null ? `${files} file${files === 1 ? "" : "s"}` : null].filter(Boolean).join(", ")}`;
  }
  if (Array.isArray(params.items)) return `media:${params.items.length} images`;
  if (typeof params.title === "string" && params.title) return `new: ${params.title}`.slice(0, 300);
  if (params.site === true) return "site";
  return null;
}

/** What `wp-connector update` will send: the bundled build, from this plugin's own address. Refuses when there is nothing to do or the site cannot self-update. */
async function planConnectorUpdate(ctx: PluginContext, viewer: Viewer, site: SiteRecord, actor: string | null): Promise<{ zipUrl: string; sha256: string; installed: string }> {
  const health = await callConnector(ctx, site, "health", {}, { actor });
  await saveHealth(ctx, site, health);
  const connector = asRecord(health.connector);
  const installed = typeof connector.version === "string" ? connector.version : null;
  const zipUrl = await connectorZipUrl(ctx, viewer.companyId);
  if (!installed || !parseVersion(installed)) {
    throw new CrmError(`${site.url} did not report a Connector version. Run check-client-site and try again; if it still does not, a person checks the plugin in wp-admin.`);
  }
  if (compareVersions(installed, BUNDLED_CONNECTOR_VERSION) !== -1) {
    throw new CrmError(`${site.url} already runs Connector ${installed} (bundled ${BUNDLED_CONNECTOR_VERSION}): nothing to update.`);
  }
  const endpoints = connector.endpoints;
  const hasRoute = Array.isArray(endpoints) ? endpoints.includes("self/update") : compareVersions(installed, CONNECTOR_SELF_UPDATE_MIN_VERSION) !== -1;
  if (!hasRoute) {
    throw new CrmError(`Connector ${installed} on ${site.url} cannot update itself (no self/update route before ${CONNECTOR_SELF_UPDATE_MIN_VERSION}). ${connectorVersionWarning(installed, zipUrl) ?? ""} Put the one-time zip upload on Needs you.`.trim());
  }
  if (!zipUrl) {
    throw new CrmError("The CRM does not know its own download address yet: open the CRM page once in Paperclip (or set publicBaseUrl in the CRM settings), then run wp-connector update again.");
  }
  return { zipUrl, sha256: BUNDLED_CONNECTOR_SHA256, installed };
}

/** rest_no_route on a 1.1 endpoint from a site that answers health means an older Connector, not a missing one. */
async function explainMissingRoute(ctx: PluginContext, site: SiteRecord, endpoint: ConnectorEndpoint, actor: string | null): Promise<CrmError | null> {
  const needs13 = CONNECTOR_V13_ENDPOINTS.includes(endpoint);
  const needs12 = CONNECTOR_V12_ENDPOINTS.includes(endpoint);
  if (!needs13 && !needs12 && !CONNECTOR_V11_ENDPOINTS.includes(endpoint)) return null;
  try {
    const health = await callConnector(ctx, site, "health", {}, { actor });
    await saveHealth(ctx, site, health);
    const installed = typeof asRecord(health.connector).version === "string" ? String(asRecord(health.connector).version) : "unknown version";
    const zipUrl = await connectorZipUrl(ctx, site.companyId);
    const how = connectorVersionWarning(installed, zipUrl) ?? `Run wp-health and check that the plugin is current.`;
    return new CrmError(`${site.url} has no ${endpoint} route: it runs Connector ${installed}, which is older than the ${needs13 ? "1.3" : needs12 ? "1.2" : "1.1"} routes this tool needs. ${how}`);
  } catch {
    return null;
  }
}

export async function runWpTool(ctx: PluginContext, viewer: Viewer, name: string, params: Record<string, unknown>, source: "agent" | "human") {
  const ops = WP_TOOLS[name];
  if (!ops) throw new CrmError(`Unknown tool ${name}`);
  const opNames = Object.keys(ops);
  const op = typeof params.op === "string" && params.op ? params.op : opNames.length === 1 ? opNames[0]! : "";
  const endpoint = ops[op];
  if (!endpoint) throw new CrmError(`op must be one of ${opNames.join(", ")}`);
  const site = await requireSite(ctx, viewer, params);
  if (site.platform !== "wordpress") throw new CrmError(`${site.url} is not a WordPress site`);
  if (!site.connectorKey) {
    throw new CrmError(`${site.url} has no PiB Connector yet. A person connects it on the CRM client page (Websites → Connect WordPress); until then put the exact change set on Needs you.`);
  }
  const writes = CONNECTOR_ENDPOINTS[endpoint];
  const reason = typeof params.reason === "string" ? params.reason.trim().slice(0, 500) : "";
  // The approved page an open page grant lets this agent write change (PAR-9131 T2b): its success emits site.changed.
  let grantedPage: string | null = null;
  if (writes && source === "agent") {
    const check = await signoffCheck(ctx, site, endpoint, params);
    if (check.refusal) throw new CrmError(check.refusal);
    grantedPage = check.page;
  }
  if (writes && !reason) throw new CrmError("reason is required for a change: one line on why (it is kept in the site's log)");
  if (endpoint === "plugins/install" || endpoint === "plugins/rollback") {
    requirePerson(viewer, source, "install or roll back WordPress plugins through the Connector");
  }
  if (endpoint === "self/update" && (params.zipUrl !== undefined || params.sha256 !== undefined)) {
    throw new CrmError(`wp-connector update takes no zipUrl or sha256: the CRM sends the Connector build it ships (${BUNDLED_CONNECTOR_VERSION}) from its own address. Leave them out.`);
  }
  const body: Record<string, unknown> = {};
  for (const key of PASS[endpoint] ?? []) if (params[key] !== undefined) body[key] = params[key];
  if (reason) body.reason = reason;
  const actor = actorOf(viewer);
  let target = targetOf(params);
  let updatePlan: { zipUrl: string; sha256: string; installed: string } | null = null;
  let sent = false;
  try {
    if (endpoint === "self/update") {
      updatePlan = await planConnectorUpdate(ctx, viewer, site, actor);
      body.zipUrl = updatePlan.zipUrl;
      body.sha256 = updatePlan.sha256;
      target = `connector ${updatePlan.installed} → ${BUNDLED_CONNECTOR_VERSION}`;
    }
    sent = true;
    const data = await callConnector(ctx, site, endpoint, body, { actor });
    if (writes) {
      const changeRef = typeof data.changeId === "string" ? data.changeId : null;
      const at = new Date().toISOString();
      await recordChange(ctx, { companyId: viewer.companyId, siteId: site.id, endpoint, target, reason: reason || null, changeRef, ok: true, error: null, actor, pageUrl: grantedPage, at });
      if (grantedPage) {
        const changed: SiteChangedPayload = { siteId: site.id, url: grantedPage, endpoint, changeId: changeRef, at };
        // A lost event is sent again by the 5-minute replay, so a failure here never fails the write.
        await ctx.events.emit(SITE_CHANGED_EVENT, viewer.companyId, changed as unknown as Record<string, unknown>).catch((error) => ctx.logger.info("CRM site.changed emit failed", { siteId: site.id, error: String(error) }));
      }
    }
    if (endpoint === "self/update" || endpoint === "self/rollback") {
      // The installed version changed: read it back so the site record and every module show the new one.
      await refreshSite(ctx, (await getSite(ctx, site.companyId, site.id)) ?? site, actor).catch(() => undefined);
    } else if (site.connectorStatus !== "connected") {
      await writeSite(ctx, { ...site, connectorStatus: "connected", connectorError: null, connectorSeenAt: new Date().toISOString(), updatedAt: new Date().toISOString() }, null);
      await emitSite(ctx, viewer.companyId, site.id);
    }
    const next =
      endpoint === "self/update"
        ? `Run check-client-site: the site should now report Connector ${BUNDLED_CONNECTOR_VERSION}. Then re-check one page with check-meta or crawler-sim. If the site misbehaves, wp-connector rollback with the backupId from this result.`
        : endpoint === "self/rollback"
          ? "Run check-client-site to confirm the restored version, then re-check a page with check-meta or crawler-sim."
          : "Check it on the live site (check-meta, validate-schema, check-sitemap or crawler-sim; for wp-verify fetch the home page or the file URL and confirm the exact content). A page cache can hold the old version for a few minutes. wp-undo with the changeId reverts it (uploads from wp-media sideload and Connector updates cannot be undone).";
    return {
      siteId: site.id,
      site: site.url,
      endpoint,
      ...data,
      ...(endpoint === "self/update" && updatePlan ? { installedBefore: updatePlan.installed, bundledVersion: BUNDLED_CONNECTOR_VERSION } : {}),
      ...(writes ? { next } : {}),
    };
  } catch (error) {
    let failure: unknown = error;
    if (sent && error instanceof ConnectorError && error.code === "pib_not_installed" && error.status !== null) {
      const explained = await explainMissingRoute(ctx, site, endpoint, actor);
      if (explained) failure = explained;
    }
    const message = failure instanceof Error ? failure.message : String(failure);
    if (writes && sent) {
      await recordChange(ctx, { companyId: viewer.companyId, siteId: site.id, endpoint, target, reason: reason || null, changeRef: null, ok: false, error: message.slice(0, 500), actor }).catch(() => undefined);
    }
    if (isConnectionFailure(failure)) await markConnectorError(ctx, site, message).catch(() => undefined);
    if (failure instanceof ConnectorError && failure.code === "pib_disabled") {
      throw new CrmError(`${message} A person switches it on in ${site.url}/wp-admin → Settings → PiB Connector.`);
    }
    throw failure;
  }
}

export async function siteChangesTool(ctx: PluginContext, viewer: Viewer, params: Record<string, unknown>) {
  const site = await requireSite(ctx, viewer, params);
  const limit = Math.min(100, Math.max(1, Number(params.limit ?? 30) || 30));
  return { siteId: site.id, site: site.url, changes: await recentChanges(ctx, viewer.companyId, site.id, limit) };
}

// ---------------------------------------------------------------------------
// Client projects
// ---------------------------------------------------------------------------

interface ProjectLinkRow {
  id: string;
  client_kind: string;
  client_ref: string;
  project_id: string;
  kind: string | null;
  created_at: unknown;
}

async function projectLinks(ctx: PluginContext, companyId: string): Promise<ProjectLinkRow[]> {
  return ctx.db.query<ProjectLinkRow>(
    `SELECT id, client_kind, client_ref, project_id, kind, created_at FROM ${table(ctx, "client_projects")} WHERE company_id = $1 ORDER BY created_at`,
    [companyId],
  );
}

/**
 * The guard every project link shares (link-client-project and the canary): a project belongs to one client.
 * `existing` is the project's row, `takenBy` the same row when another client holds it (the caller refuses then).
 */
export async function projectLinkOf(ctx: PluginContext, companyId: string, projectId: string, client: { kind: ClientKind; id: string }) {
  const links = await projectLinks(ctx, companyId);
  const existing = links.find((link) => link.project_id === projectId) ?? null;
  const takenBy = existing && (existing.client_kind !== client.kind || existing.client_ref !== client.id) ? existing : null;
  return { links, existing, takenBy };
}

/** Writes the link (one row per project: a racing second link does nothing) and tells the other modules. Check `projectLinkOf` first. */
export async function insertProjectLink(ctx: PluginContext, companyId: string, client: { kind: ClientKind; id: string }, projectId: string, kind: string | null, createdBy: string | null): Promise<void> {
  await ctx.db.execute(
    `INSERT INTO ${table(ctx, "client_projects")} (id, company_id, client_kind, client_ref, project_id, kind, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (company_id, project_id) DO NOTHING`,
    [randomUUID(), companyId, client.kind, client.id, projectId, kind, createdBy],
  );
  await emitClientProjects(ctx, companyId, { clientKind: client.kind, clientRef: client.id });
}

interface ProjectSummary {
  id: string;
  name: string;
  urlKey: string | null;
  status: string | null;
  repoUrl: string | null;
  archived: boolean;
  pluginManaged: boolean;
}

async function companyProjects(ctx: PluginContext, companyId: string): Promise<ProjectSummary[]> {
  const projects = await ctx.projects.list({ companyId, limit: 500 });
  return projects.map((project) => {
    const p = project as unknown as Record<string, unknown> & { managedByPlugin?: unknown };
    const primary = (p.primaryWorkspace ?? null) as { repoUrl?: string | null } | null;
    const codebase = (p.codebase ?? null) as { repoUrl?: string | null } | null;
    return {
      id: String(p.id),
      name: String(p.name ?? "Project"),
      urlKey: typeof p.urlKey === "string" ? p.urlKey : null,
      status: typeof p.status === "string" ? p.status : null,
      repoUrl: primary?.repoUrl ?? codebase?.repoUrl ?? null,
      archived: Boolean(p.archivedAt),
      pluginManaged: Boolean(p.managedByPlugin),
    };
  });
}

function projectOut(project: ProjectSummary, prefix: string | null, kind: string | null = null) {
  return {
    projectId: project.id,
    name: project.name,
    status: project.status,
    repoUrl: project.repoUrl,
    archived: project.archived,
    kind,
    link: pagePath(prefix, `/projects/${project.urlKey ?? project.id}`),
  };
}

function words(value: string): string[] {
  return value.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length >= 3 && !["and", "the", "pty", "ltd"].includes(word));
}

/** The client's projects, and (with `candidates`) the company's projects that belong to no client yet. */
export async function clientProjects(ctx: PluginContext, viewer: Viewer, client: { kind: ClientKind; id: string }, name: string, options: { candidates: boolean }) {
  const prefix = await companyPrefix(ctx, viewer.companyId);
  const [links, projects] = await Promise.all([projectLinks(ctx, viewer.companyId), companyProjects(ctx, viewer.companyId).catch(() => [] as ProjectSummary[])]);
  const byId = new Map(projects.map((project) => [project.id, project]));
  const mine = links.filter((link) => link.client_kind === client.kind && link.client_ref === client.id);
  const linked = mine.map((link) => {
    const project = byId.get(link.project_id);
    return project ? projectOut(project, prefix, link.kind) : { projectId: link.project_id, name: "Project not found (deleted?)", status: null, repoUrl: null, archived: true, kind: link.kind, link: null };
  });
  // Stage B-3: the workspace's projects that belong to no client are not his to see under a `linked` decision.
  if (!options.candidates || viewer.linkedCompanyIds) return options.candidates ? { linked, candidates: [] } : { linked };
  const taken = new Set(links.map((link) => link.project_id));
  const tokens = words(name);
  const candidates = projects
    .filter((project) => !taken.has(project.id) && !project.archived && !project.pluginManaged)
    .map((project) => ({ ...projectOut(project, prefix), suggested: tokens.length > 0 && tokens.some((token) => project.name.toLowerCase().includes(token)) }))
    .sort((a, b) => Number(b.suggested) - Number(a.suggested) || a.name.localeCompare(b.name));
  return { linked, candidates };
}

export interface RelatedCompanyProject {
  projectId: string;
  name: string;
  status: string | null;
  repoUrl: string | null;
  archived: boolean;
  kind: string | null;
  link: string | null;
  client: string;
  companyId: string;
  companyName: string;
  roleLabel?: string | null;
  viaContacts?: string[];
}

export interface LinkedCompanySummary {
  client: string;
  id: string;
  name: string;
  roleLabel: string | null;
  projectCount: number;
}

interface ContactCompanyRow {
  contact_id: string;
  account_id: string;
  role_label: string | null;
}

interface NamedRow {
  id: string;
  name: string;
}

/**
 * Projects held by companies linked to a contact (when `client` is a contact)
 * or by sibling companies that share contacts with a projectless company
 * (e.g. a holding/operator company whose contact owns the brand companies that
 * hold the Paperclip projects). Respects `viewer.linkedCompanyIds`.
 */
async function relatedClientProjects(
  ctx: PluginContext,
  viewer: Viewer,
  client: { kind: ClientKind; id: string },
  links: ProjectLinkRow[],
  byId: Map<string, ProjectSummary>,
  prefix: string | null,
): Promise<{ relatedCompanyProjects: RelatedCompanyProject[]; linkedCompanies: LinkedCompanySummary[] }> {
  const [ccRows, companies, contacts] = await Promise.all([
    ctx.db
      .query<ContactCompanyRow>(`SELECT contact_id, account_id, role_label FROM ${table(ctx, "contact_companies")} WHERE company_id = $1`, [viewer.companyId])
      .catch(() => [] as ContactCompanyRow[]),
    ctx.db
      .query<NamedRow>(`SELECT id, name FROM ${table(ctx, "companies")} WHERE company_id = $1`, [viewer.companyId])
      .catch(() => [] as NamedRow[]),
    client.kind === "company"
      ? ctx.db
          .query<NamedRow>(`SELECT id, name FROM ${table(ctx, "contacts")} WHERE company_id = $1`, [viewer.companyId])
          .catch(() => [] as NamedRow[])
      : Promise.resolve([] as NamedRow[]),
  ]);
  const companyNames = new Map(companies.map((c) => [c.id, c.name]));
  const contactNames = new Map(contacts.map((c) => [c.id, c.name]));
  const allowedCompany = (accountId: string) =>
    companyNames.has(accountId) && (!viewer.linkedCompanyIds || viewer.linkedCompanyIds.includes(accountId));

  const projectFor = (link: ProjectLinkRow) => {
    const project = byId.get(link.project_id);
    return project
      ? projectOut(project, prefix, link.kind)
      : { projectId: link.project_id, name: "Project not found (deleted?)", status: null, repoUrl: null, archived: true, kind: link.kind, link: null };
  };

  if (client.kind === "contact") {
    const seenAccounts = new Set<string>();
    const linkedCompanies: LinkedCompanySummary[] = [];
    const relatedCompanyProjects: RelatedCompanyProject[] = [];
    for (const row of ccRows) {
      if (row.contact_id !== client.id || seenAccounts.has(row.account_id) || !allowedCompany(row.account_id)) continue;
      seenAccounts.add(row.account_id);
      const companyName = companyNames.get(row.account_id) ?? row.account_id;
      const accountLinks = links.filter((link) => link.client_kind === "company" && link.client_ref === row.account_id);
      linkedCompanies.push({
        client: refOf("company", row.account_id),
        id: row.account_id,
        name: companyName,
        roleLabel: row.role_label ?? null,
        projectCount: accountLinks.length,
      });
      for (const link of accountLinks) {
        relatedCompanyProjects.push({
          ...projectFor(link),
          client: refOf("company", row.account_id),
          companyId: row.account_id,
          companyName,
          roleLabel: row.role_label ?? null,
        });
      }
    }
    return { relatedCompanyProjects, linkedCompanies };
  }

  // Company: find contacts linked to this company, then sibling companies those contacts belong to.
  const sharedContactIds = new Set(ccRows.filter((row) => row.account_id === client.id).map((row) => row.contact_id));
  if (sharedContactIds.size === 0) return { relatedCompanyProjects: [], linkedCompanies: [] };
  const siblingContacts = new Map<string, Set<string>>();
  for (const row of ccRows) {
    if (row.account_id === client.id || !sharedContactIds.has(row.contact_id) || !allowedCompany(row.account_id)) continue;
    const names = siblingContacts.get(row.account_id) ?? new Set<string>();
    names.add(contactNames.get(row.contact_id) ?? row.contact_id);
    siblingContacts.set(row.account_id, names);
  }
  const relatedCompanyProjects: RelatedCompanyProject[] = [];
  for (const [accountId, viaSet] of siblingContacts) {
    const companyName = companyNames.get(accountId) ?? accountId;
    const viaContacts = [...viaSet];
    for (const link of links.filter((item) => item.client_kind === "company" && item.client_ref === accountId)) {
      relatedCompanyProjects.push({
        ...projectFor(link),
        client: refOf("company", accountId),
        companyId: accountId,
        companyName,
        viaContacts,
      });
    }
  }
  return { relatedCompanyProjects, linkedCompanies: [] };
}

export async function listClientProjectsTool(ctx: PluginContext, viewer: Viewer, params: Record<string, unknown>) {
  const client = parseClientRef(params.client);
  const name = await requireClient(ctx, viewer, client);
  const prefix = await companyPrefix(ctx, viewer.companyId);
  const [links, projects] = await Promise.all([projectLinks(ctx, viewer.companyId), companyProjects(ctx, viewer.companyId).catch(() => [] as ProjectSummary[])]);
  const byId = new Map(projects.map((project) => [project.id, project]));
  const mine = links.filter((link) => link.client_kind === client.kind && link.client_ref === client.id);
  const linked = mine.map((link) => {
    const project = byId.get(link.project_id);
    return project ? projectOut(project, prefix, link.kind) : { projectId: link.project_id, name: "Project not found (deleted?)", status: null, repoUrl: null, archived: true, kind: link.kind, link: null };
  });
  const candidates = viewer.linkedCompanyIds
    ? []
    : (() => {
        const taken = new Set(links.map((link) => link.project_id));
        const tokens = words(name);
        return projects
          .filter((project) => !taken.has(project.id) && !project.archived && !project.pluginManaged)
          .map((project) => ({ ...projectOut(project, prefix), suggested: tokens.length > 0 && tokens.some((token) => project.name.toLowerCase().includes(token)) }))
          .sort((a, b) => Number(b.suggested) - Number(a.suggested) || a.name.localeCompare(b.name));
      })();

  const needsRelated = client.kind === "contact" || linked.length === 0;
  const related = needsRelated
    ? await relatedClientProjects(ctx, viewer, client, links, byId, prefix)
    : { relatedCompanyProjects: [] as RelatedCompanyProject[], linkedCompanies: [] as LinkedCompanySummary[] };

  let next: string | undefined;
  if (linked.length === 0 && related.relatedCompanyProjects.length > 0) {
    next =
      client.kind === "contact"
        ? `Projects for ${name} live on their linked companies (see relatedCompanyProjects). Pick the company and project that match the work.`
        : `No projects linked directly to ${name}, but its contact(s) are linked to other client companies with projects (see relatedCompanyProjects). Pick the right client project from there, or link one of unlinkedProjects.`;
  } else if (linked.length === 0) {
    next = "No projects linked yet. link-client-project links one of unlinkedProjects (suggested ones match the client's name).";
  }

  return {
    client: refOf(client.kind, client.id),
    name,
    projects: linked,
    ...(related.linkedCompanies.length > 0 ? { linkedCompanies: related.linkedCompanies } : {}),
    ...(related.relatedCompanyProjects.length > 0 ? { relatedCompanyProjects: related.relatedCompanyProjects } : {}),
    unlinkedProjects: candidates.slice(0, 40),
    ...(next ? { next } : {}),
  };
}

export async function linkClientProject(ctx: PluginContext, viewer: Viewer, params: Record<string, unknown>) {
  const client = parseClientRef(params.client);
  await requireClient(ctx, viewer, client);
  const projectId = typeof params.projectId === "string" ? params.projectId.trim() : "";
  if (!projectId) throw new CrmError("projectId is required (list-client-projects shows them)");
  const project = await requireProject(ctx, viewer.companyId, projectId);
  const ref = refOf(client.kind, client.id);

  // kind: absent leaves it as it is, null clears it, a string sets it (one project per kind and client).
  let kind: string | null | undefined;
  if (params.kind !== undefined) {
    if (params.kind !== null && !CLIENT_PROJECT_KINDS.includes(params.kind as ClientProjectKind)) {
      throw new CrmError(`Unknown kind '${String(params.kind)}'. Use one of: ${CLIENT_PROJECT_KINDS.join(", ")}.`);
    }
    kind = params.kind as string | null;
  }

  const { links, existing, takenBy } = await projectLinkOf(ctx, viewer.companyId, project.id, client);
  if (takenBy) {
    throw new CrmError(`${project.name} already belongs to ${refOf(takenBy.client_kind as ClientKind, takenBy.client_ref)}. A person unlinks it there first.`);
  }
  if (existing && (kind === undefined || kind === existing.kind)) {
    return { projectId: project.id, name: project.name, client: ref, alreadyLinked: true, kind: existing.kind };
  }
  // Under a `linked` decision (PAR-15265): a NEW link is his only for his own company (requireClient above) and a project
  // he made. The host gives a plugin no per-person project read, so the project's creator (`privacyOwnerUserId`, set
  // from the acting person when the project is created) must be the acting person. Any other project, or no person,
  // is refused: a link would open the project's Drive files to him.
  if (!existing && viewer.linkedCompanyIds) {
    const creator = project.privacyOwnerUserId;
    if (!viewer.userId || creator !== viewer.userId) {
      throw new CrmError("You work only on your own companies' projects: link a project you created, or ask a person with full CRM access");
    }
  }

  const kindTaken = (holder?: string) => new CrmError(`${ref} already has a ${kind} project${holder ? ` (${holder})` : ""}. Relink that one to another kind or null first.`);
  if (kind) {
    const holder = links.find((link) => link.client_kind === client.kind && link.client_ref === client.id && link.project_id !== project.id && link.kind === kind);
    if (holder) throw kindTaken((await requireProject(ctx, viewer.companyId, holder.project_id).catch(() => null))?.name ?? holder.project_id);
  }

  try {
    if (existing) {
      await ctx.db.execute(`UPDATE ${table(ctx, "client_projects")} SET kind = $1 WHERE id = $2`, [kind ?? null, existing.id]);
      await emitClientProjects(ctx, viewer.companyId, { clientKind: client.kind, clientRef: client.id });
      return { projectId: project.id, name: project.name, client: ref, linked: true, kind: kind ?? null, kindChanged: true, previousKind: existing.kind };
    }
    await insertProjectLink(ctx, viewer.companyId, client, project.id, kind ?? null, actorOf(viewer));
  } catch (err) {
    // Two requests racing for the same kind: the partial unique index lets one win.
    const code = (err as { code?: unknown } | null)?.code;
    if (kind && (code === "23505" || /duplicate key|unique/i.test(String((err as Error)?.message)))) throw kindTaken();
    throw err;
  }
  return { projectId: project.id, name: project.name, client: ref, linked: true, kind: kind ?? null };
}

export async function unlinkClientProject(ctx: PluginContext, viewer: Viewer, params: Record<string, unknown>, source: "agent" | "human") {
  requirePerson(viewer, source, "unlink a project from a client");
  const client = parseClientRef(params.client);
  await requireClient(ctx, viewer, client);
  const projectId = typeof params.projectId === "string" ? params.projectId.trim() : "";
  if (!projectId) throw new CrmError("projectId is required");

  // Read the link before deleting so we can emit for the client
  const rows = await ctx.db.query<{ client_kind: "company" | "contact"; client_ref: string }>(
    `SELECT client_kind, client_ref FROM ${table(ctx, "client_projects")}
     WHERE company_id = $1 AND client_kind = $2 AND client_ref = $3 AND project_id = $4`,
    [viewer.companyId, client.kind, client.id, projectId],
  );
  const existingLink = rows[0];

  await ctx.db.execute(
    `DELETE FROM ${table(ctx, "client_projects")} WHERE company_id = $1 AND client_kind = $2 AND client_ref = $3 AND project_id = $4`,
    [viewer.companyId, client.kind, client.id, projectId],
  );

  // Emit only if the link existed
  if (existingLink) {
    await emitClientProjects(ctx, viewer.companyId, { clientKind: existingLink.client_kind, clientRef: existingLink.client_ref });
  }

  return { projectId, unlinked: true };
}

/** Sites and projects for the client workspace page. */
export async function clientSitesAndProjects(ctx: PluginContext, viewer: Viewer, client: { kind: ClientKind; id: string }, name: string) {
  const prefix = await companyPrefix(ctx, viewer.companyId);
  const [sites, projects, base] = await Promise.all([
    listSites(ctx, viewer.companyId, client.kind, client.id).catch(() => [] as SiteRecord[]),
    clientProjects(ctx, viewer, client, name, { candidates: true }).catch(() => ({ linked: [], candidates: [] })),
    pluginUiBase(ctx),
  ]);
  return {
    sites: sites.map((site) => siteOut(site, prefix)),
    projects: projects.linked,
    projectOptions: projects.candidates ?? [],
    connectorDownload: base ? `${base}pib-connector.zip` : null,
  };
}
