/**
 * PAR-17088: a Needs you change a person or an agent run makes hands its actor to the sign-off delegate (the wake of a new
 * sign-off names it). A job's change names none. The delegate's hand-off is replaced by a spy: its own wake is tested in
 * signoff-delegate.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as db from "../src/db.js";
import { companyInfo, type Actor } from "../src/service/common.js";
import { addNeedsYou, closeSignoffItems } from "../src/service/needs-you.js";
import { tellSignoffDelegate } from "../src/service/signoff-delegate.js";
import { sprintFor, world } from "./helpers/rehearsal-world.js";

vi.mock("../src/service/signoff-delegate.js", async (orig) => ({
  ...(await orig<typeof import("../src/service/signoff-delegate.js")>()),
  tellSignoffDelegate: vi.fn(async () => undefined),
}));

const user: Actor = { kind: "user", userId: "user-peet" };
const agent: Actor = { kind: "agent", agentId: "agent-seo", runId: "run-1", responsibleUserId: "user-peet" };
const item = (key: string, taskIds: string[] = []) => ({
  key,
  kind: "task" as const,
  title: `Item ${key}`,
  why: "A reason",
  steps: [] as string[],
  links: [],
  after: "Nothing",
  check: "manual" as const,
  taskIds,
});

beforeEach(() => {
  vi.mocked(tellSignoffDelegate).mockClear();
});

describe("PAR-17088: the cause of a Needs you add or close reaches the sign-off delegate", () => {
  it("a person's add hands the person to the delegate", async () => {
    const w = world({ sprints: [sprintFor("real", { root_issue_id: "root-1" })] });
    const sprint = (await db.getSprint(w.env.ctx.db, "co-1", "sp-real"))!;
    await addNeedsYou(w.env, await companyInfo(w.env, "co-1"), sprint, item("par17088:add-person"), { actor: user });
    expect(tellSignoffDelegate).toHaveBeenCalledWith(expect.anything(), "co-1", "sp-real", { actorUserId: "user-peet" });
  });

  it("an agent run's add hands the run to the delegate", async () => {
    const w = world({ sprints: [sprintFor("real", { root_issue_id: "root-1" })] });
    const sprint = (await db.getSprint(w.env.ctx.db, "co-1", "sp-real"))!;
    await addNeedsYou(w.env, await companyInfo(w.env, "co-1"), sprint, item("par17088:add-agent"), { actor: agent });
    expect(tellSignoffDelegate).toHaveBeenCalledWith(expect.anything(), "co-1", "sp-real", { actorRunId: "run-1", actorAgentId: "agent-seo" });
  });

  it("a job's add names no cause", async () => {
    const w = world({ sprints: [sprintFor("real", { root_issue_id: "root-1" })] });
    const sprint = (await db.getSprint(w.env.ctx.db, "co-1", "sp-real"))!;
    await addNeedsYou(w.env, await companyInfo(w.env, "co-1"), sprint, item("par17088:add-job"));
    expect(tellSignoffDelegate).toHaveBeenCalledWith(expect.anything(), "co-1", "sp-real", {});
  });

  it("a person's close of a task's sign-off hands the person to the delegate", async () => {
    const w = world({ sprints: [sprintFor("real", { root_issue_id: "root-1" })] });
    const sprint = (await db.getSprint(w.env.ctx.db, "co-1", "sp-real"))!;
    const info = await companyInfo(w.env, "co-1");
    await addNeedsYou(w.env, info, sprint, item("par17088:close-person", ["t-close"]));
    vi.mocked(tellSignoffDelegate).mockClear();
    expect(await closeSignoffItems(w.env, "co-1", "sp-real", "t-close", "Decided.", "decided in Previews", user)).toBe(1);
    expect(tellSignoffDelegate).toHaveBeenCalledWith(expect.anything(), "co-1", "sp-real", { actorUserId: "user-peet" });
  });
});
