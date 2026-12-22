// @vitest-environment jsdom
/** PAR-22655: the page never says the Social agent will pick the time of a personal post. */
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Post, Snapshot } from "../src/ui/types.js";

(globalThis as { __paperclipPluginBridge__?: unknown }).__paperclipPluginBridge__ = {
  react: { createElement },
  sdkUi: new Proxy({}, { get: () => () => () => Promise.resolve(null) }),
};
vi.mock("../src/ui/agent.js", () => ({ AgentBox: () => null }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { PostDetail } = await import("../src/ui/posts.js");
const { Composer } = await import("../src/ui/composer.js");
const { OverviewTab } = await import("../src/ui/tabs.js");

const post = (scope: string) => ({
  id: "p1", body: "My own post", status: "approved", scope, scheduledAt: null, publishedAt: null, scheduleIssueId: "iss-1", createdAt: "2026-12-22T10:00:00Z", updatedAt: "2026-12-22T10:00:00Z",
  media: [], overrides: {}, source: "manual", destinations: [], error: null, problem: null, client: null, replyTo: null, quote: null, note: null, firstComment: null, experiment: null,
}) as unknown as Post;
const snapshot = (space: "me" | "company") => ({
  space, scope: null, client: null, config: { timezone: "UTC" }, platforms: [], accounts: [], posts: [], templates: [], media: [], feeds: [], inbox: [],
  experiments: [], pendingPickers: [], agent: { name: "Social", agentId: null, candidates: [] }, viewer: { userId: "u1" },
}) as unknown as Snapshot;
const run = async () => null;
const noop = () => undefined;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
});
const render = async (node: ReactNode) => {
  await act(async () => root.render(node));
  return document.body.textContent ?? "";
};

describe("who picks the time, on the page", () => {
  it("the post card names the owner for a personal post", async () => {
    const text = await render(<PostDetail post={post("personal")} snapshot={snapshot("me")} run={run} onClose={noop} onEdit={noop} />);
    expect(text).toContain("the post's owner has a task to pick one");
    expect(text).not.toContain("the Social agent has a task");
  });

  it("the post card still names the Social agent for a company post", async () => {
    const text = await render(<PostDetail post={post("org")} snapshot={snapshot("company")} run={run} onClose={noop} onEdit={noop} />);
    expect(text).toContain("the Social agent has a task to pick one");
  });

  it("the composer in My Social does not promise the Social agent", async () => {
    const text = await render(<Composer snapshot={snapshot("me")} post={null} run={run} onClose={noop} />);
    expect(text).toContain("the post's owner gets a task to pick one");
    expect(text).not.toContain("Social agent picks");
  });

  it("the My Social overview does not promise the Social agent", async () => {
    const text = await render(<OverviewTab snapshot={snapshot("me")} posts={[]} run={run} onOpenPicker={noop} />);
    expect(text).toContain("you get a task to pick a time");
    expect(text).not.toContain("Social agent picks");
  });
});
