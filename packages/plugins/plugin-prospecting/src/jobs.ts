/** Scheduled jobs of Prospecting (W1-24, W2-08). */
export const PURGE_JOB_KEY = "purge-candidates";
export const PURGE_JOB_SCHEDULE = "20 2 * * *";
/** Runs queued native source runs (W2-08): every minute, each tick within `TICK_BUDGET_MS` (`native-runs.ts`). */
export const NATIVE_RUN_JOB_KEY = "run-native-sources";
export const NATIVE_RUN_JOB_SCHEDULE = "* * * * *";
