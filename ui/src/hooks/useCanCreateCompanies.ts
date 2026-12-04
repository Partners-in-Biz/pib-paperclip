import { useQuery } from "@tanstack/react-query";
import { accessApi } from "@/api/access";
import { authApi } from "@/api/auth";
import { healthApi } from "@/api/health";
import { queryKeys } from "@/lib/queryKeys";

/**
 * Returns whether the signed-in user is allowed to create new organizations
 * (instance admin, local_trusted implicit board, or granted `company_creator`).
 * Fails closed (`false`) while loading or when unauthenticated.
 */
export function useCanCreateCompanies(): {
  canCreateCompanies: boolean;
  loaded: boolean;
} {
  const healthQuery = useQuery({
    queryKey: queryKeys.health,
    queryFn: () => healthApi.get(),
    retry: false,
    staleTime: 60_000,
  });
  const isLocalTrusted = healthQuery.data?.deploymentMode === "local_trusted";

  const sessionQuery = useQuery({
    queryKey: queryKeys.auth.session,
    queryFn: () => authApi.getSession(),
    retry: false,
  });

  const bootstrapAccess = sessionQuery.data?.boardBootstrap?.boardAccess;
  const hasSession = Boolean(sessionQuery.data?.session || sessionQuery.data?.user);

  const boardAccessQuery = useQuery({
    queryKey: queryKeys.access.currentBoardAccess,
    queryFn: () => accessApi.getCurrentBoardAccess(),
    enabled: hasSession && !isLocalTrusted,
    retry: false,
    staleTime: 30_000,
    initialData: bootstrapAccess
      ? {
          user: sessionQuery.data?.user ?? null,
          userId: bootstrapAccess.userId,
          isInstanceAdmin: bootstrapAccess.isInstanceAdmin,
          canCreateCompanies: bootstrapAccess.canCreateCompanies,
          companyIds: bootstrapAccess.companyIds,
          source: "session",
          keyId: null,
        }
      : undefined,
  });

  if (isLocalTrusted) {
    return { canCreateCompanies: true, loaded: true };
  }

  const access = boardAccessQuery.data ?? bootstrapAccess;
  if (access) {
    return {
      canCreateCompanies: Boolean(access.canCreateCompanies ?? access.isInstanceAdmin),
      loaded: true,
    };
  }

  const loaded = !sessionQuery.isPending && (!hasSession || !boardAccessQuery.isPending);
  return { canCreateCompanies: false, loaded };
}
