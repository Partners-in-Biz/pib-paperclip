/**
 * Browser-login push (PAR-16238 T6): one critical push per identity per episode when a task waits on a browser login.
 *
 * - Every minute, owner company only, only when the company has saved Cockpit settings.
 * - Reads the daemon's waiting list (the cached `/status`, shared with the task panel), keeps `session_expired` rows that
 *   `splitWaiting` would wake (so `handoff_open` and non-wakeable rows never push), grouped by identity.
 * - One `notifyCritical` per identity per episode, plus one reminder per 6 h. The marker is plugin state
 *   `browser-login-push:<identity>` = `{firstAt, lastPushAt, failures}`, written BEFORE the push (a failed marker write
 *   sends nothing). A failed push restores the previous `lastPushAt`, so the next minute retries; 3 failures stop it.
 * - An identity with no wakeable row any more loses its marker, so the next expiry pushes again.
 * - Read only against the daemon: it never calls `open` and leaves waiting rows (and `autoLogin`) alone. A daemon that is
 *   down changes nothing.
 * - The link opens the Live browser side-panel tab; with `browserLive` off it is the plain task link and the body says so.
 */
import { isOwnerCompany, knownCompanyIds } from "@partnersinbiz/pib-plugin-kit";
import { parseWaiting, readBrowserDaemonStatus, type WaitingEntry } from "../browser-daemon-client.js";
import { isBrowserIdentity, readBrowserLiveSetting, readStatusCached } from "../browser-live.js";
import { splitWaiting } from "../browser-takeover.js";
import { message, type Env } from "../env.js";
import { notifyCritical } from "./triggers-critical.js";
import type { NotifyOwnerDeps } from "./notify.js";

export const REMINDER_MS = 6 * 3600_000;
export const MAX_FAILURES = 3;
export const LIVE_TAB_PANEL = "plugin-tab:partnersinbiz.cockpit:cockpit-browser-live-tab";

export interface LoginPushMarker { firstAt: string; lastPushAt: string | null; failures: number }
export type LoginPushResult = { companies: number; pushed: number; failed: number; cleared: number };
export interface LoginPushDeps {
  readStatus?: () => Promise<Record<string, unknown>>;
  notify?: typeof notifyCritical;
  notifyDeps?: NotifyOwnerDeps;
}

const markerKey = (identity: string) => `browser-login-push:${identity}`;
const INDEX_KEY = "browser-login-push:identities";
const scope = (companyId: string, stateKey: string) => ({ scopeKind: "company" as const, scopeId: companyId, namespace: "cockpit", stateKey });

function parseMarker(value: unknown): LoginPushMarker | null {
  if (!value || typeof value !== "object") return null;
  const m = value as Record<string, unknown>;
  if (typeof m.firstAt !== "string") return null;
  return { firstAt: m.firstAt, lastPushAt: typeof m.lastPushAt === "string" ? m.lastPushAt : null, failures: typeof m.failures === "number" && m.failures > 0 ? Math.floor(m.failures) : 0 };
}

export function loginPushPayload(identity: string, issueIdentifier: string, count: number, setting: string) {
  const off = setting === "off";
  const url = off ? `/issues/${issueIdentifier}` : `/issues/${issueIdentifier}?sidePanel=${LIVE_TAB_PANEL}`;
  const tasks = count === 1 ? `${issueIdentifier} is waiting` : `${count} tasks are waiting (${issueIdentifier} and others)`;
  const body = off
    ? `${tasks} for ${identity} to log in again. Live browser is turned off in Cockpit settings, so the link opens the task only.`
    : `${tasks} for ${identity} to log in again. Tap to open the live browser and take over.`;
  return { title: `Login needed: ${identity}`, body, issueRef: `browser-login:${identity}`, url };
}

