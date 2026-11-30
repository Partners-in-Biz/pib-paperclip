/** Cut-out panel logic (PAR-10126 T14): pure helpers, no React. The job is a `generations` row; its status drives the panel. */

export const DEFAULT_COLOUR = "#00FF00";
const HEX = /^#[0-9A-Fa-f]{6}$/;

export interface CutOutJob { id: string; status: string; assetId: string | null; error?: string | null }

/** Waiting or working: Cancel is offered and the panel keeps polling. */
export const isOpen = (status: string | undefined): boolean => status === "matte_queued" || status === "matte_running";
/** Stopped for good: no more polling. */
export const isFinished = (status: string | undefined): boolean => status === "succeeded" || status === "failed" || status === "cancelled";

/** The `background` parameter: a `#RRGGBB` colour, or a picture's asset id; null while the choice is not valid. */
export function backgroundValue(mode: "colour" | "picture", colour: string, pictureId: string): string | null {
  if (mode === "colour") return HEX.test(colour) ? colour.toUpperCase() : null;
  return pictureId || null;
}

/** One plain line for the job's state; the server's own reason when it failed. */
export function statusLine(job: Pick<CutOutJob, "status" | "error"> | null): string {
  switch (job?.status) {
    case "matte_queued": return "Waiting its turn. Cutting out starts soon.";
    case "matte_running": return "Cutting out the person. This can take a few minutes.";
    case "succeeded": return "The cut-out is ready.";
    case "cancelled": return "Cut-out stopped.";
    case "failed": return job.error?.trim() || "The cut-out did not work. Try again, or a shorter part of the clip.";
    default: return "";
  }
}
