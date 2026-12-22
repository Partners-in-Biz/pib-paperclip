import { hasProblem } from "./series.js";
import { withHelp } from "./help-page.js";
import { resolvePluginUiBase } from "@partnersinbiz/pib-plugin-kit/oauth-client";
import { clientScopeFromSearch, formatClientParam, parseClientParam, withClientParam, type ClientScope } from "@partnersinbiz/pib-plugin-kit/client-ref";
import { PLUGIN_ID } from "../platforms.js";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  useHostLocation,
  useHostNavigation,
  usePluginToast,
  type PluginActionFn,
  type PluginPageProps,
  type PluginSidebarProps,
} from "@paperclipai/plugin-sdk/ui";
import {
  Button,
  Calendar,
  ClientWorkspaceBar,
  EmptyState,
  FileText,
  GetStarted,
  Inbox,
  LayoutDashboard,
  LimitedClientPicker,
  Megaphone,
  Package,
  Page,
  PageFrame,
  PageMessage,
  Plug,
  Radio,
  Tabs,
  type TabItem,
  TrendingUp,
  AccessGate,
  errorText,
  readLimitedTo,
  tokens,
  useAccess,
  usePluginSetupStatus,
} from "@partnersinbiz/pib-plugin-ui";
import { useGroupedNav } from "@partnersinbiz/pib-plugin-ui";
import { useAccessMe, useSocialAction } from "./actions.js";
import { AccountsTab, PickerModal, SetupBanners } from "./accounts.js";
import { Composer } from "./composer.js";
import { chipStyle, platformLabel, Row, SmallButton, scopeParams } from "./parts.js";
import { CalendarView, PostDetail, PostsTab } from "./posts.js";
import { GrowthTab } from "./growth.js";
import { ModuleOffBanner, useModuleEnabled } from "./module.js";
import { RoutineSwitchOn, useWeeklyRoutine } from "./routine.js";
import { PreferencesSection } from "./preferences.js";
import { FeedsTab, InboxTab, MediaTab, OverviewTab, TemplatesTab } from "./tabs.js";
import type { Post, RunAction, Snapshot } from "./types.js";

const ACTION_KEYS = [
  "social.load",
  "social.clients",
  "social.create-post",
  "social.update-post",
  "social.get-post",
  "social.skipped-posts",
  "social.validate-post",
  "social.delete-post",
  "social.mark-posted",
  "social.attach",
  "social.detach",
  "social.review",
  "social.run-reviews-now",
  "social.back-to-draft",
  "social.approve",
  "social.approval-policy",
  "social.set-approval-policy",
  "social.set-approval-delegate",
  "social.approval-status",
  "social.request-client-approval",
  "social.record-client-approval",
  "social.schedule",
  "social.unschedule",
  "social.retry-post",
  "social.create-template",
  "social.oauth-start",
  "social.oauth-pending",
  "social.oauth-confirm",
  "social.connect-bluesky",
  "social.add-manual-account",
  "social.mark-destination-posted",
  "social.skip-destination",
  "social.disconnect-account",
  "social.delete-account",
  "social.update-account",
  "social.refresh-account",
  "social.tiktok-creator",
  "social.media-presign",
  "social.create-media-asset",
  "social.import-media",
  "social.create-rss-feed",
  "social.set-rss-active",
  "social.mark-inbox-read",
  "social.reply-inbox",
  "social.mark-inbox-replied",
  "social.request-inbox-draft",
  "social.activate-agent",
  "social.correct-triage",
  "social.growth-load",
  "social.growth-update-program",
  "social.hook-give-prepare",
  "social.get-cadence",
  "social.set-cadence",
  "social.growth-save-playbook",
  "social.growth-set-focus",
  "social.growth-approve-experiment",
  "social.growth-reject-experiment",
  "social.growth-abandon-experiment",
  "social.growth-decide-change",
  "social.growth-retire-question",
  "social.routine-report",
  "social.request-changes",
  "social.change-notes",
] as const;

