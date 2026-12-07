/**
 * Minimal ACP (Agent Client Protocol) client over the stdio of one
 * `hermes acp` process (PAR-15073 plan, 5.4 "Warm host"; PAR-15337).
 *
 * Newline-delimited JSON-RPC 2.0. The client sends requests and
 * notifications, routes `session/update` notifications to `onUpdate`, and
 * answers the agent's own requests: `session/request_permission` is allowed
 * once (the cold path runs Hermes with `--yolo`), anything else gets
 * "method not found". Every pending request is rejected when the process
 * exits, so a caller never waits on a dead process.
 *
 * Nothing here logs a message body: prompts and replies can hold user text.
 */
import type { ChildProcess } from "node:child_process";
import { guardChildStdin } from "@paperclipai/adapter-utils";

export interface AcpSessionUpdate {
  sessionId?: string;
  update?: { sessionUpdate?: string; content?: { type?: string; text?: string } } & Record<string, unknown>;
}

export class AcpRequestError extends Error {
  constructor(
    readonly method: string,
    readonly code: number | "timeout" | "exited",
    message: string,
    /** The JSON-RPC error's `data`, as sent (the patched Hermes puts `details` here). */
    readonly data?: unknown,
  ) {
    super(message);
    this.name = "AcpRequestError";
  }
}

type Pending = { method: string; resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> | null };

/** Largest line the client buffers before it treats the stream as broken. */
const MAX_LINE_BYTES = 16 * 1024 * 1024;

export class AcpClient {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private buffer = "";
  private closedReason: string | null = null;
  onUpdate: (update: AcpSessionUpdate) => void = () => {};
  /** Called once when the client closes (process exit, broken stream or `close`). */
  onClosed: (reason: string) => void = () => {};

  constructor(
    private readonly child: Pick<ChildProcess, "stdin" | "stdout" | "on">,
    private readonly log: (line: string) => void = () => {},
  ) {
    if (!child.stdin || !child.stdout) throw new Error("ACP client needs a child process with piped stdin and stdout");
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onData(chunk));
    // A write to a process that is gone must not crash the server.
    guardChildStdin(child, "hermes acp");
    child.on("exit", (code, signal) => this.close(`hermes acp exited (${code ?? signal ?? "unknown"})`));
  }

  get closed(): boolean {
    return this.closedReason !== null;
  }

  /** Reject every pending request; later requests fail at once. */
  close(reason: string): void {
    if (this.closedReason) return;
    this.closedReason = reason;
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new AcpRequestError(entry.method, "exited", reason));
    }
    try {
      this.onClosed(reason);
    } catch {
      // A faulty listener must not break the close.
    }
  }

  request<T = unknown>(method: string, params: unknown, options: { timeoutMs?: number } = {}): Promise<T> {
    if (this.closedReason) return Promise.reject(new AcpRequestError(method, "exited", this.closedReason));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = options.timeoutMs
        ? setTimeout(() => {
            this.pending.delete(id);
            reject(new AcpRequestError(method, "timeout", `ACP ${method} timed out after ${options.timeoutMs} ms`));
          }, options.timeoutMs)
        : null;
      timer?.unref?.();
      this.pending.set(id, { method, resolve: resolve as (value: unknown) => void, reject, timer });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (this.closedReason) return;
    this.write({ jsonrpc: "2.0", method, params });
  }

  private write(message: unknown): void {
    try {
      this.child.stdin!.write(`${JSON.stringify(message)}\n`);
    } catch {
      // The exit handler rejects what is pending.
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let newline: number;
    while ((newline = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line) this.onLine(line);
    }
    if (this.buffer.length > MAX_LINE_BYTES) {
      this.buffer = "";
      this.close("hermes acp sent a line over the size limit");
    }
  }

  private onLine(line: string): void {
    let message: { id?: number | string; method?: string; params?: unknown; result?: unknown; error?: { code?: number; message?: string; data?: unknown } };
    try {
      message = JSON.parse(line);
    } catch {
      this.log(`[voice-host] hermes acp wrote a non-JSON line (${line.length} chars)`);
      return;
    }
    if (message.id !== undefined && message.method === undefined) {
      const entry = typeof message.id === "number" ? this.pending.get(message.id) : undefined;
      if (!entry) return;
      this.pending.delete(message.id as number);
      if (entry.timer) clearTimeout(entry.timer);
      if (message.error) {
        entry.reject(
          new AcpRequestError(entry.method, message.error.code ?? -32603, `ACP ${entry.method}: ${message.error.message ?? "error"}`, message.error.data),
        );
      } else {
        entry.resolve(message.result);
      }
      return;
    }
    if (message.method === "session/update") {
      try {
        this.onUpdate((message.params ?? {}) as AcpSessionUpdate);
      } catch {
        // A faulty listener must not break the stream.
      }
      return;
    }
    if (message.id === undefined) return;
    if (message.method === "session/request_permission") {
      const options = ((message.params as { options?: Array<{ kind?: string; optionId?: string }> })?.options ?? []);
      // Only a one-time grant: a standing grant (`allow_always`) would outlive this turn.
      const pick = options.find((o) => o.kind === "allow_once");
      this.write({
        jsonrpc: "2.0",
        id: message.id,
        result: { outcome: pick ? { outcome: "selected", optionId: pick.optionId } : { outcome: "cancelled" } },
      });
      return;
    }
    this.write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `client does not support ${message.method}` } });
  }
}
