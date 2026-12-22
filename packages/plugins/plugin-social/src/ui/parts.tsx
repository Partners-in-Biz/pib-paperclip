import { useState, type CSSProperties, type ReactNode } from "react";
import { Button, CircleAlert, Icon, Info, Pill, Select, TriangleAlert, breakAnywhere, tokens, tone } from "@partnersinbiz/pib-plugin-ui";
import { PLATFORM_LABELS, isSocialPlatform } from "../platforms.js";
import { PLATFORM_LOGO } from "./platform-logos.js";
import { ACCOUNT_TONE, DEST_TONE, handWaitLabel, POST_TONE, toneOf } from "./series.js";
import { lacksDestination, NO_DESTINATION_LABEL } from "../readiness.js";
export { fmtDate, timeLabel, toLocalInput } from "./time.js";
import { fmtDate } from "./time.js";
import type { ClientOption, Snapshot } from "./types.js";

/** Swallow an error that run() already showed. */
export function ignore(): void {
  // intentionally empty
}

export function platformLabel(platform: string | null | undefined): string {
  return platform && isSocialPlatform(platform) ? PLATFORM_LABELS[platform] : platform ?? "—";
}


export function PostStatus({ post }: { post: { status: string; destinations?: unknown[]; problem?: string | null } }) {
  const { status, problem } = post;
  if (problem) return <Pill tone="bad" dot>{problem}</Pill>;
  // What a person still has to do says more than "publishing".
  const waiting = handWaitLabel(post);
  const stored = waiting
    ? <Pill tone={status === "failed" || status === "partially_published" ? "bad" : "warn"} dot style={{ whiteSpace: "normal", height: "auto", maxWidth: "100%", ...breakAnywhere }}>{waiting}</Pill>
    : <Pill tone={toneOf(POST_TONE, status)} dot>{status === "review" ? "in review" : status.replace(/_/g, " ")}</Pill>;
  if (!lacksDestination(post)) return stored;
  // A stored "scheduled" is never shown for a post with nowhere to go.
  return (
    <>
      {status === "scheduled" ? null : stored}
      <Pill tone="warn" dot>{NO_DESTINATION_LABEL}</Pill>
    </>
  );
}

/** A destination status in plain words. */
export function destinationLabel(status: string): string {
  return status === "awaiting_manual" ? "post by hand" : status.replace(/_/g, " ");
}

export function DestinationStatus({ status, problem }: { status: string; problem?: string | null }) {
  if (problem) return <Pill tone="bad" dot size="sm">private</Pill>;
  return <Pill tone={toneOf(DEST_TONE, status)} dot size="sm">{destinationLabel(status)}</Pill>;
}

export function AccountStatus({ status }: { status: string }) {
  const label = status === "needs_reconnect" ? "needs reconnect" : status;
  return <Pill tone={toneOf(ACCOUNT_TONE, status)} dot>{label}</Pill>;
}

/** The platform's logo on a white tile (the logos are drawn for a light background, whatever theme the page has). */
export function PlatformBadge({ platform, size = 28 }: { platform: string | null | undefined; size?: number }) {
  const logo = platform && isSocialPlatform(platform) ? PLATFORM_LOGO[platform] : null;
  const glyph = Math.round(size * 0.66);
  return (
    <span
      role="img"
      aria-label={platformLabel(platform)}
      title={platformLabel(platform)}
      style={{
        width: size,
        height: size,
        borderRadius: Math.round(size / 3.5),
        display: "inline-grid",
        placeItems: "center",
        flexShrink: 0,
        background: "#fff",
        boxShadow: `inset 0 0 0 1px ${tokens.border}`,
        color: logo?.color ?? "#4b5563",
        fontSize: Math.round(size * 0.4),
        fontWeight: 750,
        lineHeight: 1,
      }}
    >
      {logo
        ? <svg viewBox="0 0 24 24" width={glyph} height={glyph} fill="currentColor" aria-hidden="true" style={{ display: "block" }}><path d={logo.path} /></svg>
        : (platform ?? "").slice(0, 1).toUpperCase() || "?"}
    </span>
  );
}