/** Calls that do not change anything: no snapshot reload afterwards. */
const READ_ONLY = new Set(["social.load", "social.clients", "social.get-post", "social.skipped-posts", "social.validate-post", "social.approval-policy", "social.approval-status", "social.request-client-approval", "social.oauth-start", "social.oauth-pending", "social.media-presign", "social.tiktok-creator", "social.growth-load", "social.routine-report", "social.change-notes"]);

type TabId = "overview" | "posts" | "calendar" | "accounts" | "inbox" | "growth" | "media" | "feeds" | "templates";
const TAB_IDS: TabId[] = ["overview", "posts", "calendar", "accounts", "inbox", "growth", "media", "feeds", "templates"];

function useSocialActions(): Record<string, PluginActionFn> {
  const fns: Record<string, PluginActionFn> = {};
  // Fixed list, fixed order: the hooks run in the same order on every render.
  for (const key of ACTION_KEYS) fns[key] = useSocialAction(key);
  return fns;
}

function tabFrom(search: string, me = false): TabId {
  const value = new URLSearchParams(search).get("tab");
  const tab = value && (TAB_IDS as string[]).includes(value) ? (value as TabId) : "overview";
  // My Social has no company overview or Growth Lab: it opens on the posts.
  return me && (tab === "overview" || tab === "growth") ? "posts" : tab;
}

/** The page frame for a client workspace: the shared workspace bar replaces the page title. */
function WorkspaceFrame({ bar, picker, message, children }: { bar: ReactNode; picker?: ReactNode; message?: string; children: ReactNode }) {
  return (
    <PageFrame accent="social">
      {bar}
      {picker}
      <PageMessage message={message} />
      {children}
    </PageFrame>
  );
}

/** Whose socials the page shows: the company's own, or the signed-in user's. Clients open from the CRM. */
function SpaceSwitch({ me, linkProps }: { me: boolean; linkProps: ReturnType<typeof useHostNavigation>["linkProps"] }) {
  return (
    <Row>
      <a {...linkProps("/social")} style={{ textDecoration: "none" }}><SmallButton aria-pressed={!me} style={chipStyle(!me)}>Company</SmallButton></a>
      <a {...linkProps("/mysocial")} style={{ textDecoration: "none" }}><SmallButton aria-pressed={me} style={chipStyle(me)}>My Social</SmallButton></a>
    </Row>
  );
}

/** PiB's own social work and its clients' workspaces. */
export const SocialPage = withHelp(SocialPageMain);

function SocialPageMain(props: PluginPageProps) {
  return <GatedWorkspace {...props} space="company" />;
}

/** The signed-in user's own socials: the same workspace, filled from their personal rows only. */
export function MySocialPage(props: PluginPageProps) {
  return <GatedWorkspace {...props} space="me" />;
}

/** The page asks `access.me` first; closed shows the "no access" page (the guard still refuses every call). */
function GatedWorkspace(props: PluginPageProps & { space: "company" | "me" }) {
  const access = useAccess(useAccessMe(), props.context.companyId);
  return (
    <AccessGate state={access} kind="page" moduleName={props.space === "me" ? "My Social" : "Social"}>
      <SocialWorkspace {...props} />
    </AccessGate>
  );
}

