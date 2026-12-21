/**
 * Host API calls from the Setup page (same-origin, board session cookie).
 */
import { unwrapRefusal } from "@partnersinbiz/pib-plugin-ui";
import { MODULES, type SetupStatus } from "../kit-setup.js";
import { parseSecretCatalog, type SecretLite } from "../model-key.js";
import { parseRuns, RUNS_LIMIT, type RunLite } from "../own-key.js";
import { parseSetupStatus } from "../status.js";
import { parseCompanyAgents } from "../team.js";
import { projectsHaveRepository } from "../templates.js";

export interface PluginRecordLite {
  id: string;
  pluginKey: string;
  status: string;
  version: string | null;
  displayName: string;
  schema: unknown;
}

export interface CompanyLite {
  id: string;
  name: string;
  issuePrefix: string | null;
}

const PIB_KEYS = new Set<string>(Object.values(MODULES).flatMap((module) => [...module.plugins]));

async function readJson(res: Response): Promise<unknown> {
  return res.json().catch(() => null);
}

function errorFrom(body: unknown, fallback: string): Error {
  if (body && typeof body === "object") {
    const record = body as Record<string, unknown>;
    const text = record.error ?? record.message;
    if (typeof text === "string" && text) return new Error(text);
  }
  return new Error(fallback);
}

/** Every installed plugin key the host lists (all states), or null when the list cannot be read. Sent with the enforce switch. */
export async function fetchInstalledPluginKeys(): Promise<string[] | null> {
  try {
    const res = await fetch("/api/plugins", { credentials: "include", headers: { accept: "application/json" } });
    if (!res.ok) return null;
    const body = await readJson(res);
    const list = Array.isArray(body) ? body : Array.isArray((body as { data?: unknown })?.data) ? (body as { data: unknown[] }).data : null;
    if (!list) return null;
    return list.flatMap((raw) => (raw && typeof raw === "object" && typeof (raw as { pluginKey?: unknown }).pluginKey === "string" ? [(raw as { pluginKey: string }).pluginKey] : []));
  } catch {
    return null;
  }
}

/** Installed PiB plugins by key (every install state, not only ready). */
export async function fetchInstalledPlugins(): Promise<Record<string, PluginRecordLite>> {
  const res = await fetch("/api/plugins", { credentials: "include", headers: { accept: "application/json" } });
  const body = await readJson(res);
  if (!res.ok) throw errorFrom(body, "Could not list plugins");
  const list = Array.isArray(body) ? body : Array.isArray((body as { data?: unknown })?.data) ? ((body as { data: unknown[] }).data) : [];
  const out: Record<string, PluginRecordLite> = {};
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const row = raw as Record<string, unknown>;
    const key = typeof row.pluginKey === "string" ? row.pluginKey : null;
    if (!key || !PIB_KEYS.has(key) || typeof row.id !== "string") continue;
    const manifest = row.manifestJson && typeof row.manifestJson === "object" ? (row.manifestJson as Record<string, unknown>) : {};
    out[key] = {
      id: row.id,
      pluginKey: key,
      status: typeof row.status === "string" ? row.status : "unknown",
      version: typeof row.version === "string" ? row.version : null,
      displayName: typeof manifest.displayName === "string" ? manifest.displayName : key,
      schema: manifest.instanceConfigSchema ?? null,
    };
  }
  return out;
}

export type LiveResult = { ok: true; status: SetupStatus } | { ok: false; reason: string };

/** The plugin's own setup check: GET /api/plugins/<key>/api/setup-status. */
export async function fetchLiveStatus(pluginKey: string, companyId: string): Promise<LiveResult> {
  try {
    const res = await fetch(`/api/plugins/${encodeURIComponent(pluginKey)}/api/setup-status?companyId=${encodeURIComponent(companyId)}`, {
      credentials: "include",
      headers: { accept: "application/json" },
    });
    const body = await readJson(res);
    if (!res.ok) {
      if (res.status === 404) return { ok: false, reason: "This version of the plugin has no setup check yet. Upgrade it." };
      if (res.status === 503) return { ok: false, reason: "The plugin is not running. Enable it, or wait for it to start." };
      return { ok: false, reason: errorFrom(body, `Setup check failed (${res.status})`).message };
    }
    const status = parseSetupStatus(body, pluginKey);
    return status ? { ok: true, status } : { ok: false, reason: "The plugin answered, but not with a setup status. Upgrade it." };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : "Setup check failed" };
  }
}

