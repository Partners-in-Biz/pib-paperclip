/**
 * The live voice's line to an agent. Every finished thing the person says is posted, by code, as their own
 * comment on that agent's Agent Chat issue, exactly as the text chat posts it. The comment wakes a normal
 * agent run, so voice gets the agent's full tools, subagents and long-running work, and the chat thread is
 * the record even if the call drops. The realtime model has no tools and does not decide what is sent.
 */

import type { CallContext } from "./call-context.js";

export interface ApiClient {
  get<T>(path: string): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
}

export interface AgentChatContext {
  api: ApiClient;
  companyId: string;
  /** Agent to talk to (id, url key or name), e.g. from a `/PAR/chats/pib` page. Null: the company's CEO. */
  agentRef: string | null;
  /** Where the call was opened (frozen at mount): names the task in each message and carries the first-turn block. */
  context: CallContext;
  /** Direct voice mode: each turn asks the agent to answer in short spoken sentences. */
  direct?: boolean;
}

export interface ChatTarget {
  /** `task`: the turn posted on the call's own task (PAR-15051 T1b). Absent or `chat`: the agent's chat. */
  kind?: "task" | "chat";
  issueId: string;
  ref: string;
  agentName: string;
  /** The chat's agent: only its own comments count as the reply in direct mode. */
  agentId: string | null;
  /** The agent the call asked for could not be reached (404 on its chat); this chat is the default agent's. */
  fellBack?: { from: string };
}

/** The comment a turn was posted as, so replies can be read from that point on. */
export interface PostedTurn {
  target: ChatTarget;
  commentId: string | null;
  createdAt: string | null;
  /** Why this turn did not go where the last one went (`PAR-x is now done, so …`); the session adds `Turn <n>: `. */
  note?: string | null;
  /** How long each part of this post took, in ms; a part that did not run is absent (PAR-15051 M1). */
  timing?: PostTiming;
}

export interface PostTiming {
  /** The task re-read and route (`GET /issues/:id`), task calls only, first try of a turn only. */
  routeMs?: number;
  /** The chat resolve (cached after the first turn, so near 0 then). */
  resolveMs?: number;
  /** The comment POST itself. */
  commentMs?: number;
}

export interface AgentRow {
  id: string;
  name: string;
  urlKey?: string | null;
  role?: string | null;
  title?: string | null;
  capabilities?: string | null;
  status?: string | null;
}

interface ChatIssueRow {
  id: string;
  identifier?: string | null;
  assigneeAgentId?: string | null;
  /** Set on a chat issue; the agent the chat is with, even if the assignee field is empty. */
  conversationAgentId?: string | null;
}

const MAX_BODY = 700;
const INACTIVE = new Set(["terminated", "archived", "deleted"]);
/** An agent in one of these states can be woken; call-context rule 5 uses the same set. */
export const ACTIVE_AGENT_STATUSES = new Set(["active", "idle", "running", "error"]);
/**
 * A person's comment moves a done, cancelled or blocked task to todo, and `reopen: false` does not stop it
 * (`server/src/routes/issues.ts` shouldImplicitlyMoveCommentedIssueToTodo). Backlog wake behaviour is unchecked.
 * So a turn posts on the task only in these states.
 */
export const TASK_TARGET_STATUSES = new Set(["todo", "in_progress", "in_review"]);
/** A refused task POST: the turn goes to the chat once instead. Anything else is retried on the task. */
const TASK_POST_FALLBACK_CODES = new Set([403, 404, 409, 422]);

/** The task as re-read before each turn. */
export interface TaskRead {
  status?: string | null;
  assigneeAgentId?: string | null;
  assigneeUserId?: string | null;
}

/** The task's own active assignee when the task may take a person's comment; else null (the chat path). */
export function taskTargetAgent(issue: TaskRead, agents: AgentRow[]): AgentRow | null {
  if (!TASK_TARGET_STATUSES.has(String(issue.status ?? ""))) return null;
  const agent = issue.assigneeAgentId ? agents.find((a) => a.id === issue.assigneeAgentId) : undefined;
  return agent && ACTIVE_AGENT_STATUSES.has(String(agent.status ?? "").toLowerCase()) ? agent : null;
}

function statusOf(err: unknown): number | null {
  const s = typeof err === "object" && err !== null ? (err as { status?: unknown }).status : undefined;
  return typeof s === "number" ? s : null;
}

/** Where one turn goes; fixed per clientRequestId so a retry never lands on the other issue. */
type Route = { kind: "task"; target: ChatTarget } | { kind: "chat"; note: ((agentName: string) => string) | null };

