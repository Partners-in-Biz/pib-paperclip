// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  TASK_SIDE_PANEL_OPEN_EVENT,
  TASK_SIDE_PANEL_OPEN_TIMEOUT_MS,
  TASK_SIDE_PANEL_RESULT_EVENT,
  parseTaskSidePanelPluginTabId,
  useTaskSidePanelOpenRequest,
} from "./useTaskSidePanelOpenRequest";
import { TASK_SIDE_PANEL_PLUGIN_TAB_QUERY_KEY } from "./useTaskSidePanelPluginTabs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TAB = "plugin-tab:example.cockpit:browser";
const issue = { id: "task-1", companyId: "company-1" };
const locationState = { from: 1 };

describe("useTaskSidePanelOpenRequest (task side-panel link and event)", () => {
  let container: HTMLDivElement;
  let root: Root;
  let queryClient: QueryClient;
  let current: ReturnType<typeof useTaskSidePanelOpenRequest>;
  const navigate = vi.fn();
  const onOpen = vi.fn();
  const results: Array<{ tabId: string; outcome: string }> = [];
  const onResult = (event: Event) => results.push((event as CustomEvent).detail);

  function Probe(props: { search: string; chatShell?: boolean; ready?: boolean; issue?: typeof issue | null }) {
    current = useTaskSidePanelOpenRequest({
      issue: props.issue === undefined ? issue : props.issue,
      chatShell: props.chatShell ?? true,
      ready: props.ready ?? true,
      location: { pathname: "/issues/PAP-1", search: props.search, hash: "#c", state: locationState },
      navigate,
      onOpen,
    });
    return null;
  }
  async function render(props: Parameters<typeof Probe>[0]) {
    await act(async () => root.render(<QueryClientProvider client={queryClient}><Probe {...props} /></QueryClientProvider>));
  }
  const fire = (detail: { tabId?: unknown; accepted?: boolean }) => {
    act(() => { window.dispatchEvent(new CustomEvent(TASK_SIDE_PANEL_OPEN_EVENT, { detail })); });
    return detail;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement("div");
    root = createRoot(container);
    queryClient = new QueryClient();
    navigate.mockClear();
    onOpen.mockClear();
    results.length = 0;
    window.addEventListener(TASK_SIDE_PANEL_RESULT_EVENT, onResult);
  });
  afterEach(async () => {
    window.removeEventListener(TASK_SIDE_PANEL_RESULT_EVENT, onResult);
    await act(async () => root.unmount());
    vi.useRealTimers();
  });

  it("parses only plugin-tab ids", () => {
    expect(parseTaskSidePanelPluginTabId(TAB)).toBe(TAB);
    for (const bad of ["", "plugin-tab:x", "plugin-tab::slot", "browser:1", "plugin-tab:a:b c", null, 4]) {
      expect(parseTaskSidePanelPluginTabId(bad)).toBeNull();
    }
  });

  it("opens from ?sidePanel= and removes the param without a history entry", async () => {
    await render({ search: `?foo=1&sidePanel=${encodeURIComponent(TAB)}` });
    expect(current.request?.tabId).toBe(TAB);
    expect(onOpen).toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith({ pathname: "/issues/PAP-1", search: "?foo=1", hash: "#c" }, { replace: true, state: { from: 1 } });
  });

  it("ignores a malformed or unknown value but still removes it", async () => {
    await render({ search: "?sidePanel=nonsense" });
    expect(current.request).toBeNull();
    expect(onOpen).not.toHaveBeenCalled();
    expect(navigate).toHaveBeenCalledWith({ pathname: "/issues/PAP-1", search: "", hash: "#c" }, expect.objectContaining({ replace: true }));
  });

  it("removes but ignores the param in the classic shell; waits for the settings to load", async () => {
    await render({ search: `?sidePanel=${encodeURIComponent(TAB)}`, ready: false });
    expect(navigate).not.toHaveBeenCalled();
    await render({ search: `?sidePanel=${encodeURIComponent(TAB)}`, chatShell: false });
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(current.request).toBeNull();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("keeps the param until the task is loaded, then strips it and opens the tab", async () => {
    const search = `?sidePanel=${encodeURIComponent(TAB)}`;
    await render({ search, issue: null });
    expect(navigate).not.toHaveBeenCalled();
    expect(current.request).toBeNull();
    await render({ search });
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(current.request?.tabId).toBe(TAB);
  });

  it("accepts the event synchronously in the chat shell, refetches visibility, and reports opened", async () => {
    const refetch = vi.spyOn(queryClient, "refetchQueries");
    await render({ search: "" });
    const detail = fire({ tabId: TAB });
    expect(detail.accepted).toBe(true);
    expect(refetch).toHaveBeenCalledWith({ queryKey: [TASK_SIDE_PANEL_PLUGIN_TAB_QUERY_KEY, "company-1", "task-1"] });
    expect(current.request?.tabId).toBe(TAB);
    await act(async () => current.acknowledge(TAB));
    expect(results).toEqual([{ tabId: TAB, outcome: "opened" }]);
    expect(current.request).toBeNull();
    await act(async () => { vi.advanceTimersByTime(TASK_SIDE_PANEL_OPEN_TIMEOUT_MS + 1); });
    expect(results).toHaveLength(1);
  });

  it("does not accept a malformed event, and has no listener in the classic shell", async () => {
    await render({ search: "" });
    expect(fire({ tabId: "nope" }).accepted).toBeUndefined();
    await render({ search: "", chatShell: false });
    expect(fire({ tabId: TAB }).accepted).toBeUndefined();
    expect(current.request).toBeNull();
  });

  it("reports unavailable after 15 s without the tab becoming visible", async () => {
    await render({ search: "" });
    fire({ tabId: TAB });
    await act(async () => { vi.advanceTimersByTime(TASK_SIDE_PANEL_OPEN_TIMEOUT_MS - 1); });
    expect(results).toEqual([]);
    await act(async () => { vi.advanceTimersByTime(2); });
    expect(results).toEqual([{ tabId: TAB, outcome: "unavailable" }]);
    expect(current.request).toBeNull();
  });
});
