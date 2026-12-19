/**
 * PAR-21204: a root ask looped to the root seat. The seat closed its Decision
 * saying no agent can run the step (only the owner's root SSH can), and every
 * new ask opened another Decision for the same seat. A repeat ask after such a
 * close goes to the owner as hard stop 3 and opens no second Decision.
 */
import { describe, expect, it } from "vitest";
import { ORIGIN } from "../src/constants.js";
import { createEnv, registerCockpit } from "../src/register.js";
import { saveTeam } from "../src/roles.js";
import { fakeCtx, fixedClock } from "./helpers/fake-ctx.js";

const A = "company-a";
const SIPHO = "sipho-seat-0001";
const PIB = "pib-seat-0001";
const DEV = "dev-agent-0001";
const RUN = { agentId: DEV, runId: "run-1", companyId: A, projectId: "" };

function setup() {
  const fake = fakeCtx({
    savedConfigs: { [A]: { healthIssue: true, decisionRights: { ownProducts: ["Velox"], seats: { root: SIPHO, other: PIB } } } },
    prefixes: { [A]: "PAR" },
    agents: [
      { id: SIPHO, companyId: A, name: "Sipho", status: "active" },
      { id: PIB, companyId: A, name: "PiB", status: "active" },
      { id: DEV, companyId: A, name: "Dev", status: "active" },
    ],
  });
  const env = createEnv(fake.ctx, fixedClock("2026-12-19T17:00:00.000Z").now);
  registerCockpit(fake.ctx, env);
  return { ...fake, env };
}

const ROOT_ASK = {
  question: "Please run the pib-ops deploy-script install as root on the VPS (pib-ops c09b71f).",
  why: "The worker-only plugin fix waits on it.",
  kind: "decision",
  options: ["Run it", "Not now"],
  links: [{ label: "The install steps", href: "/PAR/issues/PAR-19469" }],
};

type Result = { error?: string; data: Record<string, any> };

describe("a seat that found no agent path is not asked again (PAR-21204)", () => {
  async function routedOnce(s: ReturnType<typeof setup>) {
    await saveTeam(s.env, A, { operatorAgentId: PIB }, "user-owner");
    const issue = await s.ctx.issues.create({ companyId: A, identifier: "PAR-21200", title: "Unblock the pib-ops install", description: "", status: "in_progress", assigneeAgentId: DEV } as never);
    const first = (await s.tools.get("ask-owner")!({ issueId: issue.id, ...ROOT_ASK }, RUN)) as Result;
    expect(first.error).toBeUndefined();
    expect(first.data).toMatchObject({ status: "routed", routedTo: { agentId: SIPHO, decisionClass: "root" } });
    const decisions = () => [...s.issues.values()].filter((i) => (i as { originKind?: string }).originKind === ORIGIN.decision);
    expect(decisions()).toHaveLength(1);
    return { issue, decision: decisions()[0] as { id: string }, decisions };
  }

  it("a repeat ask after the seat closed its Decision with no agent path goes to the owner as hard stop 3, with no second Decision", async () => {
    const s = setup();
    const { issue, decision, decisions } = await routedOnce(s);
    // The seat's real words on PAR-21202 / PAR-21200.
    await s.ctx.issues.createComment(decision.id, "Decision posted on PAR-21200: yes, but execution needs root SSH (no pib-root subcommand, scripts not yet installed).", A, { authorAgentId: SIPHO });
    await s.ctx.issues.createComment(issue.id, "DECISION (root on the server or a board-only setting): yes, install approved. Sipho cannot run it: pib-root has no install subcommand, /root/pib-ops is root-only. Someone with root SSH must run the steps.", A, { authorAgentId: SIPHO });
    await s.ctx.issues.update(decision.id, { status: "done" } as never, A);

    const again = (await s.tools.get("ask-owner")!({ issueId: issue.id, ...ROOT_ASK }, RUN)) as Result;
    expect(again.error).toBeUndefined();
    expect(again.data).toMatchObject({ status: "asked", handedToOwner: true, hardStop: "logins" });
    expect(decisions()).toHaveLength(1);
    expect(s.issues.get(issue.id)).toMatchObject({ assigneeUserId: "user-owner", status: "in_review" });
  });

  it("a seat that decided and closed without saying it cannot do it is asked again as before", async () => {
    const s = setup();
    const { issue, decision, decisions } = await routedOnce(s);
    await s.ctx.issues.createComment(issue.id, "DECISION (root on the server or a board-only setting): yes, run it with pib-root.", A, { authorAgentId: SIPHO });
    await s.ctx.issues.update(decision.id, { status: "done" } as never, A);
    const again = (await s.tools.get("ask-owner")!({ issueId: issue.id, ...ROOT_ASK }, RUN)) as Result;
    expect(again.data).toMatchObject({ status: "routed", routedTo: { agentId: SIPHO } });
    expect(decisions()).toHaveLength(2);
  });

  it("comments that cannot be read leave the route as before: to the seat", async () => {
    const s = setup();
    const { issue, decision } = await routedOnce(s);
    await s.ctx.issues.createComment(decision.id, "DECISION: needs the owner root session, no agent path", A, { authorAgentId: SIPHO });
    await s.ctx.issues.update(decision.id, { status: "done" } as never, A);
    (s.ctx.issues as { listComments: unknown }).listComments = async () => {
      throw new Error("comments unavailable");
    };
    const again = (await s.tools.get("ask-owner")!({ issueId: issue.id, ...ROOT_ASK }, RUN)) as Result;
    expect(again.data).toMatchObject({ status: "routed", routedTo: { agentId: SIPHO } });
  });

  it("words that are not the seat's own do not count", async () => {
    const s = setup();
    const { issue, decision } = await routedOnce(s);
    // The asker (or anyone but the seat) saying it does not end the seat's turn.
    await s.ctx.issues.createComment(decision.id, "If you still have no way to run it, close this with \"DECISION: needs the owner root session, no agent path\".", A, { authorAgentId: PIB });
    await s.ctx.issues.update(decision.id, { status: "cancelled" } as never, A);
    const again = (await s.tools.get("ask-owner")!({ issueId: issue.id, ...ROOT_ASK }, RUN)) as Result;
    expect(again.data).toMatchObject({ status: "routed", routedTo: { agentId: SIPHO } });
  });
});
