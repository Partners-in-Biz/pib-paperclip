import { describe, expect, it } from "vitest";
import {
  formatYouTubeStart,
  isPlanningCanvasWebLinkUrl,
  isRichEmbedWebLinkUrl,
  parseDirectMediaUrl,
  parseFigmaUrl,
  parseInstagramUrl,
  parseLoomUrl,
  parseSpotifyUrl,
  parseTikTokUrl,
  parseVimeoUrl,
  parseXStatusUrl,
  parseYouTubeStartSeconds,
  parseYouTubeUrl,
} from "./planning-canvas-weblink.js";

const ID = "dQw4w9WgXcQ";

describe("parseYouTubeUrl (PAR-14389 C.5)", () => {
  it("accepts each listed host and form and returns the bare id", () => {
    for (const host of ["youtube.com", "www.youtube.com", "m.youtube.com", "www.youtube-nocookie.com"]) {
      for (const path of [`/watch?v=${ID}`, `/shorts/${ID}`, `/embed/${ID}`, `/live/${ID}`]) {
        expect(parseYouTubeUrl(`https://${host}${path}`), `${host}${path}`).toBe(ID);
      }
    }
    expect(parseYouTubeUrl(`https://youtu.be/${ID}`)).toBe(ID);
    expect(parseYouTubeUrl(`https://youtu.be/${ID}?t=42&si=abc`)).toBe(ID);
    expect(parseYouTubeUrl(`https://WWW.YouTube.com/watch?v=${ID}`)).toBe(ID);
    expect(parseYouTubeUrl(`https://www.youtube.com/watch?feature=share&v=${ID}&t=10s#x`)).toBe(ID);
    expect(parseYouTubeUrl("https://www.youtube.com/watch?v=a-b_c1D2e3F")).toBe("a-b_c1D2e3F");
  });

  it("drops the query of an embed form: embed/<id>?autoplay=1&... gives the bare id", () => {
    expect(parseYouTubeUrl(`https://www.youtube.com/embed/${ID}?autoplay=1&mute=1&origin=https://evil.test`)).toBe(ID);
    expect(parseYouTubeUrl(`https://www.youtube-nocookie.com/embed/${ID}?autoplay=1&controls=0`)).toBe(ID);
  });

  it("refuses look-alike hosts and hosts in the path", () => {
    for (const url of [
      `https://youtube.com.evil.test/watch?v=${ID}`,
      `https://evil.test/youtube.com/watch?v=${ID}`,
      `https://evil.test/watch?v=${ID}&host=youtube.com`,
      `https://notyoutube.com/watch?v=${ID}`,
      `https://evilyoutube.com/watch?v=${ID}`,
      `https://youtube.com./watch?v=${ID}`,
      `https://music.youtube.com/watch?v=${ID}`,
      `https://youtube-nocookie.com/embed/${ID}`,
      `https://youtu.be.evil.test/${ID}`,
      `https://www.youtu.be/${ID}`,
      `https://evil.test/youtu.be/${ID}`,
      `https://evil.test#youtube.com/watch?v=${ID}`,
      `https://www.youtube.com@evil.test/watch?v=${ID}`,
      `https://user@www.youtube.com/watch?v=${ID}`,
      `https://www.youtube.com:8443/watch?v=${ID}`,
    ]) {
      expect(parseYouTubeUrl(url), url).toBeNull();
    }
  });

  it("refuses ids with extra or missing characters and unknown forms", () => {
    for (const url of [
      `https://www.youtube.com/watch?v=${ID}x`,
      `https://www.youtube.com/watch?v=${ID.slice(1)}`,
      `https://www.youtube.com/watch?v=${ID}%22`,
      `https://www.youtube.com/watch?v=dQw4w9WgXc!`,
      `https://www.youtube.com/watch?v=${ID}&v=${ID}`,
      `https://www.youtube.com/watch`,
      `https://www.youtube.com/embed/${ID}x`,
      `https://www.youtube.com/embed/${ID}/extra`,
      `https://www.youtube.com/embed/%64Qw4w9WgXcQ`,
      `https://www.youtube.com/shorts/${ID}.js`,
      `https://www.youtube.com/v/${ID}`,
      `https://www.youtube.com/${ID}`,
      `https://www.youtube.com/watchx?v=${ID}`,
      `https://www.youtube.com/embed/?v=${ID}`,
      `https://youtu.be/${ID}x`,
      `https://youtu.be/embed/${ID}`,
      `https://youtu.be/watch?v=${ID}`,
    ]) {
      expect(parseYouTubeUrl(url), url).toBeNull();
    }
  });

  it("refuses anything the web link rule refuses (http:, javascript:, userinfo, too long)", () => {
    for (const url of [
      `http://www.youtube.com/watch?v=${ID}`,
      `javascript:alert(1)//https://www.youtube.com/watch?v=${ID}`,
      `https://www.youtube.com/watch?v=${ID}&pad=${"a".repeat(2000)}`,
      ` https://youtu.be/${ID}`,
      "",
      "not a url",
    ]) {
      expect(parseYouTubeUrl(url), url).toBeNull();
      expect(isPlanningCanvasWebLinkUrl(url) && parseYouTubeUrl(url) !== null).toBe(false);
    }
  });
});

