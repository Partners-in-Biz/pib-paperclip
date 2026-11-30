import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { PlanningCanvasAgentGrant } from "@paperclipai/shared";
import { planningCanvasesApi } from "@/api/planningCanvases";
import { Button } from "@/components/ui/button";
import { queryKeys } from "@/lib/queryKeys";

/**
 * Agents that can open a personal board through a grant (Q6, Q14). Owner or admin lists and revokes; nothing here
 * writes a grant. A revoked grant stays listed: the owner, in his own session, can allow it again (A3, Q12).
 */
export function AgentGrantsList({
  companyId,
  boardId,
  agentNames,
  owner,
  onError,
}: {
  companyId: string;
  boardId: string;
  agentNames: Map<string, string>;
  /** The signed-in person is the board owner. Only the owner sees "Allow again"; the server checks it too. */
  owner: boolean;
  onError: (message: string) => void;
}) {
  const queryClient = useQueryClient();
  const key = queryKeys.planningCanvases.grants(companyId, boardId);
  const { data, isLoading, error } = useQuery({ queryKey: key, queryFn: () => planningCanvasesApi.agentGrants(companyId, boardId) });
  const revoke = useMutation({
    mutationFn: (grantId: string) => planningCanvasesApi.revokeAgentGrant(companyId, boardId, grantId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key }),
    onError: (e) => onError(e instanceof Error ? e.message : "Could not revoke the grant."),
  });
  const allow = useMutation({
    mutationFn: (grantId: string) => planningCanvasesApi.allowAgentGrant(companyId, boardId, grantId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: key }),
    onError: (e) => onError(e instanceof Error ? e.message : "Could not allow the agent again."),
  });

  return (
    <AgentGrantsListView
      grants={data?.grants ?? []}
      enabled={data?.enabled ?? false}
      loaded={Boolean(data)}
      loading={isLoading}
      failed={Boolean(error)}
      agentNames={agentNames}
      owner={owner}
      busy={revoke.isPending || allow.isPending}
      onRevoke={(id) => revoke.mutate(id)}
      onAllow={(id) => allow.mutate(id)}
    />
  );
}

/** The list itself, without data loading (rendered by tests and the UI evidence harness). */
export function AgentGrantsListView({
  grants,
  enabled,
  loaded,
  loading,
  failed,
  agentNames,
  owner,
  busy,
  onRevoke,
  onAllow,
}: {
  grants: PlanningCanvasAgentGrant[];
  enabled: boolean;
  loaded: boolean;
  loading: boolean;
  failed: boolean;
  agentNames: Map<string, string>;
  owner: boolean;
  busy: boolean;
  onRevoke: (grantId: string) => void;
  onAllow: (grantId: string) => void;
}) {
  const name = (grant: PlanningCanvasAgentGrant) => agentNames.get(grant.agentId) ?? "Unknown agent";
  return (
    <section aria-label="Agent access" className="flex flex-col gap-1.5" data-testid="planning-canvas-agent-grants">
      <h3 className="text-xs font-semibold text-foreground">Agents with access</h3>
      {loading ? <p className="text-xs text-muted-foreground">Loading…</p> : null}
      {failed ? <p role="alert" className="text-xs text-destructive">Could not load agent access.</p> : null}
      {loaded && !enabled ? <p className="text-xs text-muted-foreground">Agent grants are switched off for this instance.</p> : null}
      {loaded && grants.length === 0 ? <p className="text-xs text-muted-foreground">No agent has been given access to this board.</p> : null}
      <ul className="flex flex-col gap-1">
        {grants.map((grant) => (
          <li
            key={grant.id}
            data-testid={grant.revokedAt ? "planning-canvas-agent-grant-revoked" : "planning-canvas-agent-grant"}
            className="flex items-center justify-between gap-2 rounded-md border border-border px-2 py-1.5"
          >
            <span className="min-w-0 truncate text-xs text-foreground">
              {name(grant)}
              <span className="ml-1.5 text-muted-foreground">via {grant.source}</span>
              {grant.revokedAt ? <span className="ml-1.5 text-muted-foreground">· access removed</span> : null}
            </span>
            {grant.revokedAt ? (
              owner && enabled ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  aria-label={`Allow ${name(grant)} again`}
                  onClick={() => onAllow(grant.id)}
                >
                  Allow again
                </Button>
              ) : null
            ) : (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={busy}
                aria-label={`Revoke access for ${name(grant)}`}
                onClick={() => onRevoke(grant.id)}
              >
                Revoke
              </Button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
