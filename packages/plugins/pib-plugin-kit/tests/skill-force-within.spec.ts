import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it } from "vitest";
import { createSkillSyncer } from "../src/index.js";
import { fakeCtx } from "./helpers/fake-ctx.js";

const SKILLS = [{ skillKey: "pib-a", markdown: "a" }, { skillKey: "pib-b", markdown: "b" }];

describe("createSkillSyncer.forceWithin (PAR-21941)", () => {
  it("returns the results when the sync is fast", async () => {
    const { ctx } = fakeCtx({});
    const out = await createSkillSyncer(ctx, SKILLS).forceWithin("c1", 1000);
    expect(out.pending).toBe(false);
    expect(out.results.map((r) => r.action)).toEqual(["reset", "reset"]);
  });

  it("answers pending inside the budget when the host is slow, and the resets still finish", async () => {
    const { ctx } = fakeCtx({});
    let resets = 0;
    (ctx.skills.managed as any).reset = async () => {
      await new Promise((r) => setTimeout(r, 150));
      resets++;
    };
    const syncer = createSkillSyncer(ctx, SKILLS);
    const started = Date.now();
    const out = await syncer.forceWithin("c1", 50);
    expect(Date.now() - started).toBeLessThan(140);
    expect(out).toEqual({ results: [], pending: true });
    await new Promise((r) => setTimeout(r, 450));
    expect(resets).toBe(2);
  });

  it("resets the skills in parallel inside the calling invocation, never detached from it", async () => {
    const { ctx } = fakeCtx({});
    const invocation = new AsyncLocalStorage<string>();
    const seen: Array<string | undefined> = [];
    (ctx.skills.managed as any).reset = async () => {
      seen.push(invocation.getStore());
      await new Promise((r) => setTimeout(r, 100));
    };
    const started = Date.now();
    const out = await invocation.run("inv-1", () => createSkillSyncer(ctx, SKILLS).forceWithin("no-settings", 1000));
    expect(out.pending).toBe(false);
    expect(out.results.map((r) => r.action)).toEqual(["reset", "reset"]);
    // A detached call has no invocation id and the host refuses it for a company without saved settings.
    expect(seen).toEqual(["inv-1", "inv-1"]);
    expect(Date.now() - started).toBeLessThan(190);
  });
});
