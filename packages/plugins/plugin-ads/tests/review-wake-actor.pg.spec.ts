/**
 * PAR-17088: a wake the ads agent's or the Reviewer's tool call causes names that agent run, not the standing service.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { recordReview, reviseProposal } from "../src/proposals.js";
import { embeddedAvailable, startPg, type Pg } from "./helpers/pg.js";
import { ADS_AGENT, REVIEWER, world, type World } from "./helpers/world.js";
import { CREATE, propose, syncedAccount } from "./helpers/scenario.js";

const available = await embeddedAvailable();
let pg: Pg;
beforeAll(async () => {
  if (available) pg = await startPg();
}, 120_000);
afterAll(async () => {
  if (available) await pg.stop();
});

/** Records every requestWakeup the world's issue API receives, with the options it carried. */
function recordWakes(w: World) {
  const wakes: Array<{ issueId: string; options: Record<string, unknown> }> = [];
  const issues = w.ctx.issues as unknown as { requestWakeup: (...args: unknown[]) => Promise<unknown> };
  const original = issues.requestWakeup.bind(issues);
  issues.requestWakeup = async (issueId: unknown, companyId: unknown, options: unknown) => {
    wakes.push({ issueId: issueId as string, options: (options ?? {}) as Record<string, unknown> });
    return original(issueId, companyId, options);
  };
  return wakes;
}

describe.skipIf(!available)("run-caused wakes from the ads tools", () => {
  let w: World;
  let accountId: string;
  beforeEach(async () => {
    await pg.reset();
    w = await world(pg);
    ({ accountId } = await syncedAccount(w));
  });

  it("the Reviewer's changes wake the ads agent as the Reviewer's run", async () => {
    const p = await propose(w, CREATE(accountId));
    const wakes = recordWakes(w);
    await recordReview(w.rt(), { agentId: REVIEWER, runId: "run-reviewer-1" }, { proposalId: p.id, verdict: "changes", notes: "Landing page is missing." });
    const mine = wakes.filter((x) => x.issueId === p.approval_issue_id);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.options).toMatchObject({ actorRunId: "run-reviewer-1", actorAgentId: REVIEWER });
  });

  it("a revision the ads agent makes wakes the Reviewer as the ads agent's run", async () => {
    const p = await propose(w, CREATE(accountId));
    await recordReview(w.rt(), { agentId: REVIEWER }, { proposalId: p.id, verdict: "changes", notes: "Landing page is missing." });
    const wakes = recordWakes(w);
    await reviseProposal(w.rt(), { agentId: ADS_AGENT, runId: "run-ads-1" }, p.id, { name: "Spring leads (revised)" });
    const mine = wakes.filter((x) => x.issueId === p.approval_issue_id);
    expect(mine).toHaveLength(1);
    expect(mine[0]!.options).toMatchObject({ actorRunId: "run-ads-1", actorAgentId: ADS_AGENT });
  });
});
