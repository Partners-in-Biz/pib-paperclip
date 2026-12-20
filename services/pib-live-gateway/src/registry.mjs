// Preview registry: one JSON file in the state dir, written atomically (tmp + rename, 0600).
// Each issue gets one stable random 128-bit id (hosts land in CT logs, so never a name).
// Missing or corrupt at boot: status is not "ok" and no new previews start until fixed
// (`node src/main.mjs init-registry` creates an empty one; it never overwrites).

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

export const REGISTRY_FILE = "registry.json";
export const ID_RE = /^[0-9a-f]{32}$/;
export const ACTIVE_STATUSES = new Set(["registered", "running"]);
const HOST_LOG_KEEP_MS = 8 * 24 * 60 * 60 * 1000;

export class RegistryUnavailableError extends Error {
  constructor(status) {
    super(`registry is ${status}; no new previews until it is fixed`);
    this.name = "RegistryUnavailableError";
    this.status = status;
  }
}

export class PreviewLeakedError extends Error {
  constructor() {
    super("this preview's last process could not be verified; it needs a person before it can start again");
    this.name = "PreviewLeakedError";
    this.status = 409;
  }
}

export function newPreviewId() {
  return randomBytes(16).toString("hex");
}

function validate(data) {
  if (!data || data.version !== 1 || typeof data.previews !== "object" || data.previews === null) return false;
  if (!Array.isArray(data.hostLog)) return false;
  for (const [id, p] of Object.entries(data.previews)) {
    if (!ID_RE.test(id) || !p || p.id !== id || typeof p.issueId !== "string" || typeof p.status !== "string") {
      return false;
    }
  }
  return data.hostLog.every((h) => h && ID_RE.test(h.id) && Number.isFinite(h.at));
}

export class Registry {
  constructor(stateDir, data, status) {
    this.stateDir = stateDir;
    this.path = join(stateDir, REGISTRY_FILE);
    this.data = data ?? { version: 1, previews: {}, hostLog: [] };
    this.status = status;
  }

  static load(stateDir) {
    const path = join(stateDir, REGISTRY_FILE);
    let raw;
    try {
      raw = readFileSync(path, "utf8");
    } catch (err) {
      return new Registry(stateDir, null, err.code === "ENOENT" ? "missing" : "unreadable");
    }
    try {
      const data = JSON.parse(raw);
      return validate(data) ? new Registry(stateDir, data, "ok") : new Registry(stateDir, null, "corrupt");
    } catch {
      return new Registry(stateDir, null, "corrupt");
    }
  }

  /** Creates an empty registry file when none exists. Returns true when it wrote one. */
  static init(stateDir) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    if (existsSync(join(stateDir, REGISTRY_FILE))) return false;
    new Registry(stateDir, null, "ok").save();
    return true;
  }

  get usable() {
    return this.status === "ok";
  }

  save() {
    if (!this.usable) throw new RegistryUnavailableError(this.status);
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  get(id) {
    return typeof id === "string" && ID_RE.test(id) ? (this.data.previews[id] ?? null) : null;
  }

  list() {
    return Object.values(this.data.previews);
  }

  byIssue(issueId) {
    return this.list().find((p) => p.issueId === issueId) ?? null;
  }

  active() {
    return this.list().filter((p) => ACTIVE_STATUSES.has(p.status));
  }

  hostsCreatedSince(ts) {
    return this.data.hostLog.filter((h) => h.at >= ts).length;
  }

  /** Registers (or re-activates) the preview for an issue. Reuses the issue's stable id. */
  upsert({ issueId, companyId, profile, upstreamPort = null, now = Date.now() }) {
    if (!this.usable) throw new RegistryUnavailableError(this.status);
    let preview = this.byIssue(issueId);
    // Never overwrite the process record of a running or leaked preview (T2): that would
    // forget the pid we must verify before any kill.
    if (preview?.status === "leaked") throw new PreviewLeakedError();
    if (preview?.status === "running" && preview.pid) return { preview, newHost: false };
    const newHost = !preview;
    if (!preview) {
      let id = newPreviewId();
      while (this.data.previews[id]) id = newPreviewId();
      preview = { id, issueId, createdAt: now };
      this.data.previews[id] = preview;
      this.data.hostLog.push({ id, at: now });
      this.data.hostLog = this.data.hostLog.filter((h) => h.at >= now - HOST_LOG_KEEP_MS);
    }
    Object.assign(preview, {
      companyId,
      profile,
      status: "registered",
      upstreamPort,
      pid: null,
      starttime: null,
      cmdline: null,
      startedAt: now,
      lastViewerAt: null,
    });
    this.save();
    return { preview, newHost };
  }

  update(id, patch) {
    const preview = this.get(id);
    if (!preview) return null;
    Object.assign(preview, patch);
    this.save();
    return preview;
  }
}
