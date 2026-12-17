/**
 * Per-company dry run (rule PAR-10592, W1-26): a canary company runs every outbound email flow while nothing leaves.
 *
 * - The setting lives in company plugin state (`mailbox-dry-run/setting`), no table. Default off; anything that is not
 *   a stored `{ dryRun: true }` reads as off.
 * - Only the company owner, signed in, switches it (`setDryRun`). An agent is refused whichever way it calls: an agent
 *   key or a run token (actor type `agent`), or a person's session used inside a run (actor carries a run id).
 * - While it is on, `pickSender` answers `dry-run` for every send of the company and `performSend` hands the message to
 *   an in-memory `MockEmailProvider` (no network, no Gmail, no provider account). The send row is stored as sent with
 *   provider `mock`, so the result and `mail-status` say `dryRun: true`.
 * - Email only: SMS and WhatsApp do not go through the Mailbox and are not touched.
 */
import type { PluginContext, PluginPerformActionContext } from "@paperclipai/plugin-sdk";
import { LOCAL_BOARD_USER_ID } from "@partnersinbiz/pib-plugin-kit";
import { MailboxError } from "./domain.js";
import { MockEmailProvider } from "./esp/mock.js";

/** The provider name a dry-run send is stored under; a send row with it is a dry run. */
export const DRY_RUN_PROVIDER = "mock";

export interface DryRunSetting {
  dryRun: boolean;
  /** When and by whom it was last switched (null when never). */
  at: string | null;
  by: string | null;
}

const stateKey = (companyId: string) => ({ scopeKind: "company" as const, scopeId: companyId, namespace: "mailbox-dry-run", stateKey: "setting" });

/** The company's setting. Throws when it cannot be read, so a send waits for the retry instead of going out unchecked. */
export async function readDryRun(ctx: Pick<PluginContext, "state">, companyId: string): Promise<DryRunSetting> {
  const value = (await ctx.state.get(stateKey(companyId))) as Partial<DryRunSetting> | null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return { dryRun: false, at: null, by: null };
  return { dryRun: value.dryRun === true, at: typeof value.at === "string" ? value.at : null, by: typeof value.by === "string" ? value.by : null };
}

export const DRY_RUN_OWNER_ONLY = "Only the company owner, signed in to Paperclip, can switch the Mailbox dry run. Agents cannot.";

/** Owner-only switch. Refuses agents (agent key or run token), a session used inside a run, and every non-owner. */
export async function setDryRun(ctx: Pick<PluginContext, "state" | "access" | "logger">, context: PluginPerformActionContext, params: Record<string, unknown>, nowMs: number): Promise<DryRunSetting> {
  const companyId = typeof context.companyId === "string" ? context.companyId.trim() : "";
  if (!companyId) throw new MailboxError("A company is required");
  const actor = context.actor;
  const userId = actor?.type === "user" && typeof actor.userId === "string" ? actor.userId.trim() : "";
  if (!userId || actor.agentId || actor.runId) throw new MailboxError(DRY_RUN_OWNER_ONLY);
  if (userId !== LOCAL_BOARD_USER_ID) {
    let role: string | null | undefined;
    try {
      const members = await ctx.access.members.list({ companyId });
      role = members.find((m) => m.principalType === "user" && m.principalId === userId && m.status === "active")?.membershipRole;
    } catch {
      throw new MailboxError("Cannot verify your role in this company");
    }
    if (role !== "owner") throw new MailboxError(DRY_RUN_OWNER_ONLY);
  }
  if (typeof params.dryRun !== "boolean") throw new MailboxError("dryRun must be true or false");
  const next: DryRunSetting = { dryRun: params.dryRun, at: new Date(nowMs).toISOString(), by: userId };
  await ctx.state.set(stateKey(companyId), next);
  ctx.logger.info("Mailbox dry run switched", { companyId, dryRun: next.dryRun, by: userId });
  return next;
}

/** One mock outbox per company, kept in memory for the life of the worker (tests read it through `dryRunOutbox`). */
const outboxes = new Map<string, MockEmailProvider>();

export function dryRunOutbox(companyId: string): MockEmailProvider {
  let outbox = outboxes.get(companyId);
  if (!outbox) {
    outbox = new MockEmailProvider({ batching: false });
    outboxes.set(companyId, outbox);
  }
  return outbox;
}

/** Tests: forget every recorded dry-run message. */
export function forgetDryRunOutboxes(): void {
  outboxes.clear();
}
