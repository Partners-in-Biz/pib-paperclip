import { useEffect, useState } from "react";
import { oauthOriginMismatch, rememberOAuthStart } from "@partnersinbiz/pib-plugin-kit/oauth-client";
import { Button, EmptyState, Field, Input, Modal, Plug, SectionCard, StatusDot, fluidColumns, tokens, tone } from "@partnersinbiz/pib-plugin-ui";
import { COMPLETE_ROUTE_PATH, PLUGIN_ID, type SocialPlatform } from "../platforms.js";
import { AccountStatus, Avatar, Banner, BelongsToSelect, Card, Code, fmtDate, ignore, Muted, PlatformBadge, platformLabel, Row, scopeName, scopeParams, SmallButton } from "./parts.js";
import { ACCOUNT_TONE, toneOf } from "./series.js";
import type { Account, ClientOption, RunAction, Snapshot } from "./types.js";

function expectedRedirect(snapshot: Snapshot): string {
  return snapshot.config.redirectUri ?? `${typeof window !== "undefined" ? window.location.origin : ""}/_plugins/<plugin installation id>/ui/oauth-callback.html`;
}

export function SetupBanners({ snapshot }: { snapshot: Snapshot }) {
  const c = snapshot.config;
  const redirect = expectedRedirect(snapshot);
  if (!c.saved) {
    return (
      <Banner tone="error" title="Social settings are not saved for this company">
        Open Settings → Plugins → Social, fill in the public base URL and the token encryption key, then Save. Scheduled jobs cannot act for this company until the settings are saved.
        Register this redirect URI with every provider: <Code>{redirect}</Code>
      </Banner>
    );
  }
  const wrongOrigin = typeof window !== "undefined" ? oauthOriginMismatch(c.redirectUri, window.location.origin, "accounts") : null;
  return (
    <>
      {wrongOrigin ? (
        <Banner tone="error" title="Connecting accounts only works on the public address">
          {wrongOrigin}
        </Banner>
      ) : null}
      {c.publicBaseUrlError ? (
        <Banner tone="error" title="Public base URL is missing or invalid">
          {c.publicBaseUrlError} Once it is set, the redirect URI to register with every provider is <Code>{redirect}</Code>.
        </Banner>
      ) : null}
      {!c.encryptionKey ? (
        <Banner tone="error" title="Token encryption key is not set">
          Add a long random value as the token encryption key in the Social settings. Accounts cannot be connected without it.
        </Banner>
      ) : null}
    </>
  );
}

export function tokenLine(account: Pick<Account, "tokenExpiresAt" | "autoRenews">, timezone: Parameters<typeof fmtDate>[1]): string {
  if (!account.tokenExpiresAt) return "Token does not expire";
  // With the time: an X token lasts two hours, so a bare date never seems to change.
  const until = fmtDate(account.tokenExpiresAt, timezone);
  return account.autoRenews ? `Renews automatically · current token until ${until}` : `Token expires ${until}`;
}

export async function startConnect(
  run: RunAction,
  companyId: string,
  platform: SocialPlatform,
  extra: Record<string, unknown> = {},
): Promise<void> {
  const result = (await run("social.oauth-start", { platform, ...extra })) as { authorizeUrl?: string; state?: string; label?: string; redirectUri?: string } | undefined;
  if (!result?.authorizeUrl || !result.state) throw new Error("The connection could not start");
  // The sign-in can only finish on the redirect URI's own address (localStorage and the session cookie are per origin).
  const wrongOrigin = oauthOriginMismatch(result.redirectUri, window.location.origin, result.label ?? platformLabel(platform));
  if (wrongOrigin) throw new Error(wrongOrigin);
  rememberOAuthStart(result.state, {
    companyId,
    completeUrl: COMPLETE_ROUTE_PATH,
    // Includes ?client= in a client workspace, so a failed connection lands back there.
    returnTo: window.location.href,
    label: result.label ?? platformLabel(platform),
  });
  window.location.assign(result.authorizeUrl);
}

