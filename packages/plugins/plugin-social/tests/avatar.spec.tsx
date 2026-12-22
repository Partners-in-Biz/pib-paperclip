// @vitest-environment jsdom
/** Account pictures: the platform's logo when there is no picture or its saved link has expired. */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ALL_PLATFORMS, PLATFORM_LABELS } from "../src/platforms.js";

(globalThis as { __paperclipPluginBridge__?: unknown }).__paperclipPluginBridge__ = {
  react: { createElement },
  sdkUi: new Proxy({}, { get: () => () => null }),
};
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { Avatar, PlatformBadge } = await import("../src/ui/parts.js");
const { PLATFORM_LOGO } = await import("../src/ui/platform-logos.js");

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
const show = (url: string | null, platform = "facebook") => act(() => root.render(createElement(Avatar, { url, platform })));
const img = () => container.querySelector("img");
const logo = () => container.querySelector('[role="img"]');
const fail = () => act(() => { img()!.dispatchEvent(new Event("error")); });

describe("Avatar", () => {
  it("shows the picture while it loads fine", () => {
    show("https://cdn.example/a.jpg");
    expect(img()?.getAttribute("src")).toBe("https://cdn.example/a.jpg");
    expect(logo()).toBeNull();
  });

  it("shows the platform's logo when the saved link no longer loads", () => {
    show("https://cdn.example/expired.jpg");
    fail();
    expect(img()).toBeNull();
    expect(logo()?.getAttribute("aria-label")).toBe("Facebook");
    expect(logo()?.querySelector("path")?.getAttribute("d")).toBe(PLATFORM_LOGO.facebook.path);
  });

  it("shows the logo when there is no picture", () => {
    show(null, "tiktok");
    expect(img()).toBeNull();
    expect(logo()?.getAttribute("aria-label")).toBe("TikTok");
  });

  it("tries a new link after a reconnect", () => {
    show("https://cdn.example/expired.jpg");
    fail();
    show("https://cdn.example/new.jpg");
    expect(img()?.getAttribute("src")).toBe("https://cdn.example/new.jpg");
  });
});

describe("PlatformBadge", () => {
  it("has a logo for every platform", () => {
    for (const platform of ALL_PLATFORMS) {
      act(() => root.render(createElement(PlatformBadge, { platform })));
      expect(logo()?.getAttribute("aria-label")).toBe(PLATFORM_LABELS[platform]);
      expect(logo()?.querySelector("path"), platform).not.toBeNull();
    }
  });

  it("keeps a letter for an unknown platform", () => {
    act(() => root.render(createElement(PlatformBadge, { platform: "other" })));
    expect(logo()?.textContent).toBe("O");
  });
});
