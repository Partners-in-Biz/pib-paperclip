/**
 * The client's CRM profile, read by the SEO page to preselect the 90-day plan
 * when a sprint is created. The SEO worker may not read the CRM's tables, but
 * the page runs as the signed-in person, who can call the CRM's read-only
 * `crm.client-workspace` action. Anything missing or failing gives null and
 * the page falls back to a local service business for a client. That action is
 * `crm.companies:view` in the CRM's access table: a person with SEO and no CRM
 * gets a refusal (or a 403), which also gives null, so the SEO page shows
 * itself without the CRM's hint (PAR-12676).
 */
import type { ClientRef } from "@partnersinbiz/pib-plugin-kit/client-ref";
import { isRefusal } from "@partnersinbiz/pib-plugin-kit/refusal";
import type { ProfileHint } from "../engine/business-type.js";

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Services, audience, website and name from the CRM's workspace answer (`{ data: … }` or the bare body). Pure. */
export function parseCrmWorkspace(body: unknown): ProfileHint | null {
  const root = record(body);
  const data = record(root?.data) ?? root;
  if (!data || data.found === false || isRefusal(data) || isRefusal(root)) return null;
  const profile = record(data.profile);
  const company = record(data.company);
  const contact = record(data.contact);
  const services = Array.isArray(profile?.services) ? profile!.services.filter((s): s is string => typeof s === "string" && s.trim().length > 0) : [];
  const hint: ProfileHint = {
    services,
    audience: text(profile?.audience),
    website: text(profile?.website) ?? text(company?.domain),
    name: text(company?.name) ?? text(contact?.name),
  };
  return services.length || hint.audience || hint.website || hint.name ? hint : null;
}

export async function readCrmProfile(companyId: string, client: ClientRef): Promise<ProfileHint | null> {
  try {
    const res = await fetch("/api/plugins/partnersinbiz.crm/actions/crm.client-workspace", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ companyId, params: { kind: client.kind, id: client.id } }),
    });
    if (!res.ok) return null;
    return parseCrmWorkspace(await res.json().catch(() => null));
  } catch {
    return null;
  }
}

/** Extract an existing non-archived SEO project id from a `crm.client-workspace` payload. Pure. */
export function parseCrmSeoProjectId(body: unknown): string | null {
  const root = record(body);
  const data = record(root?.data) ?? root;
  if (!data || data.found === false || isRefusal(data) || isRefusal(root)) return null;
  const projects = record(data.projects);
  const linked = Array.isArray(projects?.linked) ? projects.linked : [];
  let byName: string | null = null;
  for (const item of linked) {
    const row = record(item);
    if (!row || row.archived === true) continue;
    const projectId = text(row.projectId);
    if (!projectId) continue;
    if (text(row.kind)?.toLowerCase() === "seo") return projectId;
    const name = text(row.name);
    if (!byName && name && /(?:·|-)\s*seo$/i.test(name)) byName = projectId;
  }
  return byName;
}

/**
 * Ensures a CRM client has a dedicated `<ClientName> · SEO` project before a
 * sprint is created, so sprint issues never fall back to the company-wide SEO
 * project (which restricted client managers cannot access). Best-effort: returns
 * null on failure so sprint creation still proceeds.
 */
export async function ensureClientSeoProject(
  companyId: string,
  client: ClientRef,
  clientName: string,
): Promise<string | null> {
  const trimmedName = clientName.trim();
  if (!trimmedName) return null;
  const targetName = `${trimmedName} · SEO`;
  const targetLower = targetName.toLowerCase();
  try {
    // 1. Check if CRM already has a linked SEO project for this client.
    const wsRes = await fetch("/api/plugins/partnersinbiz.crm/actions/crm.client-workspace", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ companyId, params: { kind: client.kind, id: client.id } }),
    }).catch(() => null);
    if (wsRes?.ok) {
      const existingLinked = parseCrmSeoProjectId(await wsRes.json().catch(() => null));
      if (existingLinked) return existingLinked;
    }

    // 2. Check if `<ClientName> · SEO` already exists in Paperclip projects.
    let projectId: string | null = null;
    const listRes = await fetch(`/api/companies/${encodeURIComponent(companyId)}/projects`, {
      credentials: "include",
      headers: { accept: "application/json" },
    }).catch(() => null);
    if (listRes?.ok) {
      const body = await listRes.json().catch(() => null);
      const rows = Array.isArray(body) ? body : Array.isArray(record(body)?.data) ? (record(body)!.data as unknown[]) : [];
      for (const item of rows) {
        const row = record(item);
        if (!row || row.archivedAt) continue;
        if (text(row.name)?.toLowerCase() === targetLower && text(row.id)) {
          projectId = text(row.id);
          break;
        }
      }
    }

    // 3. Create `<ClientName> · SEO` (restricted members automatically get project_access_members).
    if (!projectId) {
      const createRes = await fetch(`/api/companies/${encodeURIComponent(companyId)}/projects`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ name: targetName, status: "backlog" }),
      });
      if (!createRes.ok) return null;
      const created = record(await createRes.json().catch(() => null));
      projectId = text(created?.id) ?? text(record(created?.data)?.id);
      if (!projectId) return null;
    }

    // 4. Link it in CRM (`kind: "seo"`) so future sprints and other plugins see it.
    await fetch("/api/plugins/partnersinbiz.crm/actions/crm.link-client-project", {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        companyId,
        params: { client: `${client.kind}:${client.id}`, projectId, kind: "seo" },
      }),
    }).catch(() => null);

    return projectId;
  } catch {
    return null;
  }
}
