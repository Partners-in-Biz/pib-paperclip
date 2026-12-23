// @vitest-environment jsdom
/** PAR-23145: a large library is paged and lazy, and old r2.dev links are shown through the media domain. */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { displayMediaUrl } from "../src/media.js";
import { loadSnapshot } from "../src/service.js";
import type { Post, Snapshot } from "../src/ui/types.js";
import { fakeCtx } from "./helpers.js";
import { T } from "./world.js";

(globalThis as { __paperclipPluginBridge__?: unknown }).__paperclipPluginBridge__ = {
  react: { createElement },
  sdkUi: new Proxy({}, { get: () => () => null }),
};
// The agent box needs the host; it is not what this file checks.
vi.mock("../src/ui/agent.js", () => ({ AgentBox: () => null }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { MediaTab } = await import("../src/ui/tabs.js");
const { Composer } = await import("../src/ui/composer.js");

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

describe("composer picker", () => {
  it("draws one page plus a selected file further down, and adds a page on request", async () => {
    const media = Array.from({ length: 120 }, (_, i) => ({ id: `m${i}`, name: `File ${i}`, url: `https://media.example.com/${i}.png`, kind: "image" }));
    const snapshot = { space: "org", client: null, config: { r2: true, timezone: "UTC" }, media, accounts: [], platforms: [], posts: [], experiments: [] } as unknown as Snapshot;
    const post = { id: "p1", status: "draft", body: "x", destinations: [], overrides: {}, media: [{ assetId: "m100", url: media[100]!.url, kind: "image" }] } as unknown as Post;
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    await act(async () => root.render(createElement(Composer, { snapshot, post, run: async () => null, onClose: () => {} })));
    // Only picker thumbnails are lazy; the post preview is not.
    const thumbs = () => [...document.body.querySelectorAll('img[loading="lazy"]')].map((img) => img.getAttribute("src"));
    expect(thumbs()).toHaveLength(49);
    expect(thumbs()).toContain(media[100]!.url);
    const more = [...document.body.querySelectorAll("button")].find((b) => b.textContent?.startsWith("Show more"))!;
    await act(async () => more.click());
    expect(thumbs()).toHaveLength(97);
    act(() => root.unmount());
    container.remove();
  });
});

const R2 = "https://pub-4dd0af877b704f69925136ee11bf6ab2.r2.dev";

describe("media domain", () => {
  it("social.load shows library and post media on it and leaves the stored rows alone", async () => {
    const url = `${R2}/social/co/a.png`;
    const asset = { id: "a1", company_id: "co", name: "A", url, kind: "image", scope: "org", client_ref: null };
    const post = { id: "p1", company_id: "co", body: "x", media: [{ assetId: "a1", url, kind: "image" }], overrides: {}, status: "draft", scope: "org", client_ref: null };
    const ctx = fakeCtx(
      { config: { get: async () => ({ r2: { publicMediaBaseUrl: "https://media.example.com" } }) } },
      { queryResult: (sql) => (sql.includes(`FROM ${T("media_assets")}`) ? [asset] : sql.includes(`FROM ${T("posts")} WHERE company_id`) && !sql.includes("count(*)") ? [post] : []) },
    );
    const snapshot = await loadSnapshot(ctx, { companyId: "co", userId: "u1", agentId: null, runId: null, isAgent: false }, {});
    expect(snapshot.media.map((m) => m.url)).toEqual(["https://media.example.com/social/co/a.png"]);
    expect(snapshot.posts[0]!.media.map((m) => m.url)).toEqual(["https://media.example.com/social/co/a.png"]);
    expect(asset.url).toBe(url);
    expect(post.media[0]!.url).toBe(url);
    expect(ctx.fakeDb.executes.filter((e) => /media_assets|\.posts/.test(e.sql))).toEqual([]);
  });

  it("moves only this company's r2.dev keys, and only when a domain is set", () => {
    const move = (url: string, base: unknown = "https://media.example.com/") => displayMediaUrl(url, base, "co");
    expect(move(`${R2}/social/co/a.png`)).toBe("https://media.example.com/social/co/a.png");
    for (const other of [`${R2}/social/other/a.png`, `${R2}/a.png`, "https://cdn.other.com/social/co/a.png"]) expect(move(other)).toBe(other);
    expect(move(`${R2}/social/co/a.png`, null)).toBe(`${R2}/social/co/a.png`);
  });
});
