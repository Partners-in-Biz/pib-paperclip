import type { PluginContext } from "@paperclipai/plugin-sdk";
import { describe, expect, it } from "vitest";
import { skillVersion, syncManagedSkills } from "../src/skills.js";

const CONFLICT = "Skill version changed. Read the current version before retrying.";
const SKILL = { skillKey: "crm-records", markdown: "new" };

/**
 * A company with one skill copy, written the way the host does it: a reset reads
 * the current version, works for a while, and publishes only if nobody else
 * published in between.
 */
function fakeHost(options: { declared?: string; resetError?: () => Error | undefined; readError?: Error } = {}) {
  const declared = options.declared ?? SKILL.markdown;
  const copy = { version: 1, markdown: "old" };
  const state = new Map<string, unknown>();
  const calls = { reset: 0, reconcile: 0 };
  const ctx = {
    state: {
      get: async (k: { stateKey: string }) => state.get(k.stateKey) ?? null,
      set: async (k: { stateKey: string }, v: unknown) => void state.set(k.stateKey, v),
    },
    skills: {
      managed: {
        reset: async () => {
          calls.reset++;
          const base = copy.version;
          await new Promise((r) => setTimeout(r, 5));
          const error = options.resetError?.();
          if (error) throw error;
          if (copy.version !== base) throw new Error(CONFLICT);
          copy.version++;
          copy.markdown = declared;
        },
        reconcile: async () => {
          calls.reconcile++;
          if (options.readError) throw options.readError;
          return { defaultDrift: copy.markdown === declared ? null : { changedFiles: ["SKILL.md"] } };
        },
      },
    },
  } as unknown as PluginContext;
  const marker = () => state.get(`skill-ver:${SKILL.skillKey}`);
  return { ctx, copy, calls, marker };
}

/** A conflict raised by another writer whose text is not the declared one. */
const conflictTimes = (times: number) => {
  let left = times;
  return () => (left-- > 0 ? new Error(CONFLICT) : undefined);
};

describe("syncManagedSkills when two syncs overlap (PAR-22867)", () => {
  it("reports success for both and stores the marker", async () => {
    const host = fakeHost();
    const [first, second] = await Promise.all([
      syncManagedSkills(host.ctx, "co", [SKILL], { force: true }),
      syncManagedSkills(host.ctx, "co", [SKILL], { force: true }),
    ]);
    expect([first[0]!.action, second[0]!.action].sort()).toEqual(["reconcile", "reset"]);
    expect(host.calls.reset).toBe(2);
    expect(host.marker()).toBe(skillVersion(SKILL));
  });

  it("retries the reset once when the company's copy does not match", async () => {
    const host = fakeHost({ resetError: conflictTimes(1) });
    const [result] = await syncManagedSkills(host.ctx, "co", [SKILL]);
    expect(result!.action).toBe("reset");
    expect(host.calls.reset).toBe(2);
    expect(host.copy.markdown).toBe("new");
    expect(host.marker()).toBe(skillVersion(SKILL));
  });

  it("reports failed, with no marker, when the copy still does not match after the retry", async () => {
    const host = fakeHost({ resetError: conflictTimes(Infinity) });
    const [result] = await syncManagedSkills(host.ctx, "co", [SKILL]);
    expect(result).toEqual({ skillKey: "crm-records", action: "failed", error: CONFLICT });
    expect(host.calls.reset).toBe(2);
    expect(host.marker()).toBeUndefined();
  });

  it("reports failed for any other error, without reading the copy or retrying", async () => {
    const host = fakeHost({ resetError: () => new Error("host is down") });
    const [result] = await syncManagedSkills(host.ctx, "co", [SKILL]);
    expect(result).toEqual({ skillKey: "crm-records", action: "failed", error: "host is down" });
    expect(host.calls).toEqual({ reset: 1, reconcile: 0 });
    expect(host.marker()).toBeUndefined();
  });

  it("reports failed when the copy cannot be read after the conflict", async () => {
    const host = fakeHost({ resetError: conflictTimes(1), readError: new Error("read refused") });
    const [result] = await syncManagedSkills(host.ctx, "co", [SKILL]);
    expect(result).toEqual({ skillKey: "crm-records", action: "failed", error: "read refused" });
    expect(host.marker()).toBeUndefined();
  });
});
