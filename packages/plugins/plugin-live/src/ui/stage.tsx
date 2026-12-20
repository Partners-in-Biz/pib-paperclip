/**
 * The Stage (concept B of the PAR-21208 mock): the preview in a device frame, one ticker line, a change pulse
 * with an "updated Ns ago" chip, an Activity & pins drawer, a frame timeline and P to pin. Phone: latest frame,
 * the feed and "Open live". Fed by `usePluginStream("live:<issueId>")`; the page's own messages are read only
 * from the preview iframe (see model.ts `readPreviewMessage`).
 */
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { usePluginStream } from "@paperclipai/plugin-sdk/ui";
import { EmptyState, breakAnywhere, tokens, tone, useIsNarrow, usePibBaseStyles } from "@partnersinbiz/pib-plugin-ui";
import { useLiveAction } from "./actions.js";
import {
  DEVICES,
  ago,
  buildFeed,
  clip,
  labelFromSelector,
  originOf,
  pinStateText,
  pinStateTone,
  previewIsUp,
  readFrames,
  readPreviewMessage,
  readSnapshot,
  statusLine,
  tickerLine,
  type DeviceKey,
  type Frame,
  type PageChange,
  type StreamEvent,
} from "./model.js";

const NOTE_MAX = 500;
const REFRESH_MS = 30_000;
const PULSE_MS = 8_000;

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
interface PendingPin {
  selector: string;
  url: string;
  viewport: string;
  rect: Rect | null;
}

