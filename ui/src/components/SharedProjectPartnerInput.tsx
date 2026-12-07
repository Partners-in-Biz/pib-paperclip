import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ISSUE_PRIORITIES,
  PARTNER_SHARED_PROJECT_LIMITS as LIMITS,
  type CreateProjectPartnerTaskRequest,
} from "@paperclipai/shared";
import { ApiError } from "../api/client";
import { sharedProjectsApi } from "../api/sharedProjects";
import { queryKeys } from "../lib/queryKeys";
import { formatDateTime } from "../lib/utils";
import { StatusBadge } from "./StatusBadge";
import { SharedProjectText } from "./SharedProjectText";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Link } from "@/lib/router";

/** Plain-language text for a refused partner write; the composer keeps what was typed. */
export function partnerWriteError(error: unknown): string {
  if (!(error instanceof ApiError)) return "Could not send this. Check your connection and try again.";
  if (error.status === 422) {
    return "This text has characters we cannot accept (control, zero-width or text-direction characters). Remove them and try again.";
  }
  if (error.status === 429) {
    const said = error.body && typeof error.body === "object" ? (error.body as { error?: unknown }).error : null;
    return typeof said === "string" ? said : "Too many comments and proposals right now. Wait a while and try again.";
  }
  if (error.status === 400 || error.status === 413) {
    return "This is empty or too long. Shorten it and try again.";
  }
  if (error.status === 404) return "This shared project is no longer available.";
  return "Could not send this. Try again.";
}

const FIELD_ERROR = "text-sm text-destructive";

/** Comment composer for a viewer or a collaborator. */
export function PartnerCommentComposer({ companyId, shareId, issueId }: {
  companyId: string; shareId: string; issueId: string;
}) {
  const queryClient = useQueryClient();
  const [body, setBody] = useState("");
  const send = useMutation({
    mutationFn: () => sharedProjectsApi.addComment(companyId, shareId, issueId, { body }),
    onSuccess: async () => {
      setBody("");
      await queryClient.invalidateQueries({ queryKey: queryKeys.sharedProjects.comments(companyId, shareId, issueId) });
    },
  });
  const submit = (event: FormEvent) => { event.preventDefault(); if (body.trim()) send.mutate(); };
  return (
    <form onSubmit={submit} className="space-y-2" data-testid="partner-comment-composer" aria-label="Add a comment">
      <Textarea value={body} onChange={(e) => setBody(e.target.value)} maxLength={LIMITS.commentBodyMaxLength}
        placeholder="Write a comment for the host" aria-label="Comment" />
      <p className="text-xs text-muted-foreground">Plain text only. The host sees your comment with your company name.</p>
      {send.error && <p role="alert" className={FIELD_ERROR}>{partnerWriteError(send.error)}</p>}
      <Button type="submit" size="sm" disabled={send.isPending || !body.trim()}>
        {send.isPending ? "Sending…" : "Comment"}
      </Button>
    </form>
  );
}

/** Collaborator only: a proposal the host accepts or declines. */
export function PartnerProposeTask({ companyId, shareId }: { companyId: string; shareId: string }) {
  const queryClient = useQueryClient();
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [priority, setPriority] = useState<CreateProjectPartnerTaskRequest["priority"]>("medium");
  const send = useMutation({
    mutationFn: () => sharedProjectsApi.proposeTask(companyId, shareId, {
      title, priority, ...(description.trim() ? { description } : {}),
    }),
    onSuccess: async () => {
      setTitle(""); setDescription(""); setPriority("medium");
      await queryClient.invalidateQueries({ queryKey: queryKeys.sharedProjects.taskRequests(companyId, shareId) });
    },
  });
  const submit = (event: FormEvent) => { event.preventDefault(); if (title.trim()) send.mutate(); };
  return (
    <form onSubmit={submit} className="space-y-2" data-testid="partner-propose-task" aria-label="Propose a task">
      <h3 className="text-sm font-medium">Propose a task</h3>
      <p className="text-xs text-muted-foreground">
        A proposal becomes a task only when the host accepts it. Until then it is not on their board.
      </p>
      <Input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={LIMITS.titleMaxLength}
        placeholder="Title" aria-label="Title" />
      <Textarea value={description} onChange={(e) => setDescription(e.target.value)}
        maxLength={LIMITS.descriptionMaxLength} placeholder="Description (optional)" aria-label="Description" />
      <label className="flex flex-wrap items-center gap-2 text-sm">
        Priority
        <select value={priority} onChange={(e) => setPriority(e.target.value as typeof priority)}
          className="rounded-md border border-input bg-transparent px-2 py-1 text-sm">
          {ISSUE_PRIORITIES.map((value) => <option key={value} value={value}>{value}</option>)}
        </select>
      </label>
      {send.error && <p role="alert" className={FIELD_ERROR}>{partnerWriteError(send.error)}</p>}
      <Button type="submit" size="sm" disabled={send.isPending || !title.trim()}>
        {send.isPending ? "Sending…" : "Send proposal"}
      </Button>
    </form>
  );
}

/** The caller company's own proposals; a link to the host task once accepted. */
export function PartnerOwnProposals({ companyId, shareId }: { companyId: string; shareId: string }) {
  const requests = useQuery({
    queryKey: queryKeys.sharedProjects.taskRequests(companyId, shareId),
    queryFn: () => sharedProjectsApi.taskRequests(companyId, shareId),
    retry: false,
  });
  return (
    <section className="space-y-2" aria-label="Your proposals" data-testid="partner-own-proposals">
      <h3 className="text-sm font-medium">Your proposals</h3>
      {requests.error && <p role="alert" className={FIELD_ERROR}>Could not load your proposals.</p>}
      {requests.data?.length === 0 && <p className="text-sm text-muted-foreground">You have not proposed any tasks yet.</p>}
      {requests.data?.map((request) => (
        <Card key={request.id} className="block space-y-1 px-4 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge status={request.status} />
            <span className="min-w-0 break-words text-sm font-medium">{request.title}</span>
          </div>
          <p className="break-words text-xs text-muted-foreground">
            {request.authorDisplayName} · {formatDateTime(request.createdAt)} · priority {request.priority}
          </p>
          {request.description && <SharedProjectText text={request.description} />}
          {request.status === "accepted" && request.acceptedIssueId && (
            <Link className="text-sm underline" to={`?task=${encodeURIComponent(request.acceptedIssueId)}`}>
              Open the task
            </Link>
          )}
        </Card>
      ))}
    </section>
  );
}
