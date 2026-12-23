// @vitest-environment jsdom
/** PAR-23145: a large library is paged and lazy, and old r2.dev links are shown through the media domain. */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { displayMediaUrl } from "../src/media.js";
import type { Snapshot } from "../src/ui/types.js";

(globalThis as { __paperclipPluginBridge__?: unknown }).__paperclipPluginBridge__ = {
  react: { createElement },
  sdkUi: new Proxy({}, { get: () => () => null }),
};
// The agent box needs the host; it is not what this file checks.
vi.mock("../src/ui/agent.js", () => ({ AgentBox: () => null }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { MediaTab } = await import("../src/ui/tabs.js");

describe("media grid", () => {
  it("renders one page of lazy thumbnails and adds a page on request", async () => {
    const media = Array.from({ length: 120 }, (_, i) => ({ id: `m${i}`, name: `File ${i}`, url: `https://media.example.com/${i}.png`, kind: "image" }));
    const snapshot = { space: "org", client: null, config: { r2: true }, media } as unknown as Snapshot;
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    await act(async () => root.render(createElement(MediaTab, { snapshot, run: async () => null })));
    expect(container.querySelectorAll("img")).toHaveLength(48);
    expect(container.querySelectorAll('img[loading="lazy"]')).toHaveLength(48);
    const more = [...container.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Show more"))!;
    await act(async () => more.click());
    expect(container.querySelectorAll("img")).toHaveLength(96);
    act(() => root.unmount());
    container.remove();
  });
});

describe("displayMediaUrl", () => {
  const old = "https://pub-4dd0af877b704f69925136ee11bf6ab2.r2.dev/social/c/a.png";
  it("moves an r2.dev link to the configured media domain", () => {
    expect(displayMediaUrl(old, "https://media.example.com/")).toBe("https://media.example.com/social/c/a.png");
  });
  it("leaves other links, and everything when no domain is set, as they are", () => {
    expect(displayMediaUrl("https://cdn.other.com/a.png", "https://media.example.com")).toBe("https://cdn.other.com/a.png");
    expect(displayMediaUrl(old, undefined)).toBe(old);
  });
});
