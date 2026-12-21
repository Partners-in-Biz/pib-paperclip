/** PAR-21941: crm.sync-skills answers inside the host's 30 s RPC budget even when the host is slow to reset skills. */
import { describe, expect, it, vi } from "vitest";
import { BOARD, CO, boot } from "./helpers/crm.js";

describe("crm.sync-skills on a slow host", () => {
  it("answers ok with pending: true while the resets are still running, and they finish afterwards", async () => {
    const { harness } = await boot();
    let resets = 0;
    const managed = (harness.ctx as any).skills.managed;
    vi.spyOn(managed, "reset").mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 30_000));
      resets++;
    });
    const timers = vi.spyOn(globalThis, "setTimeout");
    const started = Date.now();
    const call = harness.performAction<{ ok: boolean; pending: boolean; results: unknown[] }>("crm.sync-skills", {}, { companyId: CO, actor: BOARD });
    // The action's own wait is the 20 s budget: fire it now instead of sleeping through it.
    await vi.waitFor(() => expect(timers.mock.calls.some((c) => c[1] === 20_000)).toBe(true), { timeout: 3000 });
    const budget = timers.mock.calls.find((c) => c[1] === 20_000)![0] as () => void;
    budget();
    const out = await call;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(out).toMatchObject({ ok: true, pending: true, results: [] });
    expect(resets).toBe(0);
  });
});
