/**
 * PAR-16197 T5b: the citation target. A live citation or directory backlink counts; a `citations` finding says how far the
 * sprint is from the target, from week 9, on sprints seeded from template version 5 only. Pure.
 */
export const CITATION_TARGET = 80;
export const CITATION_FROM_WEEK = 9;
export const CITATION_MIN_VERSION = 5;
export const CITATION_CATEGORY = "citations";
export const CITATION_SOURCE = "citation-check";

export function citationsApply(sprint: { templateVersion: number }, week: number): boolean {
  return sprint.templateVersion >= CITATION_MIN_VERSION && week >= CITATION_FROM_WEEK;
}

/** The finding text, or null when the target is met. */
export function citationFinding(live: number): string | null {
  if (live >= CITATION_TARGET) return null;
  return `${live} of ${CITATION_TARGET} citation and directory listings are live (the target from week ${CITATION_FROM_WEEK}). Submit the not-started directories on the Backlinks tab, then mark each live once it shows.`;
}
