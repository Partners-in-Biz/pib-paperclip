// @vitest-environment jsdom
/** PAR-22500: a stored `scheduled` post with no destination never reads as scheduled on the page. */
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Post, Snapshot } from "../src/ui/types.js";

(globalThis as { __paperclipPluginBridge__?: unknown }).__paperclipPluginBridge__ = {
  react: { createElement },
  sdkUi: new Proxy({}, { get: () => () => null }),
};
// The agent box needs the host; it is not what this file checks.
vi.mock("../src/ui/agent.js", () => ({ AgentBox: () => null }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { PostStatus } = await import("../src/ui/parts.js");
const { PostsTab } = await import("../src/ui/posts.js");
const { OverviewTab } = await import("../src/ui/tabs.js");
const { AskForChanges } = await import("../src/ui/post-tools.js");

const LABEL = "Not scheduled: add a destination";
const later = new Date(Date.now() + 3 * 3_600_000).toISOString();
const post = (id: string, destinations: unknown[]) => ({
  id, body: `Body of ${id}`, status: "scheduled", scope: "org", scheduledAt: later, publishedAt: null, createdAt: later, updatedAt: later,
  media: [], overrides: {}, source: "manual", destinations, error: null, problem: null, client: null, replyTo: null, quote: null, note: null,
}) as unknown as Post;
const none = post("empty", []);
const healthy = post("healthy", [{ id: "d1", accountId: "a1", platform: "facebook", status: "pending", displayName: "Page" }]);
const snapshot = {
  space: "me", scope: null, client: null, config: { timezone: "UTC" }, platforms: [], accounts: [], posts: [], templates: [], media: [], feeds: [], inbox: [],
  experiments: [], pendingPickers: [], agent: { name: "Social", agentId: null, candidates: [] }, viewer: { userId: "u1" },
} as unknown as Snapshot;
const run = async () => null;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
const render = async (node: ReactNode) => {
  await act(async () => root.render(node));
  return container.textContent ?? "";
};
const chip = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.startsWith(label))!;

describe("a scheduled post with no destination", () => {
  it("PostStatus shows the label and no scheduled pill", async () => {
    expect(await render(<PostStatus post={none} />)).toBe(LABEL);
    expect(await render(<PostStatus post={healthy} />)).toBe("scheduled");
  });

  it("the Posts list files it under Not scheduled, never under Scheduled", async () => {
    await render(<PostsTab posts={[none, healthy]} snapshot={snapshot} run={run} onOpen={() => undefined} onNew={() => undefined} />);
    expect(chip("Scheduled").textContent).toBe("Scheduled (1)");
    expect(chip("Not scheduled").textContent).toBe("Not scheduled (1)");
    await act(async () => chip("Scheduled").click());
    expect(container.textContent).toContain("Body of healthy");
    expect(container.textContent).not.toContain("Body of empty");
    await act(async () => chip("Not scheduled").click());
    expect(container.textContent).toContain("Body of empty");
    expect(container.textContent).not.toContain("Body of healthy");
  });

  it("the Overview does not count it as scheduled", async () => {
    const text = await render(<OverviewTab snapshot={snapshot} posts={[none, healthy]} run={run} onOpenPicker={() => undefined} />);
    expect(text).toContain("Coming up1 scheduled");
  });

  it("Ask for changes does not call it scheduled", async () => {
    expect(await render(<AskForChanges post={none} snapshot={snapshot} run={run} />)).not.toContain("This post is scheduled");
    expect(await render(<AskForChanges post={healthy} snapshot={snapshot} run={run} />)).toContain("This post is scheduled");
  });
});