export function PickerModal({ pickerId, run, onClose, onDone }: {
  pickerId: string;
  run: RunAction;
  onClose: () => void;
  onDone: (connected: number, belongsTo: string | null) => void;
}) {
  const [data, setData] = useState<{
    label: string;
    belongsTo: string;
    options: Array<{
      key: string;
      platform: string;
      kind: string;
      displayName: string;
      handle: string | null;
      avatarUrl: string | null;
      alreadyConnected: boolean;
      belongsElsewhere: string | null;
      detail: string | null;
    }>;
  } | null>(null);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    run("social.oauth-pending", { pickerId })
      .then((res) => {
        if (cancelled) return;
        const value = res as typeof data;
        setData(value);
        // Pre-tick accounts already connected here; never pre-tick one that would move from elsewhere.
        setSelected(new Set((value?.options ?? []).filter((o) => o.alreadyConnected && !o.belongsElsewhere).map((o) => o.key)));
      })
      .catch((e: unknown) => !cancelled && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      cancelled = true;
    };
  }, [pickerId]);

  const toggle = (key: string) => setSelected((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    return next;
  });

  return (
    <Modal
      open
      title={data ? `Choose ${data.label} accounts` : "Choose accounts"}
      description="Each account you pick is added separately with its own token. Already connected accounts are refreshed."
      onClose={onClose}
      footer={(
        <>
          <Button type="button" variant="secondary" onClick={onClose}>Cancel</Button>
          <Button
            type="button"
            disabled={busy || selected.size === 0}
            onClick={async () => {
              setBusy(true);
              try {
                const res = (await run("social.oauth-confirm", { pickerId, selections: [...selected] })) as { connected?: number; belongsTo?: string };
                onDone(res?.connected ?? selected.size, res?.belongsTo ?? data?.belongsTo ?? null);
              } catch (e) {
                setError(e instanceof Error ? e.message : String(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "Adding…" : `Add ${selected.size || ""} account${selected.size === 1 ? "" : "s"}`}
          </Button>
        </>
      )}
    >
      {error ? <Banner tone="error" title="Could not load the choices">{error}</Banner> : null}
      {!data && !error ? <Muted>Loading…</Muted> : null}
      {data ? (
        <>
          <div style={{ display: "grid", gap: 6, maxHeight: 320, overflow: "auto" }}>
            {data.options.map((option) => (
              <label key={option.key} style={{ display: "flex", gap: 10, alignItems: "center", padding: "8px 10px", borderRadius: 10, border: `1px solid ${tokens.border}`, cursor: "pointer" }}>
                <input type="checkbox" checked={selected.has(option.key)} onChange={() => toggle(option.key)} />
                <Avatar url={option.avatarUrl} label={option.displayName} />
                <span style={{ display: "grid", gap: 2, minWidth: 0 }}>
                  <strong style={{ fontSize: 13 }}>{option.displayName}</strong>
                  <Muted>
                    {platformLabel(option.platform)} · {option.kind.replace(/_/g, " ")}
                    {option.handle ? ` · ${option.handle}` : ""}
                    {option.detail ? ` · ${option.detail}` : ""}
                    {option.alreadyConnected && !option.belongsElsewhere ? " · already connected" : ""}
                  </Muted>
                  {option.belongsElsewhere ? (
                    <Muted style={{ color: tone("warn").fg }}>Connected under {option.belongsElsewhere}. Choosing it moves it to {data.belongsTo}.</Muted>
                  ) : null}
                </span>
              </label>
            ))}
          </div>
          <Muted>The accounts you add belong to <strong>{data.belongsTo}</strong>.</Muted>
        </>
      ) : null}
    </Modal>
  );
}

function BlueskyModal({ snapshot, run, account, onClose, onDone }: {
  snapshot: Snapshot;
  run: RunAction;
  account: Account | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const [identifier, setIdentifier] = useState(account?.handle ?? "");
  const [appPassword, setAppPassword] = useState("");
  const [pdsUrl, setPdsUrl] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      open
      title={account ? "Reconnect Bluesky" : "Connect Bluesky"}
      description="Create an app password in Bluesky (Settings → Privacy and security → App passwords). Your main password is never used."
      onClose={onClose}
      footer={(
        <>
          <Button type="button" variant="secondary" onClick={onClose}>Cancel</Button>
          <Button
            type="button"
            disabled={busy || !identifier || !appPassword}
            onClick={async () => {
              setBusy(true);
              try {
                await run(
                  "social.connect-bluesky",
                  { identifier, appPassword, pdsUrl: pdsUrl || undefined, ...scopeParams(snapshot), reconnectAccountId: account?.id },
                  "Bluesky connected",
                );
                onDone();
              } catch {
                // shown by run()
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "Connecting…" : "Connect"}
          </Button>
        </>
      )}
    >
      <Field label="Handle"><Input value={identifier} onChange={(e) => setIdentifier(e.target.value)} placeholder="you.bsky.social" autoComplete="username" /></Field>
      <Field label="App password"><Input type="password" value={appPassword} onChange={(e) => setAppPassword(e.target.value)} placeholder="xxxx-xxxx-xxxx-xxxx" autoComplete="off" /></Field>
      <Field label="PDS URL (optional)"><Input value={pdsUrl} onChange={(e) => setPdsUrl(e.target.value)} placeholder={snapshot.config.blueskyDefaultPds} /></Field>
      <Muted>{account ? `${account.displayName} stays where it is.` : `The account belongs to ${scopeName(snapshot)}.`}</Muted>
    </Modal>
  );
}

function ManualAccountModal({ snapshot, run, onClose }: { snapshot: Snapshot; run: RunAction; onClose: () => void }) {
  const [platform, setPlatform] = useState<SocialPlatform>("tiktok");
  const [handle, setHandle] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <Modal
      open
      title="Add a manual account"
      description="Use this while a platform has not approved our app, or when you want to post there yourself. Nothing is signed in and no password is stored."
      onClose={onClose}
      footer={(
        <>
          <Button type="button" variant="secondary" onClick={onClose}>Cancel</Button>
          <Button
            type="button"
            disabled={busy || !handle.trim()}
            onClick={async () => {
              setBusy(true);
              try {
                await run("social.add-manual-account", { platform, handle, displayName: displayName.trim() || undefined, ...scopeParams(snapshot) }, "Manual account added");
                onClose();
              } catch {
                // shown by run()
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "Adding…" : "Add account"}
          </Button>
        </>
      )}
    >
      <Field label="Platform">
        <select value={platform} onChange={(e) => setPlatform(e.target.value as SocialPlatform)} style={{ height: 34, borderRadius: 8, border: `1px solid ${tokens.border}`, background: tokens.card, color: tokens.fg, padding: "0 8px", fontFamily: "inherit", fontSize: 13 }}>
          {snapshot.platforms.map((p) => <option key={p.platform} value={p.platform}>{p.label}</option>)}
        </select>
      </Field>
      <Field label="Handle"><Input value={handle} onChange={(e) => setHandle(e.target.value)} placeholder="@yourbrand or the profile link" autoComplete="off" /></Field>
      <Field label="Name shown here (optional)"><Input value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="Your brand on TikTok" /></Field>
      <Muted>The account belongs to {scopeName(snapshot)}.</Muted>
    </Modal>
  );
}

function EditAccountModal({ account, snapshot, run, onClose }: { account: Account; snapshot: Snapshot; run: RunAction; onClose: () => void }) {
  const current = account.client ?? "";
  const [belongsTo, setBelongsTo] = useState(current);
  const [clients, setClients] = useState<ClientOption[] | null>(null);
  const [clientsError, setClientsError] = useState("");
  const [subreddit, setSubreddit] = useState(account.defaultSubreddit ?? "");
  const [boardId, setBoardId] = useState(account.boardId ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    run("social.clients", {})
      .then((res) => !cancelled && setClients((res as ClientOption[]) ?? []))
      .catch((e: unknown) => !cancelled && setClientsError(e instanceof Error ? e.message : String(e)));
    return () => {
      cancelled = true;
    };
  }, []);

  const moving = belongsTo !== current;
  const targetName = belongsTo === "" ? "own work" : clients?.find((c) => c.client === belongsTo)?.name ?? "that client";
  return (
    <Modal
      open
      title={`Edit ${account.displayName}`}
      onClose={onClose}
      footer={(
        <>
          <Button type="button" variant="secondary" onClick={onClose}>Cancel</Button>
          <Button
            type="button"
            disabled={busy}
            onClick={async () => {
              const params: Record<string, unknown> = { accountId: account.id };
              if (moving) params.client = belongsTo || null;
              if (account.platform === "reddit") params.defaultSubreddit = subreddit || null;
              if (account.platform === "pinterest") params.boardId = boardId || null;
              setBusy(true);
              setError("");
              try {
                const res = (await run("social.update-account", params, moving ? undefined : "Account updated")) as { message?: string } | undefined;
                if (moving) window.alert(res?.message ?? `${account.displayName} moved to ${targetName}.`);
                onClose();
              } catch (e) {
                setError(e instanceof Error ? e.message : String(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? "Saving…" : moving ? `Move to ${targetName}` : "Save"}
          </Button>
        </>
      )}
    >
      {error ? <Banner tone="error" title="Not saved">{error}</Banner> : null}
      {snapshot.space === "me" ? null : (
        <Field label="Belongs to">
          <BelongsToSelect clients={clients ?? []} value={belongsTo} onChange={setBelongsTo} disabled={!clients} />
        </Field>
      )}
      {clientsError ? <Muted style={{ color: tone("bad").fg }}>Could not load CRM clients: {clientsError}</Muted> : null}
      {moving ? (
        <Banner tone="warn" title={`Move to ${targetName}?`}>
          The account, its inbox and its token move to {targetName} and disappear from {scopeName(snapshot)}. The move is refused while
          unpublished posts of {scopeName(snapshot)} (drafts or scheduled) still use it: remove it from those posts first. RSS feeds here stop drafting to it.
        </Banner>
      ) : (
        <Muted>Posts can only use accounts of their own client, so an account belongs to exactly one client or to own work.</Muted>
      )}
      {account.platform === "reddit" ? (
        <Field label="Default subreddit"><Input value={subreddit} onChange={(e) => setSubreddit(e.target.value)} placeholder="smallbusiness" /></Field>
      ) : null}
      {account.platform === "pinterest" ? (
        <Field label="Board id"><Input value={boardId} onChange={(e) => setBoardId(e.target.value)} placeholder={account.boardId ?? ""} /></Field>
      ) : null}
    </Modal>
  );
}

export function AccountsTab({ snapshot, companyId, run }: {
  snapshot: Snapshot;
  companyId: string;
  run: RunAction;
}) {
  const [mastodonInstance, setMastodonInstance] = useState(snapshot.config.mastodonDefaultInstance ?? "https://mastodon.social");
  const [redditSubreddit, setRedditSubreddit] = useState("");
  const [bluesky, setBluesky] = useState<{ account: Account | null } | null>(null);
  const [manual, setManual] = useState(false);
  const [editing, setEditing] = useState<Account | null>(null);
  const [busy, setBusy] = useState("");
  // On another address than the redirect URI's (e.g. the sslip.io host) a sign-in cannot finish: SetupBanners explains, buttons stay off.
  const wrongOrigin = typeof window !== "undefined" ? oauthOriginMismatch(snapshot.config.redirectUri, window.location.origin) : null;
  const ready = snapshot.config.saved && !snapshot.config.publicBaseUrlError && snapshot.config.encryptionKey && !wrongOrigin;

  // The snapshot holds this scope's accounts only.
  const accounts = snapshot.accounts;
  const [showHidden, setShowHidden] = useState(false);
  const hiddenCount = accounts.filter((a) => a.hidden).length;
  const listed = accounts.filter((a) => showHidden || !a.hidden);
  const connectedCount = (platform: string) => accounts.filter((a) => a.platform === platform && a.connected).length;

  async function connect(platform: SocialPlatform, extra: Record<string, unknown> = {}) {
    setBusy(platform);
    try {
      // New accounts belong to this page's scope; a reconnect keeps the account's own.
      await startConnect(run, companyId, platform, { ...scopeParams(snapshot), ...extra });
    } catch {
      // run() already showed the error
    } finally {
      setBusy("");
    }
  }

  async function reconnect(account: Account) {
    if (account.platform === "bluesky") {
      setBluesky({ account });
      return;
    }
    await connect(account.platform, {
      reconnectAccountId: account.id,
      ...(account.platform === "mastodon" && account.instanceUrl ? { instanceUrl: account.instanceUrl } : {}),
    });
  }

  return (
    <div style={{ display: "grid", gap: 14 }}>
      <SetupBanners snapshot={snapshot} />
      <SectionCard title="Connect an account" icon={Plug} subtitle={<>New accounts belong to <strong>{scopeName(snapshot)}</strong></>}>
        <Muted>
          Redirect URI to register with every provider: <Code>{expectedRedirect(snapshot)}</Code>
        </Muted>
        <div style={{ display: "grid", gap: 8, gridTemplateColumns: fluidColumns(210, "auto-fill") }}>
          {snapshot.platforms.map((p) => {
            const disabled = !ready || (p.mode === "oauth" && !p.configured) || busy !== "";
            const hint = wrongOrigin
              ? "Open Paperclip on its public address"
              : !ready
              ? "Save the settings first"
              : p.mode === "oauth" && !p.configured
                ? p.platform === "instagram"
                  ? "Connect Facebook to add linked Instagram accounts, or add the Instagram app in settings"
                  : `Add ${p.missing.map((m) => m.split(".").pop()).join(" and ")} in settings`
                : p.mode === "credentials"
                  ? "Handle + app password"
                  : p.mode === "instance"
                    ? "Any Mastodon instance"
                    : p.platform === "facebook"
                      ? "Pages and linked Instagram"
                      : "OAuth";
            return (
              <div key={p.platform} style={{ display: "grid", gap: 6, padding: 10, borderRadius: 10, border: `1px solid ${tokens.border}`, minWidth: 0 }}>
                <Row style={{ justifyContent: "space-between" }}>
                  <Row style={{ flexWrap: "nowrap", minWidth: 0 }}>
                    <PlatformBadge platform={p.platform} size={24} />
                    <strong style={{ fontSize: 13 }}>{p.label}</strong>
                    {connectedCount(p.platform) ? <StatusDot tone="ok" label={`${connectedCount(p.platform)} connected`} /> : null}
                  </Row>
                  <SmallButton
                    disabled={disabled}
                    onClick={() => {
                      if (p.mode === "credentials") setBluesky({ account: null });
                      else if (p.mode === "instance") void connect(p.platform, { instanceUrl: mastodonInstance });
                      else if (p.platform === "reddit") void connect(p.platform, { defaultSubreddit: redditSubreddit || undefined });
                      else void connect(p.platform);
                    }}
                  >
                    {busy === p.platform ? "Opening…" : "Connect"}
                  </SmallButton>
                </Row>
                <Muted style={!ready || (p.mode === "oauth" && !p.configured) ? { color: tone("warn").fg } : undefined}>{hint}</Muted>
                {p.mode === "instance" ? (
                  <Input value={mastodonInstance} onChange={(e) => setMastodonInstance(e.target.value)} placeholder="https://mastodon.social" style={{ height: 30, fontSize: 12 }} />
                ) : null}
                {p.platform === "reddit" ? (
                  <Input value={redditSubreddit} onChange={(e) => setRedditSubreddit(e.target.value)} placeholder="Default subreddit (optional)" style={{ height: 30, fontSize: 12 }} />
                ) : null}
              </div>
            );
          })}
          {/* LinkedIn Page option for company pages with Community Management API */}
          {(() => {
            const linkedinPagesDisabled = !ready || !snapshot.config.linkedinPagesConfigured || busy !== "";
            const linkedinPagesConnected = accounts.filter((a) => a.platform === "linkedin" && a.kind === "page").length;
            const hint = wrongOrigin
              ? "Open Paperclip on its public address"
              : !ready
              ? "Save the settings first"
              : !snapshot.config.linkedinPagesConfigured
                ? "Add the LinkedIn Pages app in settings"
                : "OAuth";
            return (
              <div style={{ display: "grid", gap: 6, padding: 10, borderRadius: 10, border: `1px solid ${tokens.border}`, minWidth: 0 }}>
                <Row style={{ justifyContent: "space-between" }}>
                  <Row style={{ flexWrap: "nowrap", minWidth: 0 }}>
                    <PlatformBadge platform="linkedin" size={24} />
                    <strong style={{ fontSize: 13 }}>LinkedIn Page</strong>
                    {linkedinPagesConnected ? <StatusDot tone="ok" label={`${linkedinPagesConnected} connected`} /> : null}
                  </Row>
                  <SmallButton
                    disabled={linkedinPagesDisabled}
                    onClick={() => void connect("linkedin", { app: "linkedinPages" })}
                  >
                    {busy === "linkedin" ? "Opening…" : "Connect"}
                  </SmallButton>
                </Row>
                <Muted style={!ready || !snapshot.config.linkedinPagesConfigured ? { color: tone("warn").fg } : undefined}>{hint}</Muted>
              </div>
            );
          })()}
        </div>
      </SectionCard>

      <SectionCard title="Add a manual account" icon={Plug} subtitle="For a platform that has not approved our app yet, such as TikTok">
        <Muted>
          A manual account has no publishing link. Posts for it are drafted, reviewed, approved and scheduled like any other. At the publish time you get a task: the post page copies the caption, hands you the media and opens the platform, and you mark it as posted.
        </Muted>
        <Row><SmallButton disabled={!snapshot.config.saved} onClick={() => setManual(true)}>Add a manual account</SmallButton></Row>
      </SectionCard>

      {accounts.length === 0 ? (
        <EmptyState
          icon={Plug}
          title="No accounts yet"
          description={`Connect a platform above; accounts added here belong to ${scopeName(snapshot)}. Facebook lets you pick several Pages and their Instagram accounts at once.`}
        />
      ) : (
        <div style={{ display: "grid", gap: 8 }}>
          {listed.map((account) => {
            const canRefresh = account.connected && !account.manual && !["bluesky", "mastodon", "dribbble"].includes(account.platform);
            return (
              <Card key={account.id} style={{ gap: 8, borderLeft: `3px solid ${tone(toneOf(ACCOUNT_TONE, account.status)).solid}` }}>
                <Row style={{ justifyContent: "space-between", alignItems: "flex-start" }}>
                  <Row style={{ minWidth: 0, flex: "1 1 240px", flexWrap: "nowrap" }}>
                    {account.avatarUrl ? <Avatar url={account.avatarUrl} label={account.displayName} /> : <PlatformBadge platform={account.platform} size={30} />}
                    <div style={{ display: "grid", gap: 2, minWidth: 0 }}>
                      <strong style={{ fontSize: 13 }}>{account.displayName}</strong>
                      <Muted>
                        {platformLabel(account.platform)}
                        {account.kind ? ` · ${account.kind.replace(/_/g, " ")}` : ""}
                        {account.handle ? ` · ${account.handle}` : ""}
                        {account.boardName ? ` · board ${account.boardName}` : ""}
                        {account.defaultSubreddit ? ` · r/${account.defaultSubreddit}` : ""}
                        {account.pageName ? ` · via ${account.pageName}` : ""}
                      </Muted>
                      <Muted>
                        {account.manual
                          ? "Manual: a person posts by hand from the post page"
                          : tokenLine(account, snapshot.config.timezone)}
                      </Muted>
                    </div>
                  </Row>
                  <AccountStatus status={account.status} />
                </Row>
                {account.lastError ? <Muted style={{ color: account.status === "connected" ? tokens.muted : tone("bad").fg }}>{account.lastError}</Muted> : null}
                <Row>
                  {account.manual ? null : <SmallButton disabled={!ready || busy !== ""} onClick={() => void reconnect(account)}>Reconnect</SmallButton>}
                  {canRefresh ? <SmallButton onClick={() => run("social.refresh-account", { accountId: account.id }, "Token refreshed").catch(ignore)}>Refresh token</SmallButton> : null}
                  <SmallButton onClick={() => setEditing(account)}>Edit</SmallButton>
                  {account.status !== "disabled" ? (
                    <SmallButton
                      onClick={() => {
                        const question = account.manual
                          ? `Switch off ${account.displayName}? Posts can no longer be sent to it; publishing history stays.`
                          : `Disconnect ${account.displayName}? Its tokens are removed; publishing history stays.`;
                        if (window.confirm(question)) {
                          run("social.disconnect-account", { accountId: account.id }, account.manual ? "Account switched off" : "Account disconnected").catch(ignore);
                        }
                      }}
                    >
                      {account.manual ? "Switch off" : "Disconnect"}
                    </SmallButton>
                  ) : (
                    <>
                    <SmallButton
                      onClick={() => {
                        run("social.update-account", { accountId: account.id, hidden: !account.hidden }, account.hidden ? "Account shown again" : "Account hidden").catch(ignore);
                      }}
                    >
                      {account.hidden ? "Unhide" : "Hide"}
                    </SmallButton>
                    <SmallButton
                      onClick={() => {
                        if (window.confirm(`Delete ${account.displayName}? It is removed from Social with its inbox items and post results; posts stay but no longer list it. This cannot be undone.`)) {
                          run("social.delete-account", { accountId: account.id }, "Account deleted").catch(ignore);
                        }
                      }}
                    >
                      Delete
                    </SmallButton>
                    </>
                  )}
                </Row>
              </Card>
            );
          })}
          {hiddenCount ? (
            <Row>
              <SmallButton onClick={() => setShowHidden(!showHidden)}>
                {showHidden ? "Leave hidden accounts out" : `Show ${hiddenCount} hidden account${hiddenCount === 1 ? "" : "s"}`}
              </SmallButton>
            </Row>
          ) : null}
        </div>
      )}

      {bluesky ? (
        <BlueskyModal snapshot={snapshot} run={run} account={bluesky.account} onClose={() => setBluesky(null)} onDone={() => setBluesky(null)} />
      ) : null}
      {manual ? <ManualAccountModal snapshot={snapshot} run={run} onClose={() => setManual(false)} /> : null}
      {editing ? <EditAccountModal account={editing} snapshot={snapshot} run={run} onClose={() => setEditing(null)} /> : null}
    </div>
  );
}

