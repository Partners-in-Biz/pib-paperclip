import { useQuery } from "@tanstack/react-query";
import { accessApi } from "@/api/access";
import { authApi } from "@/api/auth";
import { partnerSharesApi } from "@/api/partnerShares";
import { useMemberRestrictionGate } from "@/hooks/useMemberRestrictionGate";
import { memberRestrictionFor } from "@/lib/member-restriction";
import { queryKeys } from "@/lib/queryKeys";

/**
 * What the host screens show for marking tasks and comments shared with a
 * project's partners (M4 U2, plan 5.3, 5.7).
 *
 * `canMark` is false for a viewer, a restricted member (any mode) and while the
 * session is unknown. The server decides in the end (403); hiding only follows it.
 *
 * `projectShared` comes from the partner-shares overview, which the server
 * answers only to an unrestricted owner or admin. For anyone else it stays false,
 * so a member sees the control only on items already marked shared.
 */
export function usePartnerMarking(companyId: string | null | undefined, projectId: string | null | undefined) {
  const gate = useMemberRestrictionGate(companyId);
  const { data: session } = useQuery({ queryKey: queryKeys.auth.session, queryFn: () => authApi.getSession() });
  const { data: access } = useQuery({
    queryKey: queryKeys.access.currentBoardAccess,
    queryFn: () => accessApi.getCurrentBoardAccess(),
  });
  const role = access?.memberships?.find((m) => m.companyId === companyId && m.status === "active")?.membershipRole ?? null;
  const restricted = memberRestrictionFor(session?.memberRestrictions, companyId).restricted;
  const canMark = Boolean(companyId) && !gate.closed && !restricted && role !== null && role !== "viewer";
  const overview = useQuery({
    queryKey: queryKeys.projects.partnerShares(companyId ?? "", projectId ?? ""),
    queryFn: () => partnerSharesApi.overview(companyId!, projectId!),
    enabled: canMark && Boolean(projectId) && (role === "owner" || role === "admin"),
    retry: false,
  });
  const projectShared = overview.data?.shares.some((share) => share.status === "pending" || share.status === "active") ?? false;
  return { canMark, projectShared };
}
