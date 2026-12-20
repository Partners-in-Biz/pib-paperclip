import { Link2 } from "lucide-react";
import { cn } from "@/lib/utils";

/** Small badge on a node that links to a frame (PAR-21345). `title` null means the target frame is gone. */
export function FrameLinkBadge({ title, className }: { title: string | null; className?: string }) {
  const missing = title === null;
  return (
    <span
      data-testid="frame-link-badge"
      data-missing={missing ? "" : undefined}
      title={missing ? "Linked frame is missing" : `Links to ${title || "Untitled frame"}`}
      className={cn(
        "inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-card px-1.5 py-0.5 text-xs font-medium shadow-xs",
        missing ? "text-destructive" : "text-foreground",
        className,
      )}
    >
      <Link2 className="size-3 shrink-0" aria-hidden="true" />
      <span className="truncate">{missing ? "missing" : title || "Untitled frame"}</span>
    </span>
  );
}
