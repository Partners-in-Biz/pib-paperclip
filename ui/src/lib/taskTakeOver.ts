import type { CurrentBoardAccess } from "../api/access";
import type { TaskTakeOverResponse } from "../api/issues";

/**
 * Mirrors the route's owner check (`assertCompanyOwner`): an active owner of the
 * task's company, or an instance admin. Display only; the route refuses anyone else.
 */
export function canTakeOverTask(
  companyId: string | null | undefined,
  access: CurrentBoardAccess | null | undefined,
): boolean {
  if (!companyId || !access) return false;
  if (access.isInstanceAdmin) return true;
  return Boolean(
    access.memberships?.some(
      (m) => m.companyId === companyId && m.status === "active" && m.membershipRole === "owner",
    ),
  );
}

export function summarizeTakeOver(result: TaskTakeOverResponse) {
  const people = new Set<string>();
  let unprovenWrites = 0;
  for (const task of result.tasks) {
    task.removedUserIds.forEach((id) => people.add(id));
    unprovenWrites += task.removedUnprovenWrites;
  }
  const rows = result.tasks.reduce((n, t) => n + t.removedUserIds.length + t.removedUnprovenWrites, 0);
  return {
    rows,
    people: people.size,
    unprovenWrites,
    subtasks: Math.max(0, result.tasks.length - 1),
    tasks: result.tasks.length,
  };
}
