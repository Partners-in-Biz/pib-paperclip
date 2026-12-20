// Frame storage: <stateDir>/frames/<previewId>/<at ms>-<8 hex>.png (dirs 0700, files 0600).
// Client screenshots on disk, so two ways out (plan Risks):
//   - purge(previewId) when the issue goes to done or cancelled (the plugin worker calls it);
//   - sweep() deletes every frame older than 7 days (boot + hourly).
// A preview also keeps at most MAX_FRAMES_PER_PREVIEW; the oldest go first.

import { mkdirSync, readdirSync, rmSync, rmdirSync, statSync, writeFileSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { ID_RE } from "../registry.mjs";

export const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const MAX_FRAMES_PER_PREVIEW = 300;
export const FRAME_RE = /^(\d{13})-[0-9a-f]{8}\.png$/;

export class FrameStore {
  constructor({ dir, now = Date.now, log = () => {}, maxPerPreview = MAX_FRAMES_PER_PREVIEW }) {
    this.dir = dir;
    this.now = now;
    this.log = log;
    this.maxPerPreview = maxPerPreview;
  }

  previewDir(id) {
    if (!ID_RE.test(id)) throw new Error("bad preview id");
    return join(this.dir, id);
  }

  save(id, png) {
    const dir = this.previewDir(id);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const at = this.now();
    const name = `${String(at).padStart(13, "0")}-${randomBytes(4).toString("hex")}.png`;
    writeFileSync(join(dir, name), png, { mode: 0o600 });
    const frames = this.list(id);
    for (const old of frames.slice(0, Math.max(0, frames.length - this.maxPerPreview))) rmSync(join(dir, old.name), { force: true });
    return { name, at, bytes: png.length };
  }

  /** Frames of a preview, oldest first. */
  list(id) {
    let names;
    try {
      names = readdirSync(this.previewDir(id));
    } catch (err) {
      if (err.code === "ENOENT") return [];
      throw err;
    }
    return names
      .map((name) => {
        const m = FRAME_RE.exec(name);
        if (!m) return null;
        let bytes = 0;
        try {
          bytes = statSync(join(this.previewDir(id), name)).size;
        } catch {
          return null;
        }
        return { name, at: Number(m[1]), bytes };
      })
      .filter(Boolean)
      .sort((a, b) => a.at - b.at || a.name.localeCompare(b.name));
  }

  /** The PNG bytes of one frame, or null. Names are matched against FRAME_RE (no traversal). */
  read(id, name) {
    if (!FRAME_RE.test(String(name))) return null;
    try {
      return readFileSync(join(this.previewDir(id), name));
    } catch {
      return null;
    }
  }

  /** Deletes every frame of a preview. Returns how many files went. */
  purge(id) {
    const n = this.list(id).length;
    rmSync(this.previewDir(id), { recursive: true, force: true });
    this.log({ event: "frames_purged", preview: id, frames: n });
    return n;
  }

  /** Deletes frames older than RETENTION_MS (by the time in the name) and empty preview dirs. */
  sweep(maxAgeMs = RETENTION_MS) {
    const cutoff = this.now() - maxAgeMs;
    let deleted = 0;
    let ids;
    try {
      ids = readdirSync(this.dir).filter((n) => ID_RE.test(n));
    } catch (err) {
      if (err.code === "ENOENT") return 0;
      throw err;
    }
    for (const id of ids) {
      const dir = this.previewDir(id);
      for (const name of readdirSync(dir)) {
        const m = FRAME_RE.exec(name);
        let at = m ? Number(m[1]) : null;
        if (at === null) {
          try {
            at = statSync(join(dir, name)).mtimeMs;
          } catch {
            continue;
          }
        }
        if (at < cutoff) {
          rmSync(join(dir, name), { recursive: true, force: true });
          deleted++;
        }
      }
      try {
        rmdirSync(dir);
      } catch {
        // not empty
      }
    }
    if (deleted) this.log({ event: "frames_swept", deleted });
    return deleted;
  }
}
