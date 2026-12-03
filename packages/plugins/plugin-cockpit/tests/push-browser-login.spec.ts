/** Browser-login push (PAR-16238 T6) on the sdk harness with a fake daemon status and a fake notifier. */
import type { Issue } from "@paperclipai/plugin-sdk";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import { rememberCompany } from "@partnersinbiz/pib-plugin-kit";
import { describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env.js";
import manifest from "../src/manifest.js";
import { JOBS, VERSION } from "../src/constants.js";
import { browserLoginPush, LIVE_TAB_PANEL, MAX_FAILURES, REMINDER_MS } from "../src/push/triggers-browser-login.js";
import pkg from "../package.json" with { type: "json" };

const OWNER_CO = "b1800000-0000-4000-8000-000000000001";
const OTHER_CO = "b1800000-0000-4000-8000-000000000002";
const AGENT = "b1800000-0000-4000-8000-000000000021";
const ID = "pib:meta";
const at = "2026-12-03T08:00:00.000Z";
const issue = (n: number, over: Partial<Issue> = {}) => ({ id: `b1800000-0000-4000-8000-0000000009${String(n).padStart(2, "0")}`, identifier: `PAR-${n}`, companyId: OWNER_CO, title: `T${n}`, status: "blocked", assigneeAgentId: AGENT, createdAt: at, updatedAt: at, ...over }) as Issue;
const row = (i: string, reason = "session_expired", identity = ID) => ({ identity, issue: i, reason, at });

async function setup(opts: { config?: Record<string, unknown> | null; company?: string; issues?: Issue[] } = {}) {
  const company = opts.company ?? OWNER_CO;
  const harness = createTestHarness({ manifest, config: opts.config === undefined ? { browserLive: "takeover" } : (opts.config as Record<string, unknown>) });
  harness.seed({
    companies: [{ id: OWNER_CO, name: "Partners in Biz", issuePrefix: "PAR" } as never, { id: OTHER_CO, name: "Client", issuePrefix: "CLI" } as never],
    issues: opts.issues ?? [issue(1)],
  });
  await rememberCompany(harness.ctx, company);
  let nowMs = Date.parse("2026-12-03T10:00:00Z");
  const waiting: unknown[] = [row("PAR-1")];
  const state = { down: false };
  const env = { ctx: harness.ctx, now: () => new Date(nowMs), skills: {} } as unknown as Env;
  const notify = vi.fn(async (..._a: unknown[]) => undefined);
  const run = () => browserLoginPush(env, {
    readStatus: async () => { if (state.down) throw new Error("down"); return { waiting: [...waiting] }; },
    notify: notify as never,
  });
  // The status cache is per worker and 3 s long: every step moves the clock a minute.
  const tick = async (ms = 60_000) => { nowMs += ms; return run(); };
  return { harness, waiting, state, notify, run, tick };
}
const marker = (h: { ctx: Pick<ReturnType<typeof createTestHarness>["ctx"], "state"> }) => h.ctx.state.get({ scopeKind: "company", scopeId: OWNER_CO, namespace: "cockpit", stateKey: `browser-login-push:${ID}` });

describe("browser-login-push", () => {
  it("first wakeable row: exactly one push with the side-panel link; the marker is written", async () => {
    const t = await setup();
    await t.run();
    expect(t.notify).toHaveBeenCalledTimes(1);
    expect(t.notify.mock.calls[0][1]).toMatchObject({ companyId: OWNER_CO, title: `Login needed: ${ID}`, issueRef: `browser-login:${ID}`, url: `/issues/PAR-1?sidePanel=${LIVE_TAB_PANEL}` });
    expect(await marker(t.harness)).toMatchObject({ failures: 0 });
  });

  it("same episode a minute later: none; after 6 h one reminder", async () => {
    const t = await setup();
    await t.run();
    await t.tick();
    expect(t.notify).toHaveBeenCalledTimes(1);
    await t.tick(REMINDER_MS);
    expect(t.notify).toHaveBeenCalledTimes(2);
    await t.tick();
    expect(t.notify).toHaveBeenCalledTimes(2);
  });

  it("an empty wake list deletes the state; the next expiry pushes again", async () => {
    const t = await setup();
    await t.run();
    t.waiting.length = 0;
    await t.tick();
    expect(await marker(t.harness)).toBeNull();
    t.waiting.push(row("PAR-1"));
    await t.tick();
    expect(t.notify).toHaveBeenCalledTimes(2);
  });

  it("no push for handoff_open, non-wakeable rows, a non-owner company, unsaved settings, a down daemon", async () => {
    const a = await setup({ issues: [issue(1, { status: "done" })] });
    await a.run();
    a.waiting.push(row("PAR-1", "handoff_open"));
    await a.tick();
    const b = await setup({ company: OTHER_CO });
    await b.run();
    const c = await setup({ config: {} });
    await c.run();
    const d = await setup();
    d.state.down = true;
    await d.run();
    for (const t of [a, b, c, d]) expect(t.notify).not.toHaveBeenCalled();
    expect(await marker(d.harness)).toBeNull();
  });

  it("a handoff_open-only list sends nothing", async () => {
    const t = await setup();
    t.waiting.splice(0, 1, row("PAR-1", "handoff_open"));
    await t.run();
    expect(t.notify).not.toHaveBeenCalled();
  });

  it("a marker write that throws sends nothing", async () => {
    const t = await setup();
    const set = t.harness.ctx.state.set.bind(t.harness.ctx.state);
    vi.spyOn(t.harness.ctx.state, "set").mockImplementation(async (k, v) => {
      if ((k as { stateKey: string }).stateKey.startsWith("browser-login-push:")) throw new Error("db down");
      return set(k, v);
    });
    await t.run();
    expect(t.notify).not.toHaveBeenCalled();
  });

  it("a push that throws is retried each minute and stops at the failure ceiling", async () => {
    const t = await setup();
    t.notify.mockRejectedValue(new Error("push down"));
    await t.run();
    for (let i = 0; i < 6; i++) await t.tick();
    expect(t.notify).toHaveBeenCalledTimes(MAX_FAILURES);
    expect(await marker(t.harness)).toMatchObject({ failures: MAX_FAILURES });
    // The episode ends, then a new one starts clean.
    t.waiting.length = 0;
    await t.tick();
    t.waiting.push(row("PAR-1"));
    t.notify.mockResolvedValue(undefined);
    await t.tick();
    expect(t.notify).toHaveBeenCalledTimes(MAX_FAILURES + 1);
  });

  it("a success between failures resets the failure count", async () => {
    const t = await setup();
    t.notify.mockRejectedValueOnce(new Error("x")).mockRejectedValueOnce(new Error("x")).mockResolvedValueOnce(undefined);
    await t.run();
    await t.tick();
    await t.tick(); // third attempt succeeds
    expect(await marker(t.harness)).toMatchObject({ failures: 0 });
    t.notify.mockRejectedValueOnce(new Error("x"));
    await t.tick(REMINDER_MS); // reminder fails once (failures 1, not 3)
    await t.tick(); // still retried
    expect(t.notify).toHaveBeenCalledTimes(5);
  });

  it("with the setting off the link has no sidePanel and the body says so", async () => {
    const t = await setup({ config: { browserLive: "off" } });
    await t.run();
    const arg = t.notify.mock.calls[0][1] as { url: string; body: string };
    expect(arg.url).toBe("/issues/PAR-1");
    expect(arg.body).toMatch(/Live browser is turned off/);
  });

  it("groups tasks by identity: one push per identity", async () => {
    const t = await setup({ issues: [issue(1), issue(2)] });
    t.waiting.push(row("PAR-2"), row("PAR-2", "session_expired", "pib:other"));
    await t.run();
    expect(t.notify).toHaveBeenCalledTimes(2);
  });

  it("registers one job on a minute schedule and one version", () => {
    expect(manifest.jobs?.find((j) => j.jobKey === JOBS.browserLoginPush)?.schedule).toBe("* * * * *");
    expect(manifest.version).toBe(VERSION);
    expect(pkg.version).toBe(VERSION);
  });
});
