/**
 * Create a Paperclip issue for a person or an agent, and wake the agent.
 *
 * Issues created by a plugin do not wake their assignee on their own. An
 * agent-assigned issue must be `todo` (not backlog) and needs an explicit
 * `requestWakeup` (capability `issues.wakeup`).
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { ownerUserFor } from "./cockpit.js";
import { capDescription, saveFullDescription } from "./long-description.js";

type CreateInput = Parameters<PluginContext["issues"]["create"]>[0];

/**
 * The person or agent run that caused a wake (PAR-17088). Without one the host runs the wake as the standing agent
 * service, so a wake a person's click or an agent's tool call caused must pass it.
 */
export type WakeActor = { actorUserId?: string | null; actorAgentId?: string | null; actorRunId?: string | null };

/**
 * `actingUserId`: the person whose click made the plugin create this task. It
 * becomes the task's creator ("Created by" shows that person). Leave it out for
 * automation-made tasks: they show their origin (`originKind`) by name instead.
 * An explicit `actor` in the input wins.
 */
export function creatorActor(actingUserId: string | null | undefined): CreateInput["actor"] | undefined {
  const userId = typeof actingUserId === "string" ? actingUserId.trim() : "";
  return userId ? { actorUserId: userId } : undefined;
}

/**
 * `systemOpened`: the plugin opens this task by itself (a plan, a needs-you card), not as the choice of the person
 * whose click triggered it (PAR-18098). The task's responsible person is then an internal one, `responsibleUserId`
 * or else the company owner, and never the acting person, who may be a restricted client member without access to
 * the task's project. Do not set it for a task that person asked for.
 */
