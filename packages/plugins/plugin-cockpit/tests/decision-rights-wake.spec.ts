/**
 * PAR-17088: a question an agent raises and that decision rights route to a seat wakes that seat as the asking run.
 * The seat's Decision issue is opened (or re-woken) by the agent's tool call, so the wake names that run and agent.
 * Decision rights need the seat in company config, so this lives beside the Postgres spec in a unit spec.
 */
import { describe, expect, it } from "vitest";
import { createEnv, registerCockpit } from "../src/register.js";
import { fakeCtx, fixedClock } from "./helpers/fake-ctx.js";

const A = "company-a";
const SEAT = "pib-seat-0001";
const RUN = { agentId: "seo", runId: "run-1", companyId: A, projectId: "" };

function setup() {
  const fake = fakeCtx({
    savedConfigs: { [A]: { healthIssue: true, decisionRights: { ownProducts: ["Velox"], seats: { other: SEAT } } } },
    prefixes: { [A]: "PIB" },
    agents: [
      { id: SEAT, companyId: A, name: "PiB", status: "active" },
      { id: "seo", companyId: A, name: "Sam", status: "active" },
    ],
  });
  const env = createEnv(fake.ctx, fixedClock("2026-09-26T10:00:00.000Z").now);
  registerCockpit(fake.ctx, env);
  return fake;
}

describe("decision rights wake the seat as the asking run (PAR-17088)", () => {
  it("names the asking run and agent on the wake of the seat's Decision issue", async () => {
    const s = setup();
    const issue = await s.ctx.issues.create({ companyId: A, title: "Ship the Velox page", description: "", status: "in_progress", assigneeAgentId: "seo" } as never);
    const result = (await s.tools.get("ask-owner")!(
      { issueId: issue.id, question: "Is this page copy good enough to publish?", why: "The sprint waits on it.", kind: "decision", options: ["Yes", "No"], links: [{ label: "The issue", href: "/PIB/issues/PIB-1" }] },
      RUN,
    )) as { error?: string; data: Record<string, any> };
    expect(result.error).toBeUndefined();
    expect(result.data.routedTo).toMatchObject({ agentId: SEAT });
    // The seat's Decision issue is a wake the asking run caused: it names that run and that agent, and no person.
    const seatWakes = s.wakeOptions.filter((w) => w.issueId !== issue.id);
    expect(seatWakes.length).toBeGreaterThan(0);
    for (const w of seatWakes) {
      expect(w.options).toMatchObject({ actorRunId: "run-1", actorAgentId: "seo" });
      expect(w.options).not.toHaveProperty("actorUserId");
    }
  });
});
