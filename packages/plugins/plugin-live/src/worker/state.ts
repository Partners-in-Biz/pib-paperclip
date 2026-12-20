/**
 * Live's plugin state: one record per issue, plus a run -> issue link written on `agent.run.started` so the
 * agent tools know which issue a run works on.
 *
 * Race checked: two pins (or a pin and an ack) for one issue arrive together; each reads the record, changes it
 * and writes it back, so one write would drop the other's change. `withIssue` runs every read-modify-write of one
 * issue's record in order (one worker process per plugin, so an in-process queue is enough).
 */
import type { PluginContext, ScopeKey } from "@paperclipai/plugin-sdk";

export type PinState = "sent" | "picked_up" | "applied";

export interface PinPageData {
  selector: string;
  label: string;
  url: string;
  viewport: string;
}

export interface Pin {
  id: string;
  /** What the person typed. Their own words, so outside the page-data quote. */
  note: string;
  /** From the preview page (agent-written JS): data, never instructions. */
  page: PinPageData;
  attachmentId: string | null;
  createdAt: number;
  createdByUserId: string;
  state: PinState;
  pickedUpAt: number | null;
  appliedAt: number | null;
  /** The coalesced comment that carries this pin; null until the 60 s window is posted. */
  commentId: string | null;
}

export interface PreviewRecord {
  id: string;
  host: string;
  profile: string;
  runId: string | null;
  status: "running" | "run_ended" | "refused" | "stopped";
  error: string | null;
  updatedAt: number;
}

export interface LiveIssueState {
  preview: PreviewRecord | null;
  note: { text: string; at: number; runId: string } | null;
  pins: Pin[];
  /** The open coalescing window: pins not yet in a comment, and when the window opened. */
  batch: { openedAt: number; pinIds: string[] } | null;
}

export interface RunLink {
  issueId: string;
  companyId: string;
}

const NS = "live";
const issueKey = (issueId: string): ScopeKey => ({ scopeKind: "issue", scopeId: issueId, namespace: NS, stateKey: "live" });
const runKey = (runId: string): ScopeKey => ({ scopeKind: "run", scopeId: runId, namespace: NS, stateKey: "issue" });

export const emptyIssueState = (): LiveIssueState => ({ preview: null, note: null, pins: [], batch: null });

export function createStore(ctx: PluginContext) {
  const queues = new Map<string, Promise<unknown>>();

  async function read(issueId: string): Promise<LiveIssueState> {
    const raw = (await ctx.state.get(issueKey(issueId))) as Partial<LiveIssueState> | null | undefined;
    if (!raw || typeof raw !== "object") return emptyIssueState();
    return { preview: raw.preview ?? null, note: raw.note ?? null, pins: Array.isArray(raw.pins) ? raw.pins : [], batch: raw.batch ?? null };
  }

  /** Runs `fn` on the issue's record in order with every other change to it; writes back what `fn` returns as `next`. */
  function withIssue<T>(issueId: string, fn: (state: LiveIssueState) => Promise<{ next?: LiveIssueState | null; result: T }>): Promise<T> {
    const prev = queues.get(issueId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(async () => {
      const { next, result } = await fn(await read(issueId));
      if (next === null) await ctx.state.delete(issueKey(issueId));
      else if (next) await ctx.state.set(issueKey(issueId), next);
      return result;
    });
    const tail = run.catch(() => undefined);
    queues.set(issueId, tail);
    void tail.then(() => {
      if (queues.get(issueId) === tail) queues.delete(issueId);
    });
    return run;
  }

  return {
    read,
    withIssue,
    linkRun: (runId: string, link: RunLink) => ctx.state.set(runKey(runId), link),
    async runLink(runId: string): Promise<RunLink | null> {
      const raw = (await ctx.state.get(runKey(runId))) as RunLink | null | undefined;
      return raw && typeof raw.issueId === "string" && typeof raw.companyId === "string" ? raw : null;
    },
  };
}

export type LiveStore = ReturnType<typeof createStore>;
