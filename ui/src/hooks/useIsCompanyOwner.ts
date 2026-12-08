import { useQuery } from "@tanstack/react-query";
import { accessApi, type CurrentBoardAccess } from "@/api/access";
import { queryKeys } from "@/lib/queryKeys";

/**
 * Whether the board may read owner-only data of `companyId` (spend per
 * member, PAR-16278), judged from the current board access snapshot. Mirrors
 * the server's `assertCompanyOwner`: the local implicit board and instance
 * admins pass; otherwise the membership of that company must be an active
 * `owner`. False while the snapshot is unknown. The server stays
 * authoritative; this only hides what would end in a 403.
 */
export function isCompanyOwner(
  companyId: string | null | undefined,
  boardAccess: CurrentBoardAccess | undefined,
): boolean {
  if (!boardAccess) return false;
  if (boardAccess.source === "local_implicit" || boardAccess.isInstanceAdmin) return true;
  if (!companyId) return false;
  const membership = boardAccess.memberships?.find(
    (item) => item.companyId === companyId && item.status === "active",
  );
  return membership?.membershipRole === "owner";
}

export function useIsCompanyOwner(companyId: string | null | undefined): boolean {
  const boardAccess = useQuery({
    queryKey: queryKeys.access.currentBoardAccess,
    queryFn: () => accessApi.getCurrentBoardAccess(),
    enabled: !!companyId,
    staleTime: 30_000,
  });
  return isCompanyOwner(companyId, boardAccess.data);
}
