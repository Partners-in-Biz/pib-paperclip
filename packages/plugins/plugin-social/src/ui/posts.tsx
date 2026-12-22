import { useEffect, useMemo, useState } from "react";
import { Button, ChartLegend, EmptyState, errorText, Field, FileText, Input, Pill, Sheet, Toolbar, fluidColumns, tokens, tone } from "@partnersinbiz/pib-plugin-ui";
import { editableViaDraft, PLATFORM_LABELS, isSocialPlatform, xReplyIntentUrl, type PlatformOverride } from "../platforms.js";
import { ApprovalPolicyCard, PostApproval } from "./approvals.js";
import { Thumb } from "./composer.js";
import { MediaViewer } from "./media-viewer.js";
import { canPostByHand, HandPost, SkippedCopy } from "./hand-post.js";
import { Banner, Card, chipStyle, destinationLabel, DestinationStatus, ExternalLink, fmtDate, ignore, Muted, PlatformBadge, platformLabel, PostStatus, Row, scopeParams, SmallButton, timeLabel, toLocalInput } from "./parts.js";
import { isNotScheduled, lacksDestination } from "../readiness.js";
import { hasProblem, calendarState, DEST_TONE, POST_TONE, toneOf } from "./series.js";
import { AccountPicker, AskForChanges, Switch, useStoredChoice } from "./post-tools.js";
import { PostPreview, previewAccounts } from "./preview.js";
import { tiktokConsentText } from "../oauth/providers/tiktok-post.js";
import { PostTarget } from "./target.js";
import { gateTitle, tiktokChoices, tiktokGate } from "./tiktok-model.js";
import { TikTokApproval, useTikTokCreators } from "./tiktok-parts.js";
import type { Account, ApprovalOutcome, ApprovalStatus, Post, RunAction, Snapshot } from "./types.js";

const FILTERS = [
  { id: "all", label: "All" },
  { id: "draft", label: "Drafts" },
  { id: "review", label: "In review" },
  { id: "approved", label: "Approved" },
  { id: "not_scheduled", label: "Not scheduled" },
  { id: "scheduled", label: "Scheduled" },
  { id: "published", label: "Published" },
  { id: "by_hand", label: "Post by hand" },
  { id: "problems", label: "Problems" },
  // Read from the worker, not the snapshot: a post whose every copy was skipped is archived.
  { id: "skipped", label: "Skipped" },
];

/** The publish time came and a person still has to post it on a manual account. */
const waitsForHand = (post: Post): boolean => post.destinations.some((d) => d.status === "awaiting_manual");

/** A status filter chip: a post with no destination is never listed under "Scheduled". */
const inStatus = (post: Post, status: string): boolean => post.status === status && !(status === "scheduled" && lacksDestination(post));

const cardTone = (post: Post) => (post.problem ? "bad" : lacksDestination(post) ? "warn" : toneOf(POST_TONE, post.status));