describe("parseYouTubeStartSeconds (PAR-15445)", () => {
  const w = `https://www.youtube.com/watch?v=${ID}`;
  it("reads t= and start=", () => {
    expect(parseYouTubeStartSeconds(`${w}&t=90`)).toBe(90);
    expect(parseYouTubeStartSeconds(`${w}&t=90s`)).toBe(90);
    expect(parseYouTubeStartSeconds(`${w}&t=1m30s`)).toBe(90);
    expect(parseYouTubeStartSeconds(`${w}&t=1h2m3s`)).toBe(3723);
    expect(parseYouTubeStartSeconds(`${w}&start=90`)).toBe(90);
    expect(parseYouTubeStartSeconds(`https://youtu.be/${ID}?t=754`)).toBe(754);
  });
  it("ignores invalid, zero and missing values", () => {
    for (const q of ["t=abc", "t=", "t=-5", "t=1x", "t=0", "t=1.5", "t=99999999", "start=zz", ""]) {
      expect(parseYouTubeStartSeconds(`${w}${q ? `&${q}` : ""}`), q).toBeNull();
    }
    expect(parseYouTubeStartSeconds(`https://evil.test/watch?v=${ID}&t=90`)).toBeNull();
    expect(parseYouTubeUrl(`${w}&t=abc`)).toBe(ID);
  });
  it("formats", () => {
    expect(formatYouTubeStart(754)).toBe("12:34");
    expect(formatYouTubeStart(3723)).toBe("1:02:03");
  });
});

describe("additional web link provider parsers", () => {
  it("parseXStatusUrl accepts X/Twitter status, video, and photo URLs and refuses invalid ones", () => {
    const statusId = "2129345178993647820";
    for (const url of [
      `https://x.com/nicksaraev/status/${statusId}`,
      `https://x.com/nicksaraev/status/${statusId}/video/1`,
      `https://mobile.x.com/nicksaraev/status/${statusId}/photo/2`,
      `https://twitter.com/nicksaraev/statuses/${statusId}?s=20`,
      `https://x.com/i/web/status/${statusId}`,
    ]) {
      expect(parseXStatusUrl(url), url).toBe(statusId);
    }
    for (const url of [
      `https://x.com.evil.test/nicksaraev/status/${statusId}`,
      `https://x.com/nicksaraev`,
      `https://x.com/nicksaraev/status/abc`,
      `http://x.com/nicksaraev/status/${statusId}`,
    ]) {
      expect(parseXStatusUrl(url), url).toBeNull();
    }
  });

  it("parses Vimeo, Loom, TikTok, Instagram, Spotify, Figma, and direct media URLs", () => {
    expect(parseVimeoUrl("https://vimeo.com/123456789")).toBe("123456789");
    expect(parseVimeoUrl("https://player.vimeo.com/video/123456789?h=abc")).toBe("123456789");
    expect(parseVimeoUrl("https://vimeo.com.evil.test/123456789")).toBeNull();

    expect(parseLoomUrl("https://www.loom.com/share/a1b2c3d4e5f678901234567890abcdef")).toBe("a1b2c3d4e5f678901234567890abcdef");
    expect(parseLoomUrl("https://www.loom.com/embed/a1b2c3d4e5f678901234567890abcdef")).toBe("a1b2c3d4e5f678901234567890abcdef");
    expect(parseLoomUrl("https://www.loom.com/share/short")).toBeNull();

    expect(parseTikTokUrl("https://www.tiktok.com/@creator/video/7123456789012345678")).toBe("7123456789012345678");
    expect(parseTikTokUrl("https://tiktok.com.evil.test/@creator/video/7123456789012345678")).toBeNull();

    expect(parseInstagramUrl("https://www.instagram.com/reel/CxYz1234567/")).toEqual({ kind: "reel", code: "CxYz1234567" });
    expect(parseInstagramUrl("https://instagram.com/p/CxYz1234567")).toEqual({ kind: "p", code: "CxYz1234567" });
    expect(parseInstagramUrl("https://www.instagram.com/explore/")).toBeNull();

    expect(parseSpotifyUrl("https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT")).toEqual({ kind: "track", id: "4cOdK2wGLETKBW3PvgPWqT" });
    expect(parseSpotifyUrl("https://open.spotify.com/intl-en/episode/4cOdK2wGLETKBW3PvgPWqT")).toEqual({ kind: "episode", id: "4cOdK2wGLETKBW3PvgPWqT" });

    expect(parseFigmaUrl("https://www.figma.com/design/abc123XYZ/My-File")).toBe("https://www.figma.com/design/abc123XYZ/My-File");
    expect(parseFigmaUrl("https://www.figma.com/community")).toBeNull();

    expect(parseDirectMediaUrl("https://cdn.example.com/assets/hero.png?v=1")).toEqual({ kind: "image", url: "https://cdn.example.com/assets/hero.png?v=1" });
    expect(parseDirectMediaUrl("https://cdn.example.com/assets/demo.mp4")).toEqual({ kind: "video", url: "https://cdn.example.com/assets/demo.mp4" });
    expect(parseDirectMediaUrl("https://example.com/page.html")).toBeNull();

    expect(isRichEmbedWebLinkUrl("https://x.com/nicksaraev/status/2129345178993647820/video/1")).toBe(true);
    expect(isRichEmbedWebLinkUrl("https://example.com/blog/post")).toBe(false);
  });
});
