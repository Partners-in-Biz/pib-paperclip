// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { planningCanvasOpBatchSchema } from "@paperclipai/shared";
import { typedMetaOf } from "@/components/planning-canvas/nodes/typed-meta";
import { resolveWebLinkEmbed, WebLinkNode, xEmbedSrc, youTubeEmbedSrc } from "./WebLinkNode";

const ID = "dQw4w9WgXcQ";
const NOCOOKIE = `https://www.youtube-nocookie.com/embed/${ID}`;

const YOUTUBE_FORMS = [
  `https://www.youtube.com/watch?v=${ID}`,
  `https://youtu.be/${ID}?t=42`,
  `https://m.youtube.com/shorts/${ID}`,
  `https://www.youtube.com/embed/${ID}?autoplay=1&mute=1&origin=https://evil.test`,
  `https://www.youtube-nocookie.com/embed/${ID}?autoplay=1&controls=0`,
];

const NON_YOUTUBE_HOSTILE_FORMS = [
  `https://youtube.com.evil.test/watch?v=${ID}`,
  `https://evil.test/youtube.com/watch?v=${ID}`,
  `https://evil.test/watch?v=${ID}&host=youtube.com`,
  `https://evil.test#youtube.com/watch?v=${ID}`,
  `https://youtu.be.evil.test/${ID}`,
  `https://www.youtube.com:8443/watch?v=${ID}`,
  `https://www.youtube.com/watch?v=${ID}x`,
  `https://www.youtube.com/watch?v=${ID}%22`,
  `https://www.youtube.com/embed/${ID}/extra`,
  `https://www.youtube.com/watch?v=${ID}&v=${ID}`,
  `https://www.youtube.com/embed/%64Qw4w9WgXcQ`,
];

const REFUSED_FORMS = [
  `http://www.youtube.com/watch?v=${ID}`,
  `javascript:alert(1)//https://www.youtube.com/watch?v=${ID}`,
  `https://user@www.youtube.com/watch?v=${ID}`,
  `https://www.youtube.com/watch?v=${ID}&pad=${"a".repeat(2000)}`,
  `data:text/html,<iframe src="https://www.youtube.com/embed/${ID}">`,
];

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function renderRaw(data: unknown) {
  const meta = typedMetaOf({ itemType: "node", fields: { kind: "weblink", data } });
  expect(meta?.kind).toBe("weblink");
  if (meta?.kind !== "weblink") return;
  await act(async () => root.render(<WebLinkNode data={meta.data} />));
}

const play = () => container.querySelector<HTMLButtonElement>("button");
const frames = () => [...container.querySelectorAll("iframe")];

/** The item an agent or person would send to `POST .../ops`; the route applies this schema to every writer. */
function opsBatch(url: string) {
  return {
    clientBatchId: "b1",
    ops: [{ op: "add", item: { itemType: "node", key: "w1", kind: "weblink", x: 0, y: 0, width: 400, height: 300, zIndex: 2, color: "slate", title: "", content: "", data: { url } } }],
  };
}

