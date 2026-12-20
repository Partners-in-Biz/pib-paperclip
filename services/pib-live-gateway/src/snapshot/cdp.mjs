// Minimal Chrome DevTools Protocol client over --remote-debugging-pipe (fd 3 = to the browser,
// fd 4 = from the browser; each message is JSON followed by a NUL byte). No TCP debugging port
// is ever opened, so nothing else on the box can drive this Chromium.

import { EventEmitter } from "node:events";

export class CdpError extends Error {
  constructor(method, error) {
    super(`${method}: ${error?.message ?? "CDP error"}`);
    this.name = "CdpError";
    this.cdp = error;
  }
}

export class CdpPipe extends EventEmitter {
  constructor(writable, readable) {
    super();
    this.writable = writable;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    let buf = Buffer.alloc(0);
    readable.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      let end;
      while ((end = buf.indexOf(0)) !== -1) {
        const raw = buf.subarray(0, end).toString("utf8");
        buf = buf.subarray(end + 1);
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          continue;
        }
        this.dispatch(msg);
      }
    });
    const onClose = () => this.close(new Error("CDP pipe closed"));
    readable.on("close", onClose);
    readable.on("error", onClose);
    writable.on("error", onClose);
  }

  dispatch(msg) {
    if (msg.id !== undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new CdpError(p.method, msg.error));
      else p.resolve(msg.result ?? {});
      return;
    }
    if (msg.method) this.emit(`${msg.sessionId ?? ""}:${msg.method}`, msg.params ?? {});
  }

  send(method, params = {}, sessionId) {
    if (this.closed) return Promise.reject(new Error("CDP pipe closed"));
    const id = this.nextId++;
    const msg = { id, method, params, ...(sessionId ? { sessionId } : {}) };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.writable.write(`${JSON.stringify(msg)}\0`);
    });
  }

  /** Resolves with the next event `method` on `sessionId`. */
  waitFor(method, sessionId) {
    return new Promise((resolve) => this.once(`${sessionId ?? ""}:${method}`, resolve));
  }

  close(err = new Error("CDP pipe closed")) {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) p.reject(err);
    this.pending.clear();
    this.emit("close");
  }
}
