import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { TASK_SIDE_PANEL_PLUGIN_TAB_QUERY_KEY } from "@/hooks/useTaskSidePanelPluginTabs";

/** Page event a plugin dispatches to ask for a task side-panel plugin tab. */
export const TASK_SIDE_PANEL_OPEN_EVENT = "paperclip:task-side-panel:open";
/** Page event the host answers with: `{ tabId, outcome: "opened" | "unavailable" }`. */
export const TASK_SIDE_PANEL_RESULT_EVENT = "paperclip:task-side-panel:result";
export const TASK_SIDE_PANEL_OPEN_TIMEOUT_MS = 15_000;

const PLUGIN_TAB_ID = /^plugin-tab:\S+:[^:\s]+$/;

/** A `plugin-tab:<pluginKey>:<slotId>` id, or null when malformed. */
export function parseTaskSidePanelPluginTabId(value: unknown): string | null {
  return typeof value === "string" && PLUGIN_TAB_ID.test(value) ? value : null;
}

export interface TaskSidePanelOpenRequest {
  tabId: string;
  id: number;
}

interface Options {
  issue: { id: string; companyId: string } | null | undefined;
  /** Chat shell on and its interface settings loaded. */
  chatShell: boolean;
  /** Interface settings loaded, so the shell is known. */
  ready: boolean;
  location: { pathname: string; search: string; hash: string; state: unknown };
  navigate: (to: { pathname: string; search: string; hash: string }, options: { replace: boolean; state: unknown }) => void;
  /** Reveal the panel (and the mobile sheet). */
  onOpen: () => void;
}

function report(tabId: string, outcome: "opened" | "unavailable") {
  window.dispatchEvent(new CustomEvent(TASK_SIDE_PANEL_RESULT_EVENT, { detail: { tabId, outcome } }));
}

/**
 * Requests to open the task side panel on a plugin tab, from the
 * `?sidePanel=plugin-tab:<pluginKey>:<slotId>` link or the page event. The
 * panel focuses the tab once it is visible and calls `acknowledge`; the host
 * reports `unavailable` if that has not happened within 15 s.
 */
export function useTaskSidePanelOpenRequest({ issue, chatShell, ready, location, navigate, onOpen }: Options) {
  const queryClient = useQueryClient();
  const [request, setRequest] = useState<TaskSidePanelOpenRequest | null>(null);
  const requestRef = useRef<TaskSidePanelOpenRequest | null>(null);
  const timerRef = useRef<number | undefined>(undefined);
  const counterRef = useRef(0);
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const issueId = issue?.id;
  const companyId = issue?.companyId;
  const savedTask = Boolean(issueId && !issueId.startsWith("chat:"));

  const clear = useCallback(() => {
    window.clearTimeout(timerRef.current);
    timerRef.current = undefined;
    requestRef.current = null;
    setRequest(null);
  }, []);

  const begin = useCallback((tabId: string) => {
    window.clearTimeout(timerRef.current);
    const next = { tabId, id: ++counterRef.current };
    requestRef.current = next;
    setRequest(next);
    // A tab that is not visible yet may be visible now: do not wait for the 10 s poll.
    void queryClient.refetchQueries({ queryKey: [TASK_SIDE_PANEL_PLUGIN_TAB_QUERY_KEY, companyId, issueId] });
    onOpenRef.current();
    timerRef.current = window.setTimeout(() => {
      if (requestRef.current?.id !== next.id) return;
      clear();
      report(tabId, "unavailable");
    }, TASK_SIDE_PANEL_OPEN_TIMEOUT_MS);
  }, [queryClient, companyId, issueId, clear]);

  const acknowledge = useCallback((tabId: string) => {
    if (requestRef.current?.tabId !== tabId) return;
    clear();
    report(tabId, "opened");
  }, [clear]);

  // Link: handled once the shell and the task are known (stripping the param
  // earlier would lose the request), and always removed from the URL.
  useEffect(() => {
    if (!ready || !issueId) return;
    const params = new URLSearchParams(location.search);
    if (!params.has("sidePanel")) return;
    const tabId = parseTaskSidePanelPluginTabId(params.get("sidePanel"));
    params.delete("sidePanel");
    const search = params.toString();
    navigate({ pathname: location.pathname, search: search ? `?${search}` : "", hash: location.hash }, { replace: true, state: location.state });
    if (chatShell && savedTask && tabId) begin(tabId);
  }, [ready, issueId, chatShell, savedTask, location.search, location.pathname, location.hash, location.state, navigate, begin]);

  // Event: only the chat shell listens, and it accepts synchronously.
  useEffect(() => {
    if (!ready || !chatShell || !savedTask) return;
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<{ tabId?: unknown; accepted?: boolean }>).detail;
      const tabId = parseTaskSidePanelPluginTabId(detail?.tabId);
      if (!detail || !tabId) return;
      detail.accepted = true;
      begin(tabId);
    };
    window.addEventListener(TASK_SIDE_PANEL_OPEN_EVENT, listener);
    return () => window.removeEventListener(TASK_SIDE_PANEL_OPEN_EVENT, listener);
  }, [ready, chatShell, savedTask, begin]);

  useEffect(() => () => window.clearTimeout(timerRef.current), []);

  return { request, acknowledge };
}
