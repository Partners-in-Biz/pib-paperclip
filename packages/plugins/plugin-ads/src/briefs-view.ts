/** What the Briefs view on the Ads page reads (PAR-22197 section 5). Reads only; every write goes through its own action. */
import { resolveAccess } from "@partnersinbiz/pib-plugin-kit";
import { activeLearnings } from "./briefs-db.js";
import { briefRecord, briefsRecord } from "./briefs.js";
import { setExecutionOf } from "./campaign-set-state.js";
import { failedSetsOfBrief } from "./db.js";
import type { AdsRuntime } from "./runtime.js";
import { verdictsOfBrief } from "./verdicts-db.js";

/** One scope's briefs (our own unless a client is named) and what has been learnt for it. */
export async function briefsPage(rt: AdsRuntime, params: Record<string, unknown>) {
  const { scopeKey, briefs } = await briefsRecord(rt, params);
  const learnings = (await activeLearnings(rt.ctx, rt.companyId, scopeKey)).map((l) => ({ learningId: l.id, kind: l.kind, text: l.text, createdAt: l.created_at }));
  return { scopeKey, briefs, learnings };
}

/** One brief with its verdicts and its runs that failed. `canClear` mirrors the check `clearCampaignSet` makes: owner or admin. */
export async function briefPage(rt: AdsRuntime, briefId: string, userId: string | null) {
  const brief = await briefRecord(rt, briefId);
  const verdicts = await verdictsOfBrief(rt.ctx, rt.companyId, { id: brief.briefId, scope_key: brief.scopeKey });
  const failedSets = (await failedSetsOfBrief(rt.ctx, rt.companyId, brief.scopeKey, brief.briefId)).flatMap((p) => {
    const run = setExecutionOf(p);
    if (!run) return [];
    return [{
      proposalId: p.id,
      title: p.title,
      startedAt: run.startedAt,
      created: run.created,
      step: run.step,
      mismatches: run.mismatches,
      errors: run.results.filter((r) => !r.ok).map((r) => (r.error ? `${r.what}: ${r.error}` : r.what)),
      cleared: run.cleared ?? null,
    }];
  });
  const canClear = userId ? (await resolveAccess(rt.ctx, rt.companyId, { type: "user", userId })).bypass : false;
  return { ...brief, verdicts, failedSets, canClear };
}
