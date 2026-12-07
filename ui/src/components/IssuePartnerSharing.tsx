import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { usePartnerMarking } from "@/hooks/usePartnerMarking";
import { queryKeys } from "@/lib/queryKeys";
import { SharedCopyConfirmDialog } from "./SharedCopyConfirmDialog";

type Confirming = "share" | "update" | null;

function messageOf(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "Couldn't change sharing. Try again.";
}

/**
 * Task header of M4 U2 (plan 5.3, 5.7): the "Internal only" / "Shared with
 * partners" pill, its switch, and the out-of-date notice of the shared copy.
 * Shown only when the task's project has a pending or active share, or the task
 * is already shared. The switch and "Update shared copy" are for people who may
 * mark; a 403 or 422 shows as a plain message and changes nothing.
 */
export function IssuePartnerSharing({ issue }: { issue: Pick<Issue, "id" | "identifier" | "companyId" | "projectId" | "title" | "description" | "externalVisibility" | "sharedCopy"> }) {
  const queryClient = useQueryClient();
  const { canMark, projectShared } = usePartnerMarking(issue.companyId, issue.projectId);
  const [confirming, setConfirming] = useState<Confirming>(null);
  const [error, setError] = useState<string | null>(null);
  const shared = issue.externalVisibility === "shared";
  const outOfDate = shared && issue.sharedCopy?.differsFromTask === true;

  const mutation = useMutation({
    mutationFn: (externalVisibility: "shared" | "internal") => issuesApi.setExternalVisibility(issue.id, externalVisibility),
    onSuccess: () => {
      setError(null);
      setConfirming(null);
      void queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(issue.id) });
      if (issue.identifier) void queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(issue.identifier) });
    },
    onError: (failure) => setError(messageOf(failure)),
  });

  if (!shared && !(canMark && projectShared)) return null;

  const open = (mode: Exclude<Confirming, null>) => {
    setError(null);
    setConfirming(mode);
  };

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2" data-testid="issue-partner-sharing">
      <Badge variant={shared ? "default" : "outline"} data-testid="issue-partner-pill">
        {shared ? "Shared with partners" : "Internal only"}
      </Badge>
      {canMark ? (
        <ToggleSwitch
          checked={shared}
          disabled={mutation.isPending}
          aria-label="Share this task with partners"
          onCheckedChange={(next) => {
            if (next) open("share");
            else {
              setError(null);
              mutation.mutate("internal");
            }
          }}
        />
      ) : null}
      {outOfDate ? (
        <span className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground" data-testid="shared-copy-out-of-date">
          Shared copy is out of date
          {canMark ? <Button size="xs" variant="outline" onClick={() => open("update")}>Update shared copy</Button> : null}
        </span>
      ) : null}
      {error && confirming === null ? <p role="alert" className="w-full text-xs text-destructive">{error}</p> : null}
      <SharedCopyConfirmDialog
        open={confirming !== null}
        onOpenChange={(next) => { if (!next) setConfirming(null); }}
        mode={confirming ?? "share"}
        blocks={[
          { label: "Title", text: issue.title },
          { label: "Description", text: issue.description ?? "" },
        ]}
        pending={mutation.isPending}
        error={confirming === null ? null : error}
        onConfirm={() => mutation.mutate("shared")}
      />
    </div>
  );
}
