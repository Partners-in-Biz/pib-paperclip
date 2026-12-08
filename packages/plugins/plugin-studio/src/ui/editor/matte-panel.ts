/** Cut-out panel logic (PAR-10126 T14): pure helpers, no React. The job is a `generations` row; its status drives the panel. */

export const DEFAULT_COLOUR = "#00FF00";
const HEX = /^#[0-9A-Fa-f]{6}$/;

export interface CutOutJob { id: string; status: string; assetId: string | null; error?: string | null }
/** One `providerOptions.matting` entry of the overview (registry.ts). */
export interface MatteEngineOption { key: string; label: string; isDefault?: boolean; qualityNote?: string; configured?: boolean }

/**
 * Which engine to pick (PAR-15819, the three PAR-15795 dogfood clips): on the busy clip Fine kept both arms, the hands
 * and the laptop where Fast kept only the arms; on hair both kept the face, Fine with softer hair edges; on a close-up
 * of a hand Fast kept the whole hand and Fine lost its back.
 */
export const ENGINE_HINT = "Busy background or hair: use Fine. Close-up of hands: use Fast.";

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
export function statusLine(job: Pick<CutOutJob, "status" | "error"> | null, engine?: string): string {
  switch (job?.status) {
    case "matte_queued": return "Waiting its turn. Cutting out starts soon.";
    case "matte_running": return engine === "local-fine" ? "Cutting out the person with Fine. This takes about a minute per minute of video." : "Cutting out the person. This can take a few minutes.";
    case "succeeded": return "The cut-out is ready.";
    case "cancelled": return "Cut-out stopped.";
    case "failed": return job.error?.trim() || "The cut-out did not work. Try again, or a shorter part of the clip.";
    default: return "";
  }
}
