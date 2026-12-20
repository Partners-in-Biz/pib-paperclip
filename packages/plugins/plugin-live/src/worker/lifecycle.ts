/**
 * Preview lifecycle from core events (plan rev 5, Approach 4 and 6):
 * - `agent.run.started` on a task in a live-enabled project: register the preview with the gateway and start it
 *   with the project's profile, in the task's execution workspace;
 * - `agent.run.finished|failed|cancelled`: tell the gateway the run ended (it stops the preview 10 min later);
 * - `issue.updated` to done or cancelled: stop the preview, purge its frames and drop Live's state for the issue.
 */
import { posix } from "node:path";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { LiveConfigError, projectConfig, readLiveConfig } from "./config.js";
import type { GatewayClient } from "./gateway.js";
import type { LiveIssueState, LiveStore, PreviewRecord } from "./state.js";

export const CLOSED_STATUSES = new Set(["done", "cancelled"]);

export interface LifecycleDeps {
  ctx: PluginContext;
  store: LiveStore;
  gateway: GatewayClient;
  now: () => number;
  emit: (issueId: string, companyId: string, event: Record<string, unknown>) => void;
}

const payloadOf = (event: PluginEvent): Record<string, unknown> =>
  event.payload && typeof event.payload === "object" ? (event.payload as Record<string, unknown>) : {};
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** The preview's folder: the workspace path plus the profile's relative workdir, never outside the workspace. */
export function previewCwd(workspacePath: string, workdir: string): string | null {
  if (!posix.isAbsolute(workspacePath)) return null;
  const root = posix.normalize(workspacePath).replace(/\/+$/, "") || "/";
  const cwd = workdir ? posix.join(root, workdir) : root;
  return cwd === root || cwd.startsWith(`${root}/`) ? cwd : null;
}

export function createLifecycle({ ctx, store, gateway, now, emit }: LifecycleDeps) {
  async function record(issueId: string, companyId: string, preview: PreviewRecord) {
    await store.withIssue(issueId, async (state) => ({ next: { ...state, preview }, result: undefined }));
    emit(issueId, companyId, { type: "preview", status: preview.status, error: preview.error, at: preview.updatedAt });
  }

  async function onRunStarted(event: PluginEvent) {
    const p = payloadOf(event);
    const issueId = str(p.issueId);
    const runId = str(p.runId) ?? str(event.entityId);
    const companyId = event.companyId;
    if (!issueId || !runId || !companyId) return;
    const issue = await ctx.issues.get(issueId, companyId);
    if (!issue) return;
    const base = { id: "", host: "", profile: "", runId, updatedAt: now() };
    let entry;
    try {
      entry = projectConfig(await readLiveConfig(ctx, companyId), issue.projectId);
    } catch (err) {
      if (!(err instanceof LiveConfigError)) throw err;
      return record(issueId, companyId, { ...base, status: "refused", error: err.message });
    }
    if (!entry) return;
    await store.linkRun(runId, { issueId, companyId });
    const refused = (error: string, extra: Partial<PreviewRecord> = {}) =>
      record(issueId, companyId, { ...base, profile: entry.profile.name, status: "refused", error, ...extra });

    const workspace = issue.executionWorkspaceId ? await ctx.executionWorkspaces.get(issue.executionWorkspaceId, companyId) : null;
    const root = workspace?.path ?? workspace?.cwd ?? null;
    const cwd = root ? previewCwd(root, entry.profile.workdir) : null;
    if (!cwd) return refused("This task has no workspace on this server yet, so the preview cannot start.");

    const reg = await gateway.register({ issueId, companyId, profile: entry.profile.name });
    if (!reg.ok || !str(reg.body.id) || !str(reg.body.host)) return refused(reg.body.message ?? `The preview gateway refused (${reg.body.error ?? reg.status}).`);
    const ids = { id: reg.body.id, host: reg.body.host };
    const { name, command, env, nodeEnv } = entry.profile;
    const started = await gateway.start(ids.id, { name, command, cwd, env, ...(nodeEnv ? { nodeEnv } : {}) });
    if (!started.ok) return refused(started.body.message ?? `The preview did not start (${started.body.error ?? started.status}).`, ids);
    await record(issueId, companyId, { ...base, ...ids, profile: name, status: "running", error: null });
  }

  async function onRunEnded(event: PluginEvent) {
    const runId = str(payloadOf(event).runId) ?? str(event.entityId);
    if (!runId) return;
    const link = await store.runLink(runId);
    if (!link || link.companyId !== event.companyId) return;
    const preview = (await store.read(link.issueId)).preview;
    // Another run on the same task may have started since; only the run that owns the preview ends it.
    if (!preview?.id || preview.runId !== runId || preview.status !== "running") return;
    const ended = await gateway.runEnded(preview.id);
    if (!ended.ok) ctx.logger.warn("live: run-ended not recorded by the gateway", { issueId: link.issueId, status: ended.status });
    await record(link.issueId, link.companyId, { ...preview, status: "run_ended", updatedAt: now() });
  }

  /** Stops and purges every preview of the issue (from state and from the gateway's registry), then drops the state. */
  async function purge(issueId: string, companyId: string) {
    const state: LiveIssueState = await store.read(issueId);
    const ids = new Set<string>(state.preview?.id ? [state.preview.id] : []);
    const listed = await gateway.list();
    for (const p of listed.ok && Array.isArray(listed.body.previews) ? listed.body.previews : []) {
      if (p.issueId === issueId && p.companyId === companyId && p.id) ids.add(p.id);
    }
    for (const id of ids) {
      const stopped = await gateway.stop(id);
      if (stopped.status === 409 && stopped.body.status === "leaked") {
        await ctx.issues.createComment(issueId, "**Live preview leaked.** Its process could not be verified, so nothing was killed. A person must clear it on the gateway.", companyId);
      } else if (!stopped.ok && stopped.status !== 404) {
        ctx.logger.warn("live: preview stop failed on close", { issueId, status: stopped.status });
      }
      const purged = await gateway.purge(id);
      if (!purged.ok && purged.status !== 404) ctx.logger.warn("live: frame purge failed on close", { issueId, status: purged.status });
    }
    await store.withIssue(issueId, async () => ({ next: null, result: undefined }));
    emit(issueId, companyId, { type: "purged", at: now() });
  }

  async function onIssueUpdated(event: PluginEvent) {
    const p = payloadOf(event);
    const details = p.details && typeof p.details === "object" ? (p.details as Record<string, unknown>) : {};
    const status = str(details.status) ?? str(p.status);
    const issueId = str(p.issueId) ?? (event.entityType === "issue" ? str(event.entityId) : null);
    if (!status || !CLOSED_STATUSES.has(status) || !issueId || !event.companyId) return;
    await purge(issueId, event.companyId);
  }

  return { onRunStarted, onRunEnded, onIssueUpdated, purge };
}
