/**
 * PAR-16197 T2a: whether the crawl gate holds a sprint's ranking work right now. Its own module so tasks, Needs you and the
 * sprint page read it without importing each other.
 */
import * as db from "../db.js";
import { CRAWL_GATE_CATEGORY, CRAWL_GATE_MAX_AGE_HOURS, CRAWL_GATE_SOURCE, gateApplies } from "../engine/crawl-gate.js";
import type { Env } from "./common.js";

/**
 * PAR-16197 T2a: the crawl gate's top reason while it holds a v5 sprint's ranking work, else null. Only an open `crawl-gate`
 * finding the daily live probe refreshed within CRAWL_GATE_MAX_AGE_HOURS counts; a v4 sprint is never held.
 */
export async function crawlHoldReason(env: Env, sprint: Pick<db.Sprint, "id" | "companyId" | "templateVersion">): Promise<string | null> {
  if (!gateApplies(sprint)) return null;
  const open = await db.openCrawlGateFindings(env.ctx.db, sprint.companyId, { sprintId: sprint.id, source: CRAWL_GATE_SOURCE, category: CRAWL_GATE_CATEGORY, maxAgeHours: CRAWL_GATE_MAX_AGE_HOURS });
  return open[0]?.finding ?? null;
}