export function Card({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  return (
    <div style={{ display: "grid", gap: 10, padding: 14, borderRadius: 12, border: `1px solid ${tokens.border}`, background: tokens.card, ...style }}>
      {children}
    </div>
  );
}

/** Selected / unselected look for a filter button. */
export function chipStyle(selected: boolean) {
  const a = tone("accent");
  return selected ? { background: a.soft, color: a.fg, borderColor: a.border } : undefined;
}

export function Muted({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  return <span style={{ fontSize: 12, color: tokens.muted, lineHeight: 1.5, ...style }}>{children}</span>;
}

export function Row({ children, style }: { children: ReactNode; style?: CSSProperties }) {
  return <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", ...style }}>{children}</div>;
}

export function SmallButton(props: Parameters<typeof Button>[0]) {
  return <Button type="button" variant="secondary" {...props} style={{ height: 28, fontSize: 12, padding: "0 10px", ...(props.style ?? {}) }} />;
}

export function Banner({ tone: t, title, children }: { tone: "warn" | "error" | "info"; title: string; children?: ReactNode }) {
  const colors = tone(t === "error" ? "bad" : t);
  const glyph = t === "error" ? CircleAlert : t === "warn" ? TriangleAlert : Info;
  return (
    <div role="status" style={{ display: "grid", gap: 6, padding: "12px 14px", borderRadius: 12, border: `1px solid ${colors.border}`, borderLeft: `3px solid ${colors.solid}`, background: `linear-gradient(90deg, ${colors.soft}, transparent 60%), ${tokens.card}`, minWidth: 0 }}>
      <strong style={{ fontSize: 13, display: "flex", alignItems: "center", gap: 8, color: tokens.fg }}><Icon icon={glyph} size={15} color={colors.solid} />{title}</strong>
      {children ? <div style={{ fontSize: 12, color: tokens.muted, lineHeight: 1.55 }}>{children}</div> : null}
    </div>
  );
}

export function Code({ children }: { children: ReactNode }) {
  return (
    <code style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 11.5, padding: "2px 6px", borderRadius: 6, background: tokens.secondary, overflowWrap: "anywhere" }}>
      {children}
    </code>
  );
}

/** Params that put a new record in the page's scope. */
export function scopeParams(snapshot: Pick<Snapshot, "scope" | "space">): { client: string | null; space?: "me" } {
  return snapshot.space === "me" ? { client: null, space: "me" } : { client: snapshot.scope };
}

/** "own work" or the client's name. */
export function scopeName(snapshot: Pick<Snapshot, "client"> & { space?: Snapshot["space"] }): string {
  if (snapshot.space === "me") return "you (My Social)";
  return snapshot.client?.name ?? "own work";
}

/** "Own work", then CRM companies, then contacts. Value "" is own work, otherwise "company:<id>" / "contact:<id>". */
export function BelongsToSelect({ clients, value, onChange, disabled }: {
  clients: ClientOption[];
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
}) {
  const companies = clients.filter((c) => c.kind === "company");
  const contacts = clients.filter((c) => c.kind === "contact");
  const known = value === "" || clients.some((c) => c.client === value);
  return (
    <Select value={value} onChange={(event) => onChange(event.target.value)} aria-label="Belongs to" disabled={disabled}>
      <option value="">Own work</option>
      {!known ? <option value={value}>Current client</option> : null}
      {companies.length ? (
        <optgroup label="Companies">
          {companies.map((c) => <option key={c.client} value={c.client}>{c.name}{c.domain ? ` · ${c.domain}` : ""}</option>)}
        </optgroup>
      ) : null}
      {contacts.length ? (
        <optgroup label="Contacts">
          {contacts.map((c) => <option key={c.client} value={c.client}>{c.name}{c.email ? ` · ${c.email}` : ""}</option>)}
        </optgroup>
      ) : null}
    </Select>
  );
}

/**
 * A saved account picture, until it fails to load. Platforms sign these links and let them expire (Facebook and
 * Instagram within weeks), so a saved link is never a promise of a picture. A new link is tried again.
 */
export function usePicture(url: string | null | undefined): { src: string | null; onError: () => void } {
  const [failed, setFailed] = useState<string | null>(null);
  return { src: url && url !== failed ? url : null, onError: () => setFailed(url ?? null) };
}

/** The account's picture, or the platform's logo when there is none or it no longer loads. */
export function Avatar({ url, platform, size = 28 }: { url: string | null | undefined; platform: string | null | undefined; size?: number }) {
  const { src, onError } = usePicture(url);
  if (!src) return <PlatformBadge platform={platform} size={size} />;
  return <img src={src} alt="" width={size} height={size} onError={onError} style={{ borderRadius: 999, objectFit: "cover", flexShrink: 0 }} referrerPolicy="origin" />;
}

export function ExternalLink({ href, children }: { href: string; children: ReactNode }) {
  return <a href={href} target="_blank" rel="noopener" style={{ color: tokens.fg, fontSize: 12, textDecoration: "underline", ...breakAnywhere }}>{children}</a>;
}
