/**
 * The Stage's logic, free of React so tests can run it: what the worker sends, what the preview page posts,
 * and how both become the ticker line, the feed and the pin states (concept B, PAR-21208 mock).
 */

export type PinDisplayState = "sent" | "picked_up" | "applied" | "not_picked_up";

export interface PinView {
  id: string;
  note: string;
  page: { selector: string; label: string; url: string; viewport: string };
  createdAt: number;
  state: string;
  displayState: PinDisplayState;
  pickedUpAt: number | null;
  appliedAt: number | null;
}

export interface PreviewView {
  status: "running" | "run_ended" | "refused" | "stopped";
  error: string | null;
  profile: string;
  updatedAt: number;
}

export interface LiveSnapshot {
  preview: PreviewView | null;
  note: { text: string; at: number } | null;
  pins: PinView[];
}

/** An event the worker pushes on `live:<issueId>` (src/worker/setup.ts, lifecycle.ts). */
export interface StreamEvent {
  type?: string;
  text?: string;
  at?: number;
  status?: string;
  pinId?: string;
  state?: string;
}

export interface PageChange {
  at: number;
  labels: string[];
}

export interface Frame {
  name: string;
  at: number;
}

export const DEVICES = {
  desktop: { label: "Desktop", width: 1280, height: 560 },
  tablet: { label: "Tablet", width: 768, height: 560 },
  phone: { label: "Phone", width: 390, height: 640 },
} as const;
export type DeviceKey = keyof typeof DEVICES;

const PIN_STATE_TEXT: Record<PinDisplayState, string> = {
  sent: "Sent",
  picked_up: "Picked up",
  applied: "Applied",
  not_picked_up: "Not picked up",
};
export const pinStateText = (state: PinDisplayState): string => PIN_STATE_TEXT[state] ?? "Sent";
export const pinStateTone = (state: PinDisplayState): "info" | "warn" | "ok" => (state === "applied" ? "ok" : state === "not_picked_up" ? "warn" : "info");

