import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SharedProjectInvite } from "@paperclipai/shared";
import { Handshake } from "lucide-react";
import { accessApi } from "../api/access";
import { sharedProjectsApi } from "../api/sharedProjects";
import { useToastActions } from "../context/ToastContext";
import { queryKeys } from "../lib/queryKeys";
import { formatDate } from "../lib/utils";
import { EntityRow } from "./EntityRow";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

type Decision = "accept" | "decline" | "leave";

const DONE_TITLE: Record<Decision, string> = {
  accept: "Share accepted",
  decline: "Share declined",
  leave: "You left the shared project",
};

/**
 * Projects other companies shared with this one, apart from the company's own
 * project list. Pending invites (the server returns them to owners and admins
 * only) get a banner; active shares sit below it.
 */
export function SharedWithUsSection({ companyId }: { companyId: string }) {
  const queryClient = useQueryClient();
  const { pushToast } = useToastActions();
  const listKey = queryKeys.sharedProjects.list(companyId);
  const sharesQuery = useQuery({ queryKey: listKey, queryFn: () => sharedProjectsApi.list(companyId) });
  const accessQuery = useQuery({
    queryKey: queryKeys.access.currentBoardAccess,
    queryFn: () => accessApi.getCurrentBoardAccess(),
  });
  const membership = accessQuery.data?.memberships?.find((m) => m.companyId === companyId && m.status === "active");
  const canDecide =
    accessQuery.data?.source === "local_implicit" ||
    Boolean(accessQuery.data?.isInstanceAdmin) ||
    membership?.membershipRole === "owner" ||
    membership?.membershipRole === "admin";

  const decide = useMutation({
    mutationFn: ({ shareId, action }: { shareId: string; action: Decision }) =>
      action === "accept" ? sharedProjectsApi.accept(companyId, shareId)
        : action === "decline" ? sharedProjectsApi.decline(companyId, shareId)
        : sharedProjectsApi.leave(companyId, shareId),
    onSuccess: (_result, { action }) => {
      queryClient.invalidateQueries({ queryKey: listKey });
      pushToast({ title: DONE_TITLE[action], tone: "success" });
    },
    onError: (_error, { action }) => {
      // The server answers every refusal the same way, so the reason is not known here.
      queryClient.invalidateQueries({ queryKey: listKey });
      pushToast({ title: `Could not ${action} this shared project`, tone: "error" });
    },
  });

  // A failed or empty list hides the section: the page works without it.
  const shares = sharesQuery.data ?? [];
  if (shares.length === 0) return null;
  const pending = shares.filter((share) => share.status === "pending");
  const active = shares.filter((share) => share.status === "active");
  const busy = (share: SharedProjectInvite) => decide.isPending && decide.variables?.shareId === share.shareId;

  return (
    <section className="space-y-2" data-testid="shared-with-us">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-medium">Shared with us</h2>
        <span className="text-xs text-muted-foreground">
          {shares.length} project{shares.length === 1 ? "" : "s"}
        </span>
      </div>
      {pending.length > 0 && canDecide && (
        <Card className="block py-0 overflow-hidden divide-y divide-border border-primary/40" data-testid="shared-with-us-pending">
          {pending.map((share) => (
            <div key={share.shareId} role="status" className="flex flex-wrap items-center gap-3 px-4 py-3">
              <div className="min-w-0 flex-1 basis-48">
                <p className="break-words text-sm font-medium">
                  {share.sharedFromCompanyName} invited you to {share.projectName}
                </p>
                <p className="text-xs text-muted-foreground">
                  As {share.partnerRole} · invited {formatDate(share.invitedAt)}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Button type="button" size="xs" variant="outline" disabled={busy(share)}
                  aria-label={`Decline ${share.projectName}`}
                  onClick={() => decide.mutate({ shareId: share.shareId, action: "decline" })}>
                  Decline
                </Button>
                <Button type="button" size="xs" disabled={busy(share)}
                  aria-label={`Accept ${share.projectName}`}
                  onClick={() => decide.mutate({ shareId: share.shareId, action: "accept" })}>
                  Accept
                </Button>
              </div>
            </div>
          ))}
        </Card>
      )}
      {active.length > 0 && (
        <Card className="block py-0 overflow-hidden divide-y divide-border">
          {active.map((share) => (
            <EntityRow
              key={share.shareId}
              to={`/projects/shared/${encodeURIComponent(share.shareId)}`}
              leading={<Handshake className="size-4 text-muted-foreground" />}
              title={share.projectName}
              subtitle={`From ${share.sharedFromCompanyName} · ${share.partnerRole}`}
              trailing={canDecide ? (
                <Button type="button" size="xs" variant="outline" disabled={busy(share)}
                  aria-label={`Leave ${share.projectName}`}
                  onClick={() => decide.mutate({ shareId: share.shareId, action: "leave" })}>
                  Leave
                </Button>
              ) : undefined}
            />
          ))}
        </Card>
      )}
    </section>
  );
}
