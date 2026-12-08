import { PARTNER_SHARED_PROJECTS_SWITCH_ENV } from "@paperclipai/shared";

/**
 * Instance switch for Shared Projects with partner companies (plan PAR-16416,
 * 5.6). Exactly `on` enables the feature. Unset, any other value (`off`, `ON`,
 * `true`, ...) or a read that throws means off. Read on every call, never
 * cached; the value comes from the process environment, so a change takes a
 * server restart. Off: every partner-side and `partner-shares` route answers
 * the one 404 of plan 5.2.
 */
export function partnerSharedProjectsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    return env[PARTNER_SHARED_PROJECTS_SWITCH_ENV] === "on";
  } catch {
    return false;
  }
}