/** "just now", "12s ago", "4m ago", "2h ago". */
export function ago(now: number, at: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export const clip = (text: string, max: number): string => {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : text;
};

/** Reads the `live.pins` answer; anything unexpected becomes an empty snapshot. */
export function readSnapshot(raw: unknown): LiveSnapshot {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const preview = r.preview && typeof r.preview === "object" ? (r.preview as PreviewView) : null;
  const note = r.note && typeof r.note === "object" && typeof (r.note as { text?: unknown }).text === "string" ? (r.note as { text: string; at: number }) : null;
  const pins = Array.isArray(r.pins) ? (r.pins as PinView[]).filter((p) => p && typeof p.id === "string") : [];
  return { preview, note, pins };
}

export function readFrames(raw: unknown): Frame[] {
  const list = raw && typeof raw === "object" ? (raw as { frames?: unknown }).frames : null;
  if (!Array.isArray(list)) return [];
  return list.filter((f): f is Frame => !!f && typeof f.name === "string" && typeof f.at === "number").sort((a, b) => a.at - b.at);
}

export interface StatusLine {
  tone: "ok" | "warn" | "bad" | "neutral";
  title: string;
  detail: string;
}

export function statusLine(preview: PreviewView | null): StatusLine {
  if (!preview) return { tone: "neutral", title: "No preview yet", detail: "Add the live label; it starts with the next agent run." };
  if (preview.status === "running") return { tone: "ok", title: "Live", detail: "the agent is building" };
  if (preview.status === "run_ended") return { tone: "warn", title: "Run ended", detail: "the preview stays up for a few minutes" };
  if (preview.status === "refused") return { tone: "bad", title: "Preview refused", detail: preview.error ?? "The preview could not start." };
  return { tone: "neutral", title: "Preview stopped", detail: "It starts again with the next agent run on a task labelled live." };
}

/** True while a token should be fetched and the iframe shown. */
export const previewIsUp = (preview: PreviewView | null): boolean => preview?.status === "running" || preview?.status === "run_ended";

export interface FeedItem {
  key: string;
  at: number;
  tone: "ok" | "info" | "neutral" | "warn";
  title: string;
  meta: string;
}

/** Newest first. Notes come from the stream (state keeps only the latest), pins from state, changes from the page. */
export function buildFeed(snapshot: LiveSnapshot, events: StreamEvent[], changes: PageChange[]): FeedItem[] {
  const items: FeedItem[] = [];
  const seenNotes = new Set<string>();
  for (const e of events) {
    if (e.type === "note" && typeof e.text === "string" && typeof e.at === "number") {
      seenNotes.add(`${e.at}`);
      items.push({ key: `note-${e.at}`, at: e.at, tone: "neutral", title: e.text, meta: "agent note" });
    }
  }
  if (snapshot.note && !seenNotes.has(`${snapshot.note.at}`)) {
    items.push({ key: `note-${snapshot.note.at}`, at: snapshot.note.at, tone: "neutral", title: snapshot.note.text, meta: "agent note" });
  }
  snapshot.pins.forEach((p, i) => {
    const n = i + 1;
    const what = p.note ? `“${p.note}”` : p.page.label || p.page.selector || "a spot on the page";
    items.push({ key: `pin-${p.id}`, at: p.appliedAt ?? p.pickedUpAt ?? p.createdAt, tone: pinStateTone(p.displayState), title: `Pin #${n} ${pinStateText(p.displayState).toLowerCase()}: ${what}`, meta: p.page.selector || p.page.url || "" });
  });
  for (const c of changes) {
    items.push({ key: `chg-${c.at}`, at: c.at, tone: "info", title: `Page updated: ${c.labels[0] ?? "something changed"}`, meta: c.labels.length > 1 ? `and ${c.labels.length - 1} more` : "" });
  }
  return items.sort((a, b) => b.at - a.at);
}

/** The one ticker line: the newest of the agent's note and the newest pin change. */
export function tickerLine(snapshot: LiveSnapshot, feed: FeedItem[]): { text: string; meta: string } {
  const top = feed[0];
  if (top) return { text: top.title, meta: top.meta };
  if (snapshot.preview?.status === "running") return { text: "Waiting for the agent's first change…", meta: "" };
  return { text: statusLine(snapshot.preview).detail, meta: "" };
}

// ── Messages from the preview page (services/pib-live-gateway/client/live-client.js) ─────────────────────────

export type PreviewMessage =
  | { type: "ready"; url: string }
  | { type: "changed"; labels: string[]; at: number }
  | { type: "pin"; selector: string; url: string; viewport: string; rect: { x: number; y: number; w: number; h: number } | null };

const str = (v: unknown, cap: number): string => clip(typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "", cap);

/**
 * Accepts a message only from the preview iframe's own window and the preview's own origin. The page runs
 * agent-written code, so every field is flattened and capped; the worker flattens and caps again.
 */
export function readPreviewMessage(event: { origin: string; source: unknown; data: unknown }, frameWindow: unknown, previewOrigin: string | null): PreviewMessage | null {
  if (!previewOrigin || !frameWindow || event.source !== frameWindow || event.origin !== previewOrigin) return null;
  const d = event.data && typeof event.data === "object" ? (event.data as Record<string, unknown>) : null;
  if (!d || typeof d.type !== "string") return null;
  if (d.type === "pib-live:ready") return { type: "ready", url: str(d.url, 200) };
  if (d.type === "pib-live:changed") {
    const labels = (Array.isArray(d.changed) ? d.changed : []).map((c) => str(c, 80)).filter(Boolean).slice(0, 10);
    return { type: "changed", labels, at: Date.now() };
  }
  if (d.type === "pib-live:pin") {
    const rr = d.rect && typeof d.rect === "object" ? (d.rect as Record<string, unknown>) : null;
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    const rect = rr && num(rr.x) !== null && num(rr.y) !== null && num(rr.w) !== null && num(rr.h) !== null ? { x: rr.x as number, y: rr.y as number, w: rr.w as number, h: rr.h as number } : null;
    const vp = d.viewport && typeof d.viewport === "object" ? (d.viewport as Record<string, unknown>) : {};
    return { type: "pin", selector: str(d.selector, 200), url: str(d.url, 200), viewport: `${num(vp.w) ?? "?"}x${num(vp.h) ?? "?"}`, rect };
  }
  return null;
}

export const originOf = (url: string | null): string | null => {
  try {
    return url ? new URL(url).origin : null;
  } catch {
    return null;
  }
};

/** A short name for a selector, for the pin's label: the last part, such as `h2` from `div.hero > div > h2`. */
export const labelFromSelector = (selector: string): string => {
  const last = selector.split(">").pop()?.trim() ?? "";
  return clip(last || "page element", 80);
};