const row: CSSProperties = { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", minWidth: 0 };
const dot = (color: string): CSSProperties => ({ width: 8, height: 8, borderRadius: "50%", background: color, flex: "none" });
const btn = (on = false): CSSProperties => ({
  font: "inherit",
  fontSize: 13,
  padding: "5px 12px",
  borderRadius: 999,
  border: `1px solid ${on ? tokens.fg : tokens.border}`,
  background: on ? tokens.fg : "transparent",
  color: on ? tokens.bg : tokens.fg,
  cursor: "pointer",
  whiteSpace: "nowrap",
});
const chip = (kind: "info" | "ok" | "warn" | "neutral"): CSSProperties => ({
  fontSize: 11,
  fontWeight: 600,
  padding: "2px 8px",
  borderRadius: 999,
  background: tone(kind).soft,
  color: tone(kind).fg,
  border: `1px solid ${tone(kind).border}`,
  whiteSpace: "nowrap",
  maxWidth: "100%",
  overflow: "hidden",
  textOverflow: "ellipsis",
});

function Feed({ items, now, limit, skipPins }: { items: ReturnType<typeof buildFeed>; now: number; limit?: number; skipPins?: boolean }) {
  const kept = skipPins ? items.filter((i) => !i.key.startsWith("pin-")) : items;
  const shown = limit ? kept.slice(0, limit) : kept;
  if (shown.length === 0) return <p style={{ margin: 0, padding: 12, fontSize: 13, color: tokens.muted }}>Nothing yet. The agent's changes and your pins show up here.</p>;
  return (
    <ul style={{ listStyle: "none", margin: 0, padding: 0, minWidth: 0 }}>
      {shown.map((it) => (
        <li key={it.key} style={{ display: "grid", gridTemplateColumns: "8px minmax(0, 1fr)", gap: 10, padding: "10px 12px", borderTop: `1px solid ${tokens.border}`, alignItems: "start" }}>
          <span style={{ ...dot(tone(it.tone).solid), marginTop: 6 }} />
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 13, lineHeight: 1.4, ...breakAnywhere }}>{clip(it.title, 240)}</div>
            <div style={{ fontSize: 11, color: tokens.muted, marginTop: 2, ...breakAnywhere }}>
              {[it.meta ? clip(it.meta, 120) : "", ago(now, it.at)].filter(Boolean).join(" · ")}
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}

function PinList({ pins, now }: { pins: ReturnType<typeof readSnapshot>["pins"]; now: number }) {
  if (pins.length === 0) return null;
  return (
    <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
      {pins.map((p, i) => (
        <li key={p.id} style={{ display: "flex", gap: 8, alignItems: "center", padding: "8px 12px", borderTop: `1px solid ${tokens.border}`, minWidth: 0 }}>
          <span aria-hidden style={{ ...dot(tone(pinStateTone(p.displayState)).solid), width: 18, height: 18, color: tokens.bg, fontSize: 11, fontWeight: 700, display: "grid", placeItems: "center" }}>{i + 1}</span>
          <span style={{ flex: "1 1 0", minWidth: 0, fontSize: 13, ...breakAnywhere }}>{clip(p.note || p.page.label || p.page.selector || "Pin", 120)}</span>
          <span style={chip(pinStateTone(p.displayState))}>{pinStateText(p.displayState)}</span>
          <span style={{ fontSize: 11, color: tokens.muted, whiteSpace: "nowrap" }}>{ago(now, p.createdAt)}</span>
        </li>
      ))}
    </ul>
  );
}

export function LiveStage({ issueId, companyId, title }: { issueId: string; companyId: string | null; title?: ReactNode }) {
  usePibBaseStyles();
  const narrow = useIsNarrow();
  const pinsAction = useLiveAction("live.pins");
  const framesAction = useLiveAction("live.frames");
  const frameAction = useLiveAction("live.frame");
  const tokenAction = useLiveAction("live.token");
  const pinAction = useLiveAction("live.pin");
  const stream = usePluginStream<StreamEvent>(`live:${issueId}`, companyId ? { companyId } : undefined);

  const [snapshot, setSnapshot] = useState(() => readSnapshot(null));
  const [loaded, setLoaded] = useState(false);
  const [frames, setFrames] = useState<Frame[]>([]);
  const [url, setUrl] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [device, setDevice] = useState<DeviceKey>("desktop");
  const [drawer, setDrawer] = useState(false);
  const [pinMode, setPinMode] = useState(false);
  const [pending, setPending] = useState<PendingPin | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [marks, setMarks] = useState<Record<string, Rect>>({});
  const [changes, setChanges] = useState<PageChange[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const [at, setAt] = useState<number | null>(null); // index of the frame being replayed; null = live
  const [shot, setShot] = useState<string | null>(null);
  const iframe = useRef<HTMLIFrameElement | null>(null);
  const cache = useRef(new Map<string, string>());
  const origin = useMemo(() => originOf(url), [url]);

  const load = useCallback(async () => {
    try {
      setSnapshot(readSnapshot(await pinsAction({ issueId })));
      setFrames(readFrames(await framesAction({ issueId })));
      setProblem(null);
    } catch (err) {
      setProblem(err instanceof Error ? err.message : "Could not load the live preview.");
    } finally {
      setLoaded(true);
    }
  }, [issueId, pinsAction, framesAction]);

  useEffect(() => {
    void load();
  }, [load, stream.lastEvent]);
  useEffect(() => {
    const t = setInterval(() => {
      setNow(Date.now());
    }, 1000);
    const r = setInterval(() => void load(), REFRESH_MS);
    return () => {
      clearInterval(t);
      clearInterval(r);
    };
  }, [load]);

  const up = previewIsUp(snapshot.preview);
  const mint = useCallback(async () => {
    try {
      const res = (await tokenAction({ issueId })) as { ok?: boolean; url?: string; message?: string };
      if (res.ok && typeof res.url === "string") {
        setUrl(res.url);
        setProblem(null);
      } else setProblem(res.message ?? "Could not open the preview.");
    } catch (err) {
      setProblem(err instanceof Error ? err.message : "Could not open the preview.");
    }
  }, [issueId, tokenAction]);
  useEffect(() => {
    if (up && !url) void mint();
    if (!up) setUrl(null);
  }, [up, url, mint]);

  // Replay: show a saved frame in place of the live page.
  useEffect(() => {
    const frame = at === null ? null : frames[at];
    if (!frame) {
      setShot(null);
      return;
    }
    const hit = cache.current.get(frame.name);
    if (hit) return setShot(hit);
    let live = true;
    void frameAction({ issueId, name: frame.name })
      .then((res) => {
        const dataUrl = (res as { dataUrl?: string }).dataUrl;
        if (!live || typeof dataUrl !== "string") return;
        if (cache.current.size >= 12) cache.current.delete(cache.current.keys().next().value as string);
        cache.current.set(frame.name, dataUrl);
        setShot(dataUrl);
      })
      .catch(() => live && setShot(null));
    return () => {
      live = false;
    };
  }, [at, frames, frameAction, issueId]);

  const send = useCallback(
    (payload: Record<string, unknown>) => {
      if (origin) iframe.current?.contentWindow?.postMessage(payload, origin);
    },
    [origin],
  );
  const setPointing = useCallback(
    (on: boolean) => {
      setPinMode(on);
      send({ type: "pib-live:pin-mode", on });
    },
    [send],
  );

  useEffect(() => {
    function onMessage(e: MessageEvent) {
      const msg = readPreviewMessage(e, iframe.current?.contentWindow ?? null, origin);
      if (!msg) return;
      if (msg.type === "changed") setChanges((c) => [...c.slice(-19), { at: Date.now(), labels: msg.labels }]);
      if (msg.type === "pin") {
        setPinMode(false);
        setNote("");
        setPending({ selector: msg.selector, url: msg.url, viewport: msg.viewport, rect: msg.rect });
      }
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [origin]);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const t = e.target as HTMLElement | null;
      if (e.key.toLowerCase() !== "p" || e.metaKey || e.ctrlKey || e.altKey) return;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      if (up && at === null) setPointing(!pinMode);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [up, at, pinMode, setPointing]);

  async function submitPin() {
    if (!pending || busy) return;
    setBusy(true);
    try {
      const res = (await pinAction({ issueId, note, page: { selector: pending.selector, label: labelFromSelector(pending.selector), url: pending.url, viewport: pending.viewport } })) as { ok?: boolean; message?: string; pin?: { id: string } };
      if (res.ok && res.pin) {
        if (pending.rect) setMarks((m) => ({ ...m, [res.pin!.id]: pending.rect! }));
        setPending(null);
        setProblem(null);
        void load();
      } else setProblem(res.message ?? "The pin was not saved.");
    } catch (err) {
      setProblem(err instanceof Error ? err.message : "The pin was not saved.");
    } finally {
      setBusy(false);
    }
  }

  const feed = useMemo(() => buildFeed(snapshot, stream.events, changes), [snapshot, stream.events, changes]);
  const ticker = tickerLine(snapshot, feed);
  const status = statusLine(snapshot.preview);
  const lastChange = changes[changes.length - 1] ?? null;
  const pulse = lastChange && now - lastChange.at < PULSE_MS;
  const dev = DEVICES[device];
  const pinNumber = (id: string) => snapshot.pins.findIndex((p) => p.id === id) + 1;
  const latestFrame = frames[frames.length - 1] ?? null;

  const shell: CSSProperties = { color: tokens.fg, display: "grid", gap: 10, minWidth: 0, gridTemplateColumns: "minmax(0, 1fr)" };
  const panel: CSSProperties = { border: `1px solid ${tokens.border}`, borderRadius: 12, background: tokens.card, minWidth: 0, overflow: "hidden" };

  if (!loaded) return <div style={shell} aria-busy="true"><p style={{ margin: 0, color: tokens.muted, fontSize: 13 }}>Loading the live preview…</p></div>;
  if (!snapshot.preview && !problem) {
    return (
      <div style={shell}>
        {title}
        <EmptyState title="No live preview yet" description={status.detail} compact />
      </div>
    );
  }

  const statusRow = (
    <div style={row}>
      <span style={dot(tone(status.tone).solid)} aria-hidden />
      <b style={{ fontSize: 13 }}>{status.title}</b>
      <span style={{ fontSize: 13, color: tokens.muted, flex: "1 1 120px", minWidth: 0, ...breakAnywhere }}>· {clip(status.detail, 160)}</span>
    </div>
  );
  const problemRow = problem ? (
    <div role="alert" style={{ ...chip("warn"), whiteSpace: "normal", padding: "8px 12px", borderRadius: 10, fontWeight: 500, fontSize: 13, ...breakAnywhere }}>{clip(problem, 240)}</div>
  ) : null;

  // ── Phone: latest frame, the feed and "Open live" ────────────────────────────────────────────────────────
  if (narrow) {
    return (
      <div style={shell}>
        {title}
        <div style={{ ...panel, padding: 12, display: "grid", gap: 10, gridTemplateColumns: "minmax(0, 1fr)" }}>
          {statusRow}
          {problemRow}
          <FramePicture frame={latestFrame} issueId={issueId} frameAction={frameAction} cache={cache.current} />
          <button type="button" disabled={!url} onClick={() => url && window.open(url, "_blank", "noopener,noreferrer")} style={{ ...btn(true), padding: "10px 14px", opacity: url ? 1 : 0.5 }}>Open live ↗</button>
        </div>
        <div style={panel}>
          <div style={{ padding: "10px 12px", fontWeight: 600, fontSize: 13 }}>Activity</div>
          <Feed items={feed} now={now} limit={8} />
        </div>
      </div>
    );
  }

  // ── Stage ───────────────────────────────────────────────────────────────────────────────────────────────
  const scrubMax = frames.length;
  const scrubValue = at === null ? scrubMax : at;
  return (
    <div style={shell}>
      {title}
      <div style={{ ...panel, position: "relative", padding: 12, display: "grid", gap: 10, gridTemplateColumns: "minmax(0, 1fr)", overflow: "visible" }}>
        <div style={row}>
          <div style={{ flex: "1 1 220px", minWidth: 0 }}>{statusRow}</div>
          <div role="group" aria-label="Device" style={{ display: "flex", gap: 2, border: `1px solid ${tokens.border}`, borderRadius: 999, padding: 2 }}>
            {(Object.keys(DEVICES) as DeviceKey[]).map((k) => (
              <button key={k} type="button" aria-pressed={device === k} onClick={() => setDevice(k)} style={{ ...btn(device === k), border: "none", padding: "4px 12px" }}>{DEVICES[k].label}</button>
            ))}
          </div>
          <button type="button" aria-pressed={pinMode} disabled={!up || at !== null} onClick={() => setPointing(!pinMode)} style={{ ...btn(pinMode), opacity: up && at === null ? 1 : 0.5 }} title="Point and comment (P)">Point <kbd style={{ fontSize: 10, opacity: 0.7 }}>P</kbd></button>
          <button type="button" aria-expanded={drawer} onClick={() => setDrawer((d) => !d)} style={btn(drawer)}>Activity &amp; pins{snapshot.pins.length ? ` (${snapshot.pins.length})` : ""}</button>
        </div>
        {problemRow}

        <div style={{ position: "relative", minWidth: 0 }}>
          <div style={{ margin: "0 auto", width: dev.width, maxWidth: "100%", border: `1px solid ${tokens.border}`, borderRadius: device === "phone" ? 28 : 12, overflow: "hidden", background: tokens.bg, position: "relative" }}>
            {device !== "phone" ? (
              <div style={{ ...row, flexWrap: "nowrap", padding: "6px 10px", borderBottom: `1px solid ${tokens.border}`, fontSize: 11, color: tokens.muted }}>
                <span style={dot(tone(status.tone).solid)} aria-hidden />
                <span style={{ fontFamily: "ui-monospace, monospace", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>{origin ? origin.replace(/^https?:\/\//, "") : "preview"}</span>
              </div>
            ) : null}
            <div style={{ position: "relative", height: dev.height }}>
              {at !== null ? (
                shot ? <img src={shot} alt="Saved screenshot of the preview" style={{ width: "100%", height: "100%", objectFit: "contain", objectPosition: "top", display: "block" }} /> : <p style={{ margin: 0, padding: 16, color: tokens.muted, fontSize: 13 }}>Loading the screenshot…</p>
              ) : url ? (
                <iframe ref={iframe} src={url} title="Live preview" sandbox="allow-scripts allow-same-origin allow-forms allow-popups" style={{ width: "100%", height: "100%", border: 0, display: "block", background: tokens.bg }} />
              ) : (
                <p style={{ margin: 0, padding: 16, color: tokens.muted, fontSize: 13, ...breakAnywhere }}>{up ? "Opening the preview…" : status.detail}</p>
              )}
              {at === null && url
                ? snapshot.pins.map((p) => {
                    const r = marks[p.id];
                    return r ? (
                      <span key={p.id} aria-hidden style={{ position: "absolute", left: r.x, top: r.y, width: r.w, height: r.h, outline: `2px solid ${tone(pinStateTone(p.displayState)).solid}`, pointerEvents: "none" }}>
                        <span style={{ ...dot(tone(pinStateTone(p.displayState)).solid), position: "absolute", left: -8, top: -8, width: 18, height: 18, color: tokens.bg, fontSize: 11, fontWeight: 700, display: "grid", placeItems: "center" }}>{pinNumber(p.id)}</span>
                      </span>
                    ) : null;
                  })
                : null}
              {lastChange && at === null ? (
                <span style={{ ...chip("info"), position: "absolute", right: 10, bottom: 10, maxWidth: "calc(100% - 20px)", boxShadow: pulse ? `0 0 0 3px ${tone("info").soft}` : "none" }} role="status">
                  {clip(lastChange.labels[0] ?? "Page", 60)} updated · {ago(now, lastChange.at)}
                </span>
              ) : null}
            </div>
          </div>

          {drawer ? (
            <aside aria-label="Activity and pins" style={{ position: "absolute", top: 0, right: 0, width: 360, maxWidth: "100%", maxHeight: "100%", overflowY: "auto", zIndex: 2, background: tokens.card, border: `1px solid ${tokens.border}`, borderRadius: 12, boxShadow: `0 8px 24px ${tone("neutral").soft}` }}>
              <div style={{ padding: "10px 12px", fontWeight: 600, fontSize: 13 }}>Activity &amp; pins</div>
              <PinList pins={snapshot.pins} now={now} />
              <Feed items={feed} now={now} skipPins />
            </aside>
          ) : null}
        </div>

        {pending ? (
          <form onSubmit={(e) => { e.preventDefault(); void submitPin(); }} style={{ ...row, padding: 10, border: `1px solid ${tone("warn").border}`, borderRadius: 10, background: tone("warn").soft }}>
            <span style={{ fontSize: 13, flex: "1 1 100%", ...breakAnywhere }}>Pin on <b>{labelFromSelector(pending.selector)}</b></span>
            <input autoFocus value={note} maxLength={NOTE_MAX} onChange={(e) => setNote(e.target.value)} placeholder="What should change here?" aria-label="What should change here?" style={{ flex: "1 1 200px", minWidth: 0, font: "inherit", fontSize: 13, padding: "6px 10px", borderRadius: 8, border: `1px solid ${tokens.border}`, background: tokens.bg, color: tokens.fg }} />
            <button type="submit" disabled={busy || !note.trim()} style={{ ...btn(true), opacity: busy || !note.trim() ? 0.5 : 1 }}>Send pin</button>
            <button type="button" onClick={() => setPending(null)} style={btn()}>Cancel</button>
          </form>
        ) : null}

        <div style={{ ...row, flexWrap: "nowrap", justifyContent: "center", padding: "6px 12px", border: `1px solid ${tokens.border}`, borderRadius: 999, minWidth: 0 }} aria-live="polite">
          <span aria-hidden style={{ ...dot(tokens.muted), width: 20, height: 20, display: "grid", placeItems: "center", color: tokens.bg, fontSize: 11, fontWeight: 700 }}>A</span>
          <span style={{ fontSize: 13, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{clip(ticker.text, 160)}</span>
          {ticker.meta ? <span style={{ fontSize: 11, color: tokens.muted, fontFamily: "ui-monospace, monospace", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: "0 1 30%" }}>{ticker.meta}</span> : null}
        </div>

        <div style={{ ...row, flexWrap: "nowrap" }}>
          <button type="button" disabled={at === null} onClick={() => setAt(null)} style={{ ...btn(at === null), opacity: 1 }} title="Jump back to live">● Live</button>
          <input type="range" min={0} max={scrubMax} step={1} value={scrubValue} disabled={scrubMax === 0} aria-label="Replay the build" onChange={(e) => { const v = Number(e.target.value); setAt(v >= scrubMax ? null : v); }} style={{ flex: "1 1 0", minWidth: 0 }} />
          <span style={{ fontSize: 11, color: tokens.muted, whiteSpace: "nowrap" }}>{scrubMax === 0 ? "No frames yet" : at === null ? `${scrubMax} frame${scrubMax === 1 ? "" : "s"}` : ago(now, frames[at]!.at)}</span>
        </div>
      </div>
    </div>
  );
}

/** The newest saved screenshot, for the phone layout. */
function FramePicture({ frame, issueId, frameAction, cache }: { frame: Frame | null; issueId: string; frameAction: (p: Record<string, unknown>) => Promise<unknown>; cache: Map<string, string> }) {
  const [src, setSrc] = useState<string | null>(frame ? (cache.get(frame.name) ?? null) : null);
  useEffect(() => {
    if (!frame) return setSrc(null);
    const hit = cache.get(frame.name);
    if (hit) return setSrc(hit);
    let live = true;
    void frameAction({ issueId, name: frame.name })
      .then((res) => {
        const dataUrl = (res as { dataUrl?: string }).dataUrl;
        if (!live || typeof dataUrl !== "string") return;
        if (cache.size >= 12) cache.delete(cache.keys().next().value as string);
        cache.set(frame.name, dataUrl);
        setSrc(dataUrl);
      })
      .catch(() => live && setSrc(null));
    return () => {
      live = false;
    };
  }, [frame, issueId, frameAction, cache]);
  if (!src) return <p style={{ margin: 0, padding: "24px 8px", textAlign: "center", color: tokens.muted, fontSize: 13 }}>{frame ? "Loading the latest screenshot…" : "No screenshot yet."}</p>;
  return <img src={src} alt="Latest screenshot of the preview" style={{ width: "100%", maxHeight: 420, objectFit: "contain", objectPosition: "top", borderRadius: 10, border: `1px solid ${tokens.border}`, display: "block" }} />;
}
