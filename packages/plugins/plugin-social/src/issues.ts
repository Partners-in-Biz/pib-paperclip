/**
 * Paperclip issues opened by the social plugin: one per failed post and one
 * per account that needs reconnecting. Agent-assigned issues are `todo` and
 * woken (kit createWorkIssue); plugin-created issues do not wake on their own.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { ASK_OWNER_TOOL, companyRoles, createWorkIssue, linkedAgentId, resolveClientProjectId, routeWork, type ClientProjectChoice, type ClientScope } from "@partnersinbiz/pib-plugin-kit";
import { clientPrefix, formatClientParam, scopeOfRow } from "./clients.js";
import type { AccountRow, DestinationRow, PostRow } from "./db.js";
import { clip } from "./domain.js";
import { legacySocialAgent, SOCIAL_HIRE_ROLE } from "./hire.js";
import { PLATFORM_LABELS, PLUGIN_ID, SOCIAL_AGENT_KEY, SOCIAL_PROJECT_KEY, isSocialPlatform } from "./platforms.js";

export { SOCIAL_AGENT_KEY, SOCIAL_PROJECT_KEY };
export const ORIGIN_KIND = `plugin:${PLUGIN_ID}` as const;

/**
 * Origin id prefix of each kind of issue Social opens (stable; the done-checks
 * match on them): `<prefix><id>`.
 */
export const SOCIAL_ORIGINS = {
  /** Repurpose an SEO page: `repurpose:<hand-off key>` (Social agent). */
  repurpose: "repurpose:",
  /** Pick times for approved posts: `schedule:<own|company:<id>|contact:<id>>:<postId>` (Social agent). */
  schedule: "schedule:",
  /** Pick a time for one approved personal post: `schedule-mine:<postId>` (its owner; agents cannot schedule it). Must not start with `schedule:`, which is checked. */
  personalSchedule: "schedule-mine:",
  /** Reconnect an account: `account:<accountId>` (a person). */
  reconnect: "account:",
  /** The day's reply queue: `inbox:<accountId>:<day>` (Social agent). */
  replyQueue: "inbox:",
  /** A post that failed to publish: `post-failed:<postId>` (Social agent). Before 0.7.0 the bare post id. */
  publishFailed: "post-failed:",
  /** A risky comment for a person: `inbox-escalate:<itemId>`. */
  escalation: "inbox-escalate:",
  /** The Reviewer's check of a post: `review:<postId>`. */
  review: "review:",
  /** A person's weekly list of posts to sign off: `review-week:<userId>:<Monday>`. */
  weeklyReview: "review-week:",
  /** A Growth Lab week's decisions for a person: `growth:<programId>:<week>`. */
  growth: "growth:",
  /** The Account Manager's task to draft the email that carries a client's link (a Mailbox draft): `client-link-email:<postId>`. (No "approv" in the key: the kit treats such origins as approvals only a person may close.) */
  clientLinkEmail: "client-link-email:",
  /** The first plan of a scope whose account just connected: `plan:<own|company:<id>|contact:<id>>` (Social agent). The weekly routine's issues are the host's own routine issues, not these. */
  plan: "plan:",
  /** The Social agent's request for an image or video: `creative:<postId>` (Creative Producer, else the Social agent). */
  creative: "creative:",
  /** A post a person publishes by hand on a manual account: `post-by-hand:<postId>` (a person). */
  manualPost: "post-by-hand:",
} as const;

/** The company's default person, then the Cockpit owner: who gets person-only work nobody else owns. */
export async function fallbackPerson(ctx: PluginContext, companyId: string): Promise<string | undefined> {
  try {
    const person = (await ctx.companies.get(companyId))?.defaultResponsibleUserId;
    if (person) return person;
  } catch {
    // fall through to the Cockpit owner
  }
  return (await companyRoles(ctx, companyId))?.ownerUserId ?? undefined;
}

export interface SocialAssignee {
  assigneeAgentId?: string;
  assigneeUserId?: string;
  /** `social` (the Social agent), another kit role (the Operator), `person`, or `none`. */
  via: string;
}

/**
 * Who gets Social agent work: the linked Social agent when it runs, else the
 * kit route (a running Social agent the Cockpit knows, else the Operator),
 * else `person` (who owns the account or post), else the company's default
 * person or the Cockpit owner. Nothing is left unassigned when anyone exists.
 */
export async function socialAssignee(ctx: PluginContext, companyId: string, person?: string | null): Promise<SocialAssignee> {
  const agent = await socialAgent(ctx, companyId);
  if (agent.active && agent.agentId) return { assigneeAgentId: agent.agentId, via: "social" };
  const route = await routeWork(ctx, companyId, ["social"]).catch(() => null);
  if (route?.assigneeAgentId) return { assigneeAgentId: route.assigneeAgentId, via: route.via };
  const userId = person ?? (await fallbackPerson(ctx, companyId)) ?? route?.assigneeUserId ?? undefined;
  return userId ? { assigneeUserId: userId, via: "person" } : { via: "none" };
}

