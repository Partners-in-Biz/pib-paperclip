/**
 * Reply feed: the person's own live-events socket, watching both:
 * 1. "an agent comment landed on the chat I am watching" (`activity.logged` -> `issue.comment_added`), and
 * 2. live run progress (`heartbeat.run.status` / `heartbeat.run.event`) mapped to safe, short activity labels
 *    so the inline waveform bar and Gemini Live know what the agent is looking up in real time.
 */

export const RECONNECT_BACKOFF_MS = [1_000, 2_000, 5_000, 10_000] as const;

export interface AgentActivityEvent {
  /** Short, sanitized human-readable activity (e.g. "Checking calendar…"), or null when the run ended. */
  label: string | null;
  agentId: string | null;
  issueId: string | null;
}

const TOOL_ACTIVITY_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/calendar|schedule|event|meeting/i, "Checking calendar…"],
  [/mail|gmail|email|inbox|mailbox/i, "Checking email…"],
  [/issue|task|ticket|project|sprint|board/i, "Checking tasks…"],
  [/search|web|fetch|browse|browser|google|url/i, "Searching…"],
  [/drive|doc|file|read|sheet|pdf|knowledge|wiki|memory/i, "Reading documents…"],
  [/cost|finance|budget|invoice|bill|quote|ledger|accounting/i, "Checking numbers…"],
  [/crm|contact|client|lead|company|deal/i, "Checking CRM…"],
  [/social|post|campaign|ad|seo|analytics/i, "Checking campaigns…"],
  [/git|repo|pr|commit|code|terminal|shell|bash/i, "Checking code…"],
];

const TERMINAL_RUN_STATUSES = new Set(["succeeded", "failed", "cancelled", "timed_out", "completed", "error"]);

/** Maps a raw run status or tool-call event into a safe, concise activity label (never leaks args or secrets). */
export function describeRunActivity(type: string, payload: Record<string, unknown>): string | null | undefined {
  if (type === "heartbeat.run.status") {
    const status = String(payload.status ?? "").toLowerCase();
    if (!status) return undefined;
    if (TERMINAL_RUN_STATUSES.has(status)) return null;
    if (status === "queued") return "Starting lookup…";
    if (status === "running") return "Looking that up…";
    return undefined;
  }
  if (type === "heartbeat.run.event") {
    const eventType = String(payload.eventType ?? payload.kind ?? payload.type ?? "").toLowerCase();
    const toolName = String(payload.toolName ?? payload.tool ?? payload.name ?? "").trim();
    const phase = String(payload.phase ?? payload.stage ?? "").trim();
    const signal = `${toolName} ${eventType} ${phase}`.trim();
    if (!signal) return undefined;
    if (/complete|finish|done|end/.test(eventType) && !toolName) return null;
    for (const [pattern, label] of TOOL_ACTIVITY_PATTERNS) {
      if (pattern.test(signal)) return label;
    }
    if (/tool|call|exec|run|mcp/.test(signal)) return "Looking that up…";
    if (/text|message|chunk|reply|comment/.test(signal)) return "Writing reply…";
    return undefined;
  }
  return undefined;
}

interface SocketLike {
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
  close(): void;
}

