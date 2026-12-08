import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { accessApi } from "@/api/access";
import { partnerInputApi } from "@/api/partnerInput";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useMemberRestrictionGate } from "@/hooks/useMemberRestrictionGate";
import { queryKeys } from "@/lib/queryKeys";
import { timeAgo } from "@/lib/timeAgo";

const REFETCH_MS = 30_000;

/**
 * Partner comments on a task (M4 U5h, plan 5.9, N8). A separate list, never part
 * of the task thread: no markdown, no links, no images, no quote-reply, no
 * mentions, no copy-as-prompt, nothing an agent can read. The body is one text
 * node. Owners and admins may remove a comment. Draws nothing when there is none
 * or the server refuses (switch off, restricted member, agent).
 */
export function PartnerCommentList({ companyId, issueId }: { companyId: string; issueId: string }) {
  const queryClient = useQueryClient();
  const gate = useMemberRestrictionGate(companyId);
  const [error, setError] = useState<string | null>(null);
  const key = queryKeys.issues.partnerComments(issueId);
  const comments = useQuery({
    queryKey: key,
    queryFn: () => partnerInputApi.listComments(issueId),
    enabled: !gate.closed,
    refetchOnWindowFocus: true,
    refetchInterval: REFETCH_MS,
    retry: false,
  });
  const { data: access } = useQuery({
    queryKey: queryKeys.access.currentBoardAccess,
    queryFn: () => accessApi.getCurrentBoardAccess(),
    enabled: !gate.closed,
  });
  const role = access?.memberships?.find((m) => m.companyId === companyId && m.status === "active")?.membershipRole;
  const canRemove = role === "owner" || role === "admin";
  const remove = useMutation({
    mutationFn: (commentId: string) => partnerInputApi.removeComment(issueId, commentId),
    onSuccess: () => {
      setError(null);
      void queryClient.invalidateQueries({ queryKey: key });
    },
    onError: () => setError("Couldn't remove the comment. Try again."),
  });

  if (!comments.data || comments.data.length === 0) return null;

  return (
    <section className="flex min-w-0 flex-col gap-2 rounded-md border border-border p-3" data-testid="partner-comment-list" aria-label="Partner comments">
      <h3 className="text-sm font-medium">Partner comments</h3>
      {comments.data.map((comment) => (
        <article key={comment.id} className="flex min-w-0 flex-col gap-1" data-testid="partner-comment">
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Badge variant="outline" className="max-w-full justify-start truncate">{comment.partnerCompanyName ?? "Partner company"}</Badge>
            <span className="min-w-0 truncate">{comment.authorDisplayName}</span>
            <span>{timeAgo(comment.createdAt)}</span>
            {canRemove ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                className="ml-auto"
                disabled={remove.isPending}
                onClick={() => remove.mutate(comment.id)}
              >
                Remove
              </Button>
            ) : null}
          </div>
          <p className="min-w-0 whitespace-pre-wrap break-words text-sm" data-testid="partner-comment-body">{comment.body}</p>
        </article>
      ))}
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
    </section>
  );
}