function SocialWorkspace({ context, space }: PluginPageProps & { space: "company" | "me" }) {
  const me = space === "me";
  const basePath = me ? "/mysocial" : "/social";
  const fns = useSocialActions();
  const fnsRef = useRef(fns);
  fnsRef.current = fns;
  const toast = usePluginToast();
  const location = useHostLocation();
  const navigation = useHostNavigation();
  // ?client=company:<id> or contact:<id> is a client's workspace; none is PiB's own work.
  const scopeKey = useMemo(() => {
    if (me) return null;
    const scope = clientScopeFromSearch(location.search);
    return scope ? formatClientParam(scope) : null;
  }, [location.search, me]);
  const scope: ClientScope = useMemo(() => parseClientParam(scopeKey), [scopeKey]);
  const tab = tabFrom(location.search, me);
  // Setup's "Switch it on" link for the weekly routine (own page only).
  const wantsRoutineOn = !scopeKey && !me && new URLSearchParams(location.search).get("routine") === "on";
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [setupKey, setSetupKey] = useState(0);
  const [loadError, setLoadError] = useState("");
  const [message, setMessage] = useState("");
  const [composer, setComposer] = useState<{ post: Post | null } | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);
  const [pickerId, setPickerId] = useState<string | null>(null);
  const loadSeq = useRef(0);
  // Switched off in Setup: show the banner instead of loading (null = still checking, load as usual).
  const enabled = useModuleEnabled(context.companyId);
  const off = enabled === false;

  /** A path on this page that keeps the current scope. */
  const pagePath = useCallback((query: string) => withClientParam(`${basePath}${query ? `?${query}` : ""}`, scope), [scope, basePath]);

  const refresh = useCallback(async () => {
    const seq = ++loadSeq.current;
    const data = (await fnsRef.current["social.load"]!({
      uiBase: await resolvePluginUiBase(PLUGIN_ID, import.meta.url),
      client: scopeKey,
      space,
    })) as Snapshot;
    // Ignore a slow answer for a scope the page has already left.
    if (seq !== loadSeq.current) return;
    setSnapshot(data);
    setLoadError("");
  }, [scopeKey, space]);

  const notify = useCallback((title: string, tone: "success" | "error" | "info", body?: string) => {
    const id = toast({ title, body, tone, ttlMs: tone === "error" ? 9000 : 4000 });
    if (!id) setMessage(body ? `${title}: ${body}` : title);
  }, [toast]);

  const run: RunAction = useCallback(async (key, params, success) => {
    const fn = fnsRef.current[key];
    if (!fn) throw new Error(`Unknown action ${key}`);
    try {
      const result = await fn(params);
      // A rule the worker refused (e.g. too many running experiments) comes back as ok:false, not a thrown 502.
      const refused = (result as { ok?: unknown; error?: { message?: unknown } } | null)?.ok === false ? (result as { error?: { message?: unknown } }).error?.message : undefined;
      if (typeof refused === "string") throw new Error(refused);
      if (success) notify(success, "success");
      if (!READ_ONLY.has(key)) await refresh();
      return result;
    } catch (error) {
      notify("That did not work", "error", errorText(error));
      throw error;
    }
  }, [notify, refresh]);

  // A new scope is a different workspace: drop what the old one showed.
  useEffect(() => {
    setSnapshot(null);
    setLoadError("");
    setComposer(null);
    setDetailId(null);
  }, [scopeKey, space]);

  useEffect(() => {
    if (!context.companyId || off) return;
    refresh().catch((error: unknown) => setLoadError(errorText(error)));
  }, [context.companyId, refresh, off]);

  // Returning from the OAuth bridge: ?tab=accounts&connected=facebook or &picker=<id> (plus ?client= for a client workspace).
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const connected = params.get("connected");
    const picker = params.get("picker");
    if (connected) notify(`${platformLabel(connected)} connected`, "success");
    if (picker) setPickerId(picker);
    if (connected || picker) navigation.navigate(pagePath(`tab=${params.get("tab") ?? "accounts"}`), { replace: true });
  }, [location.search]);

  const setTab = (id: TabId) => navigation.navigate(pagePath(id === "overview" ? "" : `tab=${id}`), { replace: true });

  // A limited person (access stage B2) works in one of his clients' workspaces at a time: the load opens his first
  // when the page names none, and the address follows it, so the header, links and composer are that client's.
  const limitedTo = useMemo(() => (me ? null : readLimitedTo(snapshot?.limitedTo, snapshot?.clients)), [snapshot, me]);
  const openClient = (client: string) => navigation.navigate(withClientParam(basePath, parseClientParam(client)), { replace: !scopeKey });
  useEffect(() => {
    if (limitedTo && !scopeKey) openClient(limitedTo.client);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [limitedTo, scopeKey]);

  // Own page: "finish setting up" (the same checklist Setup shows) and the weekly routine's real state.
  const setup = usePluginSetupStatus(PLUGIN_ID, !scopeKey && !me && !off ? context.companyId : null, setupKey);
  const routineRef = !scopeKey && !me ? snapshot?.routine ?? null : null;
  const weekly = useWeeklyRoutine({
    routine: routineRef,
    report: (params) => fnsRef.current["social.routine-report"]!(params),
    onReported: () => setSetupKey((k) => k + 1),
  });
  const closeRoutinePrompt = () => navigation.navigate(basePath, { replace: true });

  const posts = snapshot?.posts ?? [];
  // A post the snapshot does not hold (archived, or past its newest 300) is read by id.
  const [fetched, setFetched] = useState<Post | null>(null);
  const listed = detailId ? posts.find((p) => p.id === detailId) ?? null : null;
  const detail = listed ?? (fetched && fetched.id === detailId ? fetched : null);
  useEffect(() => {
    // Right after a client switch the last scope's snapshot is still here.
    if (!detailId || listed || !snapshot || snapshot.scope !== scopeKey) return;
    let cancelled = false;
    const missing = () => {
      if (cancelled) return;
      setDetailId(null);
      notify("Post not found", "info", "It may have been deleted.");
    };
    fnsRef.current["social.get-post"]!({ postId: detailId, ...scopeParams(snapshot) })
      .then((result) => {
        const post = result as Post;
        if (cancelled) return;
        // Only this page's posts: a link must not open another client's post over this one's accounts.
        const here = me ? post.scope === "personal" : post.scope !== "personal" && post.client === snapshot.scope;
        if (here) setFetched(post);
        else missing();
      })
      .catch((error: unknown) => {
        // The worker's answer for a post that is gone, or that this person may not see. Anything else is a failed read.
        if (/not visible|not found/i.test(errorText(error))) return missing();
        if (cancelled) return;
        setDetailId(null);
        notify("The post could not load", "error", errorText(error));
      });
    return () => {
      cancelled = true;
    };
  }, [detailId, snapshot]);
  // A link to one post (?tab=posts&post=<id>, from Waiting on you): open it once the posts are in, then drop the param.
  useEffect(() => {
    const id = new URLSearchParams(location.search).get("post");
    // The posts must be this scope's: right after a client switch the last scope's are still here.
    if (!id || !snapshot || snapshot.scope !== scopeKey) return;
    setDetailId(id);
    navigation.navigate(pagePath("tab=posts"), { replace: true });
  }, [location.search, snapshot]);
  const newItems = snapshot?.inbox.filter((i) => i.status === "new").length ?? 0;
  const problems = (snapshot?.accounts ?? []).filter((a) => a.status === "needs_reconnect").length;
  const failedPosts = posts.filter(hasProblem).length;
  const tabLink = (id: string) => navigation.linkProps(pagePath(id === "overview" ? "" : `tab=${id}`));

  if (!context.companyId) return <Page title={me ? "My Social" : "Social"} description="Pick a company first." accent="social">{null}</Page>;

  const newPost = snapshot?.canPost === false ? null : <Button type="button" disabled={!snapshot} onClick={() => setComposer({ post: null })}>+ New post</Button>;
  const client = snapshot?.client ?? null;

  const body = off ? <ModuleOffBanner companyId={context.companyId} /> : loadError ? (
    <EmptyState
      tone="bad"
      title={scope ? "This client's workspace could not open" : "Social could not load"}
      description={loadError}
      action={scope ? <a {...navigation.linkProps("/social")} style={{ fontSize: 13, color: tokens.fg }}>Go to own work</a> : undefined}
    />
  ) : !snapshot ? <p style={{ margin: 0, fontSize: 13 }}>Loading…</p> : (
    <>
      {/* The overview shows the setup checklist (it covers the settings); other tabs keep the short banners. */}
      {tab === "overview" && !scope && !me ? <GetStarted status={setup} linkFor={(href) => ({ ...navigation.linkProps(href) })} moduleName="Social" /> : null}
      {tab !== "accounts" && (tab !== "overview" || scope || me || !setup) ? <SetupBanners snapshot={snapshot} /> : null}
      <Tabs
        tabs={[
          { id: "overview", label: "Overview", icon: LayoutDashboard },
          { id: "posts", label: "Posts", icon: Megaphone, count: snapshot.notScheduledDue72h || null, countTone: failedPosts ? "bad" : snapshot.notScheduledDue72h ? "warn" : undefined },
          { id: "calendar", label: "Calendar", icon: Calendar },
          { id: "accounts", label: "Accounts", icon: Plug, count: snapshot.accounts.length, countTone: problems ? "bad" : undefined },
          { id: "inbox", label: "Inbox", icon: Inbox, count: newItems || null, countTone: newItems ? "warn" : undefined },
          { id: "growth", label: "Growth", icon: TrendingUp },
          { id: "media", label: "Media", icon: Package, count: snapshot.media.length || null },
          { id: "feeds", label: "Feeds", icon: Radio, count: snapshot.feeds.length || null, countTone: snapshot.feeds.some((f) => f.lastError) ? "bad" : undefined },
          { id: "templates", label: "Templates", icon: FileText, count: snapshot.templates.length || null },
        ].filter((t) => !me || (t.id !== "overview" && t.id !== "growth")) as TabItem[]}
        active={tab}
        onChange={(id) => setTab(id as TabId)}
      />
      {tab === "overview" ? <OverviewTab snapshot={snapshot} posts={posts} run={run} onOpenPicker={setPickerId} onOpenPost={(p) => setDetailId(p.id)} tabLink={tabLink} /> : null}
      {tab === "overview" && !me && !scopeKey ? <PreferencesSection /> : null}
      {tab === "posts" ? <PostsTab posts={posts} snapshot={snapshot} run={run} onOpen={(p) => setDetailId(p.id)} onNew={() => setComposer({ post: null })} /> : null}
      {tab === "calendar" ? <CalendarView posts={posts} snapshot={snapshot} onOpen={(p) => setDetailId(p.id)} /> : null}
      {tab === "accounts" ? <AccountsTab snapshot={snapshot} companyId={context.companyId} run={run} /> : null}
      {tab === "inbox" ? <InboxTab snapshot={snapshot} run={run} /> : null}
      {tab === "growth" ? <GrowthTab snapshot={snapshot} run={run} /> : null}
      {tab === "media" ? <MediaTab snapshot={snapshot} run={run} /> : null}
      {tab === "feeds" ? <FeedsTab snapshot={snapshot} run={run} /> : null}
      {tab === "templates" ? <TemplatesTab snapshot={snapshot} run={run} /> : null}

      {composer ? (
        <Composer snapshot={snapshot} post={composer.post} run={run} onClose={() => setComposer(null)} />
      ) : null}
      {detail && !composer ? (
        <PostDetail post={detail} snapshot={snapshot} run={run} onClose={() => setDetailId(null)} onEdit={(p) => setComposer({ post: p })} />
      ) : null}
      {wantsRoutineOn ? (
        <RoutineSwitchOn
          routine={routineRef}
          info={weekly.info}
          report={(params) => fnsRef.current["social.routine-report"]!(params)}
          onClose={closeRoutinePrompt}
          onSwitched={(info) => {
            weekly.setInfo(info);
            setSetupKey((k) => k + 1);
            notify("Weekly plan switched on", "success", "Every Monday at 07:00 the Social agent drafts next week's posts for approval.");
            closeRoutinePrompt();
            refresh().catch(() => undefined);
          }}
        />
      ) : null}
      {pickerId ? (
        <PickerModal
          pickerId={pickerId}
          run={run}
          onClose={() => setPickerId(null)}
          onDone={(n, belongsTo) => {
            setPickerId(null);
            notify(`${n} account${n === 1 ? "" : "s"} connected`, "success", belongsTo ? `They belong to ${belongsTo}.` : undefined);
            refresh().catch(() => undefined);
          }}
        />
      ) : null}
    </>
  );

  if (scope) {
    return (
      <WorkspaceFrame
        message={message}
        bar={(
          <ClientWorkspaceBar
            client={{
              kind: scope.kind,
              id: scope.id,
              name: client?.name ?? (loadError ? "Unknown client" : off ? "Client" : "Loading…"),
              detail: client ? client.domain ?? client.email ?? null : null,
            }}
            active="social"
            linkProps={navigation.linkProps}
            ownPath={limitedTo ? null : "/social"}
            ownLabel="Own social"
            actions={off ? undefined : <Row>{newPost}</Row>}
          />
        )}
        picker={limitedTo && !off ? <LimitedClientPicker limitedTo={limitedTo} onPick={openClient} /> : null}
      >
        {body}
      </WorkspaceFrame>
    );
  }

  return (
    <Page
      title={me ? "My Social" : "Social"}
      description={me
        ? "Your own social accounts, posts and inbox. Only you can see them: they are separate from the company's and from every client's."
        : "This company's own social accounts and posts. Client social work lives in each client's workspace (open it from the CRM)."}
      message={message}
      accent="social"
      actions={off ? undefined : <Row><SpaceSwitch me={me} linkProps={navigation.linkProps} />{newPost}</Row>}
    >
      {body}
    </Page>
  );
}

