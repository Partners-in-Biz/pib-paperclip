/**
 * Headless-safety helpers for hermes_local (PAR-13559).
 *
 * Hermes detaches a finite (`chat -Q`) run with exit 3 and the stderr line
 * "Input required; detached without cancelling. Resume this session
 * interactively." when an interactive control (a `clarify` question or an
 * approval prompt) is pending. Paperclip runs have no human to answer, so such
 * a run only burns retries.
 */

/** Toolsets that ask the human a question; useless without a TTY. */
const INTERACTIVE_TOOLSETS = new Set(["clarify"]);

/** The diagnostic is a line of its own; quoted text elsewhere is not. */
const INPUT_REQUIRED_REGEX = /^Input required; detached without cancelling/im;

/** Drop interactive toolsets from an explicit comma-separated toolset list. */
export function stripInteractiveToolsets(toolsets: string | undefined): string | undefined {
  if (!toolsets) return toolsets;
  const kept = toolsets
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s && !INTERACTIVE_TOOLSETS.has(s.toLowerCase()));
  return kept.length > 0 ? kept.join(",") : undefined;
}

/**
 * Marks the Hermes process as single-query so approval gates deny instantly
 * instead of waiting for a human (approvals.single_query_mode), and never
 * overrides an operator's explicit value.
 */
export function applyHeadlessEnv(env: Record<string, string>): void {
  if (env.HERMES_SINGLE_QUERY_SESSION === undefined) env.HERMES_SINGLE_QUERY_SESSION = "1";
}

/**
 * Actionable error when Hermes detached waiting for input, else null.
 * Only the exit code and stderr count: stdout carries tool output and the
 * agent's reply, which can quote the line (PAR-22836).
 */
export function detectInputRequired(stderr: string, exitCode: number | null): string | null {
  if (exitCode !== 3 || !INPUT_REQUIRED_REGEX.test(stderr)) return null;
  return (
    "Hermes needs interactive input in a headless run (a clarify question or approval prompt) " +
    "and detached. Remove the `clarify` toolset from the agent's Hermes profile/adapterConfig.toolsets, " +
    "or set approvals.single_query_mode: approve (or deny) in the profile config; " +
    "resume the session interactively to see the pending prompt."
  );
}
