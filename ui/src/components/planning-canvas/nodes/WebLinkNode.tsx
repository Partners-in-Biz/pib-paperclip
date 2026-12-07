import { memo, useEffect, useRef, useState } from "react";
import { ExternalLink, Globe, Image as ImageIcon, Play, X } from "lucide-react";
import {
  formatYouTubeStart,
  isPlanningCanvasWebLinkUrl,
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
  type PlanningCanvasWebLinkData,
} from "@paperclipai/shared";
import { RefCard } from "@/components/planning-canvas/nodes/RefCard";
import { useWebLinkPreview, WebLinkPreviewButton } from "@/components/planning-canvas/nodes/WebLinkPreviewButton";

const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

/**
 * Rebuilt from the stored `url` on every render (PAR-14389 C.5). `parseYouTubeUrl` returns an
 * 11-character id or null; nothing else of the stored text reaches the frame.
 */
export function youTubeEmbedSrc(url: string): string | null {
  const id = parseYouTubeUrl(url);
  if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) return null;
  const start = parseYouTubeStartSeconds(url);
  return `https://www.youtube-nocookie.com/embed/${id}${start ? `?start=${start}` : ""}`;
}

/**
 * Rebuilt from the stored `url` on every render. `parseXStatusUrl` returns a numeric status id
 * or null; nothing else of the stored text reaches the frame.
 */
export function xEmbedSrc(url: string, theme: "dark" | "light" = "dark"): string | null {
  const id = parseXStatusUrl(url);
  if (!id || !/^\d{1,20}$/.test(id)) return null;
  const t = theme === "light" ? "light" : "dark";
  return `https://platform.twitter.com/embed/Tweet.html?id=${id}&theme=${t}&dnt=true`;
}

export type ResolvedWebLinkEmbed =
  | { kind: "youtube"; label: "YouTube"; action: "Play video"; src: string; isVideo: true }
  | { kind: "x"; label: "X"; action: "Play X video" | "Load X post"; src: string; isVideo: boolean }
  | { kind: "vimeo"; label: "Vimeo"; action: "Play video"; src: string; isVideo: true }
  | { kind: "loom"; label: "Loom"; action: "Play video"; src: string; isVideo: true }
  | { kind: "tiktok"; label: "TikTok"; action: "Play video"; src: string; isVideo: true }
  | { kind: "instagram"; label: "Instagram"; action: "Load post"; src: string; isVideo: boolean }
  | { kind: "spotify"; label: "Spotify"; action: "Play audio"; src: string; isVideo: false }
  | { kind: "figma"; label: "Figma"; action: "Load Figma"; src: string; isVideo: false }
  | { kind: "video"; label: "Video"; action: "Play video"; src: string; isVideo: true }
  | { kind: "image"; label: "Image"; src: string; isVideo: false }
  | { kind: "site"; label: "Web link"; action: "Load site"; src: string; isVideo: false };