export function SocialSidebar(props: PluginSidebarProps) {
  // Nothing while the access check loads, so the entry does not flash for a person without access.
  const access = useAccess(useAccessMe(), props.context.companyId);
  return (
    <AccessGate state={access} kind="sidebar">
      <SocialSidebarEntry {...props} />
    </AccessGate>
  );
}

function SocialSidebarEntry({ context }: PluginSidebarProps) {
  // Nothing when the company switched Social off; shown while the check runs.
  const enabled = useModuleEnabled(context.companyId);
  // The Cockpit's Clients / Marketing / Finance group shows this page instead (pib-plugin-ui NAV_GROUPS).
  const grouped = useGroupedNav("partnersinbiz.social", context.companyId);
  if (enabled === false || grouped !== false) return null;
  return (
    <SidebarNavLink to="/social" label="Social" icon={(
      <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8" />
        <polyline points="16 6 12 2 8 6" />
        <line x1="12" y1="2" x2="12" y2="15" />
      </svg>
    )} />
  );
}

function SidebarNavLink({ to, label, icon }: { to: string; label: string; icon: ReactNode }) {
  const hostNavigation = useHostNavigation();
  const location = useHostLocation();
  const href = hostNavigation.resolveHref(to);
  const isActive = location.pathname === href;
  return (
    <a
      {...hostNavigation.linkProps(to)}
      aria-current={isActive ? "page" : undefined}
      className={[
        "flex items-center gap-2.5 mx-2 rounded-lg px-2 py-1.5 text-(length:--text-compact) font-medium transition-colors",
        isActive ? "bg-sidebar-accent text-sidebar-accent-foreground" : "text-foreground/80 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
      ].join(" ")}
      style={{ textDecoration: "none" }}
    >
      <span aria-hidden="true" className="relative shrink-0">{icon}</span>
      <span className="flex-1 truncate">{label}</span>
    </a>
  );
}

/** Personal social accounts page (own work only). */
export { SocialPostCard } from "./PostCard.js";