/** A person decides (risky comments, reconnects): `person` if known, else the default person or the Cockpit owner. */
export async function personAssignee(ctx: PluginContext, companyId: string, person?: string | null): Promise<string | undefined> {
  return person ?? (await fallbackPerson(ctx, companyId));
}

const INACTIVE_AGENT = new Set(["paused", "terminated", "pending_approval", "archived", "deleted"]);

/** True when an agent in this status picks up work. */
export function agentStatusActive(status: string | null | undefined): boolean {
  return Boolean(status && !INACTIVE_AGENT.has(status));
}

/**
 * The agent Social work goes to: the one linked through the hire flow (or by
 * hand), else one the host created from the manifest before hiring moved to
 * tasks.
 */
export async function socialAgent(ctx: PluginContext, companyId: string): Promise<{ agentId: string | null; active: boolean; status: string | null }> {
  try {
    const agentId = await linkedAgentId(ctx, companyId, SOCIAL_HIRE_ROLE, legacySocialAgent(ctx));
    if (!agentId) return { agentId: null, active: false, status: null };
    const agent = await ctx.agents.get(agentId, companyId);
    const status = agent?.status ?? null;
    return { agentId, active: agentStatusActive(status), status };
  } catch {
    return { agentId: null, active: false, status: null };
  }
}

export async function socialProjectId(ctx: PluginContext, companyId: string): Promise<string | undefined> {
  try {
    const res = await ctx.projects.managed.get(SOCIAL_PROJECT_KEY, companyId);
    return res.projectId ?? undefined;
  } catch {
    return undefined;
  }
}

/** True when `projectId` is the managed Social project (where own work and unlinked clients' issues live). Never throws. */
export async function isSocialProject(ctx: PluginContext, companyId: string, projectId: string): Promise<boolean> {
  return (await socialProjectId(ctx, companyId)) === projectId;
}

/**
 * The project to open a scope's issue in (Q1a-12). Own work, and a client with no
 * linked project, use the managed Social project; a client with a project linked
 * in the CRM (`client_projects`, projected by the CRM's `client.projects.updated`)
 * gets its own, so client work never mixes into PiB's. Never throws.
 */
export async function projectChoiceFor(ctx: PluginContext, companyId: string, scope: ClientScope): Promise<{ projectId: string | undefined; source: ClientProjectChoice["source"] }> {
  const fallback = (await socialProjectId(ctx, companyId)) ?? null;
  if (!scope) return { projectId: fallback ?? undefined, source: fallback ? "own" : "none" };
  try {
    const choice = await resolveClientProjectId(ctx, companyId, scope, { kind: "social", fallbackProjectId: fallback, restricted: { label: "Social" } });
    return { projectId: choice.projectId ?? undefined, source: choice.source };
  } catch (error) {
    ctx.logger.info("Client project lookup failed; using the Social project", { companyId, error: error instanceof Error ? error.message : String(error) });
    return { projectId: fallback ?? undefined, source: fallback ? "fallback" : "none" };
  }
}

export async function projectIdFor(ctx: PluginContext, companyId: string, scope: ClientScope): Promise<string | undefined> {
  return (await projectChoiceFor(ctx, companyId, scope)).projectId;
}

/** `projectIdFor` for a row that carries a scope (post, account, inbox item). */
export function projectIdForRow(ctx: PluginContext, companyId: string, row: Pick<PostRow, "client_kind" | "client_ref">): Promise<string | undefined> {
  return projectIdFor(ctx, companyId, scopeOfRow(row));
}

function label(platform: string): string {
  return isSocialPlatform(platform) ? PLATFORM_LABELS[platform] : platform;
}

/** How an agent should scope its tool calls for this work. */
export function scopeLine(row: Pick<PostRow, "client_kind" | "client_ref" | "client_name">): string {
  const scope = scopeOfRow(row);
  if (!scope) return "Scope: own work (PiB's own accounts). Call the Social tools without a client.";
  return `Scope: client ${row.client_name ?? scope.id} — pass \`clientKind: "${scope.kind}"\`, \`clientRef: "${scope.id}"\` (or \`client: "${formatClientParam(scope)}"\`) to the Social tools. Use only this client's accounts and media.`;
}

type WorkIssueInput = Parameters<typeof createWorkIssue>[1];

/**
 * createWorkIssue, retried without the assignee when the host refuses it
 * (e.g. a default person who is no longer a member), so the work is not lost.
 */
