/**
 * Syncs a CRM company's "Managed by" people to the Paperclip Projects linked
 * to that company (`POST/DELETE /api/projects/:id/access-members`).
 *
 * Core Paperclip restricts a restricted member to projects where they have a
 * `project_access_members` row. Keeping that list in step with CRM "Managed by"
 * (and newly linked client projects) means an owner/admin only has to manage
 * client assignments in one place.
 */

export interface ProjectAccessSyncInput {
  companyId: string;
  projectIds: readonly string[];
  beforeUserIds: readonly string[];
  afterUserIds: readonly string[];
  fetchImpl?: typeof fetch;
}

export interface ProjectAccessSyncResult {
  syncedProjects: number;
  failedProjects: number;
  added: number;
  removed: number;
}

interface AccessMemberRow {
  id: string;
  subjectType: string;
  subjectId: string;
}

const uniqueIds = (ids: readonly (string | null | undefined)[]): string[] => [
  ...new Set(ids.filter((id): id is string => typeof id === "string" && id.trim().length > 0).map((id) => id.trim())),
];

/** Every user id on a CRM company's Managed by card (owner + extra managers). */
export function managerUserIdsOf(managers: { ownerUserId?: string | null; managerUserIds?: readonly string[] } | null | undefined): string[] {
  if (!managers) return [];
  return uniqueIds([managers.ownerUserId, ...(managers.managerUserIds ?? [])]);
}

function parseAccessMembers(body: unknown): AccessMemberRow[] | null {
  if (!Array.isArray(body)) return null;
  const out: AccessMemberRow[] = [];
  for (const row of body) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    if (typeof r.id === "string" && typeof r.subjectType === "string" && typeof r.subjectId === "string") {
      out.push({ id: r.id, subjectType: r.subjectType, subjectId: r.subjectId });
    }
  }
  return out;
}

/**
 * Ensures every user in `afterUserIds` has access to each project in `projectIds`,
 * and removes any user in `beforeUserIds` who is no longer in `afterUserIds`.
 *
 * Uses the signed-in owner/admin's browser session (`credentials: "include"`).
 * A 422 on DELETE (project privacy owner cannot be removed) or 404 is treated
 * as already settled, never a failure.
 */
export async function syncManagersToProjects(input: ProjectAccessSyncInput): Promise<ProjectAccessSyncResult> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const projectIds = uniqueIds(input.projectIds);
  const after = uniqueIds(input.afterUserIds);
  const afterSet = new Set(after);
  const toRemove = uniqueIds(input.beforeUserIds).filter((id) => !afterSet.has(id));
  const result: ProjectAccessSyncResult = { syncedProjects: 0, failedProjects: 0, added: 0, removed: 0 };
  if (!input.companyId || projectIds.length === 0 || (after.length === 0 && toRemove.length === 0)) return result;

  const qs = `?companyId=${encodeURIComponent(input.companyId)}`;
  for (const projectId of projectIds) {
    const base = `/api/projects/${encodeURIComponent(projectId)}/access-members`;
    let projectFailed = false;
    let existing: AccessMemberRow[] | null = null;
    try {
      const res = await fetchImpl(`${base}${qs}`, {
        credentials: "include",
        headers: { accept: "application/json" },
      });
      if (res.ok) existing = parseAccessMembers(await res.json());
    } catch {
      existing = null;
    }
    if (!existing) {
      result.failedProjects += 1;
      continue;
    }
    const existingByUser = new Map(existing.filter((m) => m.subjectType === "user").map((m) => [m.subjectId, m.id]));

    for (const userId of after) {
      if (existingByUser.has(userId)) continue;
      try {
        const res = await fetchImpl(`${base}${qs}`, {
          method: "POST",
          credentials: "include",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({ subjectType: "user", subjectId: userId }),
        });
        if (res.ok) result.added += 1;
        else projectFailed = true;
      } catch {
        projectFailed = true;
      }
    }

    for (const userId of toRemove) {
      const memberId = existingByUser.get(userId);
      if (!memberId) continue;
      try {
        const res = await fetchImpl(`${base}/${encodeURIComponent(memberId)}${qs}`, {
          method: "DELETE",
          credentials: "include",
          headers: { accept: "application/json" },
        });
        if (res.ok) result.removed += 1;
        else if (res.status !== 404 && res.status !== 422) projectFailed = true;
      } catch {
        projectFailed = true;
      }
    }

    if (projectFailed) result.failedProjects += 1;
    else result.syncedProjects += 1;
  }
  return result;
}

/** Human-readable summary suffix for a project-access sync result, or null when no projects were touched. */
export function projectSyncNote(result: ProjectAccessSyncResult): string | null {
  const total = result.syncedProjects + result.failedProjects;
  if (total === 0) return null;
  if (result.failedProjects === 0) {
    const noun = result.syncedProjects === 1 ? "linked project" : "linked projects";
    return `Synced access to ${result.syncedProjects} ${noun}.`;
  }
  const noun = result.failedProjects === 1 ? "linked project" : "linked projects";
  return `Could not sync ${result.failedProjects} ${noun} (check Manage restricted access on the project).`;
}
