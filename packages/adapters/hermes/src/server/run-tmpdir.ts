/**
 * Per-run temp dir for a hermes_local child (PAR-20124).
 *
 * The heartbeat prepares a private scratch dir per run (PAPERCLIP_TMPDIR) but
 * leaves TMPDIR/TEMP/TMP alone when the agent's stored config env or the
 * server env already sets one. Every run then shared one dir, and agents that
 * cache a tool-gateway token under a fixed name there read another agent's
 * token. The scratch dir wins: two runs never share a TMPDIR.
 */
const TEMP_KEYS = ["TMPDIR", "TEMP", "TMP"] as const;

export function applyPerRunTempDir(env: Record<string, string>): void {
  const scratch = env.PAPERCLIP_TMPDIR?.trim();
  if (!scratch) return;
  for (const key of TEMP_KEYS) env[key] = scratch;
}