/** Runs another plugin's action ("Do it for me"). */
export async function runPluginAction(pluginKey: string, actionKey: string, companyId: string, params: Record<string, unknown> = {}): Promise<unknown> {
  const res = await fetch(`/api/plugins/${encodeURIComponent(pluginKey)}/actions/${encodeURIComponent(actionKey)}`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ companyId, params }),
  });
  const body = await readJson(res);
  if (!res.ok) throw errorFrom(body, `The action failed (${res.status})`);
  // A guarded plugin answers a refusal as a 200: throw it, so "Do it for me" does not read it as done.
  return unwrapRefusal(body && typeof body === "object" && "data" in body ? (body as { data: unknown }).data : body);
}

export async function fetchCompanies(): Promise<CompanyLite[]> {
  const res = await fetch("/api/companies?scope=accessible", { credentials: "include", headers: { accept: "application/json" } });
  const body = await readJson(res);
  if (!res.ok) throw errorFrom(body, "Could not list companies");
  const list = Array.isArray(body) ? body : [];
  return list
    .filter((row): row is Record<string, unknown> => !!row && typeof row === "object" && typeof (row as Record<string, unknown>).id === "string")
    .map((row) => ({
      id: row.id as string,
      name: typeof row.name === "string" ? row.name : (row.id as string),
      issuePrefix: typeof row.issuePrefix === "string" ? row.issuePrefix : null,
    }));
}

/** A plugin's saved settings for a company (`{}` when never saved). */
export async function fetchPluginConfig(pluginId: string, companyId: string): Promise<{ saved: boolean; config: Record<string, unknown> }> {
  const res = await fetch(`/api/plugins/${encodeURIComponent(pluginId)}/config?companyId=${encodeURIComponent(companyId)}`, {
    credentials: "include",
    headers: { accept: "application/json" },
  });
  const body = await readJson(res);
  if (!res.ok) throw errorFrom(body, `Could not read settings (${res.status})`);
  if (!body || typeof body !== "object") return { saved: false, config: {} };
  const record = body as Record<string, unknown>;
  const config = record.configJson && typeof record.configJson === "object" && !Array.isArray(record.configJson)
    ? (record.configJson as Record<string, unknown>)
    : {};
  return { saved: true, config };
}

export async function savePluginConfig(pluginId: string, companyId: string, configJson: Record<string, unknown>): Promise<void> {
  const res = await fetch(`/api/plugins/${encodeURIComponent(pluginId)}/config`, {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ companyId, configJson }),
  });
  if (!res.ok) throw errorFrom(await readJson(res), `Could not save settings (${res.status})`);
}

export interface CompanyInfoLite {
  name: string;
  prefix: string | null;
  /** The company asks the board to approve every new agent; null when the record does not say. */
  requireApproval: boolean | null;
}

/** One company's name, issue prefix and hire-approval rule. Null when it cannot be read. */
export async function fetchCompanyInfo(companyId: string): Promise<CompanyInfoLite | null> {
  try {
    const res = await fetch(`/api/companies/${encodeURIComponent(companyId)}`, { credentials: "include", headers: { accept: "application/json" } });
    const body = await readJson(res);
    if (!res.ok || !body || typeof body !== "object") return null;
    const row = ("data" in (body as object) && (body as { data?: unknown }).data && typeof (body as { data?: unknown }).data === "object" ? (body as { data: Record<string, unknown> }).data : (body as Record<string, unknown>));
    return {
      name: typeof row.name === "string" ? row.name : companyId,
      prefix: typeof row.issuePrefix === "string" ? row.issuePrefix : null,
      requireApproval: typeof row.requireBoardApprovalForNewAgents === "boolean" ? row.requireBoardApprovalForNewAgents : null,
    };
  } catch {
    return null;
  }
}

