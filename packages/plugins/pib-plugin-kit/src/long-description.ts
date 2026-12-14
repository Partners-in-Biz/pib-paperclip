/**
 * Keep plugin-made issue descriptions short (PAR-19459). Agents re-read an issue's description on every run, so a
 * 10k-character body is paid for again and again. A description over the cap keeps its first lines (the summary,
 * counts and the decisions asked for come first in every generator) and points to the issue document
 * `full-description`, which holds the whole original text, so nothing is lost.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";

export const MAX_ISSUE_DESCRIPTION = 3000;
export const FULL_DESCRIPTION_KEY = "full-description";

const POINTER = `\n\n_Shortened: the full text is in the issue document \`${FULL_DESCRIPTION_KEY}\` (Documents tab on this issue)._`;

/**
 * `description` unchanged when it fits; else cut at a line boundary with a pointer, and the original as `full`.
 * `tail` is text that must survive the cut (a Reviewer's instructions, an unread-sources warning): it is placed after
 * the pointer, and `full` is `description + tail`. A tail over 80% of the cap is not kept whole (it is cut like the body).
 */
export function capDescription(description: string | null | undefined, max: number = MAX_ISSUE_DESCRIPTION, tail: string = ""): { description: string | undefined; full: string | null } {
  if (typeof description !== "string") return { description: undefined, full: null };
  const whole = `${description}${tail}`;
  if (whole.length <= max) return { description: whole, full: null };
  const keepTail = tail.length <= max * 0.8 ? tail : "";
  const tailChunk = keepTail ? (keepTail.startsWith("\n") ? keepTail : `\n\n${keepTail}`) : "";
  const room = Math.max(0, max - POINTER.length - tailChunk.length);
  const source = keepTail ? description : whole;
  const head = source.slice(0, room);
  const lastBreak = head.lastIndexOf("\n");
  // Cut at the last line break; a single huge line is cut hard.
  const kept = (lastBreak > room / 2 ? head.slice(0, lastBreak) : head).trimEnd();
  return { description: `${kept}${POINTER}${tailChunk}`.slice(0, max), full: whole };
}

/** Stores the long body as an issue document. Never throws: the issue already exists and its description points here. */
export async function saveFullDescription(ctx: PluginContext, issueId: string, companyId: string, full: string): Promise<boolean> {
  try {
    await ctx.issues.documents.upsert({
      issueId,
      companyId,
      key: FULL_DESCRIPTION_KEY,
      title: "Full description",
      format: "markdown",
      body: full,
      changeSummary: "Full text moved out of the issue description",
    });
    return true;
  } catch (error) {
    ctx.logger.warn("Full issue description was not saved as a document", {
      issueId,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}
