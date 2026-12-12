import { useEffect, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { issuesApi, type TaskTakeOverResponse } from "../api/issues";
import { summarizeTakeOver } from "../lib/taskTakeOver";

/**
 * Owner take-over (PAR-16697 stage 2). A confirm step, then the result: rows
 * removed and subtasks touched. It gates nothing; the route does the work.
 */
export function TaskTakeOverDialog({
  open,
  onOpenChange,
  issueId,
  companyId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  issueId: string;
  companyId: string;
}) {
  const queryClient = useQueryClient();
  const [result, setResult] = useState<TaskTakeOverResponse | null>(null);
  const takeOver = useMutation({
    mutationFn: () => issuesApi.takeOverAccess(issueId),
    onSuccess: (data) => {
      setResult(data);
      void queryClient.invalidateQueries({ queryKey: ["issues", "activity"] });
      void queryClient.invalidateQueries({ queryKey: ["activity", companyId] });
    },
  });
  const reset = takeOver.reset;
  useEffect(() => {
    if (!open) {
      setResult(null);
      reset();
    }
  }, [open, reset]);

  const summary = result ? summarizeTakeOver(result) : null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>{summary ? "Task taken over" : "Take over this task?"}</DialogTitle>
          <DialogDescription className="break-words">
            {summary
              ? `${summary.rows} ${summary.rows === 1 ? "row" : "rows"} removed (${summary.people} ${summary.people === 1 ? "person" : "people"}, ${summary.unprovenWrites} unproven ${summary.unprovenWrites === 1 ? "write" : "writes"}). ${summary.subtasks} ${summary.subtasks === 1 ? "subtask" : "subtasks"} touched. An activity entry was written on each task.`
              : "This removes every person who is not an owner, and every unproven write, from this task and its open subtasks. A member who acts on the task afterwards is added again."}
          </DialogDescription>
        </DialogHeader>
        {takeOver.isError ? (
          <p role="alert" className="text-sm text-destructive break-words">
            {takeOver.error instanceof Error ? takeOver.error.message : "Take over failed"}
          </p>
        ) : null}
        <DialogFooter>
          {summary ? (
            <Button onClick={() => onOpenChange(false)}>Close</Button>
          ) : (
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={takeOver.isPending}>
                Cancel
              </Button>
              <Button onClick={() => takeOver.mutate()} disabled={takeOver.isPending}>
                {takeOver.isPending ? "Taking over…" : "Take over"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
