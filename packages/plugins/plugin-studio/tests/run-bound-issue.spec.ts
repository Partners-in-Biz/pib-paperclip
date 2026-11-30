/**
 * PAR-15533: Studio opts in to `issues.read.run-bound-private`, so the host may answer `ctx.issues.get` with the
 * private board-chat thread its own run is bound to. `loadIssue` then resolves it; a `null` stays `unknown_issue`.
 */
import { describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import manifest from "../src/manifest.js";
import { loadIssue } from "../src/scope.js";

const CO = "11111111-1111-4111-8111-111111111111";
const ctxWith = (issue: unknown) => ({ issues: { get: vi.fn(async () => issue) } }) as unknown as PluginContext;

describe("run-bound private issue (PAR-15533)", () => {
  it("declares the opt-in next to issues.read", () => {
    expect(manifest.capabilities).toContain("issues.read");
    expect(manifest.capabilities).toContain("issues.read.run-bound-private");
  });

  it("loadIssue resolves the thread the host returns", async () => {
    const ctx = ctxWith({ id: "issue-thread", projectId: null });
    await expect(loadIssue(ctx, CO, "issue-thread")).resolves.toEqual({ id: "issue-thread", projectId: null });
    expect(ctx.issues.get).toHaveBeenCalledWith("issue-thread", CO);
  });

  it("loadIssue still refuses with unknown_issue when the host answers null", async () => {
    await expect(loadIssue(ctxWith(null), CO, "issue-thread")).rejects.toMatchObject({ code: "unknown_issue" });
  });
});
