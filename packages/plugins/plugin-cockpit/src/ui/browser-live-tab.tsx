/**
 * Task side panel → "Live browser" (PAR-16238 T3): the server browser on the task itself, with no trip to Cockpit →
 * Browser. While shown it polls `browser.live.task {issueId}` every 5 s (one answer per task, from the worker's
 * `taskBrowserState`) and shows one of five states:
 *
 * 1. A task waits on a login (no take-over): "Login needed: X" with the tasks Done wakes and "Take over browser"
 *    (setting `takeover`), or "Take over is off in Cockpit settings" (setting `view`). One row per identity.
 * 2. An agent browses for this task: the view-only screen starts; "Take over" asks first (it pauses every agent's
 *    browser on the server) and lists the tasks Done wakes.
 * 3. My take-over is live: with no screen attached (a tab switch or reload inside the 60 s grace) the control screen
 *    re-attaches by itself; with a screen attached elsewhere, "Continue here" (the newest stream replaces the old one).
 * 4. My take-over ended without Done: "Press Done to check the login…" and Done; when the daemon saw the login
 *    (`logged_in`) Done is sent once by itself.
 * 5. Someone else is taking over: the take-over notice, no button.
 *
 * Control starts only from a click, except state 3 with no screen attached. Leaving the tab (unmount) only
 * disconnects the screen: it never sends Stop or Done.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { PluginTaskSidePanelTabProps } from "@paperclipai/plugin-sdk/ui";
import { AccessRefused, Button, Pill, errorText, tokens } from "@partnersinbiz/pib-plugin-ui";
import type { BrowserView } from "../browser-status.js";
import { useCockpitAction } from "./actions.js";
import { BrowserLiveView, Notice, TakeoverPanel, doneLabel, finishedRecently, markFinished, unmarkFinished, type TakeoverPhase, type WaitingTask } from "./browser-live-drawer.js";

export const LIVE_TAB_POLL_MS = 5_000;
const WAKES_POLL_MS = 10_000;

export type LiveSetting = "off" | "view" | "takeover";
export interface TaskLease { identity: string; state: "live" | "ended"; mine: boolean; controlConnected: boolean; secondsLeft: number; reason: string | null }
export interface TaskWaiting { identity: string; reason: string; at: string | null }
/** `browser.live.task`'s answer (T2, plan rev 3 "One state function"). */
export interface TaskBrowserState {
  visible: boolean;
  setting: LiveSetting;
  sessions: Array<{ agentId: string; identity: string }>;
  waiting: TaskWaiting[];
  lease: TaskLease | null;
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

/** Reads the action's answer defensively: anything malformed counts as not visible. Pure, for tests. */
export function parseTaskBrowserState(raw: unknown): TaskBrowserState {
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const setting: LiveSetting = r.setting === "view" || r.setting === "takeover" ? r.setting : "off";
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : []);
  const sessions = list(r.sessions).map((s) => ({ agentId: str(s.agentId), identity: str(s.identity) })).filter((s) => s.identity);
  const waiting = list(r.waiting).map((w) => ({ identity: str(w.identity), reason: str(w.reason), at: typeof w.at === "string" ? w.at : null })).filter((w) => w.identity);
  const l = r.lease && typeof r.lease === "object" ? (r.lease as Record<string, unknown>) : null;
  const lease: TaskLease | null =
    l && str(l.identity) && (l.state === "live" || l.state === "ended")
      ? {
          identity: str(l.identity),
          state: l.state,
          mine: l.mine === true,
          controlConnected: l.controlConnected === true,
          secondsLeft: typeof l.secondsLeft === "number" && l.secondsLeft > 0 ? Math.floor(l.secondsLeft) : 0,
          reason: typeof l.reason === "string" ? l.reason : null,
        }
      : null;
  return { visible: r.visible === true, setting, sessions, waiting, lease };
}

