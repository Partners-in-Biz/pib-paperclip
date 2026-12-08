import { useEffect } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import type { SharedProjectTask } from "@paperclipai/shared";
import { ArrowLeft, Handshake } from "lucide-react";
import { ApiError } from "../api/client";
import { sharedProjectsApi } from "../api/sharedProjects";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useCompany } from "../context/CompanyContext";
import { queryKeys } from "../lib/queryKeys";
import { formatDateTime } from "../lib/utils";
import { EntityRow } from "../components/EntityRow";
import { PageSkeleton } from "../components/PageSkeleton";
import { PartnerCommentComposer, PartnerOwnProposals, PartnerProposeTask } from "../components/SharedProjectPartnerInput";
import { SharedProjectText } from "../components/SharedProjectText";
import { StatusBadge } from "../components/StatusBadge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Link, useParams, useSearchParams } from "@/lib/router";

/** A short interval keeps the page close to the host's edits; focus refetch covers a returning tab. */
const REFRESH_MS = 30_000;
const live = { refetchInterval: REFRESH_MS, refetchOnWindowFocus: true, retry: false } as const;

const isGone = (error: unknown) => error instanceof ApiError && error.status === 404;

/**
 * Read-only partner view of a project another company shared (plan PAR-16416
 * 5.7). It talks only to `sharedProjectsApi`; it never touches the company's
 * own project or issue pages.
 */
export function SharedProjectDetail() {
  const { shareId = "" } = useParams<{ shareId: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const taskId = searchParams.get("task");
  const { selectedCompanyId: companyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const enabled = Boolean(companyId && shareId);
  const cid = companyId ?? "";

  const detail = useQuery({
    queryKey: queryKeys.sharedProjects.detail(cid, shareId),
    queryFn: () => sharedProjectsApi.detail(cid, shareId),
    enabled,
    ...live,
  });
  const tasks = useInfiniteQuery({
    queryKey: queryKeys.sharedProjects.tasks(cid, shareId),
    queryFn: ({ pageParam }) => sharedProjectsApi.tasks(cid, shareId, pageParam),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    enabled,
    ...live,
  });
  const items = tasks.data?.pages.flatMap((page) => page.items) ?? [];
  const selected = items.find((task) => task.id === taskId) ?? null;

  useEffect(() => {
    setBreadcrumbs([{ label: "Projects", href: "/projects" }, { label: detail.data?.name ?? "Shared project" }]);
  }, [setBreadcrumbs, detail.data?.name]);

  if (!enabled || detail.isLoading) return <PageSkeleton variant="detail" />;
  if (isGone(detail.error) || isGone(tasks.error)) {
    return (
      <div role="alert" data-testid="shared-project-gone" className="space-y-3 p-6">
        <p className="text-sm font-medium">This shared project is no longer available</p>
        <Button asChild size="sm" variant="outline"><Link to="/projects">Back to projects</Link></Button>
      </div>
    );
  }
  if (detail.error || !detail.data) {
    return <p role="alert" className="p-6 text-sm text-destructive">Could not load this shared project.</p>;
  }
  const project = detail.data;

  return (
    <div className="mx-auto w-full max-w-4xl min-w-0 space-y-4" data-testid="shared-project-detail">
      <header className="space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <Handshake className="size-4 shrink-0 text-muted-foreground" />
          <h1 className="min-w-0 break-words text-lg font-semibold">{project.name}</h1>
          <StatusBadge status={project.status} />
        </div>
        <p className="break-words text-xs text-muted-foreground">
          Shared by {project.sharedFromCompanyName} · you are a {project.partnerRole}
        </p>
        {project.description && <SharedProjectText text={project.description} />}
      </header>

      {selected ? (
        <SharedTaskView
          companyId={cid}
          shareId={shareId}
          task={selected}
          onBack={() => setSearchParams({}, { replace: true })}
        />
      ) : (
        <section className="space-y-2" aria-label="Shared tasks">
          {tasks.isLoading && <p className="text-sm text-muted-foreground">Loading tasks…</p>}
          {tasks.error && <p role="alert" className="text-sm text-destructive">Could not load tasks.</p>}
          {!tasks.isLoading && !tasks.error && items.length === 0 && (
            <p className="text-sm text-muted-foreground">No tasks are shared in this project yet.</p>
          )}
          {items.length > 0 && (
            <Card className="block overflow-hidden py-0">
              {items.map((task) => (
                <EntityRow
                  key={task.id}
                  identifier={task.identifier ?? undefined}
                  title={task.title}
                  subtitle={`Updated ${formatDateTime(task.updatedAt)}`}
                  trailing={<StatusBadge status={task.status} />}
                  onClick={() => setSearchParams({ task: task.id })}
                />
              ))}
            </Card>
          )}
          {tasks.hasNextPage && (
            <Button type="button" size="sm" variant="outline" disabled={tasks.isFetchingNextPage}
              onClick={() => void tasks.fetchNextPage()}>
              Load more
            </Button>
          )}
        </section>
      )}
      {!selected && project.partnerRole === "collaborator" && (
        <div className="space-y-4">
          <PartnerProposeTask companyId={cid} shareId={shareId} />
          <PartnerOwnProposals companyId={cid} shareId={shareId} />
        </div>
      )}
    </div>
  );
}

function SharedTaskView({ companyId, shareId, task, onBack }: {
  companyId: string; shareId: string; task: SharedProjectTask; onBack: () => void;
}) {
  const comments = useQuery({
    queryKey: queryKeys.sharedProjects.comments(companyId, shareId, task.id),
    queryFn: () => sharedProjectsApi.comments(companyId, shareId, task.id),
    ...live,
  });
  return (
    <article className="space-y-3" data-testid="shared-task-view">
      <Button type="button" size="sm" variant="ghost" onClick={onBack}>
        <ArrowLeft className="size-4" /> All tasks
      </Button>
      <div className="space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          {task.identifier && <span className="text-xs text-muted-foreground">{task.identifier}</span>}
          <StatusBadge status={task.status} />
          <span className="text-xs text-muted-foreground">Priority {task.priority}</span>
        </div>
        <h2 className="break-words text-base font-semibold">{task.title}</h2>
        {task.description && <SharedProjectText text={task.description} />}
      </div>
      <section className="space-y-2" aria-label="Shared comments">
        <h3 className="text-sm font-medium">Shared comments</h3>
        {comments.error && <p role="alert" className="text-sm text-destructive">Could not load comments.</p>}
        {comments.data?.length === 0 && <p className="text-sm text-muted-foreground">No shared comments yet.</p>}
        {comments.data?.map((comment) => (
          <Card key={comment.id} className="block space-y-1 px-4 py-3">
            <p className="break-words text-xs text-muted-foreground">
              {comment.author.displayName} · {formatDateTime(comment.createdAt)}
            </p>
            <SharedProjectText text={comment.body} />
          </Card>
        ))}
        <PartnerCommentComposer companyId={companyId} shareId={shareId} issueId={task.id} />
      </section>
    </article>
  );
}
