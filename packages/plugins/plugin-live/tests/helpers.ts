import type { PluginContext, ToolRunContext } from "@paperclipai/plugin-sdk";
import { createTestHarness, type TestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import { setupLive } from "../src/worker/setup.js";

export const CO = "co-live";
export const OTHER_CO = "co-other";
export const PROJ = "proj-live";
export const PLAIN_PROJ = "proj-plain";
export const ISSUE = "issue-live";
export const PLAIN_ISSUE = "issue-plain";
export const UNLABELLED_ISSUE = "issue-unlabelled";
export const CAPS_ISSUE = "issue-caps";
export const WS = "ws-live";
export const USER = "user-peet";
export const AGENT = "agent-leo";
export const RUN = "run-1";
export const KEY = "test-signing-key";

export const PROFILE = { name: "storybook", command: ["storybook", "dev", "-p", "$PORT"], workdir: "ui", env: { STORYBOOK_DISABLE_TELEMETRY: "1" } };
export const CONFIG = { signingKey: { type: "secret_ref", secretId: "sec-1" }, projects: [{ projectId: PROJ, profile: PROFILE }] };

export interface GatewayCall {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

/** An in-memory gateway admin API with the routes of services/pib-live-gateway/src/admin.mjs. */
export function fakeGateway() {
  const calls: GatewayCall[] = [];
  const previews = new Map<string, { id: string; issueId: string; companyId: string; status: string }>();
  const answers: Record<string, { status: number; body: unknown }> = {};
  const frames: Array<{ name: string; at: number; png: Buffer }> = [];
  let n = 0;
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  async function fetchGateway(path: string, init?: RequestInit): Promise<Response> {
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    calls.push({ method, path, body });
    const forced = answers[`${method} ${path.replace(/\/previews\/[^/]+/, "/previews/:id")}`];
    if (forced) return reply(forced.status, forced.body);
    if (method === "GET" && path === "/previews") return reply(200, { previews: [...previews.values()] });
    if (method === "POST" && path === "/previews") {
      const existing = [...previews.values()].find((p) => p.issueId === body!.issueId);
      const id = existing?.id ?? `pv${(++n).toString().padStart(30, "0")}`;
      previews.set(id, { id, issueId: String(body!.issueId), companyId: String(body!.companyId), status: "registered" });
      return reply(existing ? 200 : 201, { id, host: `${id}.live.example`, newHost: !existing });
    }
    const fm = /^\/previews\/([^/]+)\/frames(?:\/([^/]+))?$/.exec(path);
    if (method === "GET" && fm && previews.has(fm[1]!)) {
      if (!fm[2]) return reply(200, { frames: frames.map((f) => ({ name: f.name, at: f.at, bytes: f.png.length })) });
      const hit = frames.find((f) => f.name === decodeURIComponent(fm[2]!));
      return hit ? new Response(new Uint8Array(hit.png), { status: 200, headers: { "content-type": "image/png" } }) : reply(404, { error: "not_found" });
    }
    const m = /^\/previews\/([^/]+)\/([a-z-]+)$/.exec(path);
    const p = m ? previews.get(m[1]!) : undefined;
    if (!p) return reply(404, { error: "not_found" });
    if (m![2] === "start") p.status = "running";
    if (m![2] === "stop") p.status = "stopped";
    if (m![2] === "purge") return reply(404, { error: "not_found" }); // no T5 snapshotter yet
    return reply(200, { id: p.id, status: p.status });
  }
  return { fetchGateway, calls, previews, answers, frames };
}

export function userActor(userId = USER, extra: Record<string, unknown> = {}) {
  return { type: "user", userId, agentId: null, runId: null, companyId: CO, onBehalfOfUserId: userId, onBehalfOfRestricted: false, onBehalfOfKind: "person", onBehalfOfOrigin: null, onBehalfOfPeople: [userId], ...extra };
}

export function runCtx(runId = RUN): ToolRunContext {
  return { agentId: AGENT, runId, companyId: CO, projectId: PROJ, onBehalfOfUserId: USER, onBehalfOfRestricted: false, onBehalfOfKind: "person", onBehalfOfOrigin: null, onBehalfOfPeople: [USER] };
}

export interface Live {
  harness: TestHarness;
  gateway: ReturnType<typeof fakeGateway>;
  clock: { now: number };
  timers: Array<{ fn: () => void; at: number }>;
  /** Comments the worker posted, in order. */
  posted: Array<{ id: string; issueId: string; body: string; authorType: string }>;
  /** Moves the clock and runs every timer that is due. */
  advance(ms: number): Promise<void>;
  act<T = Record<string, unknown>>(key: string, params: Record<string, unknown>, actor?: Record<string, unknown> | null): Promise<T>;
}

export async function startLive(config: Record<string, unknown> = CONFIG): Promise<Live> {
  const harness = createTestHarness({ manifest, config });
  const at = new Date().toISOString();
  const member = (userId: string, role: string) => ({ id: `m-${userId}`, companyId: CO, principalType: "user", principalId: userId, status: "active", membershipRole: role, grants: [], createdAt: at, updatedAt: at }) as never;
  const issue = (id: string, projectId: string, companyId = CO, labels = ["live"]) => ({ id, companyId, projectId, labels: labels.map((name) => ({ id: `l-${name}`, name })), executionWorkspaceId: WS, status: "in_progress", title: id, identifier: id }) as never;
  harness.seed({
    companies: [{ id: CO, name: "PiB", issuePrefix: "PAR" } as never, { id: OTHER_CO, name: "Other", issuePrefix: "OTH" } as never],
    issues: [issue(ISSUE, PROJ), issue(PLAIN_ISSUE, PLAIN_PROJ), issue("issue-elsewhere", PROJ, OTHER_CO), issue(UNLABELLED_ISSUE, PROJ, CO, []), issue(CAPS_ISSUE, PROJ, CO, ["Live"])],
    executionWorkspaces: [{ id: WS, companyId: CO, projectId: PROJ, projectWorkspaceId: null, path: "/srv/wt/PAR-1", cwd: "/srv/wt/PAR-1", repoUrl: null, baseRef: null, branchName: null, providerType: null, providerMetadata: null }],
    accessMembers: [member(USER, "owner"), member("user-other", "member")],
    agents: [{ id: AGENT, companyId: CO, name: "Leo", status: "idle" } as never],
  });
  (harness.ctx.secrets as { resolve: unknown }).resolve = async () => KEY;
  const posted: Live["posted"] = [];
  const createComment = harness.ctx.issues.createComment.bind(harness.ctx.issues);
  (harness.ctx.issues as { createComment: unknown }).createComment = async (...args: Parameters<typeof createComment>) => {
    const comment = await createComment(...args);
    posted.push({ id: comment.id, issueId: comment.issueId, body: comment.body, authorType: comment.authorType });
    return comment;
  };
  const gateway = fakeGateway();
  const clock = { now: Date.UTC(2026, 11, 20, 10, 0, 0) };
  const timers: Live["timers"] = [];
  setupLive(harness.ctx as PluginContext, { fetchGateway: gateway.fetchGateway, now: () => clock.now, schedule: (fn, ms) => timers.push({ fn, at: clock.now + ms }) });
  return {
    harness,
    gateway,
    clock,
    timers,
    posted,
    async advance(ms) {
      clock.now += ms;
      const due = timers.filter((t) => t.at <= clock.now);
      timers.splice(0, timers.length, ...timers.filter((t) => t.at > clock.now));
      for (const t of due) t.fn();
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
    },
    act: (key, params, actor = userActor()) =>
      harness.performAction(key, params, { companyId: CO, actor: actor as never }) as never,
  };
}

/** Starts a run on the live issue, so the preview is running and the run is linked. */
export async function startRun(live: Live, runId = RUN, issueId = ISSUE) {
  await live.harness.emit("agent.run.started", { runId, agentId: AGENT, status: "running", issueId }, { companyId: CO, entityId: runId, entityType: "heartbeat_run" });
}
