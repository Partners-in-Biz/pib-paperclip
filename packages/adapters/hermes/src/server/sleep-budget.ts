/**
 * Per-run sleep budget (PAR-21789). The PiB-patched Hermes terminal tool refuses a foreground
 * command in a Paperclip run that waits (sleep, poll loop, watch command) longer than the per-call
 * limit, or that takes the run past its total, and tells the agent to set an issue monitor and end
 * the run. Hermes applies its defaults (120 s per call, 600 s per run) whenever PAPERCLIP_RUN_ID is
 * present; these adapter settings override them. 0 turns a limit off.
 *
 * The names start with PAPERCLIP_ so `hermes-pc` carries them in the run's BASH_ENV file, which is
 * where the shared gateway reads this run's settings.
 */
export const SLEEP_BUDGET_CALL_ENV = "PAPERCLIP_SLEEP_BUDGET_CALL_SEC";
export const SLEEP_BUDGET_RUN_ENV = "PAPERCLIP_SLEEP_BUDGET_RUN_SEC";
export const DEFAULT_SLEEP_BUDGET_CALL_SEC = 120;
export const DEFAULT_SLEEP_BUDGET_RUN_SEC = 600;

function seconds(v: unknown): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

/** Only this run's configured values reach Hermes, never ones inherited from the server env. */
export function applySleepBudgetEnv(env: Record<string, string>, config: Record<string, unknown>): void {
  delete env[SLEEP_BUDGET_CALL_ENV];
  delete env[SLEEP_BUDGET_RUN_ENV];
  const call = seconds(config.sleepBudgetCallSec);
  const run = seconds(config.sleepBudgetRunSec);
  if (call !== undefined) env[SLEEP_BUDGET_CALL_ENV] = String(call);
  if (run !== undefined) env[SLEEP_BUDGET_RUN_ENV] = String(run);
}
