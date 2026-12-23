/**
 * PAR-23228: `issues.read.run-bound-private` lets the host answer a tool call with
 * the private task its run is bound to. Only access-request may use that: any
 * other tool could copy what it reads to a place other people can see.
 *
 * The readers on `ctx.issues` are replaced in place, once, at registration, so
 * everything keeps the same `ctx` and `env` (caches and event subscriptions are
 * keyed on them) and new code is covered without knowing about this.
 */
import type { PluginContext } from "@paperclipai/plugin-sdk";

type Issues = PluginContext["issues"];

const hostGet = new WeakMap<PluginContext, Issues["get"]>();

/**
 * Makes `get`, `listAttachments` and `accessPeople` answer as they did without the
 * opt-in. `relations.get` never follows the opt-in: the host refuses it on every
 * private task, which is how such a task is told apart. This costs one more host
 * call per read. When that call fails for any other reason the read throws too,
 * so an outage does not look like a missing task.
 *
 * `getAttachmentContent` follows the opt-in as well; the Cockpit does not call it.
 */
export function hideRunBoundPrivate(ctx: PluginContext): void {
  if (hostGet.has(ctx)) return;
  const issues = ctx.issues;
  const get = issues.get.bind(issues);
  const listAttachments = issues.listAttachments?.bind(issues);
  const accessPeople = issues.accessPeople?.bind(issues);
  hostGet.set(ctx, get);

  const isOpen = async (issueId: string, companyId: string): Promise<boolean> => {
    try {
      await issues.relations.get(issueId, companyId);
      return true;
    } catch (error) {
      if (/not found/i.test(error instanceof Error ? error.message : String(error))) return false;
      throw error;
    }
  };

  issues.get = async (issueId, companyId) => {
    const issue = await get(issueId, companyId);
    return issue && (await isOpen(issue.id, companyId)) ? issue : null;
  };
  if (listAttachments) issues.listAttachments = async (issueId, companyId) => ((await isOpen(issueId, companyId)) ? listAttachments(issueId, companyId) : []);
  if (accessPeople) issues.accessPeople = async (issueId, companyId) => ((await isOpen(issueId, companyId)) ? accessPeople(issueId, companyId) : null);
}

/** For access-request alone: the private task the calling run is bound to, else null. */
export async function readRunBoundPrivate(ctx: PluginContext, issueId: string, companyId: string): ReturnType<Issues["get"]> {
  return (await hostGet.get(ctx)?.(issueId, companyId)) ?? null;
}