describe("web link card on raw stored nodes (PAR-14389 E D1b)", () => {
  it.each(YOUTUBE_FORMS)("%s: loads only the nocookie YouTube embed on click", async (url) => {
    expect(planningCanvasOpBatchSchema.safeParse(opsBatch(url)).success).toBe(true);
    await renderRaw({ url });
    expect(frames()).toHaveLength(0);
    await act(async () => play()!.click());
    expect(frames()).toHaveLength(1);
    expect(frames()[0]!.getAttribute("src")).toMatch(new RegExp(`^${NOCOOKIE}(\\?start=\\d+)?$`));
  });

  it.each(NON_YOUTUBE_HOSTILE_FORMS)("%s: never resolves as YouTube and loads nothing before click", async (url) => {
    expect(youTubeEmbedSrc(url)).toBeNull();
    await renderRaw({ url });
    expect(frames()).toHaveLength(0);
    for (const a of container.querySelectorAll("a")) expect(a.getAttribute("href")).toMatch(/^https:\/\//);
  });

  it.each(REFUSED_FORMS)("%s: refused by the ops schema and draws no link, button or frame", async (url) => {
    expect(planningCanvasOpBatchSchema.safeParse(opsBatch(url)).success, url).toBe(false);
    await renderRaw({ url });
    expect(container.querySelector("a, iframe, button")).toBeNull();
    expect(container.textContent).toContain("This link can't be shown");
  });

  it("the player frame carries the sandbox, allow, referrer and lazy attributes", async () => {
    await renderRaw({ url: `https://youtu.be/${ID}` });
    await act(async () => play()!.click());
    const [frame] = frames();
    expect(frame!.getAttribute("sandbox")).toBe("allow-scripts allow-same-origin allow-presentation allow-popups");
    expect(frame!.getAttribute("allow")).toBe("encrypted-media; picture-in-picture; fullscreen");
    expect(frame!.getAttribute("referrerpolicy")).toBe("strict-origin-when-cross-origin");
    expect(frame!.getAttribute("loading")).toBe("lazy");
  });

  it("removes the player when the card leaves the view", async () => {
    let report: ((entries: Array<{ isIntersecting: boolean }>) => void) | null = null;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(cb: typeof report) { report = cb; }
      observe() {}
      disconnect() {}
    });
    await renderRaw({ url: `https://www.youtube.com/watch?v=${ID}` });
    await act(async () => play()!.click());
    expect(frames()).toHaveLength(1);
    await act(async () => report!([{ isIntersecting: true }]));
    expect(frames()).toHaveLength(1);
    await act(async () => report!([{ isIntersecting: false }]));
    expect(frames()).toHaveLength(0);
    expect(play()?.textContent).toContain("Play video");
  });

  it("shows the host of url even when the preview names another site, and preview HTML as text", async () => {
    await renderRaw({
      url: "https://evil.test/login",
      preview: {
        title: "<b>accounts.google.com</b> Sign in",
        description: "<img src=x onerror=alert(1)>",
        siteName: "Google",
        image: "https://cdn.evil.test/preview.png",
        fetchedAt: "2026-11-26T00:00:00Z",
      },
    });
    expect(container.querySelector("[data-weblink-host]")?.getAttribute("data-weblink-host")).toBe("evil.test");
    expect(container.querySelector("[data-weblink-host] span")?.textContent).toBe("evil.test");
    expect(container.textContent).toContain("<b>accounts.google.com</b> Sign in");
    expect(container.textContent).not.toContain("Google");
    expect(container.querySelector("b")).toBeNull();
    const img = container.querySelector("img");
    expect(img?.getAttribute("src")).toBe("https://cdn.evil.test/preview.png");
    expect(img?.getAttribute("referrerpolicy")).toBe("no-referrer");
    const open = container.querySelector("a")!;
    expect(open.getAttribute("href")).toBe("https://evil.test/login");
    expect(open.getAttribute("target")).toBe("_blank");
    expect(open.getAttribute("rel")).toBe("noopener noreferrer");
    expect(frames()).toHaveLength(0);
    expect(play()?.textContent).toContain("Load site");
  });

  it("loads any valid https site in a sandboxed iframe on click and can close it", async () => {
    await renderRaw({ url: "https://example.com/article" });
    expect(frames()).toHaveLength(0);
    await act(async () => play()!.click());
    expect(frames()).toHaveLength(1);
    expect(frames()[0]!.getAttribute("src")).toBe("https://example.com/article");
    expect(frames()[0]!.getAttribute("sandbox")).toContain("allow-scripts");
    const closeBtn = container.querySelector<HTMLButtonElement>('button[title="Close site embed"]');
    expect(closeBtn).toBeTruthy();
    await act(async () => closeBtn!.click());
    expect(frames()).toHaveLength(0);
  });

  it("youTubeEmbedSrc builds only the nocookie embed", () => {
    expect(youTubeEmbedSrc(`https://www.youtube.com/watch?v=${ID}&list=x`)).toBe(NOCOOKIE);
    expect(youTubeEmbedSrc(`https://evil.test/watch?v=${ID}`)).toBeNull();
  });

  it("youTubeEmbedSrc carries a valid start time only", () => {
    expect(youTubeEmbedSrc(`https://youtu.be/${ID}?t=754`)).toBe(`${NOCOOKIE}?start=754`);
    expect(youTubeEmbedSrc(`https://youtu.be/${ID}?t=1m30s`)).toBe(`${NOCOOKIE}?start=90`);
    expect(youTubeEmbedSrc(`https://youtu.be/${ID}?t=bad`)).toBe(NOCOOKIE);
  });

  it("shows 'from 12:34' on a card with a start time", async () => {
    await renderRaw({ url: `https://youtu.be/${ID}?t=754` });
    expect(container.textContent).toContain("from 12:34");
  });

  it("xEmbedSrc builds only the platform.twitter.com Tweet embed from the numeric id", () => {
    const statusId = "2129345178993647820";
    expect(xEmbedSrc(`https://x.com/nicksaraev/status/${statusId}/video/1`)).toBe(
      `https://platform.twitter.com/embed/Tweet.html?id=${statusId}&theme=dark&dnt=true`,
    );
    expect(xEmbedSrc(`https://twitter.com/nicksaraev/status/${statusId}?s=20`, "light")).toBe(
      `https://platform.twitter.com/embed/Tweet.html?id=${statusId}&theme=light&dnt=true`,
    );
    expect(xEmbedSrc(`https://x.com.evil.test/nicksaraev/status/${statusId}`)).toBeNull();
  });

  it("renders a click-to-load X video embed with the rebuilt iframe URL", async () => {
    const statusId = "2129345178993647820";
    await renderRaw({ url: `https://x.com/nicksaraev/status/${statusId}/video/1` });
    expect(frames()).toHaveLength(0);
    expect(play()?.textContent).toContain("Play X video");
    await act(async () => play()!.click());
    const [frame] = frames();
    expect(frame).toBeTruthy();
    expect(frame!.getAttribute("src")).toBe(
      `https://platform.twitter.com/embed/Tweet.html?id=${statusId}&theme=light&dnt=true`,
    );
  });

  it("resolves Vimeo, Loom, TikTok, Instagram, Spotify, Figma, and direct media embeds", () => {
    expect(resolveWebLinkEmbed("https://vimeo.com/123456789")?.src).toBe("https://player.vimeo.com/video/123456789?dnt=1");
    expect(resolveWebLinkEmbed("https://www.loom.com/share/a1b2c3d4e5f678901234567890abcdef")?.src).toBe(
      "https://www.loom.com/embed/a1b2c3d4e5f678901234567890abcdef",
    );
    expect(resolveWebLinkEmbed("https://www.tiktok.com/@creator/video/7123456789012345678")?.src).toBe(
      "https://www.tiktok.com/embed/v2/7123456789012345678",
    );
    expect(resolveWebLinkEmbed("https://www.instagram.com/reel/CxYz1234567/")?.src).toBe(
      "https://www.instagram.com/reel/CxYz1234567/embed/",
    );
    expect(resolveWebLinkEmbed("https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT")?.src).toBe(
      "https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT",
    );
    expect(resolveWebLinkEmbed("https://www.figma.com/design/abc123XYZ/My-File")?.kind).toBe("figma");
    expect(resolveWebLinkEmbed("https://cdn.example.com/photo.webp")?.kind).toBe("image");
    expect(resolveWebLinkEmbed("https://cdn.example.com/video.mp4")?.kind).toBe("video");
  });

  it("renders direct image and click-to-load direct video links", async () => {
    await renderRaw({ url: "https://cdn.example.com/photo.png" });
    expect(container.querySelector("img")?.getAttribute("src")).toBe("https://cdn.example.com/photo.png");

    await renderRaw({ url: "https://cdn.example.com/clip.mp4" });
    expect(container.querySelector("video")).toBeNull();
    await act(async () => play()!.click());
    expect(container.querySelector("video")?.getAttribute("src")).toBe("https://cdn.example.com/clip.mp4");
  });
});