async function pushCompany(env: Env, companyId: string, deps: LoginPushDeps, result: LoginPushResult): Promise<void> {
  const { ctx } = env;
  let status: Record<string, unknown>;
  try {
    status = await readStatusCached(env, deps.readStatus ?? readBrowserDaemonStatus);
  } catch {
    return; // daemon down: nothing is known, nothing changes
  }
  const expired = parseWaiting(status.waiting).filter((e) => e.reason === "session_expired" && isBrowserIdentity(e.identity));
  const byIdentity = new Map<string, WaitingEntry[]>();
  for (const e of expired) byIdentity.set(e.identity, [...(byIdentity.get(e.identity) ?? []), e]);

  const wakeable = new Map<string, string[]>(); // identity -> issue identifiers
  for (const [identity, rows] of byIdentity) {
    const split = await splitWaiting(env, companyId, identity, rows);
    if (split.wake.length) wakeable.set(identity, split.wake.map(({ entry, issue }) => issue.identifier ?? entry.issue));
    else if (split.unreadable.length) wakeable.set(identity, []); // unreadable: keep the marker, push nothing
  }

  const previous = ((await ctx.state.get(scope(companyId, INDEX_KEY))) as { identities?: unknown } | null)?.identities;
  const indexed = Array.isArray(previous) ? previous.filter((v): v is string => typeof v === "string") : [];

  // Episode over: no wakeable row (and nothing unreadable) -> forget the marker.
  const index = new Set(indexed);
  for (const identity of indexed) {
    if (wakeable.has(identity)) continue;
    await ctx.state.delete(scope(companyId, markerKey(identity)));
    index.delete(identity);
    result.cleared += 1;
  }
  const saveIndex = () => ctx.state.set(scope(companyId, INDEX_KEY), { identities: [...index] });
  if (index.size !== indexed.length) await saveIndex();

  const setting = await readBrowserLiveSetting(env, companyId);
  const now = env.now();
  for (const [identity, issues] of wakeable) {
    if (!issues.length) continue;
    try {
      const marker = parseMarker(await ctx.state.get(scope(companyId, markerKey(identity))));
      if (marker) {
        if (marker.failures >= MAX_FAILURES) continue;
        if (marker.lastPushAt && now.getTime() - Date.parse(marker.lastPushAt) < REMINDER_MS) continue;
      }
      // The marker first: if this write fails nothing is sent.
      const next: LoginPushMarker = { firstAt: marker?.firstAt ?? now.toISOString(), lastPushAt: now.toISOString(), failures: 0 };
      if (!index.has(identity)) {
        index.add(identity);
        await saveIndex();
      }
      await ctx.state.set(scope(companyId, markerKey(identity)), { ...next, failures: marker?.failures ?? 0 });
      try {
        await (deps.notify ?? notifyCritical)(ctx, { companyId, ...loginPushPayload(identity, issues[0], issues.length, setting) }, deps.notifyDeps);
        result.pushed += 1;
        // A success ends the run of failures: the ceiling counts consecutive failures only.
        if (marker?.failures) await ctx.state.set(scope(companyId, markerKey(identity)), next);
      } catch (error) {
        result.failed += 1;
        const failures = (marker?.failures ?? 0) + 1;
        ctx.logger.warn("Browser login push failed", { companyId, identity, failures, error: message(error) });
        await ctx.state.set(scope(companyId, markerKey(identity)), { firstAt: next.firstAt, lastPushAt: marker?.lastPushAt ?? null, failures });
      }
    } catch (error) {
      ctx.logger.warn("Browser login push: marker write failed (nothing sent before it)", { companyId, identity, error: message(error) });
    }
  }
}

/** The job: owner company with saved settings only. Never throws. */
export async function browserLoginPush(env: Env, deps: LoginPushDeps = {}): Promise<LoginPushResult> {
  const result: LoginPushResult = { companies: 0, pushed: 0, failed: 0, cleared: 0 };
  for (const companyId of new Set(await knownCompanyIds(env.ctx))) {
    try {
      if (!(await isOwnerCompany(env.ctx, companyId))) continue;
      const config = (await env.ctx.config.get(companyId)) as Record<string, unknown> | null | undefined;
      if (!config || typeof config !== "object" || Object.keys(config).length === 0) continue;
      result.companies += 1;
      await pushCompany(env, companyId, deps, result);
    } catch (error) {
      env.ctx.logger.warn("Browser login push failed for a company", { companyId, error: message(error) });
    }
  }
  return result;
}