export async function createIssueSafely(ctx: PluginContext, input: WorkIssueInput): Promise<{ id: string; woke: boolean }> {
  try {
    return await createWorkIssue(ctx, input);
  } catch (error) {
    if (!input.assigneeUserId && !input.assigneeAgentId) throw error;
    ctx.logger.info("Issue assignee refused; creating it unassigned", { title: input.title, error: error instanceof Error ? error.message : String(error) });
    return createWorkIssue(ctx, { ...input, assigneeUserId: undefined, assigneeAgentId: undefined, wake: false });
  }
}

export async function openPublishFailureIssue(
  ctx: PluginContext,
  input: {
    companyId: string;
    post: PostRow;
    failed: Array<{ destination: DestinationRow; account: AccountRow | null }>;
    published: number;
  },
): Promise<string | null> {
  const { companyId, post } = input;
  const assignee = await socialAssignee(ctx, companyId, post.owner_user_id);
  const lines = input.failed.map(({ destination, account }) => {
    const who = account ? `${label(account.platform)} · ${account.display_name}` : `account ${destination.account_id}`;
    return `- **${who}**: ${destination.last_error ?? "failed"} (attempts: ${destination.attempts})`;
  });
  const excerpt = post.body.length > 280 ? `${post.body.slice(0, 280)}…` : post.body;
  const description = [
    `A scheduled social post did not publish to ${input.failed.length} destination${input.failed.length === 1 ? "" : "s"}` +
      (input.published ? ` (${input.published} published fine).` : "."),
    "",
    ...lines,
    "",
    scopeLine(post),
    `Post id: \`${post.id}\``,
    "",
    "> " + excerpt.replace(/\n/g, "\n> "),
    "",
    "What to do:",
    "1. Read the error with `get-post`.",
    "2. Token or permission errors: the account needs a person to sign in again (a one-time grant). The hourly token job opens a \"Reconnect …\" issue for them; check `list-connected-accounts` shows it as needs_reconnect. If no reconnect issue exists, ask once with `" + ASK_OWNER_TOOL + "` and the Social → Accounts link. Retry with `retry-post` once it is connected again.",
    "3. Content errors (too long, missing media, wrong format): draft a corrected post for only the failed accounts and send it for review (approval schedules it at its proposed time), then `detach-destination` those accounts from this post.",
    "4. Transient errors (timeouts, rate limits, 5xx): `retry-post`.",
    "Destinations that already published are never published again. Close this issue with what you did; it is checked: no destination of this post may still be failed.",
  ].join("\n");
  try {
    const issue = await createWorkIssue(ctx, {
      companyId,
      projectId: await projectIdForRow(ctx, companyId, post),
      title: `${clientPrefix(post)}Social post failed to publish`,
      description,
      priority: "high",
      originKind: ORIGIN_KIND,
      originId: `${SOCIAL_ORIGINS.publishFailed}${post.id}`,
      assigneeAgentId: assignee.assigneeAgentId,
      assigneeUserId: assignee.assigneeUserId,
      wakeReason: "Social post failed to publish",
    });
    return issue.id;
  } catch (error) {
    ctx.logger.info("Could not open the publish failure issue", { companyId, postId: post.id, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/**
 * The publish time came for a manual account: one task for a person, who posts from the post page (caption copied,
 * media shared or saved, the platform's composer opened) and marks each account as posted. Returns the issue id.
 */
export async function openManualPostIssue(
  ctx: PluginContext,
  input: { companyId: string; post: PostRow; waiting: Array<{ destination: DestinationRow; account: AccountRow }> },
): Promise<string | null> {
  const { companyId, post } = input;
  // Posting by hand is a person's step: whoever owns the post, else who added the account, else the default person.
  const assigneeUserId = await personAssignee(ctx, companyId, post.owner_user_id ?? input.waiting[0]?.account.created_by_user_id ?? null);
  const accounts = input.waiting.map(({ account }) => `- **${label(account.platform)} · ${account.display_name}**${account.handle ? ` (${account.handle})` : ""}`);
  const excerpt = post.body.length > 280 ? `${post.body.slice(0, 280)}…` : post.body;
  const where = post.scope === "personal"
    ? "Open My Social, then Posts, and open this post."
    : post.client_ref
      ? "Open the client's workspace from the CRM, go to Social, then Posts, and open this post."
      : "Open the Social page, go to Posts, and open this post.";
  try {
    const issue = await createWorkIssue(ctx, {
      companyId,
      projectId: await projectIdForRow(ctx, companyId, post),
      title: `${clientPrefix(post)}Post by hand: ${input.waiting.map(({ account }) => label(account.platform)).join(", ")}`,
      description: [
        `An approved post is ready. ${input.waiting.length === 1 ? "This account has" : "These accounts have"} no publishing link, so a person posts it:`,
        "",
        ...accounts,
        "",
        scopeLine(post),
        `Post id: \`${post.id}\``,
        "",
        "> " + excerpt.replace(/\n/g, "\n> "),
        "",
        "What to do:",
        `1. ${where}`,
        "2. Under each account, press **Post by hand**: the caption is copied, the media is shared or saved, and the platform opens (with the text in the box where the platform allows it).",
        "3. Post it there, then press **Mark as posted** and paste the link to the post.",
        "This issue closes itself when every account is marked.",
      ].join("\n"),
      priority: "medium",
      originKind: ORIGIN_KIND,
      originId: `${SOCIAL_ORIGINS.manualPost}${post.id}`,
      assigneeUserId,
      wake: false,
    });
    return issue.id;
  } catch (error) {
    ctx.logger.info("Could not open the post-by-hand issue", { companyId, postId: post.id, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

const OPEN_STATUS = new Set(["backlog", "todo", "in_progress", "in_review", "blocked"]);

/**
 * An approved personal post has no publish time: one task for its owner (agents cannot schedule it).
 * Returns the open task's id, opening one only when there is none. Never throws; null when it could not.
 */
export async function openPersonalScheduleIssue(ctx: PluginContext, companyId: string, post: PostRow, why: string): Promise<string | null> {
  const originId = `${SOCIAL_ORIGINS.personalSchedule}${post.id}`;
  try {
    const found = await ctx.issues.list({ companyId, originKind: ORIGIN_KIND, originId, limit: 50 });
    const open = found.find((issue) => issue.originId === originId && OPEN_STATUS.has(String(issue.status)));
    if (open) return open.id;
    const text = post.body.replace(/\s+/g, " ").trim();
    const issue = await createWorkIssue(ctx, {
      companyId,
      projectId: await projectIdForRow(ctx, companyId, post),
      title: `Pick a time for your post: ${clip(text, 60)}`,
      description: [
        `Your approved personal post has no publish time (${why}), so it will not go out. Only you can schedule it.`,
        "",
        `> ${clip(text, 280)}`,
        "",
        `Post id: \`${post.id}\``,
        "",
        "What to do: open My Social, then Posts, open this post, and pick a time or move it back to draft. Then close this task.",
      ].join("\n"),
      priority: "medium",
      originKind: ORIGIN_KIND,
      originId,
      assigneeUserId: await personAssignee(ctx, companyId, post.owner_user_id),
      wake: false,
    });
    return issue.id;
  } catch (error) {
    ctx.logger.info("Could not open the owner's schedule issue", { companyId, postId: post.id, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/** Every hand-post destination of the post is marked: close its task (never fails the caller). */
export async function closeManualPostIssue(ctx: PluginContext, companyId: string, issueId: string, note = "Nothing on this post waits to be posted by hand any more. Closing this issue."): Promise<void> {
  try {
    await ctx.issues.createComment(issueId, note, companyId);
    await ctx.issues.update(issueId, { status: "done" }, companyId);
  } catch (error) {
    ctx.logger.info("Could not close the post-by-hand issue", { companyId, issueId, error: error instanceof Error ? error.message : String(error) });
  }
}

export async function openReconnectIssue(ctx: PluginContext, companyId: string, account: AccountRow, reason: string): Promise<string | null> {
  // Signing in again is a person's one-time grant: whoever connected it, else the default person or the Cockpit owner.
  const assigneeUserId = await personAssignee(ctx, companyId, account.created_by_user_id);
  try {
    const issue = await createWorkIssue(ctx, {
      companyId,
      projectId: await projectIdForRow(ctx, companyId, account),
      title: `${clientPrefix(account)}Reconnect ${label(account.platform)}: ${account.display_name}`,
      description: [
        `The ${label(account.platform)} account **${account.display_name}**${account.client_ref ? ` (client ${account.client_name ?? account.client_ref})` : " (own work)"} needs to be reconnected.`,
        "",
        `Reason: ${reason}`,
        "",
        scopeLine(account),
        "",
        account.client_ref
          ? "Open the client's workspace from the CRM, go to Social → Accounts and click Reconnect on this account. Scheduled posts to it retry automatically for about an hour, then fail."
          : "Open the Social page, go to Accounts and click Reconnect on this account. Scheduled posts to it retry automatically for about an hour, then fail.",
      ].join("\n"),
      priority: "high",
      originKind: ORIGIN_KIND,
      originId: `${SOCIAL_ORIGINS.reconnect}${account.id}`,
      assigneeUserId,
      wake: false,
    });
    return issue.id;
  } catch (error) {
    ctx.logger.info("Could not open the reconnect issue", { companyId, accountId: account.id, error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}