export interface ReplyFeedOptions {
  companyId: string;
  /** Test seam; defaults to the browser WebSocket. */
  createSocket?: (url: string) => SocketLike;
  /** Test seam; defaults to `window.location`. */
  location?: { protocol: string; host: string };
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export class ReplyFeed {
  private socket: SocketLike | null = null;
  private watched: string | null = null;
  private watchedAgentId: string | null = null;
  private listeners: Array<(issueId: string) => void> = [];
  private activityListeners: Array<(event: AgentActivityEvent) => void> = [];
  private retry = 0;
  private timer: unknown = null;
  private stopped = false;
  /** True while the socket is open. */
  connected = false;
  onConnectedChange: ((connected: boolean) => void) | null = null;

  constructor(private readonly opts: ReplyFeedOptions) {}

  /** Watch one chat issue (replaces the previous one) and make sure the socket is up. */
  watch(issueId: string | null): void {
    this.watched = issueId;
    this.stopped = false;
    if (issueId && !this.socket && this.timer === null) this.open();
  }

  /** Optionally track an agent's live run activity alongside the watched issue. */
  watchAgent(agentId: string | null): void {
    this.watchedAgentId = agentId;
  }

  /** Called once per agent comment on the watched issue. Returns an unsubscribe. */
  onComment(cb: (issueId: string) => void): () => void {
    this.listeners.push(cb);
    return () => {
      this.listeners = this.listeners.filter(listener => listener !== cb);
    };
  }

  /** Called when the watched agent/issue reports live run progress or completes. Returns an unsubscribe. */
  onActivity(cb: (event: AgentActivityEvent) => void): () => void {
    this.activityListeners.push(cb);
    return () => {
      this.activityListeners = this.activityListeners.filter(listener => listener !== cb);
    };
  }

  close(): void {
    this.stopped = true;
    this.watched = null;
    this.watchedAgentId = null;
    if (this.timer !== null) (this.opts.clearTimer ?? clearTimeout as (h: unknown) => void)(this.timer);
    this.timer = null;
    const socket = this.socket;
    this.socket = null;
    this.setConnected(false);
    if (socket) {
      socket.onclose = null;
      socket.close();
    }
  }

  private url(): string {
    const location = this.opts.location ?? window.location;
    const scheme = location.protocol === "https:" ? "wss:" : "ws:";
    return `${scheme}//${location.host}/api/companies/${encodeURIComponent(this.opts.companyId)}/events/ws`;
  }

  private setConnected(value: boolean): void {
    if (this.connected === value) return;
    this.connected = value;
    this.onConnectedChange?.(value);
  }

  private open(): void {
    if (!this.opts.createSocket && (typeof WebSocket === "undefined" || typeof window === "undefined" || !window.location?.host)) {
      return;
    }
    let socket: SocketLike;
    try {
      socket = (this.opts.createSocket ?? ((url: string) => new WebSocket(url) as unknown as SocketLike))(this.url());
    } catch {
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      this.retry = 0;
      this.setConnected(true);
    };
    socket.onmessage = event => this.handle(event.data);
    socket.onerror = () => {};
    socket.onclose = () => {
      this.socket = null;
      this.setConnected(false);
      if (this.stopped || !this.watched) return;
      const delay = RECONNECT_BACKOFF_MS[Math.min(this.retry, RECONNECT_BACKOFF_MS.length - 1)]!;
      this.retry += 1;
      this.timer = (this.opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms)))(() => {
        this.timer = null;
        if (!this.stopped && this.watched) this.open();
      }, delay);
    };
  }

  private handle(data: unknown): void {
    if (typeof data !== "string" || !this.watched) return;
    let message: { type?: unknown; payload?: Record<string, unknown> };
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    const payload = message.payload;
    if (!payload || typeof payload !== "object") return;
    if (message.type === "activity.logged") {
      if (payload.action !== "issue.comment_added" || payload.entityType !== "issue" || payload.entityId !== this.watched) return;
      for (const listener of [...this.listeners]) listener(this.watched);
      return;
    }
    if ((message.type === "heartbeat.run.status" || message.type === "heartbeat.run.event") && this.activityListeners.length > 0) {
      const issueId = typeof payload.issueId === "string" ? payload.issueId : null;
      const agentId = typeof payload.agentId === "string" ? payload.agentId : null;
      const matchesIssue = issueId !== null && issueId === this.watched;
      const matchesAgent = issueId === null && agentId !== null && this.watchedAgentId !== null && agentId === this.watchedAgentId;
      if (!matchesIssue && !matchesAgent) return;
      const label = describeRunActivity(message.type, payload);
      if (label === undefined) return;
      for (const listener of [...this.activityListeners]) listener({ label, agentId, issueId });
    }
  }
}
