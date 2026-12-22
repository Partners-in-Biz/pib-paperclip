/**
 * Runs the memory tools. Every PiB skill tells agents to start a task with
 * memory-recall and to save lessons with memory-add (kit `COMPANY_MEMORY_SECTION`).
 */
import type { ToolResult, ToolRunContext } from "@paperclipai/plugin-sdk";
import { isOwnClient, MEMORY_TOOLS, ownCompaniesOf, parseClientParam, toolFail, toolOk, type AccessCheck } from "@partnersinbiz/pib-plugin-kit";
export { MEMORY_TOOL_DECLARATIONS, MEMORY_TOOL_NAMES } from "./declarations.js";
import type { Env } from "../env.js";
import { NAMESPACE } from "../namespace.js";
import { addFact, feedback, MemoryError, recall, review, reviewClient, search, updateFact, type Actor, type MemoryLimit } from "./service.js";

const ok = (content: string, data: unknown): ToolResult => toolOk(content, data) as ToolResult;
const fail = (message: string): ToolResult => toolFail(message) as ToolResult;

/**
 * The limit of a call whose person is limited to his own companies (PAR-20716), or null for no limit. His clients are
 * the guard's companies (CRM "Managed by") and their contacts in the Cockpit's CRM copy; own work only with the
 * own-work marker in his grant.
 */
export function memoryLimitOf(env: Env, companyId: string, check: AccessCheck | null | undefined): MemoryLimit | null {
  const own = ownCompaniesOf(check, { ownWork: true });
  if (!own) return null;
  return {
    check,
    async allows(refs) {
      if (refs.length === 0) return isOwnClient(env.ctx, NAMESPACE, companyId, own, null, { ownWork: true });
      for (const ref of refs) {
        const client = parseClientParam(ref);
        if (!client || !(await isOwnClient(env.ctx, NAMESPACE, companyId, own, client, { ownWork: true }))) return false;
      }
      return true;
    },
  };
}

/** `check` is the guard's: the read tools (recall, search, review) are `scoped` rows and keep a limited person to his clients. */
export async function runMemoryTool(env: Env, name: string, params: unknown, run: ToolRunContext, check?: AccessCheck): Promise<ToolResult> {
  const p = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
  const actor: Actor = { agentId: run.agentId ?? null, runId: run.runId ?? null, userId: null };
  const companyId = run.companyId;
  try {
    const limit = memoryLimitOf(env, companyId, check);
    if (name === MEMORY_TOOLS.recall) {
      const brief = await recall(env, companyId, p, actor, { limit });
      return ok(brief.body, { briefId: brief.briefId, method: brief.method, cached: brief.cached, facts: brief.facts, client: brief.client, area: brief.area, totalFacts: brief.totalFacts, tokens: brief.tokens });
    }
    if (name === MEMORY_TOOLS.add) {
      const result = await addFact(env, companyId, p, actor);
      return ok(result.message, { status: result.status, id: result.fact.id, fact: result.fact, similar: result.similar, superseded: result.superseded });
    }
    if (name === MEMORY_TOOLS.update) {
      const result = await updateFact(env, companyId, p);
      return ok(result.message, { fact: result.fact });
    }
    if (name === MEMORY_TOOLS.search) {
      const result = await search(env, companyId, p, actor, { limit });
      return ok(result.body, result);
    }
    if (name === MEMORY_TOOLS.feedback) {
      const result = await feedback(env, companyId, p, actor);
      return ok(result.message, result);
    }
    if (name === MEMORY_TOOLS.review) {
      if (limit) {
        const mine = await reviewClient(env, companyId, p, limit);
        const who = mine.client.names[0] ?? (mine.client.refs[0] ?? "own work");
        return ok(`${who}: ${mine.active} active facts. ${mine.duplicates.length} likely duplicates, ${mine.noisy.length} noisy facts, ${mine.staleCount} unused for 120+ days.`, mine);
      }
      const result = await review(env, companyId);
      const s = result.stats;
      return ok(
        `${s.facts.active} active facts (${s.added7d} added this week), ${s.briefs7d.total} briefs this week (${s.briefs7d.jev} by Jev, avg ${s.briefs7d.avgFacts} facts, ~${s.briefs7d.avgTokens} tokens). ${result.verdict} ${result.duplicates.length} likely duplicates, ${result.noisy.length} noisy facts, ${result.staleCount} unused for 120+ days.${result.misfiled.length ? ` ${result.misfiled.length} company-wide ${result.misfiled.length === 1 ? "fact names" : "facts name"} a client, so ${result.misfiled.length === 1 ? "it reaches" : "they reach"} every client's brief: move each with its suggestion (memory-add with that client and supersedes).` : ""}${result.skillCandidates.length ? ` ${result.skillCandidates.length} pinned or much-used ${result.skillCandidates.length === 1 ? "fact describes" : "facts describe"} how a tool or skill behaves: each belongs in its skill (improvement-propose with sourceFactId).` : ""}${result.agentsSkippingMemory.length ? ` ${result.agentsSkippingMemory.length} agent(s) started most runs without memory-recall: remind them (comment on their issues) that every task starts with it.` : ""}`,
        result,
      );
    }
    return fail(`Unknown memory tool ${name}`);
  } catch (error) {
    if (error instanceof MemoryError) return fail(error.message);
    env.ctx.logger.info("Memory tool failed", { name, error: error instanceof Error ? error.message : String(error) });
    return fail(`Memory is unavailable right now (${error instanceof Error ? error.message : String(error)}). Carry on with the task; put lessons in your closing comment under **Learned:**.`);
  }
}