export async function createWorkIssue(
  ctx: PluginContext,
  input: CreateInput & { wake?: boolean; wakeReason?: string; actingUserId?: string | null; wakeActor?: WakeActor | null; systemOpened?: boolean; fullDescription?: string | null; capLongDescription?: boolean; descriptionTail?: string },
): Promise<{ id: string; woke: boolean }> {
  const { wake = true, wakeReason, actingUserId, wakeActor, systemOpened, fullDescription, capLongDescription, descriptionTail = "", ...create } = input;
  const actor = create.actor ?? creatorActor(actingUserId);
  const responsible = systemOpened
    ? create.responsibleUserId ?? (await ownerUserFor(ctx, create.companyId).catch(() => ({ userId: null }))).userId
    : null;
  // Opt in with `capLongDescription`: over 3,000 characters the description is cut and the whole text goes to the `full-description` document (PAR-19459).
  // A caller that already cut its own description (keeping a tail) passes the whole text as `fullDescription`.
  const capped = fullDescription ? { description: create.description, full: fullDescription } : capLongDescription ? capDescription(create.description, undefined, descriptionTail) : { description: typeof create.description === "string" ? `${create.description}${descriptionTail}` : create.description, full: null };
  const issue = await ctx.issues.create({
    status: "todo",
    ...create,
    ...(capped.description !== undefined ? { description: capped.description } : {}),
    ...(responsible ? { responsibleUserId: responsible, systemOpened: true } : {}),
    ...(actor ? { actor } : {}),
  });
  if (capped.full) await saveFullDescription(ctx, issue.id, create.companyId, capped.full);
  let woke = false;
  if (wake && create.assigneeAgentId) {
    try {
      // The wake is caused by whoever created the task (PAR-17088): the acting person, or the explicit actor.
      // `wakeActor` names the cause of the wake alone (an agent run's tool call), leaving the creator as it is.
      const cause = wakeActor ?? actor;
      await ctx.issues.requestWakeup(issue.id, create.companyId, {
        reason: wakeReason ?? "Assigned by plugin",
        idempotencyKey: `wake:${issue.id}`,
        ...(cause ?? {}),
      });
      woke = true;
    } catch (error) {
      ctx.logger.info("Issue wakeup skipped", {
        issueId: issue.id,
        stage: "wakeup",
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { id: issue.id, woke };
}

/** `actor` names who caused the wake (PAR-17088); leave it out for a job, timer or webhook. */
export async function wakeIssue(ctx: PluginContext, issueId: string, companyId: string, reason: string, actor?: WakeActor): Promise<boolean> {
  try {
    await ctx.issues.requestWakeup(issueId, companyId, { reason, idempotencyKey: `wake:${issueId}:${Date.now()}`, ...(actor ?? {}) });
    return true;
  } catch (error) {
    ctx.logger.info("Issue wakeup skipped", { issueId, stage: "wakeup", reason: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

const IDLE_POLL_MS = 10_000;
const IDLE_MAX_WAIT_MS = 10 * 60_000;

/**
 * Wakes the assignee once the issue's current run has ended. A wake sent while
 * a run still holds the issue is coalesced into that run and lost, which is what
 * happens when an agent closes an issue and a check reopens it before the run
 * is over. Wakes now when no run holds the issue; otherwise polls in the
 * background (every 10 s, for up to 10 min) and wakes when it is free. The
 * wake sweeper picks it up if the worker restarts first. Returns true when it
 * woke now. `sleep` is injectable for tests.
 */
export async function wakeIssueWhenIdle(
  ctx: PluginContext,
  issueId: string,
  companyId: string,
  reason: string,
  options: { pollMs?: number; maxWaitMs?: number; sleep?: (ms: number) => Promise<void>; actor?: WakeActor } = {},
): Promise<boolean> {
  const pollMs = options.pollMs ?? IDLE_POLL_MS;
  const maxWaitMs = options.maxWaitMs ?? IDLE_MAX_WAIT_MS;
  const actor = options.actor;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref?.()));
  // A read error is "unknown": the caller retries on the next poll. Only a missing issue is "gone".
  const heldByRun = async (): Promise<boolean | "gone" | "unknown"> => {
    try {
      const issue = await ctx.issues.get(issueId, companyId);
      if (!issue) return "gone";
      return Boolean((issue as { executionRunId?: string | null }).executionRunId);
    } catch {
      return "unknown";
    }
  };
  const first = await heldByRun();
  if (first === "gone") return false;
  if (first === false || first === "unknown") return wakeIssue(ctx, issueId, companyId, reason, actor);
  void (async () => {
    for (let waited = 0; waited < maxWaitMs; waited += pollMs) {
      await sleep(pollMs);
      const held = await heldByRun();
      if (held === "gone") return;
      if (held === false) {
        await wakeIssue(ctx, issueId, companyId, reason, actor);
        return;
      }
    }
    ctx.logger.info("Issue wakeup gave up waiting for the run to end", { issueId, stage: "wakeup" });
  })().catch((error) => ctx.logger.info("Issue wakeup wait failed", { issueId, stage: "wakeup", reason: error instanceof Error ? error.message : String(error) }));
  return false;
}

/**
 * Only a person decides an approval. When an agent (a Reviewer, or the agent
 * that asked) marks one done or cancelled, call this: the issue is reopened,
 * taken off the agent and handed to the person (`userId`, else the company
 * owner: the Cockpit roles, the host's default responsible user, then the last
 * owner this plugin saw), with a comment saying why. Returns false when
 * the host refused, so the caller can log it.
 */
export async function reopenApprovalForPerson(
  ctx: PluginContext,
  input: { issueId: string; companyId: string; userId?: string | null; what?: string | null },
): Promise<boolean> {
  // An approval is never right unassigned, so this path may use the last owner the plugin saw (like `resolveApprover`).
  const userId = input.userId ?? (await ownerUserFor(ctx, input.companyId, { lastKnown: true })).userId;
  try {
    await ctx.issues.update(input.issueId, { status: "todo", assigneeAgentId: null, assigneeUserId: userId }, input.companyId);
  } catch (error) {
    ctx.logger.info("Could not hand the approval back to a person", { issueId: input.issueId, stage: "reopen", reason: error instanceof Error ? error.message : String(error) });
    return false;
  }
  try {
    const what = input.what ? ` (${input.what})` : "";
    await ctx.issues.createComment(
      input.issueId,
      `An agent closed this approval${what}, so it is open again${userId ? " and assigned to its approver" : ""}. Only a person can decide it: mark it **done** to approve or **cancelled** to refuse.`,
      input.companyId,
    );
  } catch (error) {
    ctx.logger.info("Could not comment on the reopened approval", { issueId: input.issueId, stage: "reopen", reason: error instanceof Error ? error.message : String(error) });
  }
  return true;
}
