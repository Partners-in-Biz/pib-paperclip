import {
  useEffect,
  useId,
  useRef,
  useState,
  type AnchorHTMLAttributes,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type FormEvent,
  type InputHTMLAttributes,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from "react";
import type { LucideIcon } from "lucide-react";
import { breakAnywhere, fluidColumns, font, mediaMatches, NARROW_QUERY, oneColumn, useIsNarrow, useMediaQuery, usePibBaseStyles } from "./base.js";
import { Icon, IconBadge } from "./icons.js";
import { Inbox } from "lucide-react";
import { PluginThemeProvider, accentVars, resolveAccent, useResolvedAccent, type AccentInput } from "./theme.js";
import { tokens, tone, type ToneInput } from "./tokens.js";
import { useUiContributions, type UiContribution } from "./nav.js";
import { HelpBannerSlot } from "./help-banner.js";
import { SEARCHABLE_SELECT_THRESHOLD, SearchableSelect, flattenOptions } from "./searchable-select.js";
import { unnamedClient, type LimitedTo } from "./limited-to.js";

export { readLimitedTo, unnamedClient, type LimitedClient, type LimitedClientNames, type LimitedTo } from "./limited-to.js";

export { SEARCHABLE_SELECT_THRESHOLD, filterOptions, flattenOptions } from "./searchable-select.js";

export { HELP_BANNER_TEXT } from "./help-banner.js";
export { HELP_FALLBACKS, HELP_PAGES, HELP_PLACEHOLDERS, fillHelp, helpBackTo, helpPageFor, helpTexts, helpTo, isHelpRequested, type HelpPageContent, type HelpVars } from "./help-content.js";
export { HelpView, ModuleHelp } from "./help.js";
export { breakAnywhere, fluidColumns, NARROW_QUERY, oneColumn, useIsNarrow, useMediaQuery, usePibBaseStyles };
export {
  MODULE_ACCENT_HUES,
  MODULE_KEYS,
  SERIES,
  TONE_NAMES,
  TONES,
  THEME_CSS,
  derivedColors,
  moduleKeyOf,
  seriesColor,
  tokens,
  tone,
  toneName,
  type AccentColors,
  type ModuleKey,
  type ToneColors,
  type ToneInput,
  type ToneName,
} from "./tokens.js";
export * from "./icons.js";
export {
  AccentContext,
  PluginThemeProvider,
  accentVars,
  moduleAccent,
  resolveAccent,
  useAccent,
  useResolvedAccent,
  type AccentInput,
  type ModuleAccent,
} from "./theme.js";
export * from "./charts.js";
export * from "./nav.js";
export * from "./url.js";
export * from "./getstarted.js";
export * from "./format.js";
export * from "./compact.js";
export { PreferencesPanel, PreferencesView, type PreferencesViewProps } from "./preferences.js";
export * from "./preferences-logic.js";
export * from "./richtext.js";
export * from "./module-state.js";
export * from "./access.js";
export * from "./refusal.js";
export * from "./entity-card-batcher.js";
export * from "./entity-canvas-card.js";
export * from "./display.js";

const focusRing: CSSProperties = {
  outline: "none",
  boxShadow: `0 0 0 2px ${tokens.bg}, 0 0 0 4px ${tokens.ring}`,
};

const fieldBase: CSSProperties = {
  height: 36,
  borderRadius: 8,
  border: `1px solid ${tokens.input}`,
  background: tokens.bg,
  color: tokens.fg,
  padding: "0 10px",
  fontSize: 13,
  fontFamily: "inherit",
  outline: "none",
  minWidth: 0,
  maxWidth: "100%",
  transition: "border-color 120ms ease, box-shadow 120ms ease",
};

/**
 * Horizontal scroller for tables, week grids and anything else wider than a phone. The page stays put;
 * only this box scrolls sideways.
 */
export function ScrollX({ children, style, label, minWidth }: {
  children: ReactNode;
  style?: CSSProperties;
  /** Accessible name; also makes the scroller focusable with the keyboard. */
  label?: string;
  /** Width the content keeps before it starts to scroll, e.g. `640`. */
  minWidth?: number | string;
}) {
  return (
    <div
      className="pib-scroll-x"
      role={label ? "region" : undefined}
      aria-label={label}
      tabIndex={label ? 0 : undefined}
      style={{ overflowX: "auto", overflowY: "hidden", maxWidth: "100%", minWidth: 0, WebkitOverflowScrolling: "touch", ...style }}
    >
      {minWidth !== undefined ? <div style={{ minWidth }}>{children}</div> : children}
    </div>
  );
}

/**
 * A grid with a fixed desktop template (e.g. a line editor `"3fr 70px 120px 150px auto"`) that turns into
 * `narrowColumns` equal columns on a phone. `spanFirst` gives the first child (say, the description) a full row there.
 */
export function ResponsiveGrid({ columns, narrowColumns = 1, spanFirst = false, gap = 10, alignItems, style, children }: {
  columns: string;
  narrowColumns?: number;
  spanFirst?: boolean;
  gap?: number;
  alignItems?: CSSProperties["alignItems"];
  style?: CSSProperties;
  children: ReactNode;
}) {
  usePibBaseStyles();
  const narrow = useIsNarrow();
  return (
    <div
      className={narrow && spanFirst ? "pib-span-first" : undefined}
      style={{ display: "grid", gridTemplateColumns: narrow ? `repeat(${narrowColumns}, minmax(0, 1fr))` : columns, gap, alignItems, minWidth: 0, ...style }}
    >
      {children}
    </div>
  );
}

/**
 * The page root every PiB plugin page uses (`Page` wraps it). Full width everywhere, like the Dashboard (the host already
 * pads the screen, so no extra padding or width cap here), one shrinkable grid column, and the shared base rules. `accent` gives the page its
 * module colour (see `PluginThemeProvider`).
 */
export function PageFrame({ children, style, accent }: { children: ReactNode; style?: CSSProperties; accent?: AccentInput }) {
  usePibBaseStyles();
  const narrow = useIsNarrow();
  const frame = (
    <main
      className="pib-ui"
      data-pib-accent={resolveAccent(accent)?.key ?? undefined}
      style={{
        fontFamily: font,
        color: tokens.fg,
        padding: narrow ? "4px 0 calc(24px + env(safe-area-inset-bottom, 0px))" : "0 0 24px",
        width: "100%",
        minWidth: 0,
        display: "grid",
        gridTemplateColumns: oneColumn,
        gap: narrow ? 16 : 22,
        ...accentVars(accent),
        ...style,
      }}
    >
      <HelpBannerSlot />
      {children}
    </main>
  );
  return accent ? <PluginThemeProvider accent={accent}>{frame}</PluginThemeProvider> : frame;
}

/** The status line a page shows under its header. `tone` tints it (e.g. `bad` for an error). */
export function PageMessage({ message, tone: t }: { message?: string; tone?: ToneInput }) {
  if (!message) return null;
  const colors = t ? tone(t) : null;
  return (
    <p
      role="status"
      style={{
        margin: 0,
        fontSize: 13,
        padding: "10px 14px",
        borderRadius: 10,
        border: `1px solid ${colors ? colors.border : tokens.border}`,
        background: colors ? colors.soft : tokens.secondary,
        color: colors ? colors.fg : tokens.secondaryFg,
        lineHeight: 1.45,
        overflowWrap: "anywhere",
      }}
    >
      {message}
    </p>
  );
}

export function Page({ title, description, children, message, messageTone, actions, accent, icon }: {
  title: string;
  description: string;
  children: ReactNode;
  message?: string;
  messageTone?: ToneInput;
  actions?: ReactNode;
  /** Module accent, e.g. `"billing"`: tints the header icon, active tabs and charts. */
  accent?: AccentInput;
  /** Header icon; defaults to the module's icon when `accent` is a module. */
  icon?: LucideIcon;
}) {
  return (
    <PageFrame accent={accent}>
      <PageHeader title={title} description={description} actions={actions} accent={accent} icon={icon} />
      <PageMessage message={message} tone={messageTone} />
      {children}
    </PageFrame>
  );
}

export function PageHeader({ title, description, actions, accent, icon }: {
  title: string;
  description: string;
  actions?: ReactNode;
  /** Module accent for the icon badge (falls back to the surrounding `PluginThemeProvider`). */
  accent?: AccentInput;
  /** Header icon; defaults to the accent module's icon. No accent and no icon: no badge. */
  icon?: LucideIcon;
}) {
  const narrow = useIsNarrow();
  const resolved = useResolvedAccent(accent);
  const glyph = icon ?? (resolved?.key ? resolved.icon : undefined);
  return (
    <header style={{ display: "flex", gap: narrow ? 12 : 16, alignItems: "flex-start", justifyContent: "space-between", flexWrap: "wrap", minWidth: 0 }}>
      <div style={{ display: "flex", gap: narrow ? 12 : 14, alignItems: "flex-start", minWidth: 0, flex: "1 1 320px", maxWidth: "100%" }}>
        {glyph ? <IconBadge icon={glyph} accent={resolved ?? undefined} size={narrow ? "md" : "lg"} style={{ marginTop: narrow ? 0 : 1 }} /> : null}
        <div style={{ display: "grid", gap: 5, minWidth: 0 }}>
          <h1 style={{ margin: 0, fontSize: narrow ? 22 : 24, fontWeight: 650, letterSpacing: "-0.025em", lineHeight: 1.2, overflowWrap: "anywhere" }}>{title}</h1>
          <p style={{ margin: 0, fontSize: 13, color: tokens.muted, lineHeight: 1.5, maxWidth: 640 }}>{description}</p>
        </div>
      </div>
      {actions ? <div style={{ display: "flex", gap: 8, flexWrap: "wrap", minWidth: 0, maxWidth: "100%" }}>{actions}</div> : null}
    </header>
  );
}

/** A card section with a small uppercase title. For a richer header (icon, subtitle, strip) use `SectionCard`. */
export function Section({ title, children, actions, icon }: { title: string; children: ReactNode; actions?: ReactNode; icon?: LucideIcon }) {
  const narrow = useIsNarrow();
  const accent = useResolvedAccent();
  return (
    <section style={{
      display: "grid",
      gridTemplateColumns: oneColumn,
      gap: 14,
      padding: narrow ? 14 : 18,
      borderRadius: 14,
      border: `1px solid ${tokens.border}`,
      background: tokens.card,
      boxShadow: "0 1px 2px color-mix(in oklab, black 4%, transparent)",
      minWidth: 0,
    }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" }}>
        <h2 style={{ margin: 0, fontSize: 12, fontWeight: 650, letterSpacing: "0.06em", textTransform: "uppercase", color: tokens.muted, display: "flex", alignItems: "center", gap: 8 }}>
          {icon ? <Icon icon={icon} size={14} color={accent?.solid ?? tokens.muted} /> : null}
          {title}
        </h2>
        {actions}
      </div>
      {children}
    </section>
  );
}

export interface TabItem {
  id: string;
  label: string;
  icon?: LucideIcon;
  /** A small count after the label; `countTone` colours it. */
  count?: number | null;
  countTone?: ToneInput;
}

/** CSS mask that fades the tab row's left and/or right edge (where more tabs are hidden). */
export function tabsEdgeMask(edges: { left: boolean; right: boolean }): string {
  const start = edges.left ? "transparent 0, #000 32px" : "#000 0";
  const end = edges.right ? "#000 calc(100% - 32px), transparent 100%" : "#000 100%";
  return `linear-gradient(to right, ${start}, ${end})`;
}

/**
 * A row of tabs. It never wraps: on a narrow screen it scrolls sideways (no visible scrollbar) and keeps
 * the selected tab in view. The selected tab is underlined in the page accent when there is one.
 */
export function Tabs({ tabs, active, onChange, accent }: {
  tabs: TabItem[];
  active: string;
  onChange: (id: string) => void;
  accent?: AccentInput;
}) {
  usePibBaseStyles();
  const resolved = useResolvedAccent(accent);
  const rowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const row = rowRef.current;
    const tab = row?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!row || !tab || row.scrollWidth <= row.clientWidth) return;
    const left = tab.offsetLeft - row.offsetLeft;
    if (left < row.scrollLeft) row.scrollLeft = Math.max(left - 16, 0);
    else if (left + tab.offsetWidth > row.scrollLeft + row.clientWidth) row.scrollLeft = left + tab.offsetWidth - row.clientWidth + 16;
  }, [active, tabs.length]);
  // Fade the edge that has more tabs behind it, so a phone user can see the row scrolls.
  const [edges, setEdges] = useState({ left: false, right: false });
  useEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    const update = () => {
      const next = { left: row.scrollLeft > 4, right: row.scrollLeft + row.clientWidth < row.scrollWidth - 4 };
      setEdges((prev) => (prev.left === next.left && prev.right === next.right ? prev : next));
    };
    update();
    row.addEventListener("scroll", update, { passive: true });
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    observer?.observe(row);
    return () => {
      row.removeEventListener("scroll", update);
      observer?.disconnect();
    };
  }, [tabs.length]);
  const mask = edges.left || edges.right ? tabsEdgeMask(edges) : undefined;
  const line = resolved?.solid ?? tokens.fg;
  return (
    <div
      ref={rowRef}
      role="tablist"
      className="pib-tabs"
      style={{
        display: "flex",
        flexWrap: "nowrap",
        gap: 2,
        // An inset line instead of a border: a scroll box would clip the selected tab's underline.
        boxShadow: `inset 0 -1px 0 ${tokens.border}`,
        overflowX: "auto",
        overflowY: "hidden",
        WebkitOverflowScrolling: "touch",
        overscrollBehaviorX: "contain",
        minWidth: 0,
        maxWidth: "100%",
        maskImage: mask,
        WebkitMaskImage: mask,
      }}
    >
      {tabs.map((tab) => {
        const selected = tab.id === active;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={selected}
            onClick={() => onChange(tab.id)}
            style={{
              appearance: "none",
              border: "none",
              background: "transparent",
              color: selected ? tokens.fg : tokens.muted,
              fontSize: 13,
              fontWeight: selected ? 600 : 500,
              padding: "9px 14px",
              cursor: "pointer",
              borderBottom: selected ? `2px solid ${line}` : "2px solid transparent",
              fontFamily: "inherit",
              transition: "color 120ms ease",
              borderRadius: "8px 8px 0 0",
              flexShrink: 0,
              whiteSpace: "nowrap",
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
            }}
          >
            {tab.icon ? <Icon icon={tab.icon} size={14} color={selected ? (resolved?.solid ?? "currentColor") : "currentColor"} /> : null}
            {tab.label}
            {tab.count !== undefined && tab.count !== null ? (
              <span style={{
                minWidth: 18,
                height: 18,
                padding: "0 5px",
                borderRadius: 999,
                fontSize: 11,
                fontWeight: 650,
                display: "inline-grid",
                placeItems: "center",
                fontVariantNumeric: "tabular-nums",
                background: tab.countTone ? tone(tab.countTone).soft : tokens.secondary,
                color: tab.countTone ? tone(tab.countTone).fg : tokens.secondaryFg,
              }}>{tab.count}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

/** The pages that make up a client's workspace, in tab order. */
export const CLIENT_WORKSPACE_TABS = [
  { id: "overview", label: "Overview", path: "/crm", pluginKey: "partnersinbiz.crm" },
  { id: "social", label: "Social", path: "/social", pluginKey: "partnersinbiz.social" },
  { id: "seo", label: "SEO", path: "/seo", pluginKey: "partnersinbiz.seo" },
  { id: "campaigns", label: "Campaigns", path: "/campaigns", pluginKey: "partnersinbiz.campaigns" },
  { id: "billing", label: "Billing", path: "/billing", pluginKey: "partnersinbiz.billing" },
] as const;

/** Workspace tabs whose plugin page is installed (all of them while that is unknown). */
export function installedWorkspaceTabs(contributions: UiContribution[] | null | undefined, active?: string) {
  if (!contributions) return [...CLIENT_WORKSPACE_TABS];
  return CLIENT_WORKSPACE_TABS.filter((tab) => tab.id === active || contributions.some((c) => c.pluginKey === tab.pluginKey && (c.slots ?? []).some((slot) => slot.type === "page")));
}

export type ClientWorkspaceTab = (typeof CLIENT_WORKSPACE_TABS)[number]["id"];

type LinkPropsFn = (to: string) => { href?: string; onClick: (event: ReactMouseEvent<HTMLAnchorElement>) => void };

/**
 * Header shown on every PiB plugin page while it works for a client
 * (`?client=company:<id>` or `?client=contact:<id>`). Each tab is a different
 * plugin's page, so the links carry the client param across plugins.
 * Pass the host's `useHostNavigation().linkProps`.
 */
export function ClientWorkspaceBar({ client, active, linkProps, ownPath, ownLabel, actions, companyId }: {
  client: { kind: "company" | "contact"; id: string; name: string; detail?: string | null };
  active: ClientWorkspaceTab;
  linkProps: LinkPropsFn;
  /**
   * Where the back link goes, e.g. `/social`. Defaults to the active tab's page without a client. `null` leaves the
   * back link out: a limited person (access stage B2) has no company-wide page to go back to.
   */
  ownPath?: string | null;
  /** Back link text; defaults to "All clients" on the CRM and "Our own <module>" elsewhere. */
  ownLabel?: string;
  actions?: ReactNode;
  /** The host's `companyId`, so the tabs show the plugins installed for this company. */
  companyId?: string | null;
}) {
  const workspaceAccent = useResolvedAccent();
  const param = encodeURIComponent(`${client.kind}:${client.id}`);
  const activePath = CLIENT_WORKSPACE_TABS.find((tab) => tab.id === active)?.path ?? "/crm";
  const own = ownPath === null ? null : linkProps(ownPath ?? (active === "overview" ? "/crm" : activePath));
  const contributions = useUiContributions(companyId);
  const tabs = installedWorkspaceTabs(contributions, active);
  const activeLabel = CLIENT_WORKSPACE_TABS.find((tab) => tab.id === active)?.label ?? "work";
  const backLabel = ownLabel ?? (active === "overview" ? "All clients" : `Our own ${activeLabel}`);
  const narrow = useIsNarrow();
  usePibBaseStyles();
  const initials = client.name.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]!.toUpperCase()).join("") || "?";
  return (
    <header style={{ display: "grid", gridTemplateColumns: oneColumn, gap: 14, minWidth: 0 }}>
      {own ? (
        <a {...own} style={{ fontSize: 12.5, color: tokens.muted, textDecoration: "none", width: "fit-content", minHeight: narrow ? 40 : 24, display: "inline-flex", alignItems: "center" }}>
          ← {backLabel}
        </a>
      ) : null}
      <div style={{ display: "flex", gap: 14, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" }}>
        <div style={{ display: "flex", gap: 12, alignItems: "center", minWidth: 0, flex: "1 1 260px" }}>
          <span aria-hidden="true" style={{ width: 40, height: 40, borderRadius: client.kind === "contact" ? 999 : 10, display: "grid", placeItems: "center", background: tokens.secondary, color: tokens.secondaryFg, fontWeight: 650, fontSize: 14, flexShrink: 0 }}>
            {initials}
          </span>
          <div style={{ minWidth: 0 }}>
            <h1 style={{ margin: 0, fontSize: 22, fontWeight: 650, letterSpacing: "-0.01em", color: tokens.fg, overflowWrap: "anywhere" }}>{client.name}</h1>
            <p style={{ margin: "2px 0 0", fontSize: 12.5, color: tokens.muted, overflowWrap: "anywhere" }}>
              {client.kind === "company" ? "Client company" : "Client contact"}{client.detail ? ` · ${client.detail}` : ""}
            </p>
          </div>
        </div>
        {actions ? <div style={{ display: "flex", gap: 8, flexWrap: "wrap", minWidth: 0, maxWidth: "100%" }}>{actions}</div> : null}
      </div>
      <nav
        aria-label="Client workspace"
        className="pib-tabs"
        style={{ display: "flex", flexWrap: "nowrap", gap: 2, boxShadow: `inset 0 -1px 0 ${tokens.border}`, overflowX: "auto", overflowY: "hidden", WebkitOverflowScrolling: "touch", minWidth: 0, maxWidth: "100%" }}
      >
        {tabs.map((tab) => {
          const selected = tab.id === active;
          const link = linkProps(`${tab.path}?client=${param}`);
          return (
            <a
              key={tab.id}
              {...link}
              aria-current={selected ? "page" : undefined}
              style={{
                color: selected ? tokens.fg : tokens.muted,
                fontSize: 13,
                fontWeight: selected ? 600 : 500,
                padding: "9px 14px",
                textDecoration: "none",
                whiteSpace: "nowrap",
                flexShrink: 0,
                display: "inline-flex",
                alignItems: "center",
                borderBottom: selected ? `2px solid ${workspaceAccent?.solid ?? tokens.fg}` : "2px solid transparent",
              }}
            >
              {tab.label}
            </a>
          );
        })}
      </nav>
    </header>
  );
}

/**
 * The client picker for a limited person (access stage B2, PAR-15212): he works on one of his own companies at a
 * time. Pass the page load's `limitedTo` read with `readLimitedTo`; render nothing when that is null. With one
 * company it names it; with more, a select that calls `onPick` with the chosen `company:<id>` / `contact:<id>`.
 */
export function LimitedClientPicker({ limitedTo, onPick, disabled }: { limitedTo: LimitedTo; onPick: (client: string) => void; disabled?: boolean }) {
  usePibBaseStyles();
  const id = useId();
  const current = limitedTo.clients.find((c) => c.client === limitedTo.client);
  const many = limitedTo.clients.length > 1;
  return (
    <section
      aria-label="Your companies"
      style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", justifyContent: "space-between", padding: "10px 14px", borderRadius: 12, background: tokens.secondary, minWidth: 0 }}
    >
      <p style={{ margin: 0, fontSize: 13, lineHeight: 1.45, color: tokens.muted, flex: "1 1 240px", minWidth: 0, overflowWrap: "anywhere" }}>
        {many ? "You work on your own companies, one at a time. Pick the one to open." : "You work on your own company only."}
      </p>
      {many ? (
        <div style={{ display: "flex", gap: 8, alignItems: "center", flex: "1 1 240px", maxWidth: "100%", minWidth: 0 }}>
          <label htmlFor={id} style={{ fontSize: 12, fontWeight: 500, color: tokens.muted, flexShrink: 0 }}>Company</label>
          <div style={{ flex: "1 1 auto", minWidth: 0 }}>
            <Select id={id} value={limitedTo.client} disabled={disabled} onChange={(event) => { if (event.target.value !== limitedTo.client) onPick(event.target.value); }}>
              {limitedTo.clients.map((c) => <option key={c.client} value={c.client}>{c.name}</option>)}
            </Select>
          </div>
        </div>
      ) : (
        <strong style={{ fontSize: 13, fontWeight: 600, color: tokens.fg, minWidth: 0, overflowWrap: "anywhere" }}>{current?.name ?? unnamedClient(limitedTo.client)}</strong>
      )}
    </section>
  );
}

export function Toolbar({ children, search, onSearchChange, searchPlaceholder = "Search…" }: {
  children?: ReactNode;
  search?: string;
  onSearchChange?: (value: string) => void;
  searchPlaceholder?: string;
}) {
  return (
    <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", justifyContent: "space-between", minWidth: 0 }}>
      {onSearchChange ? (
        <Input
          aria-label="Search"
          value={search ?? ""}
          onChange={(event) => onSearchChange(event.target.value)}
          placeholder={searchPlaceholder}
          style={{ minWidth: 0, flex: "1 1 220px" }}
        />
      ) : <div />}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", minWidth: 0, maxWidth: "100%" }}>{children}</div>
    </div>
  );
}

/**
 * Nothing to show yet. Shows an icon in a tinted square (the page accent, or `tone`), a title, an
 * optional line and an action. `compact` for use inside a card.
 */
export function EmptyState({ title, description, action, icon, tone: t, compact = false }: {
  title: string;
  description?: string;
  action?: ReactNode;
  icon?: LucideIcon;
  tone?: ToneInput;
  compact?: boolean;
}) {
  usePibBaseStyles();
  const accent = useResolvedAccent();
  const colors = t ? tone(t) : accent;
  const glyph = icon ?? (accent?.key ? accent.icon : Inbox);
  return (
    <div style={{
      display: "grid",
      gridTemplateColumns: oneColumn,
      gap: 10,
      placeItems: "center",
      textAlign: "center",
      padding: compact ? "24px 16px" : "44px 20px",
      borderRadius: 14,
      border: `1px dashed ${colors ? colors.border : tokens.border}`,
      background: colors ? `radial-gradient(120% 90% at 50% 0%, ${colors.soft}, transparent 70%), ${tokens.bg}` : tokens.bg,
    }}>
      <IconBadge icon={glyph} accent={colors ?? undefined} size={compact ? "md" : "lg"} />
      <div style={{ fontSize: 15, fontWeight: 600 }}>{title}</div>
      {description ? <p style={{ margin: 0, fontSize: 13, color: tokens.muted, maxWidth: 380, lineHeight: 1.5, overflowWrap: "anywhere" }}>{description}</p> : null}
      {action}
    </div>
  );
}

export function StatRow({ children }: { children: ReactNode }) {
  return (
    <div style={{ display: "grid", gridTemplateColumns: fluidColumns(140), gap: 12, minWidth: 0 }}>
      {children}
    </div>
  );
}

export function PipelineBoard({ columns }: {
  columns: Array<{ id: string; title: string; meta?: string; children: ReactNode }>;
}) {
  return (
    <div className="pib-scroll-x" style={{
      display: "grid",
      gridTemplateColumns: `repeat(${Math.max(columns.length, 1)}, minmax(190px, 1fr))`,
      gap: 12,
      overflowX: "auto",
      WebkitOverflowScrolling: "touch",
      maxWidth: "100%",
      minWidth: 0,
      paddingBottom: 4,
      scrollSnapType: "x proximity",
    }}>
      {columns.map((column) => (
        <div key={column.id} style={{
          display: "grid",
          gap: 10,
          alignContent: "start",
          minWidth: 190,
          scrollSnapAlign: "start",
          padding: 12,
          borderRadius: 14,
          border: `1px solid ${tokens.border}`,
          background: tokens.bg,
        }}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 8, alignItems: "baseline" }}>
            <strong style={{ fontSize: 12, letterSpacing: "0.04em", textTransform: "uppercase", color: tokens.muted }}>{column.title}</strong>
            {column.meta ? <span style={{ fontSize: 11, color: tokens.muted, fontVariantNumeric: "tabular-nums" }}>{column.meta}</span> : null}
          </div>
          <div style={{ display: "grid", gap: 8 }}>{column.children}</div>
        </div>
      ))}
    </div>
  );
}

export function PipelineCard({ title, subtitle, footer, onClick }: {
  title: string;
  subtitle?: string;
  footer?: ReactNode;
  onClick?: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        appearance: "none",
        textAlign: "left",
        display: "grid",
        gap: 5,
        width: "100%",
        padding: 12,
        borderRadius: 12,
        border: `1px solid ${tokens.border}`,
        background: tokens.card,
        color: tokens.fg,
        cursor: onClick ? "pointer" : "default",
        fontFamily: "inherit",
        transition: "border-color 120ms ease, box-shadow 120ms ease",
      }}
    >
      <div style={{ fontSize: 13, fontWeight: 600, overflowWrap: "anywhere" }}>{title}</div>
      {subtitle ? <div style={{ fontSize: 12, color: tokens.muted, overflowWrap: "anywhere" }}>{subtitle}</div> : null}
      {footer}
    </button>
  );
}

/** Open overlays (dialogs, sheets), shared by every PiB plugin bundle on the page; the last one is on top. */
function overlayStack(): string[] {
  const scope = globalThis as { __pibOverlayStack?: string[] };
  if (!scope.__pibOverlayStack) scope.__pibOverlayStack = [];
  return scope.__pibOverlayStack;
}

/**
 * Escape closes only the top overlay: a dialog opened over a sheet closes
 * first, and the sheet stays open until Escape is pressed again.
 */
export function useEscapeToClose(open: boolean, onClose: () => void, enabled = true): void {
  const id = useId();
  const latest = useRef({ onClose, enabled });
  latest.current = { onClose, enabled };
  useEffect(() => {
    if (!open) return;
    const stack = overlayStack();
    stack.push(id);
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== "Escape" || stack[stack.length - 1] !== id || !latest.current.enabled) return;
      event.stopPropagation();
      latest.current.onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      const at = stack.lastIndexOf(id);
      if (at >= 0) stack.splice(at, 1);
    };
  }, [open, id]);
}

