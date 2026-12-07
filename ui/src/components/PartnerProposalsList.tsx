import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ISSUE_PRIORITIES, type ProjectPartnerTaskRequestView } from "@paperclipai/shared";
import { ApiError } from "@/api/api-error";
import { partnerInputApi } from "@/api/partnerInput";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { usePartnerMarking } from "@/hooks/usePartnerMarking";
import { queryKeys } from "@/lib/queryKeys";
import { timeAgo } from "@/lib/timeAgo";

const REFETCH_MS = 30_000;
const GONE = "This proposal can no longer be accepted";

/** Pending partner proposals of a project. Hidden for viewers and restricted members (the server refuses them too). */
export function usePartnerProposals(companyId: string | null | undefined, projectId: string | null | undefined) {
  const { canMark } = usePartnerMarking(companyId, projectId);
  return useQuery({
    queryKey: queryKeys.projects.partnerProposals(companyId ?? "", projectId ?? ""),
    queryFn: () => partnerInputApi.listProposals(companyId!, projectId!, "pending"),
    enabled: canMark && Boolean(companyId) && Boolean(projectId),
    refetchOnWindowFocus: true,
    refetchInterval: REFETCH_MS,
    retry: false,
  });
}

function AcceptDialog({
  proposal,
  onClose,
  onDone,
  companyId,
  projectId,
}: {
  proposal: ProjectPartnerTaskRequestView;
  onClose: () => void;
  onDone: () => void;
  companyId: string;
  projectId: string;
}) {
  const [title, setTitle] = useState(proposal.title);
  const [description, setDescription] = useState(proposal.description ?? "");
  const [priority, setPriority] = useState(proposal.priority);
  const [error, setError] = useState<string | null>(null);
  const accept = useMutation({
    mutationFn: () =>
      partnerInputApi.accept(companyId, projectId, proposal.id, {
        title: title.trim() || undefined,
        description: description === "" ? null : description,
        priority: priority as (typeof ISSUE_PRIORITIES)[number],
      }),
    onSuccess: onDone,
    // 409: no state change; the list refreshes when the dialog closes.
    onError: (failure) => setError(failure instanceof ApiError && failure.status === 409 ? GONE : "Couldn't accept the proposal. Try again."),
  });

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Accept this proposal?</DialogTitle>
          <DialogDescription>
            From {proposal.partnerCompanyName ?? "a partner company"}. This is the partner's text, exactly as sent. Edit it before it becomes your task.
          </DialogDescription>
        </DialogHeader>
        <div className="flex min-w-0 flex-col gap-3">
          <div className="flex min-w-0 flex-col gap-1">
            <span className="text-xs text-muted-foreground">Sent as</span>
            <pre
              data-testid="partner-proposal-raw"
              className="max-h-60 min-w-0 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted/40 p-2 font-mono text-xs text-foreground"
            >{`${proposal.title}\n\n${proposal.description ?? ""}`}</pre>
          </div>
          <label className="flex min-w-0 flex-col gap-1 text-sm">
            Title
            <input
              className="min-w-0 rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
              value={title}
              maxLength={240}
              onChange={(event) => setTitle(event.target.value)}
            />
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-sm">
            Description
            <textarea
              className="min-h-24 min-w-0 rounded-md border border-border bg-background px-2.5 py-1.5 font-mono text-xs"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          </label>
          <label className="flex min-w-0 flex-col gap-1 text-sm">
            Priority
            <select
              className="rounded-md border border-border bg-background px-2.5 py-1.5 text-sm"
              value={priority}
              onChange={(event) => setPriority(event.target.value)}
            >
              {ISSUE_PRIORITIES.map((value) => <option key={value} value={value}>{value}</option>)}
            </select>
          </label>
          {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
          <Button type="button" disabled={accept.isPending || title.trim() === ""} onClick={() => accept.mutate()}>
            Accept
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** "Partner proposals" on the project (M4 U5h, plan 5.9). Plain text only; nothing here reaches an agent. */
export function PartnerProposalsList({ companyId, projectId }: { companyId: string; projectId: string }) {
  const queryClient = useQueryClient();
  const proposals = usePartnerProposals(companyId, projectId);
  const [accepting, setAccepting] = useState<ProjectPartnerTaskRequestView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.projects.partnerProposals(companyId, projectId) });
    void queryClient.invalidateQueries({ queryKey: ["issues", companyId] });
  };
  const decline = useMutation({
    mutationFn: (id: string) => partnerInputApi.decline(companyId, projectId, id),
    onSuccess: () => { setError(null); refresh(); },
    onError: (failure) => {
      setError(failure instanceof ApiError && failure.status === 409 ? "This proposal was already decided" : "Couldn't decline the proposal. Try again.");
      refresh();
    },
  });

  if (!proposals.data || proposals.data.length === 0) return null;

  return (
    <section className="flex min-w-0 flex-col gap-2 rounded-md border border-border p-3" data-testid="partner-proposals" aria-label="Partner proposals">
      <h3 className="text-sm font-medium">Partner proposals</h3>
      {proposals.data.map((proposal) => (
        <article key={proposal.id} className="flex min-w-0 flex-col gap-1" data-testid="partner-proposal">
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <Badge variant="outline" className="max-w-full truncate">{proposal.partnerCompanyName ?? "Partner company"}</Badge>
            <span className="min-w-0 truncate">{proposal.authorDisplayName}</span>
            <span>{timeAgo(proposal.createdAt)}</span>
          </div>
          <p className="min-w-0 break-words text-sm font-medium">{proposal.title}</p>
          {proposal.description ? <p className="min-w-0 whitespace-pre-wrap break-words text-sm text-muted-foreground">{proposal.description}</p> : null}
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="xs" onClick={() => { setError(null); setAccepting(proposal); }}>Accept</Button>
            <Button type="button" size="xs" variant="outline" disabled={decline.isPending} onClick={() => decline.mutate(proposal.id)}>Decline</Button>
          </div>
        </article>
      ))}
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
      {accepting ? (
        <AcceptDialog
          proposal={accepting}
          companyId={companyId}
          projectId={projectId}
          onClose={() => { setAccepting(null); refresh(); }}
          onDone={() => { setAccepting(null); refresh(); }}
        />
      ) : null}
    </section>
  );
}