/** Resolves any valid `https:` URL to a dedicated provider embed, direct media, or generic site frame. */
export function resolveWebLinkEmbed(url: string, theme: "dark" | "light" = "dark"): ResolvedWebLinkEmbed | null {
  if (!isPlanningCanvasWebLinkUrl(url)) return null;

  const yt = youTubeEmbedSrc(url);
  if (yt) return { kind: "youtube", label: "YouTube", action: "Play video", src: yt, isVideo: true };

  const x = xEmbedSrc(url, theme);
  if (x) {
    const isVideo = /\/video\/\d+\/?(?:[?#]|$)/i.test(url);
    return { kind: "x", label: "X", action: isVideo ? "Play X video" : "Load X post", src: x, isVideo };
  }

  const vimeo = parseVimeoUrl(url);
  if (vimeo) return { kind: "vimeo", label: "Vimeo", action: "Play video", src: `https://player.vimeo.com/video/${vimeo}?dnt=1`, isVideo: true };

  const loom = parseLoomUrl(url);
  if (loom) return { kind: "loom", label: "Loom", action: "Play video", src: `https://www.loom.com/embed/${loom}`, isVideo: true };

  const tiktok = parseTikTokUrl(url);
  if (tiktok) return { kind: "tiktok", label: "TikTok", action: "Play video", src: `https://www.tiktok.com/embed/v2/${tiktok}`, isVideo: true };

  const instagram = parseInstagramUrl(url);
  if (instagram) {
    return {
      kind: "instagram",
      label: "Instagram",
      action: "Load post",
      src: `https://www.instagram.com/${instagram.kind}/${instagram.code}/embed/`,
      isVideo: instagram.kind === "reel" || instagram.kind === "tv",
    };
  }

  const spotify = parseSpotifyUrl(url);
  if (spotify) {
    return {
      kind: "spotify",
      label: "Spotify",
      action: "Play audio",
      src: `https://open.spotify.com/embed/${spotify.kind}/${spotify.id}`,
      isVideo: false,
    };
  }

  const figma = parseFigmaUrl(url);
  if (figma) {
    return {
      kind: "figma",
      label: "Figma",
      action: "Load Figma",
      src: `https://www.figma.com/embed?embed_host=paperclip&url=${encodeURIComponent(figma)}`,
      isVideo: false,
    };
  }

  const media = parseDirectMediaUrl(url);
  if (media?.kind === "image") return { kind: "image", label: "Image", src: media.url, isVideo: false };
  if (media?.kind === "video") return { kind: "video", label: "Video", action: "Play video", src: media.url, isVideo: true };

  return { kind: "site", label: "Web link", action: "Load site", src: url, isVideo: false };
}

/** The real host of a stored url, or null when the url is not one a card may hold. */
export function webLinkHost(url: string): string | null {
  if (!isPlanningCanvasWebLinkUrl(url)) return null;
  return new URL(url).hostname;
}

function previewText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function previewImageUrl(value: unknown): string | null {
  return typeof value === "string" && isPlanningCanvasWebLinkUrl(value) ? value : null;
}

/** False once the card has scrolled or panned out of the window; the player is then removed. */
function useInView(ref: React.RefObject<HTMLElement | null>, active: boolean, onLeave: () => void) {
  const leave = useRef(onLeave);
  leave.current = onLeave;
  useEffect(() => {
    const el = ref.current;
    if (!active || !el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => !entry.isIntersecting)) leave.current();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, active]);
}

function OpenLink({ url }: { url: string }) {
  return (
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      onPointerDown={stop}
      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-2 py-1 text-xs font-medium text-foreground hover:bg-accent"
    >
      <ExternalLink className="size-3" />
      Open
    </a>
  );
}

/**
 * A web link card. Any editor or agent can write `url` and `preview` through the ops route, so
 * the card trusts neither: the host shown is always the host of `url`, preview text is drawn as
 * text, and interactive embeds load only after a click inside a sandboxed frame.
 */
export const WebLinkNode = memo(function WebLinkNode({ data, nodeKey }: { data: PlanningCanvasWebLinkData; nodeKey?: string }) {
  const host = webLinkHost(data.url);
  const isDark = typeof document === "undefined" || document.documentElement.classList.contains("dark");
  const embed = host ? resolveWebLinkEmbed(data.url, isDark ? "dark" : "light") : null;
  const startSeconds = embed?.kind === "youtube" ? parseYouTubeStartSeconds(data.url) : null;
  const [playing, setPlaying] = useState(false);
  const boxRef = useRef<HTMLDivElement | null>(null);
  useInView(boxRef, playing && embed !== null && embed.kind !== "image", () => setPlaying(false));
  const preview = useWebLinkPreview(nodeKey, data);

  if (!host || !embed) {
    return (
      <RefCard label="Web link" icon={<Globe className="size-3.5" />}>
        <p className="text-sm text-muted-foreground">This link can't be shown</p>
      </RefCard>
    );
  }

  const title = previewText(data.preview?.title);
  const description = previewText(data.preview?.description);
  const previewImg = previewImageUrl(data.preview?.image);
  const isDedicatedEmbed = embed.kind !== "site";
  const cardIcon =
    embed.kind === "image" ? (
      <ImageIcon className="size-3.5" />
    ) : embed.isVideo ? (
      <Play className="size-3.5" />
    ) : (
      <Globe className="size-3.5" />
    );
  const frameTitle = title ? `${embed.label}: ${title}` : `${embed.label} embed`;

  return (
    <RefCard label={embed.label} icon={cardIcon}>
      <div className="flex min-w-0 items-center gap-2" data-weblink-host={host}>
        <span className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground" title={host}>
          {host}
        </span>
        {playing && embed.kind === "site" ? (
          <button
            type="button"
            onPointerDown={stop}
            onClick={() => setPlaying(false)}
            className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-2 py-1 text-xs font-medium text-muted-foreground hover:bg-accent hover:text-foreground"
            title="Close site embed"
          >
            <X className="size-3" />
            Close
          </button>
        ) : null}
        <OpenLink url={data.url} />
      </div>

      {embed.kind === "image" ? (
        <div className="relative min-h-0 flex-1 overflow-hidden rounded-lg bg-muted">
          <img
            src={embed.src}
            alt={title || host}
            referrerPolicy="no-referrer"
            loading="lazy"
            className="size-full object-contain"
          />
        </div>
      ) : embed.kind === "video" ? (
        <div ref={boxRef} className="relative min-h-0 flex-1 overflow-hidden rounded-lg bg-muted">
          {playing ? (
            <video
              src={embed.src}
              controls
              playsInline
              className="absolute inset-0 size-full object-contain bg-black"
            />
          ) : (
            <button
              type="button"
              onPointerDown={stop}
              onClick={() => setPlaying(true)}
              className="flex size-full flex-col items-center justify-center gap-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <Play className="size-6" />
              <span className="text-xs font-medium">{embed.action}</span>
            </button>
          )}
        </div>
      ) : isDedicatedEmbed ? (
        <div ref={boxRef} className="relative min-h-0 flex-1 overflow-hidden rounded-lg bg-muted">
          {playing ? (
            <iframe
              title={frameTitle}
              src={embed.src}
              sandbox="allow-scripts allow-same-origin allow-presentation allow-popups"
              allow="encrypted-media; picture-in-picture; fullscreen"
              referrerPolicy="strict-origin-when-cross-origin"
              loading="lazy"
              className="absolute inset-0 size-full border-0"
            />
          ) : (
            <button
              type="button"
              onPointerDown={stop}
              onClick={() => setPlaying(true)}
              className="flex size-full flex-col items-center justify-center gap-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              {embed.isVideo ? <Play className="size-6" /> : <Globe className="size-6" />}
              <span className="text-xs font-medium">{embed.action}</span>
              {startSeconds ? <span className="text-xs">from {formatYouTubeStart(startSeconds)}</span> : null}
            </button>
          )}
        </div>
      ) : playing ? (
        <div ref={boxRef} className="relative min-h-0 flex-1 overflow-hidden rounded-lg bg-muted">
          <iframe
            title={frameTitle}
            src={embed.src}
            sandbox="allow-scripts allow-same-origin allow-presentation allow-popups allow-forms"
            allow="encrypted-media; picture-in-picture; fullscreen"
            referrerPolicy="strict-origin-when-cross-origin"
            loading="lazy"
            className="absolute inset-0 size-full border-0 bg-background"
          />
        </div>
      ) : (
        <>
          <div className="flex min-w-0 items-center gap-2">
            <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={data.url}>
              {data.url}
            </p>
            <button
              type="button"
              onPointerDown={stop}
              onDoubleClick={stop}
              onClick={() => setPlaying(true)}
              className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border px-2 py-1 text-xs font-medium text-foreground hover:bg-accent"
            >
              <Globe className="size-3" />
              {embed.action}
            </button>
            {preview.canFetch ? <WebLinkPreviewButton pending={preview.pending} onClick={() => void preview.getPreview()} /> : null}
          </div>
          {preview.notice ? (
            <p role="status" data-testid="weblink-preview-notice" className="truncate text-xs text-muted-foreground" title={preview.notice}>
              {preview.notice}
            </p>
          ) : null}
          {previewImg ? (
            <div className="relative min-h-0 flex-1 overflow-hidden rounded-lg bg-muted">
              <img
                src={previewImg}
                alt={title || host}
                referrerPolicy="no-referrer"
                loading="lazy"
                className="size-full object-cover"
              />
            </div>
          ) : null}
        </>
      )}

      {title ? <p className="line-clamp-2 text-sm font-medium text-foreground">{title}</p> : null}
      {description && !isDedicatedEmbed && !playing ? (
        <p className="line-clamp-3 text-xs text-muted-foreground">{description}</p>
      ) : null}
    </RefCard>
  );
});