export function Modal({ open, title, description, children, onClose, footer, width = 500 }: {
  open: boolean;
  title: string;
  description?: string;
  children: ReactNode;
  onClose: () => void;
  footer?: ReactNode;
  /** The panel's width in px on a wide screen; a phone always gets the full width. */
  width?: number;
}) {
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const narrow = useIsNarrow();
  usePibBaseStyles();

  useEscapeToClose(open, onClose);
  useEffect(() => {
    if (!open) return;
    // On a phone, focusing a field would pop the keyboard over half the sheet: focus the panel instead.
    if (mediaMatches(NARROW_QUERY)) panelRef.current?.focus({ preventScroll: true });
    else panelRef.current?.querySelector<HTMLElement>("input,select,textarea,button")?.focus();
  }, [open]);

  if (!open) return null;

  return (
    <div
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      style={{
        position: "fixed",
        inset: 0,
        // Stay above page chrome (bottom nav z-30, side panels z-40) but below host Radix dialogs/popovers (z-50),
        // so host dialogs like NewIssueDialog opened from inside a plugin Modal appear in front of it.
        zIndex: 45,
        background: "color-mix(in oklab, black 50%, transparent)",
        backdropFilter: "blur(2px)",
        display: "grid",
        // A phone gets a bottom sheet the width of the screen.
        placeItems: narrow ? "end stretch" : "center",
        padding: narrow ? "calc(8px + env(safe-area-inset-top, 0px)) 0 0" : 16,
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="pib-ui"
        style={{
          width: narrow ? "100%" : `min(${width}px, 100%)`,
          maxHeight: narrow ? "calc(100dvh - 8px - env(safe-area-inset-top, 0px))" : "90vh",
          overflowX: "hidden",
          overflowY: "auto",
          overscrollBehavior: "contain",
          WebkitOverflowScrolling: "touch",
          borderRadius: narrow ? "16px 16px 0 0" : 16,
          border: `1px solid ${tokens.border}`,
          borderBottom: narrow ? "none" : `1px solid ${tokens.border}`,
          background: tokens.card,
          color: tokens.fg,
          boxShadow: "0 24px 60px color-mix(in oklab, black 40%, transparent)",
          display: "grid",
          gridTemplateColumns: oneColumn,
          alignContent: "start",
          gap: 16,
          padding: narrow ? "16px 16px calc(16px + env(safe-area-inset-bottom, 0px))" : 20,
          fontFamily: font,
          outline: "none",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", gap: 12, alignItems: "flex-start" }}>
          <div style={{ display: "grid", gap: 4, minWidth: 0 }}>
            <h2 id={titleId} style={{ margin: 0, fontSize: 17, fontWeight: 650, letterSpacing: "-0.01em", overflowWrap: "anywhere" }}>{title}</h2>
            {description ? <p style={{ margin: 0, fontSize: 13, color: tokens.muted, lineHeight: 1.45 }}>{description}</p> : null}
          </div>
          <Button type="button" variant="secondary" onClick={onClose} aria-label="Close" style={{ minWidth: narrow ? 40 : 0, padding: "0 10px", flexShrink: 0 }}>×</Button>
        </div>
        <div style={{ display: "grid", gridTemplateColumns: oneColumn, gap: 14, minWidth: 0 }}>{children}</div>
        {footer ? <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, flexWrap: "wrap" }}>{footer}</div> : null}
      </div>
    </div>
  );
}

export interface TaskAssigneeOption {
  kind: "agent" | "user";
  id: string;
  name: string;
  detail?: string | null;
  status?: string | null;
}

/**
 * A "New task" dialog that looks and behaves like Paperclip's own (plugins
 * cannot open the host's dialog). Title and description arrive prefilled and
 * stay editable; the person picks who the task is for.
 */
export function NewTaskDialog({ open, prefix, heading = "New task", initialTitle, initialDescription, assignees, defaultAssignee, onClose, onCreate, note }: {
  open: boolean;
  /** Company issue prefix shown in the header chip, e.g. `PAR`. */
  prefix?: string | null;
  heading?: string;
  initialTitle: string;
  initialDescription: string;
  assignees: TaskAssigneeOption[];
  /** `agent:<id>` or `user:<id>`. */
  defaultAssignee?: string;
  onClose: () => void;
  onCreate: (task: { title: string; description: string; assigneeAgentId: string | null; assigneeUserId: string | null }) => Promise<void>;
  note?: ReactNode;
}) {
  const [title, setTitle] = useState(initialTitle);
  const [description, setDescription] = useState(initialDescription);
  const [assignee, setAssignee] = useState(defaultAssignee ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const panelRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const descriptionRef = useRef<HTMLTextAreaElement>(null);
  const narrow = useIsNarrow();
  usePibBaseStyles();

  useEffect(() => {
    if (!open) return;
    setTitle(initialTitle);
    setDescription(initialDescription);
    setAssignee(defaultAssignee ?? "");
    setError("");
    setBusy(false);
  }, [open, initialTitle, initialDescription, defaultAssignee]);

  useEscapeToClose(open, onClose, !busy);
  useEffect(() => {
    if (open) titleRef.current?.focus();
  }, [open]);

  useEffect(() => {
    const el = titleRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [title, open]);

  // On a phone the description grows with its text and the dialog body scrolls (no box inside a box).
  useEffect(() => {
    const el = descriptionRef.current;
    if (!el) return;
    if (!narrow) {
      el.style.height = "";
      return;
    }
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [description, open, narrow]);

  if (!open) return null;

  const [kind, id] = assignee.includes(":") ? (assignee.split(":", 2) as ["agent" | "user", string]) : [null, ""];
  const selected = assignees.find((a) => a.kind === kind && a.id === id) ?? null;
  const agents = assignees.filter((a) => a.kind === "agent");
  const people = assignees.filter((a) => a.kind === "user");

  async function submit() {
    if (!title.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      await onCreate({
        title: title.trim(),
        description,
        assigneeAgentId: kind === "agent" ? id : null,
        assigneeUserId: kind === "user" ? id : null,
      });
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }

  const bar: CSSProperties = { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap", padding: "10px 16px", flexShrink: 0 };
  const ghost: CSSProperties = { appearance: "none", border: "none", background: "transparent", color: tokens.muted, cursor: "pointer", fontFamily: "inherit", fontSize: 13, borderRadius: 6, padding: "4px 8px" };

  return (
    <div
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
      style={{ position: "fixed", inset: 0, zIndex: 45, background: "color-mix(in oklab, black 50%, transparent)", display: "grid", placeItems: narrow ? "stretch" : "start center", padding: narrow ? 0 : "10vh 16px 16px" }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={heading}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void submit();
          }
        }}
        className="pib-ui"
        style={narrow
          // A phone gets the whole screen, clear of the notch and the home indicator.
          ? { width: "100%", height: "100dvh", maxHeight: "100dvh", display: "flex", flexDirection: "column", background: tokens.bg, color: tokens.fg, fontFamily: font, overflow: "hidden", paddingTop: "env(safe-area-inset-top, 0px)" }
          : { width: "min(720px, 100%)", maxHeight: "80vh", display: "flex", flexDirection: "column", borderRadius: 12, border: `1px solid ${tokens.border}`, background: tokens.bg, color: tokens.fg, boxShadow: "0 24px 60px color-mix(in oklab, black 40%, transparent)", fontFamily: font, overflow: "hidden" }}
      >
        <div style={{ ...bar, borderBottom: `1px solid ${tokens.border}`, flexWrap: "nowrap" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: tokens.muted, minWidth: 0 }}>
            {prefix ? <span style={{ borderRadius: 4, background: tokens.secondary, padding: "2px 6px", fontSize: 12, fontWeight: 600, color: tokens.fg }}>{prefix}</span> : null}
            {prefix ? <span style={{ opacity: 0.6 }}>›</span> : null}
            <span>{heading}</span>
          </div>
          <button type="button" aria-label="Close" onClick={onClose} disabled={busy} style={{ ...ghost, fontSize: 18, lineHeight: 1, padding: "2px 8px", minWidth: narrow ? 40 : undefined, flexShrink: 0 }}>×</button>
        </div>
        <div style={{ minHeight: 0, flex: 1, overflowY: "auto", overscrollBehavior: "contain", WebkitOverflowScrolling: "touch" }}>
          <div style={{ padding: "16px 16px 8px" }}>
            <textarea
              ref={titleRef}
              value={title}
              rows={1}
              placeholder={initialTitle || initialDescription ? "Task title" : "Loading…"}
              disabled={busy}
              onChange={(event) => setTitle(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.metaKey && !event.ctrlKey) event.preventDefault();
              }}
              style={{ width: "100%", fontSize: 18, fontWeight: 600, background: "transparent", color: tokens.fg, border: "none", outline: "none", resize: "none", overflow: "hidden", fontFamily: "inherit", padding: 0 }}
            />
          </div>
          <div style={{ padding: "0 16px 8px", display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: tokens.muted, flexWrap: "wrap" }}>
            <span style={{ width: 24, textAlign: "center" }}>For</span>
            <Select
              aria-label="Assignee"
              value={assignee}
              disabled={busy}
              onChange={(event) => setAssignee(event.target.value)}
              style={{ height: 30, borderRadius: 6, border: `1px solid ${tokens.border}`, background: tokens.bg, color: selected ? tokens.fg : tokens.muted, fontSize: 13, padding: "0 8px", fontFamily: "inherit", maxWidth: narrow ? "100%" : 360, minWidth: 0, flex: narrow ? "1 1 200px" : undefined }}
            >
              <option value="">No assignee</option>
              {people.length ? (
                <optgroup label="People">
                  {people.map((p) => <option key={`user:${p.id}`} value={`user:${p.id}`}>{p.name}{p.detail ? ` · ${p.detail}` : ""}</option>)}
                </optgroup>
              ) : null}
              {agents.length ? (
                <optgroup label="Agents">
                  {agents.map((a) => <option key={`agent:${a.id}`} value={`agent:${a.id}`}>{a.name}{a.detail ? ` · ${a.detail}` : ""}{a.status === "paused" ? " (paused)" : ""}</option>)}
                </optgroup>
              ) : null}
            </Select>
          </div>
          {selected?.kind === "agent" && selected.status === "paused" ? (
            <div style={{ margin: "0 16px 8px", fontSize: 12.5, borderRadius: 6, padding: "8px 10px", border: "1px solid color-mix(in oklab, orange 45%, transparent)", background: "color-mix(in oklab, orange 10%, transparent)" }}>
              <strong>{selected.name}</strong> is paused and will not start on this task until it is resumed.
            </div>
          ) : null}
          {!assignee ? (
            <div style={{ margin: "0 16px 8px", fontSize: 12.5, color: tokens.muted }}>Without an assignee the task is parked in Backlog.</div>
          ) : null}
          {note ? <div style={{ margin: "0 16px 8px", fontSize: 12.5, color: tokens.muted }}>{note}</div> : null}
          <div style={{ padding: "4px 16px 16px" }}>
            <textarea
              ref={descriptionRef}
              value={description}
              placeholder="Add description..."
              disabled={busy}
              onChange={(event) => setDescription(event.target.value)}
              style={{ width: "100%", minHeight: narrow ? 180 : 260, fontSize: 13, lineHeight: 1.55, background: "transparent", color: tokens.muted, border: "none", outline: "none", resize: "vertical", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", padding: 0 }}
            />
          </div>
        </div>
        <div style={{ ...bar, borderTop: `1px solid ${tokens.border}`, paddingBottom: narrow ? "calc(10px + env(safe-area-inset-bottom, 0px))" : 10 }}>
          <button
            type="button"
            style={ghost}
            disabled={busy || (title === initialTitle && description === initialDescription)}
            onClick={() => {
              setTitle(initialTitle);
              setDescription(initialDescription);
            }}
          >
            Reset to template
          </button>
          <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap", justifyContent: "flex-end", minWidth: 0, marginLeft: "auto" }}>
            {error ? <span style={{ fontSize: 12, color: tokens.destructive, overflowWrap: "anywhere" }}>{error}</span> : null}
            <Button type="button" disabled={!title.trim() || busy} aria-busy={busy} onClick={() => void submit()} style={{ minWidth: 136 }}>
              {busy ? "Creating..." : "Create Task"}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function Sheet({ open, title, children, onClose }: {
  open: boolean;
  title: string;
  children: ReactNode;
  onClose: () => void;
}) {
  const narrow = useIsNarrow();
  usePibBaseStyles();
  useEscapeToClose(open, onClose);

  if (!open) return null;

  return (
    <div
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 44,
        background: "color-mix(in oklab, black 40%, transparent)",
        backdropFilter: "blur(2px)",
        display: "flex",
        justifyContent: "flex-end",
      }}
    >
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="pib-ui"
        style={{
          // A phone gets the whole screen, clear of the notch and the home indicator.
          width: narrow ? "100%" : "min(440px, 100%)",
          height: "100%",
          maxHeight: "100dvh",
          background: tokens.card,
          borderLeft: narrow ? "none" : `1px solid ${tokens.border}`,
          color: tokens.fg,
          padding: narrow
            ? "calc(14px + env(safe-area-inset-top, 0px)) 16px calc(20px + env(safe-area-inset-bottom, 0px))"
            : 20,
          display: "grid",
          gridTemplateColumns: oneColumn,
          gap: 16,
          alignContent: "start",
          overflowX: "hidden",
          overflowY: "auto",
          overscrollBehavior: "contain",
          WebkitOverflowScrolling: "touch",
          fontFamily: font,
          boxShadow: "-12px 0 40px color-mix(in oklab, black 20%, transparent)",
        }}
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
          <h2 style={{ margin: 0, fontSize: 17, fontWeight: 650, letterSpacing: "-0.01em", minWidth: 0, overflowWrap: "anywhere" }}>{title}</h2>
          <Button type="button" variant="secondary" onClick={onClose} aria-label="Close" style={{ minWidth: narrow ? 40 : 0, padding: "0 10px", flexShrink: 0 }}>×</Button>
        </div>
        {children}
      </aside>
    </div>
  );
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="pib-field" style={{ display: "grid", gridTemplateColumns: oneColumn, gap: 6, fontSize: 12, color: tokens.muted, fontWeight: 500, minWidth: 0 }}>
      <span>{label}</span>
      {children}
    </label>
  );
}

export function List({ children, empty }: { children: ReactNode; empty: string }) {
  const items = Array.isArray(children) ? children.filter(Boolean) : [children].filter(Boolean);
  if (items.length === 0) {
    return <p style={{ margin: 0, fontSize: 13, color: tokens.muted }}>{empty}</p>;
  }
  return (
    <ul style={{ margin: 0, padding: 0, listStyle: "none", display: "grid", gridTemplateColumns: oneColumn, gap: 6, minWidth: 0 }}>
      {children}
    </ul>
  );
}

export function ListItem({ children }: { children: ReactNode }) {
  return (
    <li style={{
      fontSize: 13,
      lineHeight: 1.45,
      minWidth: 0,
      overflowWrap: "anywhere",
      padding: "9px 12px",
      borderRadius: 10,
      background: tokens.secondary,
      color: tokens.fg,
    }}>
      {children}
    </li>
  );
}

export function Form({ onSubmit, children }: { onSubmit: (event: FormEvent) => void; children: ReactNode }) {
  return (
    <form
      onSubmit={onSubmit}
      style={{ display: "grid", gridTemplateColumns: oneColumn, gap: 14, minWidth: 0 }}
    >
      {children}
    </form>
  );
}

export function Input(props: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      {...props}
      onFocus={(event) => {
        event.currentTarget.style.boxShadow = focusRing.boxShadow as string;
        props.onFocus?.(event);
      }}
      onBlur={(event) => {
        event.currentTarget.style.boxShadow = "none";
        props.onBlur?.(event);
      }}
      style={{ ...fieldBase, width: "100%", minWidth: 0, ...((props.style as CSSProperties) ?? {}) }}
    />
  );
}

/**
 * A native select for short lists. With more than SEARCHABLE_SELECT_THRESHOLD options it becomes a
 * searchable list (search box on top) with the same props and `onChange(event.target.value)`.
 */
export function Select(props: SelectHTMLAttributes<HTMLSelectElement>) {
  usePibBaseStyles();
  const options = props.multiple || (props.size ?? 0) > 1 ? null : flattenOptions(props.children);
  if (options && options.length > SEARCHABLE_SELECT_THRESHOLD) {
    return <SearchableSelect {...props} options={options} base={fieldBase} focusRing={focusRing} />;
  }
  return (
    <select
      {...props}
      onFocus={(event) => {
        event.currentTarget.style.boxShadow = focusRing.boxShadow as string;
        props.onFocus?.(event);
      }}
      onBlur={(event) => {
        event.currentTarget.style.boxShadow = "none";
        props.onBlur?.(event);
      }}
      className={["pib-select", props.className].filter(Boolean).join(" ")}
      // Width comes from the base styles: full width inside a Field or label, natural width in a toolbar row.
      style={{ ...fieldBase, minWidth: 0, ...((props.style as CSSProperties) ?? {}) }}
    />
  );
}

export function TextArea(props: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      {...props}
      onFocus={(event) => {
        event.currentTarget.style.boxShadow = focusRing.boxShadow as string;
        props.onFocus?.(event);
      }}
      onBlur={(event) => {
        event.currentTarget.style.boxShadow = "none";
        props.onBlur?.(event);
      }}
      style={{
        ...fieldBase,
        height: "auto",
        minHeight: 76,
        padding: 10,
        resize: "vertical",
        width: "100%",
        minWidth: 0,
        ...((props.style as CSSProperties) ?? {}),
      }}
    />
  );
}

/** What the host's New Task popup takes (`useHostNewIssue().open`, plugin SDK). Kept structural so this kit needs no SDK import. */
export interface HandoffIssueDefaults {
  title?: string;
  description?: string;
  projectId?: string;
  assigneeAgentId?: string;
  priority?: string;
  parentId?: string;
}
export interface HandoffCreatedIssue {
  id: string;
  identifier: string | null;
  title: string;
  projectId: string | null;
  assigneeAgentId: string | null;
}
export interface HandoffNewIssue {
  open(defaults?: HandoffIssueDefaults): Promise<HandoffCreatedIssue | null>;
}

/**
 * Give to agent (PAR-8132): asks the module for the prefill, opens the host's New Task popup with it, and, when the
 * person created the task, has the module record the link. Pass `useHostNewIssue()` as `newIssue`. The module's worker
 * builds the text (buildHandoffDescription in the plugin kit) and re-checks the client on `record`.
 */
export function GiveToAgentButton({ newIssue, prepare, record, onDone, onError, label = "Give to agent", variant = "secondary", disabled, style }: {
  newIssue: HandoffNewIssue;
  prepare: () => Promise<HandoffIssueDefaults>;
  record: (issue: HandoffCreatedIssue) => Promise<{ message?: string | null; warning?: string | null } | void>;
  onDone?: (out: { issue: HandoffCreatedIssue; message: string; warning: string | null }) => void;
  onError?: (message: string) => void;
  label?: string;
  variant?: "primary" | "secondary";
  disabled?: boolean;
  style?: CSSProperties;
}) {
  const [busy, setBusy] = useState(false);
  async function give() {
    setBusy(true);
    try {
      const defaults = await prepare();
      const issue = await newIssue.open(defaults);
      if (!issue) return;
      const out = (await record(issue)) || {};
      const name = issue.identifier ?? issue.title;
      onDone?.({ issue, message: out.message ?? `${name} created.`, warning: out.warning ?? null });
    } catch (error) {
      onError?.(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }
  return <Button type="button" variant={variant} style={style} disabled={disabled || busy} onClick={() => void give()}>{busy ? "Opening…" : label}</Button>;
}

export function Button({ variant = "primary", ...props }: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary";
}) {
  const styles: CSSProperties = variant === "primary"
    ? { background: tokens.primary, color: tokens.primaryFg, border: "1px solid transparent" }
    : { background: tokens.secondary, color: tokens.secondaryFg, border: `1px solid ${tokens.border}` };
  return (
    <button
      {...props}
      onFocus={(event) => {
        event.currentTarget.style.boxShadow = focusRing.boxShadow as string;
        props.onFocus?.(event);
      }}
      onBlur={(event) => {
        event.currentTarget.style.boxShadow = "none";
        props.onBlur?.(event);
      }}
      onMouseEnter={(event) => {
        if (!props.disabled) event.currentTarget.style.filter = "brightness(0.97)";
        props.onMouseEnter?.(event);
      }}
      onMouseLeave={(event) => {
        event.currentTarget.style.filter = "none";
        props.onMouseLeave?.(event);
      }}
      style={{
        height: 36,
        borderRadius: 9,
        padding: "0 14px",
        fontSize: 13,
        fontWeight: 600,
        fontFamily: "inherit",
        cursor: props.disabled ? "not-allowed" : "pointer",
        opacity: props.disabled ? 0.55 : 1,
        transition: "filter 120ms ease, box-shadow 120ms ease",
        ...styles,
        ...((props.style as CSSProperties) ?? {}),
      }}
    />
  );
}

/** A link that looks like a `Button` (same height, radius and weight). Spread `nav.linkProps(path)` into it. */
export function ButtonLink({ variant = "secondary", ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & {
  variant?: "primary" | "secondary";
}) {
  const styles: CSSProperties = variant === "primary"
    ? { background: tokens.primary, color: tokens.primaryFg, border: "1px solid transparent" }
    : { background: tokens.secondary, color: tokens.secondaryFg, border: `1px solid ${tokens.border}` };
  return (
    <a
      {...props}
      onFocus={(event) => {
        event.currentTarget.style.boxShadow = focusRing.boxShadow as string;
        props.onFocus?.(event);
      }}
      onBlur={(event) => {
        event.currentTarget.style.boxShadow = "none";
        props.onBlur?.(event);
      }}
      onMouseEnter={(event) => {
        event.currentTarget.style.filter = "brightness(0.97)";
        props.onMouseEnter?.(event);
      }}
      onMouseLeave={(event) => {
        event.currentTarget.style.filter = "none";
        props.onMouseLeave?.(event);
      }}
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        // Border inside the 36px, as a <button> has it, so the link is exactly as tall as the buttons beside it.
        boxSizing: "border-box",
        lineHeight: 1,
        height: 36,
        borderRadius: 9,
        padding: "0 14px",
        fontSize: 13,
        fontWeight: 600,
        fontFamily: "inherit",
        textDecoration: "none",
        whiteSpace: "nowrap",
        cursor: "pointer",
        transition: "filter 120ms ease, box-shadow 120ms ease",
        ...styles,
        ...((props.style as CSSProperties) ?? {}),
      }}
    />
  );
}

/**
 * A readable message for anything an action or fetch threw. The host sends a
 * failed plugin action back as a plain `{ code, message }` object, not an
 * Error, so read `message` (or `error`) from plain objects and strings too.
 */
export function errorText(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error.trim()) return error.trim();
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    for (const key of ["message", "error"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return value.trim();
      if (value && typeof value === "object" && typeof (value as Record<string, unknown>).message === "string") return String((value as Record<string, unknown>).message);
    }
  }
  return "Request failed";
}

// A non-breaking space keeps "R" and the amount together when a tile wraps.
const MONEY_SYMBOLS: Record<string, string> = { ZAR: "R\u00A0", USD: "$", EUR: "€", GBP: "£" };

/**
 * Money as every PiB page, invoice and payslip shows it: `R 12,345.67`
 * (symbol, comma thousands, dot decimals), whatever the browser's language.
 */
export function formatMoney(minor: number, currency = "ZAR", decimals = 2): string {
  if (!Number.isFinite(minor)) return "–";
  const value = Math.abs(minor) / 100;
  const text = value.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
  const symbol = MONEY_SYMBOLS[currency.toUpperCase()] ?? `${currency.toUpperCase()} `;
  return `${minor < 0 ? "-" : ""}${symbol}${text}`;
}

/** Whole amounts for tiles and charts, e.g. `R 1,500`. */
export function formatMinor(amount: number, currency: string): string {
  return formatMoney(amount, currency, 0);
}