export type TabView =
  | { kind: "nothing" }
  | { kind: "login"; rows: Array<{ identity: string; reason: string }> }
  | { kind: "session"; identity: string }
  | { kind: "reattach"; identity: string }
  | { kind: "elsewhere"; identity: string }
  | { kind: "confirm"; identity: string; reason: string }
  | { kind: "other"; identity: string };

/** Which of the five states the tab shows. My lease first, then someone else's live one, then waiting rows, then a session. Pure. */
export function tabView(s: TaskBrowserState): TabView {
  if (!s.visible || s.setting === "off") return { kind: "nothing" };
  const l = s.lease;
  if (l?.mine && l.state === "live") return { kind: l.controlConnected ? "elsewhere" : "reattach", identity: l.identity };
  if (l?.mine && l.state === "ended") return { kind: "confirm", identity: l.identity, reason: l.reason ?? "ended" };
  if (l && !l.mine && l.state === "live") return { kind: "other", identity: l.identity };
  // Someone else's ended lease is theirs to confirm: it blocks nothing here.
  const rows = new Map<string, string>();
  for (const w of s.waiting) if (!rows.has(w.identity) || w.reason === "session_expired") rows.set(w.identity, w.reason);
  if (rows.size) return { kind: "login", rows: [...rows].map(([identity, reason]) => ({ identity, reason })).sort((a, b) => Number(b.reason === "session_expired") - Number(a.reason === "session_expired")) };
  const session = s.sessions[0];
  return session ? { kind: "session", identity: session.identity } : { kind: "nothing" };
}

/** The confirm before a take-over while an agent is browsing (plan Q4). */
export const TAKEOVER_CONFIRM = "Taking over pauses every agent's browser on this server until you press Done or Stop (at most 20 min).";

function useTaskBrowserState(issueId: string | null) {
  const read = useCockpitAction("browser.live.task");
  const readRef = useRef(read);
  readRef.current = read;
  const [state, setState] = useState<TaskBrowserState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refused, setRefused] = useState(false);
  const [round, setRound] = useState(0);
  useEffect(() => {
    if (!issueId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      if (stopped) return;
      if (typeof document === "undefined" || document.visibilityState !== "hidden") {
        try {
          const out = await readRef.current({ issueId });
          if (stopped) return;
          setState(parseTaskBrowserState(out));
          setError(null);
        } catch (err) {
          if (stopped) return;
          // Refused (not an owner or admin, or a restricted session): asking again will not help.
          if (err instanceof AccessRefused) {
            stopped = true;
            setRefused(true);
            setState(null);
            return;
          }
          setError(errorText(err));
        }
      }
      timer = setTimeout(() => void tick(), LIVE_TAB_POLL_MS);
    };
    void tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [issueId, round]);
  return { state, error, refused, refresh: useCallback(() => setRound((n) => n + 1), []) };
}

/** The tasks Done would wake for one identity (`browser.takeover.waiting`), every 10 s while shown. */
function useDoneWakes(identity: string | null): WaitingTask[] {
  const read = useCockpitAction("browser.takeover.waiting");
  const readRef = useRef(read);
  readRef.current = read;
  const [tasks, setTasks] = useState<WaitingTask[]>([]);
  useEffect(() => {
    if (!identity) return;
    let alive = true;
    const load = () => void (readRef.current({ identity }) as Promise<{ tasks?: WaitingTask[] }>).then((r) => { if (alive) setTasks(Array.isArray(r?.tasks) ? r.tasks : []); }, () => undefined);
    load();
    const t = setInterval(load, WAKES_POLL_MS);
    return () => { alive = false; clearInterval(t); };
  }, [identity]);
  return tasks;
}