export function PostsTab({ posts, snapshot, run, onOpen, onNew }: { posts: Post[]; snapshot: Snapshot; run: RunAction; onOpen: (post: Post) => void; onNew: () => void }) {
  const [filter, setFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [runningReviews, setRunningReviews] = useState(false);
  const [reviewNotice, setReviewNotice] = useState<string | null>(null);
  // List: compact rows. Preview: each post as its platform shows it.
  const [view, setView] = useStoredChoice("pib.social.posts.view", ["list", "preview"] as const, "list");
  const q = search.trim().toLowerCase();
  // null = still loading. Read again whenever the page reloads (a mark as posted takes a post off the list).
  const [skippedPosts, setSkippedPosts] = useState<Post[] | null>(null);
  const [skippedError, setSkippedError] = useState<string | null>(null);
  const [skippedTry, setSkippedTry] = useState(0);
  useEffect(() => {
    if (filter !== "skipped") return;
    let cancelled = false;
    run("social.skipped-posts", scopeParams(snapshot))
      .then((res) => {
        if (cancelled) return;
        setSkippedPosts(res as Post[]);
        setSkippedError(null);
      })
      .catch((error: unknown) => {
        if (!cancelled) setSkippedError(errorText(error));
      });
    return () => {
      cancelled = true;
    };
  }, [filter, snapshot, skippedTry]);
  const count = (id: string) => id === "skipped" ? (filter === "skipped" ? skippedPosts?.length ?? 0 : 0) : id === "all" ? posts.length : id === "by_hand" ? posts.filter(waitsForHand).length : id === "not_scheduled" ? posts.filter(isNotScheduled).length : id === "problems" ? posts.filter(hasProblem).length : posts.filter((p) => inStatus(p, id) && !(id === "published" && p.problem)).length;
  const reviewCount = count("review");
  const runReviewsNow = () => {
    setRunningReviews(true);
    setReviewNotice(null);
    void run("social.run-reviews-now", scopeParams(snapshot))
      .then((res) => {
        const msg = (res as { message?: string } | null)?.message;
        setReviewNotice(msg || "Triggered reviews for posts in review.");
      })
      .catch(ignore)
      .finally(() => setRunningReviews(false));
  };
  const rows = useMemo(() => (filter === "skipped" ? skippedPosts ?? [] : posts).filter((post) => {
    if (filter === "problems" && !hasProblem(post)) return false;
    if (filter === "published" && (post.status !== "published" || post.problem)) return false;
    if (filter === "by_hand" && !waitsForHand(post)) return false;
    if (filter === "not_scheduled" && !isNotScheduled(post)) return false;
    if (!["all", "problems", "published", "by_hand", "not_scheduled", "skipped"].includes(filter) && !inStatus(post, filter)) return false;
    return !q || post.body.toLowerCase().includes(q);
  }), [posts, skippedPosts, filter, q]);
  return (
    <div style={{ display: "grid", gap: 10 }}>
      {snapshot.space === "me" ? null : <ApprovalPolicyCard snapshot={snapshot} run={run} />}
      <Toolbar search={search} onSearchChange={setSearch} searchPlaceholder="Search posts…">
        {FILTERS.map((f) => (
          <SmallButton key={f.id} aria-pressed={filter === f.id} onClick={() => setFilter(f.id)} style={{ ...chipStyle(filter === f.id), ...(f.id === "problems" && count(f.id) && filter !== f.id ? { color: tone("bad").fg, borderColor: tone("bad").border } : {}), ...(f.id === "by_hand" && count(f.id) && filter !== f.id ? { color: tone("warn").fg, borderColor: tone("warn").border } : {}) }}>{f.label}{count(f.id) ? ` (${count(f.id)})` : ""}</SmallButton>
        ))}
        {snapshot.viewer.userId && reviewCount > 0 ? (
          <SmallButton disabled={runningReviews} onClick={runReviewsNow} style={{ color: tone("warn").fg, borderColor: tone("warn").border }}>
            {runningReviews ? "Starting reviews…" : "Do reviews now"}
          </SmallButton>
        ) : null}
        <Switch label="How posts are shown" value={view} onChange={setView} options={[{ id: "list", label: "List" }, { id: "preview", label: "Preview" }]} />
        {snapshot.canPost === false ? null : <Button type="button" onClick={onNew}>+ New post</Button>}
      </Toolbar>
      {reviewNotice ? (
        <Banner tone="info" title="Reviews triggered">{reviewNotice}</Banner>
      ) : null}
      {filter === "skipped" && skippedError ? (
        <EmptyState icon={FileText} tone="bad" title="Skipped posts could not load" description={skippedError} action={<Button type="button" onClick={() => setSkippedTry((n) => n + 1)}>Try again</Button>} />
      ) : filter === "skipped" && !skippedPosts ? (
        <Muted>Loading…</Muted>
      ) : rows.length === 0 ? (
        <EmptyState icon={FileText} title="No posts here" description="Write a post, pick destinations, and send it for review." action={snapshot.canPost === false ? undefined : <Button type="button" onClick={onNew}>+ New post</Button>} />
      ) : view === "preview" ? (
        <div style={{ display: "grid", gap: 12, gridTemplateColumns: fluidColumns(300, "auto-fill"), alignItems: "start" }}>
          {rows.map((post) => (
            <div key={post.id} style={{ display: "grid", gap: 8, padding: 12, borderRadius: 12, border: `1px solid ${tokens.border}`, borderTop: `3px solid ${tone(cardTone(post)).solid}`, background: tokens.card, minWidth: 0 }}>
              <Row style={{ justifyContent: "space-between" }}>
                <Row>
                  <PostStatus post={post} />
                </Row>
                <SmallButton onClick={() => onOpen(post)}>Open</SmallButton>
              </Row>
              <Muted>{timeLabel(post, snapshot.config.timezone)}</Muted>
              <PostTarget post={post} compact />
              <PostPreview source={post} accounts={previewAccounts(snapshot.accounts, post.destinations)} empty="No account picked yet." />
            </div>
          ))}
        </div>
      ) : (
        <div style={{ display: "grid", gap: 8 }}>
          {rows.map((post) => (
            <button
              key={post.id}
              type="button"
              onClick={() => onOpen(post)}
              style={{ appearance: "none", textAlign: "left", display: "grid", gap: 6, padding: 12, borderRadius: 12, border: `1px solid ${tokens.border}`, borderLeft: `3px solid ${tone(cardTone(post)).solid}`, background: tokens.card, color: tokens.fg, cursor: "pointer", fontFamily: "inherit", minWidth: 0 }}
            >
              <Row style={{ justifyContent: "space-between" }}>
                <Row>
                  <PostStatus post={post} />
                  {post.source !== "manual" ? <Muted>{post.source.replace("_", " ")}</Muted> : null}
                </Row>
                <Muted>{timeLabel(post, snapshot.config.timezone)}</Muted>
              </Row>
              <PostTarget post={post} compact />
              <div style={{ fontSize: 13, lineHeight: 1.45, whiteSpace: "pre-wrap", overflowWrap: "anywhere", overflow: "hidden", display: "-webkit-box", WebkitLineClamp: 3, WebkitBoxOrient: "vertical" }}>{post.body}</div>
              <Row>
                {post.destinations.map((d) => (
                  <Pill key={d.id} size="sm" variant="outline" tone={d.problem ? "bad" : toneOf(DEST_TONE, d.status)} dot>{platformLabel(d.platform)} · {d.problem ? "private" : destinationLabel(d.status)}</Pill>
                ))}
                {post.media.length ? <Muted>{post.media.length} media</Muted> : null}
              </Row>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** A platform's overrides in one line; TikTok's choices in the words of its own step, not the stored values. */
function overrideText(platform: string, entry: PlatformOverride): string {
  const { text, title, ...rest } = entry;
  const plain = (fields: Record<string, unknown>) => Object.entries(fields).filter(([, v]) => v !== undefined && v !== "").map(([k, v]) => `${k} = ${String(v).slice(0, 80)}`);
  if (platform !== "tiktok") return plain({ ...entry }).join(" · ");
  const choices = tiktokChoices(entry);
  return [...plain({ text, title }), ...(Object.values(rest).some(Boolean) ? [`Who can view: ${choices.view}`, `Users can: ${choices.allowed}`, `Commercial label: ${choices.label}`] : [])].join(" · ");
}

export function PostDetail({ post, snapshot, run, onClose, onEdit }: { post: Post; snapshot: Snapshot; run: RunAction; onClose: () => void; onEdit: (post: Post) => void }) {
  const [problems, setProblems] = useState<string[] | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [approvalStatus, setApprovalStatus] = useState<ApprovalStatus | null>(null);
  const [approvalRefresh, setApprovalRefresh] = useState(0);
  const [when, setWhen] = useState(toLocalInput(new Date(Date.now() + 60 * 60_000)));
  const [approval, setApproval] = useState<ApprovalOutcome | null>(null);
  const [waiting, setWaiting] = useState<string | null>(null);
  const [viewing, setViewing] = useState<number | null>(null);
  const [look, setLook] = useStoredChoice("pib.social.post.look", ["preview", "text"] as const, "preview");
  const [toggling, setToggling] = useState<string | null>(null);
  const tz = snapshot.config.timezone;
  const isUser = Boolean(snapshot.viewer.userId);
  const proposed = (post.status === "draft" || post.status === "review") && post.scheduledAt ? post.scheduledAt : null;
  const approve = () =>
    run("social.approve", { postId: post.id, ...(tiktokAccounts.length ? { tiktokConsent: tiktokConsentText(post.overrides.tiktok) } : {}) })
      .then((res) => {
        const result = res as { approval?: ApprovalOutcome; signoff?: { completed: boolean; message: string } } | null;
        // Other sign-offs are still needed (the client, the Reviewer): say so instead of "Approved".
        if (result?.signoff && !result.signoff.completed) setWaiting(result.signoff.message);
        else setApproval(result?.approval ?? { scheduled: false, scheduledAt: null, message: "Approved." });
      })
      .catch(ignore);
  // Where the client alone approves, a team member has no Approve button: the link and the recorded approval are below.
  const teamApproves = (approvalStatus?.policy.requireOwner ?? snapshot.approvalPolicy?.requireOwner) !== false;
  const needsReviewerFirst = post.status === "review" && snapshot.space !== "me" && (
    approvalStatus
      ? approvalStatus.policy.requireReviewer && approvalStatus.signoffs.reviewer !== "approved"
      : Boolean(snapshot.approvalPolicy?.requireReviewer)
  );
  const canApprove = isUser && (snapshot.space === "me" ? post.status === "draft" || post.status === "review" : post.status === "review" && teamApproves);
  // TikTok's guidelines: the click that posts is given beside who posts, the choices and the consent line. Not for a manual account.
  const tiktokAccounts = canApprove
    ? post.destinations.filter((d) => d.platform === "tiktok" && !d.manual && d.status !== "published").map((d) => ({ id: d.accountId, name: d.accountName }))
    : [];
  const tiktok = useTikTokCreators(tiktokAccounts, run);
  const tiktokBlockers = tiktokGate(tiktok.states, { entry: post.overrides.tiktok, commercialSwitch: false, videoDurationS: post.media.find((m) => m.kind === "video")?.durationS });
  const reviewerAskedChanges = approvalStatus?.signoffs.reviewer === "changes";

  useEffect(() => {
    if (post.status !== "review" || snapshot.space === "me") {
      setApprovalStatus(null);
      return;
    }
    let cancelled = false;
    run("social.approval-status", { postId: post.id })
      .then((res) => {
        if (!cancelled) setApprovalStatus(res as ApprovalStatus);
      })
      .catch(ignore);
    return () => {
      cancelled = true;
    };
  }, [post.id, post.updatedAt, post.status, post.destinations.length, snapshot.space, approvalRefresh]);

  useEffect(() => {
    if (post.status === "published") return;
    let cancelled = false;
    run("social.validate-post", { postId: post.id })
      .then((res) => {
        if (cancelled) return;
        const check = res as { problems?: string[]; warnings?: string[] } | null;
        setProblems(check?.problems ?? []);
        setWarnings(check?.warnings ?? []);
      })
      .catch(ignore);
    return () => {
      cancelled = true;
    };
  }, [post.id, post.updatedAt, post.destinations.length]);

  // Accounts can change while the post can still be edited; a destination that has gone out stays.
  const canPick = (post.status === "draft" || post.status === "review") && isUser && snapshot.canPost !== false;
  const pickable: Account[] = canPick ? snapshot.accounts.filter((a) => (a.connected && a.status !== "needs_reconnect") || post.destinations.some((d) => d.accountId === a.id)) : [];
  const onPost = new Set(post.destinations.map((d) => d.accountId));
  const fixed = new Set(post.destinations.filter((d) => d.status !== "pending" && d.status !== "failed").map((d) => d.accountId));
  const skipped = new Set(post.destinations.filter((d) => d.status === "skipped").map((d) => d.accountId));
  const ticked = new Set([...onPost].filter((id) => !skipped.has(id)));
  const toggleAccount = (account: Account) => {
    setToggling(account.id);
    run(onPost.has(account.id) ? "social.detach" : "social.attach", { postId: post.id, accountId: account.id })
      .catch(ignore)
      .finally(() => setToggling(null));
  };

  const act = (key: string, success: string, extra: Record<string, unknown> = {}) => run(key, { postId: post.id, ...extra }, success).catch(ignore);
  const failed = post.destinations.filter((d) => d.status === "failed").length;
  // A reply to an X post cannot go through the API, so it can be posted from X's own reply box instead.
  const xReply = post.status === "published" ? null : xReplyIntentUrl(post.replyTo?.id, post.overrides.x?.text?.trim() || post.body);

  return (
    <>
    <Sheet open title="Post" onClose={onClose}>
      <Row style={{ justifyContent: "space-between" }}>
        <Row>
          <PostStatus post={post} />
        </Row>
        <Muted>{snapshot.space === "me" ? "My Social" : post.clientName ?? "Own work"}</Muted>
      </Row>
      {post.error ? <Banner tone="error" title="Publishing problem">{post.error}{post.failureIssueId ? " An issue was opened for this post." : ""}</Banner> : null}
      {post.problem ? <Banner tone="error" title={post.problem}>Nobody else can see this video. Change its visibility in YouTube Studio, or ask the Social agent to try. Do not post it again: the video is already on the channel.</Banner> : null}
      <PostTarget post={post} />
      <Row style={{ justifyContent: "space-between" }}>
        <Muted>{look === "preview" ? "As it will look when posted" : "The post's text and media"}</Muted>
        <Switch label="How the post is shown" value={look} onChange={setLook} options={[{ id: "preview", label: "Preview" }, { id: "text", label: "Text" }]} />
      </Row>
      {look === "preview" ? (
        <PostPreview source={post} accounts={previewAccounts(snapshot.accounts, post.destinations)} empty="No account picked yet: this is a general look. Pick accounts below." />
      ) : (
        <>
          <div style={{ fontSize: 13, lineHeight: 1.5, whiteSpace: "pre-wrap" }}>{post.body}</div>
          {post.firstComment ? <Muted>First comment: {post.firstComment}</Muted> : null}
        </>
      )}
      {post.media.length ? (
        <Row>{post.media.map((m, i) => <Thumb key={`${m.url}-${i}`} asset={{ url: m.url, kind: m.kind, name: m.altText ?? undefined }} onClick={() => setViewing(i)} />)}</Row>
      ) : null}
      {approval ? <Banner tone={approval.scheduled ? "info" : "warn"} title={approval.scheduled ? "Approved and scheduled" : "Approved"}>{approval.message}</Banner> : null}
      {waiting ? <Banner tone="info" title="Your approval is recorded">{waiting}</Banner> : null}
      {snapshot.space === "me" ? null : <PostApproval post={post} snapshot={snapshot} run={run} status={approvalStatus} onRefresh={() => setApprovalRefresh((n) => n + 1)} />}
      {proposed ? (
        <Muted>Proposed time: <strong>{fmtDate(proposed, tz)}</strong>. {post.status === "review" && !needsReviewerFirst ? "Approving schedules it for then." : "Once approved it is scheduled for then."}</Muted>
      ) : null}
      {post.experimentId ? (
        <Muted>Growth Lab: {post.experimentArm} arm of "{snapshot.experiments.find((e) => e.experimentId === post.experimentId)?.hypothesis ?? "a closed experiment"}"</Muted>
      ) : null}
      {Object.keys(post.overrides).length ? (
        <Card style={{ gap: 6 }}>
          <strong style={{ fontSize: 12 }}>Overrides</strong>
          {Object.entries(post.overrides).map(([platform, o]) => (
            <Muted key={platform}>
              {isSocialPlatform(platform) ? PLATFORM_LABELS[platform] : platform}: {overrideText(platform, o ?? {})}
            </Muted>
          ))}
        </Card>
      ) : null}

      <Card style={{ gap: 8 }}>
        <strong style={{ fontSize: 12 }}>{canPick ? "Post to" : "Destinations"}</strong>
        {canPick && pickable.length ? (
          <>
            <Muted>Press an account to add it or take it off.{post.status === "review" ? " A change here means the post needs approving in its new form." : ""}</Muted>
            <AccountPicker accounts={pickable} selected={ticked} locked={fixed} skipped={skipped} busyId={toggling} onToggle={toggleAccount} />
          </>
        ) : null}
        {canPick && pickable.length === 0 ? <Muted>No connected accounts yet. Connect one on the Accounts tab.</Muted> : null}
        {!canPick && post.destinations.length === 0 ? <Muted>No destinations yet. Edit the post and pick accounts.</Muted> : null}
        {post.destinations.map((d) => (
          <div key={d.id} style={{ display: "grid", gap: 4, paddingTop: 6, borderTop: `1px solid ${tokens.border}` }}>
            <Row style={{ justifyContent: "space-between" }}>
              <Row style={{ flexWrap: "nowrap", minWidth: 0, flex: "1 1 180px" }}>
                <PlatformBadge platform={d.platform} size={22} />
                <span style={{ fontSize: 12, fontWeight: 600, overflowWrap: "anywhere", minWidth: 0 }}>{platformLabel(d.platform)} · {d.accountName}</span>
              </Row>
              <DestinationStatus status={d.status} problem={d.problem} />
            </Row>
            <Muted>
              Attempts {d.attempts}
              {d.nextAttemptAt && d.status === "retrying" ? ` · next try ${fmtDate(d.nextAttemptAt, tz)}` : ""}
              {d.publishedAt ? ` · published ${fmtDate(d.publishedAt, tz)}` : ""}
              {d.manual && d.status === "pending" ? " · a person posts this by hand at the publish time" : ""}
            </Muted>
            {d.problem || d.note ? <Muted style={{ color: tone(d.problem ? "bad" : "warn").fg }}>{d.problem ?? d.note}{d.visibility?.error ? `: ${d.visibility.error}` : ""}</Muted> : null}
            {d.lastError ? <Muted style={{ color: tone("bad").fg }}>{d.lastError}</Muted> : null}
            {canPostByHand(post, d, isUser)
              ? <HandPost post={post} destination={d} run={run} />
              : d.status === "skipped" ? <SkippedCopy post={post} destination={d} run={run} snapshot={snapshot} />
              : d.externalUrl ? <ExternalLink href={d.externalUrl}>View on {platformLabel(d.platform)}</ExternalLink> : null}
          </div>
        ))}
      </Card>

      {problems && problems.length ? (
        <Banner tone="warn" title="Fix before scheduling">{problems.map((p) => <div key={p}>• {p}</div>)}</Banner>
      ) : null}
      {warnings.length ? <Banner tone="warn" title="Check the destinations (this does not block scheduling)">{warnings.map((w) => <div key={w}>• {w}</div>)}</Banner> : null}

      {xReply ? <Muted>X does not let us post this reply for you. Open it on X, post it there, then mark it as posted here.</Muted> : null}
      {post.status === "review" && isUser && teamApproves && needsReviewerFirst && approvalStatus ? (
        <Muted>
          {reviewerAskedChanges
            ? "The Reviewer asked for changes to this version. Send it back to draft, fix it and send it for review again."
            : "Waiting for the Reviewer to pass this version before it can be approved."}
        </Muted>
      ) : null}
      {tiktokAccounts.length ? <TikTokApproval entry={post.overrides.tiktok} states={tiktok.states} blockers={tiktokBlockers} onRetry={tiktok.retry} /> : null}
      <Row>
        {xReply ? <Button type="button" style={{ height: 28, fontSize: 12 }} onClick={() => window.open(xReply, "_blank", "noopener")}>Open reply on X</Button> : null}
        {xReply && post.status !== "draft" && post.status !== "review" ? (
          <SmallButton onClick={() => {
            const url = window.prompt("Link to your reply on X (optional, leave empty to skip):", "");
            if (url === null) return;
            act("social.mark-posted", "Marked as posted", { url: url.trim() });
          }}>Mark as posted</SmallButton>
        ) : null}
        {post.status === "draft" || post.status === "review" || (editableViaDraft(post.status) && snapshot.canPost !== false) ? <SmallButton onClick={() => onEdit(post)}>Edit</SmallButton> : null}
        {post.status === "draft" && snapshot.space !== "me" ? <SmallButton onClick={() => act("social.review", "Sent for review")}>Send for review</SmallButton> : null}
        {post.status === "draft" && snapshot.space === "me" ? <Button type="button" style={{ height: 28, fontSize: 12 }} disabled={post.destinations.length === 0 || tiktokBlockers.length > 0} title={gateTitle(tiktokBlockers)} onClick={() => void approve()}>Approve</Button> : null}
        {post.status === "review" && isUser && teamApproves ? (
          <Button
            type="button"
            style={{ height: 28, fontSize: 12 }}
            disabled={needsReviewerFirst || tiktokBlockers.length > 0}
            title={needsReviewerFirst ? (reviewerAskedChanges ? "The Reviewer asked for changes to this version" : "Waiting for the Reviewer to pass this version first") : gateTitle(tiktokBlockers)}
            onClick={() => void approve()}
          >
            {proposed ? "Approve & schedule" : "Approve"}
          </Button>
        ) : null}
        {post.status === "review" || post.status === "approved" ? <SmallButton onClick={() => act("social.back-to-draft", "Moved back to draft")}>Back to draft</SmallButton> : null}
        {post.status === "scheduled" ? <SmallButton onClick={() => act("social.unschedule", "Unscheduled")}>Unschedule</SmallButton> : null}
        {(post.status === "failed" || post.status === "partially_published") && failed ? (
          <Button type="button" style={{ height: 28, fontSize: 12 }} onClick={() => act("social.retry-post", "Retry queued; it runs within 5 minutes")}>Retry {failed} failed</Button>
        ) : null}
        {["draft", "review", "approved", "failed"].includes(post.status) ? (
          <SmallButton onClick={() => {
            if (window.confirm("Delete this post?")) run("social.delete-post", { postId: post.id }, "Post deleted").then(onClose).catch(ignore);
          }}>Delete</SmallButton>
        ) : null}
      </Row>

      {snapshot.space === "me" ? null : <AskForChanges post={post} snapshot={snapshot} run={run} />}

      {post.status === "approved" ? (
        <Card style={{ gap: 8 }}>
          <Muted>{post.scheduleIssueId ? `No publish time yet: ${post.scope === "personal" ? "the post's owner" : "the Social agent"} has a task to pick one. Or set it here.` : "No publish time yet. Set it here."}</Muted>
          <Field label={`Publish at (your local time; calendar shows ${tz})`}>
            <Input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} />
          </Field>
          <Row>
            <Button type="button" style={{ height: 30, fontSize: 12 }} disabled={Boolean(problems?.length)} onClick={() => act("social.schedule", "Scheduled", { scheduledAt: new Date(when).toISOString() })}>Schedule</Button>
            <SmallButton disabled={Boolean(problems?.length)} onClick={() => act("social.schedule", "Publishing within 5 minutes", { scheduledAt: new Date().toISOString() })}>Publish now</SmallButton>
          </Row>
        </Card>
      ) : null}
    </Sheet>
    {viewing !== null ? <MediaViewer items={post.media} start={viewing} onClose={() => setViewing(null)} /> : null}
    </>
  );
}

export function CalendarView({ posts, snapshot, onOpen }: { posts: Post[]; snapshot: Snapshot; onOpen: (post: Post) => void }) {
  const [offset, setOffset] = useState(0);
  const tz = snapshot.config.timezone;
  const dayKey = (value: string) => {
    try {
      return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(value));
    } catch {
      return value.slice(0, 10);
    }
  };
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - start.getDay() + 1 + offset * 14);
  const days = Array.from({ length: 14 }, (_, i) => new Date(start.getTime() + i * 86_400_000));
  const todayKey = dayKey(new Date().toISOString());
  const now = Date.now();
  const byDay = new Map<string, Post[]>();
  for (const post of posts) {
    const when = post.status === "published" || post.status === "partially_published" ? post.publishedAt ?? post.scheduledAt : post.scheduledAt;
    if (!when) continue;
    const key = dayKey(when);
    byDay.set(key, [...(byDay.get(key) ?? []), post]);
  }
  return (
    <div style={{ display: "grid", gap: 10 }}>
      <Row style={{ justifyContent: "space-between" }}>
        <SmallButton onClick={() => setOffset((o) => o - 1)}>← Earlier</SmallButton>
        <Muted>{fmtDate(days[0]!.toISOString(), tz, false)} – {fmtDate(days[13]!.toISOString(), tz, false)} ({tz})</Muted>
        <SmallButton onClick={() => setOffset((o) => o + 1)}>Later →</SmallButton>
      </Row>
      <ChartLegend items={[{ label: "Scheduled", tone: "info" }, { label: "Published", tone: "ok" }, { label: "Failed or missed", tone: "bad" }, { label: "Not scheduled (dashed: proposed time only)", tone: "neutral" }]} />
      <div style={{ display: "grid", gap: 8, gridTemplateColumns: fluidColumns(150, "auto-fill") }}>
        {days.map((day) => {
          const key = dayKey(day.toISOString());
          const list = (byDay.get(key) ?? []).sort((a, b) => String(a.scheduledAt).localeCompare(String(b.scheduledAt)));
          return (
            <div key={key} style={{ display: "grid", gap: 6, alignContent: "start", minHeight: 90, padding: 8, borderRadius: 10, border: `1px solid ${key === todayKey ? tone("accent").border : tokens.border}`, background: key === todayKey ? `linear-gradient(180deg, ${tone("accent").soft}, transparent 60%), ${tokens.card}` : tokens.card, minWidth: 0 }}>
              <Row style={{ justifyContent: "space-between" }}>
                <Muted style={{ fontWeight: 600, color: key === todayKey ? tone("accent").fg : undefined }}>{day.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })}</Muted>
                {list.length ? <Pill size="sm" tone="accent">{list.length}</Pill> : null}
              </Row>
              {list.map((post) => {
                const state = calendarState(post, now);
                return (
                  <button key={post.id} type="button" data-chip={state.badge ? "scheduled" : state.proposal ? (state.tone === "bad" ? "missed" : "not-scheduled") : "other"} onClick={() => onOpen(post)} title={state.proposal ? "Not scheduled: only a proposed time. Nothing is posted until it is approved and scheduled." : undefined} style={{ appearance: "none", textAlign: "left", fontSize: 11, lineHeight: 1.35, padding: "5px 7px", borderRadius: 8, border: `1px ${state.proposal ? "dashed" : "solid"} ${tone(state.tone).solid}`, background: state.proposal ? "transparent" : tone(state.tone).soft, color: state.proposal ? tokens.muted : tokens.fg, cursor: "pointer", fontFamily: "inherit", overflowWrap: "anywhere", minWidth: 0 }}>
                    {state.badge ? <Pill size="sm" tone={state.tone}>{state.badge}</Pill> : null}
                    {post.scheduledAt ? (state.proposal ? <span>{new Date(post.scheduledAt).toLocaleTimeString(undefined, { timeZone: tz, hour: "2-digit", minute: "2-digit" })}</span> : <strong>{new Date(post.scheduledAt).toLocaleTimeString(undefined, { timeZone: tz, hour: "2-digit", minute: "2-digit" })}</strong>) : null}{" "}
                    {post.body.slice(0, 60)}
                    <div style={{ color: state.tone === "bad" && state.proposal ? tone("bad").fg : tokens.muted }}>{[state.label, post.destinations.map((d) => platformLabel(d.platform)).join(", ")].filter(Boolean).join(" · ")}</div>
                  </button>
                );
              })}
            </div>
          );
        })}
      </div>
    </div>
  );
}
