/** Scheduled jobs of Prospecting (W1-24, W2-08, W2-13). */
export const PURGE_JOB_KEY = "purge-candidates";
export const PURGE_JOB_SCHEDULE = "20 2 * * *";
/** Runs queued native source runs (W2-08): every minute, each tick within `TICK_BUDGET_MS` (`native-runs.ts`). */
export const NATIVE_RUN_JOB_KEY = "run-native-sources";
export const NATIVE_RUN_JOB_SCHEDULE = "* * * * *";
/** Finds and verifies addresses of `accepted` candidates (W2-13, `email/finder.ts`): every 10 minutes, one batch a company. */
export const FIND_EMAILS_JOB_KEY = "find-emails";
export const FIND_EMAILS_JOB_SCHEDULE = "*/10 * * * *";