const NONE: TakeoverPhase = { kind: "none" };
const muted = { fontSize: 12.5, color: tokens.muted, overflowWrap: "anywhere", minWidth: 0 } as const;
const box = { display: "grid", gap: 8, minWidth: 0, padding: 10, borderRadius: 8, border: `1px solid ${tokens.border}` } as const;
const heading = { fontSize: 13.5, fontWeight: 650, color: tokens.fg, overflowWrap: "anywhere", minWidth: 0 } as const;
const row = { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", minWidth: 0 } as const;

type Result = { ok: boolean; message: string };

function TakeOverButton({ setting, label, onClick }: { setting: LiveSetting; label: string; onClick: () => void }) {
  if (setting !== "takeover") return <span style={muted}>Take over is off in Cockpit settings.</span>;
  return <Button type="button" onClick={onClick}>{label}</Button>;
}

/** State 1: one identity a task waits on. */
function LoginRow({ identity, reason, setting, onTakeOver }: { identity: string; reason: string; setting: LiveSetting; onTakeOver: (identity: string) => void }) {
  const tasks = useDoneWakes(identity);
  return (
    <div style={box}>
      <div style={heading}>{reason === "session_expired" ? `Login needed: ${identity}` : `Waiting for the browser: ${identity}`}</div>
      <TakeoverPanel identity={identity} phase={NONE} secondsLeft={null} tasks={tasks} result={null} />
      <div style={row}><TakeOverButton setting={setting} label="Take over browser" onClick={() => onTakeOver(identity)} /></div>
    </div>
  );
}

/** State 2's confirm: names every agent's browser and the tasks Done wakes. */
function TakeoverConfirm({ identity, onConfirm, onCancel }: { identity: string; onConfirm: () => void; onCancel: () => void }) {
  const tasks = useDoneWakes(identity);
  return (
    <div role="alertdialog" aria-label={`Take over ${identity}?`} style={box}>
      <div style={heading}>Take over {identity}?</div>
      <span style={{ ...muted, color: tokens.fg }}>{TAKEOVER_CONFIRM}</span>
      <TakeoverPanel identity={identity} phase={NONE} secondsLeft={null} tasks={tasks} result={null} />
      <div style={row}>
        <Button type="button" variant="secondary" onClick={onCancel}>Cancel</Button>
        <Button type="button" onClick={onConfirm}>Take over</Button>
      </div>
    </div>
  );
}

/** State 4: my take-over ended without Done. `logged_in` sends Done once, by itself. */
function ConfirmLogin({ identity, reason, onResult }: { identity: string; reason: string; onResult: (r: Result) => void }) {
  const tasks = useDoneWakes(identity);
  const sendDone = useCockpitAction("browser.takeover.done");
  const sendRef = useRef(sendDone);
  sendRef.current = sendDone;
  const [busy, setBusy] = useState(false);
  const sent = useRef(false);
  const done = useCallback(async () => {
    if (sent.current) return;
    sent.current = true;
    setBusy(true);
    markFinished(identity);
    try {
      const r = (await sendRef.current({ identity })) as { ok?: boolean; message?: unknown };
      onResult({ ok: r?.ok === true, message: String(r?.message ?? "") });
    } catch (err) {
      // Not answered (network, 5xx): the lease is still "ended, not confirmed", so Done must work again.
      // An `ok:false` answer is an answered release: the lease clears and the tab moves on.
      sent.current = false;
      unmarkFinished(identity);
      onResult({ ok: false, message: errorText(err) });
    } finally {
      setBusy(false);
    }
  }, [identity, onResult]);
  useEffect(() => {
    // Done or Stop for this login went out moments ago (here or in the screen): the daemon's status lags behind it.
    if (reason === "logged_in" && !finishedRecently(identity)) void done();
  }, [identity, reason, done]);
  const phase: TakeoverPhase = reason === "logged_in" ? { kind: "logged_in" } : { kind: "ended", reason };
  return (
    <div style={box}>
      <div style={heading}>Press Done to check the login for {identity} and wake the waiting tasks.</div>
      <TakeoverPanel identity={identity} phase={phase} secondsLeft={null} tasks={tasks} result={null} />
      <div style={row}><Button type="button" disabled={busy || sent.current} onClick={() => void done()}>{busy ? "Checking the login…" : doneLabel(tasks)}</Button></div>
    </div>
  );
}

/** State 5: someone else holds the one take-over. */
function OtherTakeover({ identity }: { identity: string }) {
  const tasks = useDoneWakes(identity);
  return <TakeoverPanel identity={identity} phase={{ kind: "other", identity }} secondsLeft={null} tasks={tasks} result={null} />;
}

/** Idle state: no active session/waiting login on this task, so offer Watch live and configured logins right here. */
function IdleBrowserPanel({ setting, onWatchLive, onTakeOver }: { setting: LiveSetting; onWatchLive: () => void; onTakeOver: (identity: string) => void }) {
  const loadStatus = useCockpitAction("browser.status");
  const loadRef = useRef(loadStatus);
  loadRef.current = loadStatus;
  const [status, setStatus] = useState<BrowserView | null>(null);
  useEffect(() => {
    let alive = true;
    void (loadRef.current({}) as Promise<BrowserView>).then((v) => { if (alive && v && typeof v === "object") setStatus(v); }, () => undefined);
    return () => { alive = false; };
  }, []);
  const identities = status?.state === "read" ? status.identities : [];
  return (
    <>
      <div style={box}>
        <span style={muted}>No live browser for this task right now.</span>
        <div style={row}>
          <Button type="button" variant="secondary" onClick={onWatchLive}>Watch live</Button>
        </div>
      </div>
      {identities.length > 0 ? (
        <div style={box}>
          <div style={heading}>Browser logins</div>
          <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 8, minWidth: 0 }}>
            {identities.map((i) => {
              const working = i.ok && !status?.stale;
              return (
                <li key={i.identity} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", minWidth: 0 }}>
                  <Pill tone={working ? "ok" : "bad"} dot>{working ? "Working" : "Expired"}</Pill>
                  <span style={{ fontSize: 13, fontWeight: 600, color: tokens.fg, flex: "1 1 120px", overflowWrap: "anywhere", minWidth: 0 }}>{i.identity}</span>
                  {!working && i.reason ? <span style={muted}>{i.reason}</span> : null}
                  {setting === "takeover" ? (
                    <Button type="button" variant="secondary" onClick={() => onTakeOver(i.identity)}>Take over browser</Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </>
  );
}

export function BrowserLiveTabBody({ context }: PluginTaskSidePanelTabProps) {
  const companyId = context.companyId;
  const issueId = context.entityType === "issue" ? context.entityId : null;
  const { state, error, refused, refresh } = useTaskBrowserState(companyId ? issueId : null);
  // The control screen this tab shows, from a click (or state 3's re-attach). `n` remounts it for a fresh take-over.
  const [attached, setAttached] = useState<{ identity: string; n: number } | null>(null);
  const [watching, setWatching] = useState(false);
  const [selectedSession, setSelectedSession] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  // Closed here by the person: state 3 does not re-attach it by itself in this tab.
  const closed = useRef(new Set<string>());
  const view = state ? tabView(state) : ({ kind: "nothing" } as TabView);

  const attach = useCallback((identity: string) => {
    setResult(null);
    setConfirming(null);
    setWatching(false);
    closed.current.delete(identity);
    setAttached((a) => ({ identity, n: (a?.n ?? 0) + 1 }));
  }, []);
  const detach = useCallback(() => {
    setAttached((a) => {
      if (a) closed.current.add(a.identity);
      return null;
    });
    refresh();
  }, [refresh]);
  const onResult = useCallback((r: Result) => { setResult(r); refresh(); }, [refresh]);

  // State 3, no screen attached anywhere: re-attach in control. Never while another screen holds the stream.
  const reattach = view.kind === "reattach" && !attached && !closed.current.has(view.identity) ? view.identity : null;
  useEffect(() => {
    if (reattach) attach(reattach);
  }, [reattach, attach]);
  // A take-over that is not live any more frees its identity for a later re-attach.
  const liveMine = view.kind === "reattach" || view.kind === "elsewhere" ? view.identity : null;
  useEffect(() => {
    for (const id of [...closed.current]) if (id !== liveMine) closed.current.delete(id);
  }, [liveMine]);
  // The confirm is for the session it was asked on.
  useEffect(() => {
    if (confirming && !(view.kind === "session" && state?.sessions.some((s) => s.identity === confirming))) setConfirming(null);
  }, [view, state, confirming]);

  if (!companyId) return null;
  let content;
  if (refused) content = <span style={muted}>Only the owner or an admin of the owner company can see the live browser.</span>;
  else if (attached) {
    content = <BrowserLiveView key={attached.n} inline open companyId={companyId} identity={attached.identity} mode="control" onClose={detach} />;
  } else if (watching) {
    content = <BrowserLiveView inline open companyId={companyId} identity={null} mode="view" onClose={() => setWatching(false)} />;
  } else if (!state) content = error ? null : <span style={muted}>Loading…</span>;
  else if (view.kind === "login") {
    content = <>{view.rows.map((r) => <LoginRow key={r.identity} identity={r.identity} reason={r.reason} setting={state.setting} onTakeOver={attach} />)}</>;
  } else if (view.kind === "session") {
    const sessionIdentities = [...new Set(state.sessions.map((s) => s.identity))];
    const activeIdentity = selectedSession && sessionIdentities.includes(selectedSession) ? selectedSession : view.identity;
    content = (
      <>
        {sessionIdentities.length > 1 ? (
          <div style={row} role="tablist" aria-label="Task browser sessions">
            {sessionIdentities.map((id) => (
              <Button key={id} type="button" variant={id === activeIdentity ? "primary" : "secondary"} onClick={() => setSelectedSession(id)}>{id}</Button>
            ))}
          </div>
        ) : null}
        {confirming === activeIdentity ? (
          <TakeoverConfirm identity={activeIdentity} onConfirm={() => attach(activeIdentity)} onCancel={() => setConfirming(null)} />
        ) : (
          <div style={row}>
            <span style={{ ...muted, flex: "1 1 160px" }}>An agent is using the browser for this task ({activeIdentity}).</span>
            <TakeOverButton setting={state.setting} label="Take over" onClick={() => setConfirming(activeIdentity)} />
          </div>
        )}
        <BrowserLiveView key={activeIdentity} inline open companyId={companyId} identity={activeIdentity} mode="view" />
      </>
    );
  } else if (view.kind === "reattach" || view.kind === "elsewhere") {
    content = (
      <div style={box}>
        <div style={heading}>{view.kind === "elsewhere" ? `You are taking over ${view.identity} in another window.` : `You are taking over ${view.identity}. The screen is closed here.`}</div>
        <span style={muted}>{view.kind === "elsewhere" ? "Continue here moves the keyboard and mouse to this panel; the other window loses the screen." : "With no screen connected, the take-over ends after a minute."}</span>
        <div style={row}><Button type="button" onClick={() => attach(view.identity)}>Continue here</Button></div>
      </div>
    );
  } else if (view.kind === "confirm") content = <ConfirmLogin key={view.identity} identity={view.identity} reason={view.reason} onResult={onResult} />;
  else if (view.kind === "other") content = <OtherTakeover identity={view.identity} />;
  else content = state.visible && state.setting !== "off"
    ? <IdleBrowserPanel setting={state.setting} onWatchLive={() => setWatching(true)} onTakeOver={attach} />
    : (result ? null : <span style={muted}>No live browser for this task right now.</span>);

  // `full-bleed`: the host's panel body does not scroll (overflow hidden), so the tab fills it and scrolls itself.
  return (
    <div style={{ display: "grid", alignContent: "start", gap: 12, padding: 12, height: "100%", minWidth: 0, maxWidth: "100%", boxSizing: "border-box", overflowX: "hidden", overflowY: "auto" }}>
      {result && !attached ? <Notice tone={result.ok ? "ok" : "bad"}>{result.message}</Notice> : null}
      {error && !refused ? <Notice tone="bad">{error}</Notice> : null}
      {content}
    </div>
  );
}
