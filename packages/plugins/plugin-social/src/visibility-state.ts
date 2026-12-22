/**
 * What a published video's visibility means for the post (PAR-22430). Read from
 * the destination's `result`: `privacy` (asked for), `actualPrivacy` (what the
 * platform said), `privacyCheckedAt`, `privacyError`. The destination status
 * stays `published`: the upload exists and must never be sent again.
 */
export const PRIVATE_PROBLEM = "Uploaded, but private on YouTube";
export const UNCHECKED_NOTE = "Uploaded; visibility not checked";

export interface DestinationVisibility {
  requested: string | null;
  actual: string | null;
  checkedAt: string | null;
  error: string | null;
}

export function visibilityOf(status: string, result: unknown): { visibility: DestinationVisibility | null; problem: string | null; note: string | null } {
  const r = (typeof result === "string" ? JSON.parse(result) : result ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v ? v : null);
  const visibility = { requested: str(r.privacy), actual: str(r.actualPrivacy), checkedAt: str(r.privacyCheckedAt), error: str(r.privacyError) };
  if (status !== "published" || !visibility.checkedAt) return { visibility: null, problem: null, note: null };
  return {
    visibility,
    problem: visibility.actual === "private" ? PRIVATE_PROBLEM : null,
    note: !visibility.actual && visibility.error ? UNCHECKED_NOTE : null,
  };
}

/** SQL: true for a destination (alias `d`) whose video the platform holds as private. */
export const privateVideoSql = (d: string) => `COALESCE(${d}.result->>'actualPrivacy', '') = 'private'`;
