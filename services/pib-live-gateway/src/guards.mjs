// Start guards. Every refusal carries a plain message for the task card. No queue.

import { readFileSync } from "node:fs";

export const MIN_MEM_AVAILABLE_BYTES = 3 * 1024 ** 3;
export const MAX_ACTIVE_PREVIEWS = 3;
export const MAX_NEW_HOSTS_PER_WEEK = 10;
export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** Bytes of MemAvailable from /proc/meminfo text, or null when absent. */
export function parseMemAvailable(text) {
  const m = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(String(text));
  return m ? Number(m[1]) * 1024 : null;
}

export function readMemAvailable(path = "/proc/meminfo") {
  return parseMemAvailable(readFileSync(path, "utf8"));
}

function refuse(code, status, message) {
  return { ok: false, code, status, message };
}

/**
 * Decides whether a preview may start for `issueId`. An issue whose preview is already
 * active passes (idempotent). Unknown memory counts as low memory (fail closed).
 */
export function checkStart({ registry, issueId, readMem = readMemAvailable, now = Date.now() }) {
  if (!registry.usable) {
    return refuse("registry_unavailable", 503, `The preview registry is ${registry.status}; no new previews until it is fixed.`);
  }
  const existing = registry.byIssue(issueId);
  if (existing?.status === "leaked") {
    return refuse("preview_leaked", 409, "This task's last preview process could not be verified and may still run. A person must clear it first.");
  }
  const active = registry.active();
  if (existing && active.some((p) => p.id === existing.id)) return { ok: true, existing: true };
  // A leaked process may still hold memory, so it counts toward the cap (fail closed).
  const held = active.length + registry.list().filter((p) => p.status === "leaked").length;

  let mem = null;
  try {
    mem = readMem();
  } catch {
    mem = null;
  }
  if (!Number.isFinite(mem) || mem < MIN_MEM_AVAILABLE_BYTES) {
    return refuse("low_memory", 503, "The server has less than 3 GB of free memory; try again later.");
  }
  if (held >= MAX_ACTIVE_PREVIEWS) {
    return refuse(
      "cap_reached",
      409,
      `${MAX_ACTIVE_PREVIEWS} live previews are already running. Stop one before starting another.`,
    );
  }
  if (!existing && registry.hostsCreatedSince(now - WEEK_MS) >= MAX_NEW_HOSTS_PER_WEEK) {
    return refuse(
      "host_cap",
      429,
      `${MAX_NEW_HOSTS_PER_WEEK} new preview hosts were created this week (certificate limit). Reuse an existing task's preview or wait.`,
    );
  }
  return { ok: true, existing: false };
}