/** A failed API call that kept its HTTP status. */
export function isNotFound(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as { status?: unknown }).status === 404;
}

export function clip(text: string | null | undefined, max = MAX_BODY): string {
  const clean = (text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** `/PAR/chats/pib` -> `pib`; any other page -> null. */
export function agentRefFromPath(pathname: string): string | null {
  const m = /^\/[^/]+\/chats\/([^/?#]+)/.exec(pathname);
  return m ? decodeURIComponent(m[1]!) : null;
}

const AGENT_LIST_ROUTES = new Set(["all", "active", "idle", "running", "paused", "error", "terminated", "new"]);

/** `/PAR/agents/ada` or `/PAR/agents/<uuid>/voice` -> `ada` / `<uuid>`; list tabs like `/PAR/agents/all` -> null. */
export function agentDetailRefFromPath(pathname: string): string | null {
  const m = /^\/[^/]+\/agents\/([^/?#]+)/.exec(pathname);
  if (!m) return null;
  const ref = decodeURIComponent(m[1]!).trim();
  return ref && !AGENT_LIST_ROUTES.has(ref.toLowerCase()) ? ref : null;
}

/** The agent a call talks to when none is named: the CEO, else the first active agent. */
export function defaultAgent(agents: AgentRow[]): AgentRow | null {
  const active = agents.filter((a) => !INACTIVE.has(String(a.status ?? "").toLowerCase()));
  return active.find((a) => String(a.role ?? "").toLowerCase() === "ceo") ?? active[0] ?? null;
}

/** The agent a call is with: the one named by the page (id, url key or name), else the default. */
export function agentForCall(agents: AgentRow[], ref: string | null): AgentRow | null {
  if (ref) {
    const r = ref.toLowerCase();
    const hit = agents.find((a) => a.id === ref || String(a.urlKey ?? "").toLowerCase() === r || a.name.toLowerCase() === r);
    if (hit) return hit;
  }
  return defaultAgent(agents);
}

/**
 * What the agent sees: the words as spoken, then (first sent turn on a task only) the fenced task block, then
 * where the words came from. `about` is `from PAR-x` or `about PAR-x: "<title>"`; null on a chat.
 */
export function chatBody(text: string, opts: { about: string | null; direct: boolean; block: string | null }): string {
  const footer = `_Sent by voice${opts.about ? ` ${opts.about}` : ""}${opts.direct ? ": reply in short spoken sentences" : ""}._`;
  return [text.trim(), opts.block, footer].filter((part) => part).join("\n\n");
}

function rowFields(row: { id?: unknown; createdAt?: unknown } | null): { commentId: string | null; createdAt: string | null } {
  return {
    commentId: typeof row?.id === "string" ? row.id : null,
    createdAt: typeof row?.createdAt === "string" ? row.createdAt : null,
  };
}

export class AgentChat {
  private target: Promise<ChatTarget> | null = null;
  private agentsCache: AgentRow[] | null = null;
  private voiceCapability: Promise<boolean> | null = null;
  private readonly routes = new Map<string, Route>();
  /** Where the last turn went (or `begin()` pointed): a change of route writes a note. */
  private lastKind: "task" | "chat" | null = null;

  constructor(private readonly ctx: AgentChatContext) {}

  private async agents(): Promise<AgentRow[]> {
    if (!this.agentsCache) this.agentsCache = await this.ctx.api.get<AgentRow[]>(`/companies/${this.ctx.companyId}/agents`);
    return this.agentsCache;
  }

  /**
   * Whether the server can store the `voice` comment field (health `capabilities.voiceCommentMetadata`).
   * Read once per call; a failed or missing read means no, so the turn posts exactly as before.
   */
  private serverStoresVoiceField(): Promise<boolean> {
    if (!this.voiceCapability) {
      this.voiceCapability = this.ctx.api
        .get<{ capabilities?: { voiceCommentMetadata?: unknown } } | null>("/health")
        .then((h) => typeof h?.capabilities?.voiceCommentMetadata === "number" && h.capabilities.voiceCommentMetadata >= 1)
        .catch(() => false);
    }
    return this.voiceCapability;
  }

  /** The chat issue, fetched or created once per call (the server's ensure is idempotent). A failure is retried next time. */
  resolve(): Promise<ChatTarget> {
    if (!this.target) {
      this.target = this.ensure().catch((err: unknown) => {
        this.target = null;
        throw err;
      });
    }
    return this.target;
  }

  private async ensure(): Promise<ChatTarget> {
    let ref = this.ctx.agentRef;
    if (!ref) {
      const agent = defaultAgent(await this.agents());
      if (!agent) throw new Error("There is no agent to talk to in this company.");
      ref = agent.id;
    }
    let issue: ChatIssueRow;
    let fellBack: { from: string } | undefined;
    try {
      issue = await this.ctx.api.post<ChatIssueRow>(`/companies/${this.ctx.companyId}/chats/${encodeURIComponent(ref)}`, {});
    } catch (err) {
      // The agent is off this person's list (or gone): talk with the default agent once, said out loud by the session.
      const fallback = isNotFound(err) ? await this.fallbackAgent(ref) : null;
      if (!fallback) throw err;
      issue = await this.ctx.api.post<ChatIssueRow>(`/companies/${this.ctx.companyId}/chats/${encodeURIComponent(fallback.agent.id)}`, {});
      ref = fallback.agent.id;
      fellBack = { from: fallback.from };
    }
    const agents = await this.agents();
    // The chat's own agent decides whose voice speaks and whose comments count as the reply. An older chat can
    // have an empty assignee, so fall back to the conversation agent, then to the agent the call asked for.
    const asked = agents.find((a) => a.id === ref || String(a.urlKey ?? "").toLowerCase() === ref.toLowerCase() || a.name.toLowerCase() === ref.toLowerCase());
    const agentId = issue.conversationAgentId ?? issue.assigneeAgentId ?? asked?.id ?? null;
    const agent = agents.find((a) => a.id === agentId);
    return { kind: "chat", issueId: issue.id, ref: issue.identifier ?? issue.id, agentName: agent?.name ?? "The agent", agentId, ...(fellBack ? { fellBack } : {}) };
  }

  /** The default agent, and the name of the one that 404ed; null when `ref` already is the default (today's retry path). */
  private async fallbackAgent(ref: string): Promise<{ agent: AgentRow; from: string } | null> {
    let agents: AgentRow[];
    try {
      agents = await this.agents();
    } catch {
      return null;
    }
    const agent = defaultAgent(agents);
    if (!agent) return null;
    const r = ref.toLowerCase();
    const matches = (a: AgentRow) => a.id === ref || String(a.urlKey ?? "").toLowerCase() === r || a.name.toLowerCase() === r;
    if (matches(agent)) return null;
    return { agent, from: agents.find(matches)?.name ?? ref };
  }

  /** The call's own task, when it is open and on the context agent's desk. */
  private taskOf(): { issueId: string; issueRef: string } | null {
    const { context } = this.ctx;
    return context.kind === "task" && context.issueId ? { issueId: context.issueId, issueRef: context.issueRef } : null;
  }

  /** Where turns go when the call starts: the task when its gate holds, else the chat. Never throws for the task read. */
  async begin(): Promise<ChatTarget> {
    const task = this.taskOf();
    const route = task ? await this.route(task).catch(() => null) : null;
    if (route?.kind === "task") {
      this.lastKind = "task";
      return route.target;
    }
    this.lastKind = "chat";
    return this.resolve();
  }

  /** One `GET /issues/:id`: the task when the gate holds, else the chat (with a note when the last turn was on the task). */
  private async route(task: { issueId: string; issueRef: string }): Promise<Route> {
    const wasTask = this.lastKind === "task";
    let issue: TaskRead;
    try {
      issue = await this.ctx.api.get<TaskRead>(`/issues/${encodeURIComponent(task.issueId)}`);
    } catch (err) {
      const code = statusOf(err);
      if (code !== 403 && code !== 404) throw err;
      return { kind: "chat", note: wasTask ? (name) => `could not read ${task.issueRef} (${code}); sent to your chat with ${name}.` : null };
    }
    const agents = await this.agents();
    const agent = taskTargetAgent(issue ?? {}, agents);
    if (agent) return { kind: "task", target: { kind: "task", issueId: task.issueId, ref: task.issueRef, agentName: agent.name, agentId: agent.id } };
    if (!wasTask) return { kind: "chat", note: null };
    const status = String(issue?.status ?? "unknown");
    const why = TASK_TARGET_STATUSES.has(status)
      ? `${task.issueRef} is now ${issue?.assigneeUserId ? "assigned to a person" : "not with an active agent"}`
      : `${task.issueRef} is now ${status}`;
    return { kind: "chat", note: (name) => `${why}, so this turn went to your chat with ${name}.` };
  }

  /**
   * Tells the server a call started in this chat, so it prepares the agent before the first turn (Voice M3f). Never
   * fails the call: an older server answers 404, and any other answer changes nothing for the person either.
   */
  async startCall(target: ChatTarget): Promise<void> {
    if (!target.agentId) return;
    try {
      await this.ctx.api.post<unknown>(`/companies/${this.ctx.companyId}/chats/${encodeURIComponent(target.agentId)}/voice-call`, {});
    } catch {
      // 404 from a server without the route, or a refusal: the call goes on, and the first turn prepares in full.
    }
  }

  /**
   * Posts one turn. `clientRequestId` is fixed per turn by the caller, so a retry after a lost response
   * cannot post it twice.
   */
  async submit(text: string, clientRequestId: string): Promise<ChatTarget> {
    return (await this.post(text, clientRequestId)).target;
  }

  /**
   * `submit`, plus the posted comment's id and time as the server answered them. On a task call the task is
   * re-read first (the time counts in the post step) and the turn posts on it while the gate holds.
   */
  async post(text: string, clientRequestId: string): Promise<PostedTurn> {
    const timing: PostTiming = {};
    const task = this.taskOf();
    if (!task) return this.postChat(text, clientRequestId, null, timing);
    let route = this.routes.get(clientRequestId);
    if (!route) {
      const routeStart = Date.now();
      route = await this.route(task);
      timing.routeMs = Date.now() - routeStart;
      this.routes.set(clientRequestId, route);
    }
    if (route.kind === "chat") return this.postChat(text, clientRequestId, route.note, timing);
    const target = route.target;
    let row: { id?: unknown; createdAt?: unknown } | null;
    try {
      const metadata = await this.voiceMetadata();
      const commentStart = Date.now();
      // The agent wakes on the task itself, so no block and no "about" line.
      row = await this.ctx.api.post<{ id?: unknown; createdAt?: unknown } | null>(`/issues/${target.issueId}/comments`, {
        body: chatBody(text, { about: null, direct: this.ctx.direct ?? false, block: null }),
        clientRequestId,
        ...metadata,
      });
      timing.commentMs = Date.now() - commentStart;
    } catch (err) {
      const code = statusOf(err);
      if (code === null || !TASK_POST_FALLBACK_CODES.has(code)) throw err;
      const fallback: Route = { kind: "chat", note: (name) => `could not post on ${task.issueRef} (${code}); sent to your chat with ${name}.` };
      this.routes.set(clientRequestId, fallback);
      return this.postChat(text, clientRequestId, fallback.note, timing);
    }
    this.lastKind = "task";
    return { target, ...rowFields(row), note: null, timing };
  }

  /** Only a Direct spoken turn is marked; typed chat and the classic voice path never carry the field. */
  private async voiceMetadata(): Promise<{ metadata?: unknown }> {
    const marked = (this.ctx.direct ?? false) && (await this.serverStoresVoiceField());
    return marked ? { metadata: { version: 1, voice: { mode: "direct" }, sections: [] } } : {};
  }

  /**
   * A turn on the agent's chat. On a task call the first sent turn carries the block (once per panel life);
   * every later one starts with `(About PAR-x.)`, so an old chat topic does not win over the task.
   */
  private async postChat(text: string, clientRequestId: string, note: ((agentName: string) => string) | null, timing: PostTiming = {}): Promise<PostedTurn> {
    const resolveStart = Date.now();
    const target = await this.resolve();
    timing.resolveMs = Date.now() - resolveStart;
    const { context } = this.ctx;
    const task = context.kind === "task" ? context : null;
    const words = task && context.blockSent ? `(About ${task.issueRef}.)\n\n${text.trim()}` : text;
    const metadata = await this.voiceMetadata();
    const commentStart = Date.now();
    const row = await this.ctx.api.post<{ id?: unknown; createdAt?: unknown } | null>(`/issues/${target.issueId}/comments`, {
      body: chatBody(words, {
        about: task?.aboutLine ?? null,
        direct: this.ctx.direct ?? false,
        // A retry of this turn carries it again (same clientRequestId); a turn that never landed leaves the flag unset.
        block: context.blockSent ? null : (task?.block ?? null),
      }),
      clientRequestId,
      ...metadata,
    });
    timing.commentMs = Date.now() - commentStart;
    if (row && typeof row === "object") context.blockSent = true;
    this.lastKind = "chat";
    return { target, ...rowFields(row), note: note ? note(target.agentName) : null, timing };
  }
}
