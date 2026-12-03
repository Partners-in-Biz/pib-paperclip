/**
 * Browser chip on a task (PAR-14752, PAR-16247): "Watch live", "Login needed (<identity>) - Take over browser" or
 * "Waiting for browser take-over (<identity>)". It polls `browser.live.task {issueId}` every 5 s while the tab is
 * visible and renders only when the answer is `visible` (the same state function as the "Live browser" side-panel
 * tab). A refused person sees nothing and polling stops. A click asks the task side panel to open the tab
 * (`paperclip:task-side-panel:open`); when no task page takes the request, or the host then reports the tab
 * `unavailable`, the drawer opens in place instead. One click never opens both. No timers, no URL change.
 */
import { useEffect, useRef, useState } from "react";
import type { PluginWidgetProps } from "@paperclipai/plugin-sdk/ui";
import { AccessRefused, Button } from "@partnersinbiz/pib-plugin-ui";
import { useCockpitAction } from "./actions.js";
import { BrowserLiveDrawer, type LiveMode } from "./browser-live-drawer.js";
import { parseTaskBrowserState, tabView, type TaskBrowserState } from "./browser-live-tab.js";

export const LIVE_CHIP_POLL_MS = 5_000;
export const LIVE_TAB_ID = "plugin-tab:partnersinbiz.cockpit:cockpit-browser-live-tab";
const OPEN_EVENT = "paperclip:task-side-panel:open";
const RESULT_EVENT = "paperclip:task-side-panel:result";

export interface ChipView { label: string; identity: string; mode: LiveMode }

/** What the chip shows for one answer, or null for nothing. Pure, for tests. */
export function chipView(state: TaskBrowserState | null): ChipView | null {
  if (!state) return null;
  const v = tabView(state);
  if (v.kind === "session") return { label: "Watch live", identity: v.identity, mode: "view" };
  if (v.kind !== "login") return null;
  const mode: LiveMode = state.setting === "takeover" ? "control" : "view";
  const expired = v.rows.find((r) => r.reason === "session_expired");
  if (expired) return { label: `Login needed (${expired.identity}) - Take over browser`, identity: expired.identity, mode };
  const handoff = v.rows.find((r) => r.reason === "handoff_open");
  return handoff ? { label: `Waiting for browser take-over (${handoff.identity})`, identity: handoff.identity, mode } : null;
}

function useChipState(issueId: string | null): TaskBrowserState | null {
  const read = useCockpitAction("browser.live.task");
  const readRef = useRef(read);
  readRef.current = read;
  const [state, setState] = useState<TaskBrowserState | null>(null);
  useEffect(() => {
    if (!issueId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      if (stopped) return;
      if (document.visibilityState === "visible") {
        try {
          const out = await readRef.current({ issueId });
          if (stopped) return;
          setState(parseTaskBrowserState(out));
        } catch (err) {
          if (stopped) return;
          // Refused: no chip and no more polling. Any other failure: keep the last answer and try again.
          if (err instanceof AccessRefused) {
            setState(null);
            stopped = true;
            return;
          }
        }
      }
      timer = setTimeout(() => void tick(), LIVE_CHIP_POLL_MS);
    };
    void tick();
    return () => { stopped = true; if (timer) clearTimeout(timer); };
  }, [issueId]);
  return state;
}

export function BrowserLiveChipBody({ context }: PluginWidgetProps) {
  const companyId = context.companyId;
  const state = useChipState(companyId && context.entityType === "issue" ? context.entityId : null);
  const view = chipView(state?.visible ? state : null);
  const [drawer, setDrawer] = useState<ChipView | null>(null);
  const cleanup = useRef<(() => void) | null>(null);
  useEffect(() => () => cleanup.current?.(), []);
  if (!companyId) return null;

  const onClick = (v: ChipView) => {
    cleanup.current?.();
    cleanup.current = null;
    const detail = { tabId: LIVE_TAB_ID, accepted: false };
    // Listen before dispatching: the host answers only after an accepted request.
    const onResult = (e: Event) => {
      const d = (e as CustomEvent<{ tabId?: unknown; outcome?: unknown }>).detail;
      if (d?.tabId !== LIVE_TAB_ID) return;
      window.removeEventListener(RESULT_EVENT, onResult);
      cleanup.current = null;
      if (d.outcome === "unavailable") setDrawer(v);
    };
    window.addEventListener(RESULT_EVENT, onResult);
    window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail }));
    if (detail.accepted !== true) {
      window.removeEventListener(RESULT_EVENT, onResult);
      setDrawer(v);
      return;
    }
    cleanup.current = () => window.removeEventListener(RESULT_EVENT, onResult);
  };

  return (
    <>
      {view ? <Button type="button" variant="secondary" onClick={() => onClick(view)}>{view.label}</Button> : null}
      <BrowserLiveDrawer open={drawer !== null} companyId={companyId} identity={drawer?.identity ?? null} mode={drawer?.mode ?? "view"} defaultExpanded={drawer?.mode === "control"} onClose={() => setDrawer(null)} />
    </>
  );
}