/** The company's secrets by id, name and key (never a value). Null when they cannot be read. */
export async function fetchSecretCatalog(companyId: string): Promise<SecretLite[] | null> {
  try {
    const res = await fetch(`/api/companies/${encodeURIComponent(companyId)}/secrets/catalog`, { credentials: "include", headers: { accept: "application/json" } });
    const body = await readJson(res);
    return res.ok ? parseSecretCatalog(body) : null;
  } catch {
    return null;
  }
}

/** The company's latest runs that report a billing type, newest first (needs `company_scope:read`, which a board user has). Null when they cannot be read. */
export async function fetchRecentRuns(companyId: string): Promise<RunLite[] | null> {
  try {
    const res = await fetch(`/api/companies/${encodeURIComponent(companyId)}/heartbeat-runs?limit=${RUNS_LIMIT}`, { credentials: "include", headers: { accept: "application/json" } });
    return res.ok ? parseRuns(await readJson(res)) : null;
  } catch {
    return null;
  }
}

/** Whether the company has a project with a repository. False when the projects cannot be read: the `client` profile then leaves the dev team out, and a repeat run can add it. */
export async function fetchHasRepository(companyId: string): Promise<boolean> {
  try {
    const res = await fetch(`/api/companies/${encodeURIComponent(companyId)}/projects`, { credentials: "include", headers: { accept: "application/json" } });
    return res.ok ? projectsHaveRepository(await readJson(res)) : false;
  } catch {
    return false;
  }
}

export interface MembersLite {
  currentUserRole: string | null;
  members: Array<{ userId: string; name: string | null; email: string | null; role: string | null }>;
}

/**
 * `GET /api/companies/:id/members`: the active human members and the viewer's own role. The route needs
 * `users:manage_permissions`; a refusal (an operator) reads as no role and no members, never as an error.
 */
export async function fetchMembers(companyId: string): Promise<MembersLite> {
  const res = await fetch(`/api/companies/${encodeURIComponent(companyId)}/members`, { credentials: "include", headers: { accept: "application/json" } });
  const body = (await readJson(res)) as { members?: unknown; access?: { currentUserRole?: unknown } } | null;
  if (res.status === 401 || res.status === 403) return { currentUserRole: null, members: [] };
  if (!res.ok) throw errorFrom(body, `Could not read the members (${res.status})`);
  type RawMember = { principalType?: unknown; principalId?: unknown; status?: unknown; membershipRole?: unknown; user?: { name?: unknown; email?: unknown } | null };
  const rows = Array.isArray(body?.members) ? (body.members as Array<RawMember | null>) : [];
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  const members: MembersLite["members"] = [];
  for (const m of rows) {
    if (!m || m.principalType !== "user" || m.status !== "active" || typeof m.principalId !== "string") continue;
    members.push({ userId: m.principalId, name: str(m.user?.name), email: str(m.user?.email), role: str(m.membershipRole) });
  }
  return { currentUserRole: str(body?.access?.currentUserRole), members };
}

/** Agent names by id, for the report list. Empty when the agents cannot be read. */
export async function fetchAgentNames(companyId: string): Promise<Record<string, string>> {
  try {
    const res = await fetch(`/api/companies/${encodeURIComponent(companyId)}/agents`, { credentials: "include", headers: { accept: "application/json" } });
    return res.ok ? Object.fromEntries(parseCompanyAgents(await readJson(res)).map((agent) => [agent.id, agent.name])) : {};
  } catch {
    return {};
  }
}

/** Sets one agent's adapter `env`. Only `env` is sent: the host merges adapter keys shallowly and replaces `env` whole. */
export async function patchAgentEnv(agentId: string, env: Record<string, unknown>): Promise<void> {
  const res = await fetch(`/api/agents/${encodeURIComponent(agentId)}`, {
    method: "PATCH",
    credentials: "include",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ adapterConfig: { env } }),
  });
  if (!res.ok) throw errorFrom(await readJson(res), `Could not update the agent (${res.status})`);
}
