import { describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import {
  clientScopeToFocusRef,
  focusLogOf,
  focusOf,
  focusOut,
  formatMonthlyFocusPrompt,
  monthlyFocusFields,
  MONTHLY_FOCUS_AGENT_NOTE,
  MONTHLY_FOCUS_EVENTS,
  MONTHLY_FOCUS_PRODUCER_PLUGIN,
  monthIn,
  parseMonthlyFocusParams,
  readMonthlyFocus,
  registerMonthlyFocusReplies,
  requestMonthlyFocus,
} from "../src/monthly-focus.js";

function makeBus() {
  const listeners = new Map<string, Array<(e: PluginEvent) => Promise<void>>>();
  const ctx = {
    events: {
      on(name: string, fn: (e: PluginEvent) => Promise<void>) {
        const list = listeners.get(name) ?? [];
        list.push(fn);
        listeners.set(name, list);
      },
      async emit(name: string, companyId: string, payload: unknown) {
        const event = { name, companyId, payload } as unknown as PluginEvent;
        for (const fn of listeners.get(name) ?? []) await fn(event);
      },
    },
  } as unknown as Pick<PluginContext, "events">;
  return {
    ctx,
    async deliverFromProducer(event: string, companyId: string, payload: unknown) {
      const full = `plugin.${MONTHLY_FOCUS_PRODUCER_PLUGIN}.${event}`;
      const e = { name: full, companyId, payload } as unknown as PluginEvent;
      for (const fn of listeners.get(full) ?? []) await fn(e);
    },
  };
}

describe("shared monthly focus contract (PAR-15466)", () => {
  it("parses targetMetric and metric aliases identically and formats planning prompt", () => {
    const now = new Date("2026-12-02T08:00:00Z");
    const thisMonth = monthIn("Africa/Johannesburg", now);
    expect(thisMonth).toBe("2026-12");

    const parsed = parseMonthlyFocusParams(
      {
        theme: "Ship PiB Hosted Essentials",
        audience: "SA SME founders running lean teams",
        offer: "Book a 15-minute hosted workspace demo",
        proof: ["Live 38-agent workspace on AX42", "Zero-config client provisioning"],
        targetMetric: "10 qualified demo bookings",
      },
      thisMonth,
      "agent:rhea",
      now,
    );
    expect(parsed.focus).toMatchObject({
      month: "2026-12",
      theme: "Ship PiB Hosted Essentials",
      metric: "10 qualified demo bookings",
      targetMetric: "10 qualified demo bookings",
      proof: ["Live 38-agent workspace on AX42", "Zero-config client provisioning"],
    });

    const view = focusOut({ constraints: { focus: parsed.focus, focusLog: [] } }, "2026-12");
    expect(view.state).toBe("current");
    expect(view.note).toBeUndefined();
    expect(focusOf({ constraints: { focus: parsed.focus } })?.targetMetric).toBe("10 qualified demo bookings");
    expect(focusLogOf({ constraints: {} })).toEqual([]);
    const prompt = formatMonthlyFocusPrompt(view);
    expect(prompt).toContain("Ship PiB Hosted Essentials");
    expect(prompt).toContain("Target metric: 10 qualified demo bookings");
  });

  it("reports expired state when stored focus is from an earlier month", () => {
    const view = focusOut(
      {
        constraints: {
          focus: {
            month: "2026-11",
            theme: "Old theme",
            audience: "Old audience",
            offer: "Old offer",
            proof: ["Real case"],
            metric: "5 leads",
            setBy: "user:1",
            setAt: "2026-11-01T00:00:00Z",
          },
        },
      },
      "2026-12",
    );
    expect(view.state).toBe("expired");
    expect(view.focus?.targetMetric).toBe("5 leads");
    expect(view.note).toContain("2026-11");
  });

  it("round-trips over the event bus and ignores cross-company or cross-client replies", async () => {
    const bus = makeBus();
    registerMonthlyFocusReplies(bus.ctx);

    bus.ctx.events.on(MONTHLY_FOCUS_EVENTS.requested as never, async (event: PluginEvent) => {
      const p = event.payload as { requestId: string; client: { kind: string; ref: string } | null };
      // Hostile reply from another company — must be ignored
      await bus.deliverFromProducer(MONTHLY_FOCUS_EVENTS.read, "company-other", {
        requestId: p.requestId,
        client: p.client,
        thisMonth: "2026-12",
        state: "current",
        focus: { month: "2026-12", theme: "WRONG COMPANY", audience: "", offer: "", proof: [], metric: "", setBy: "", setAt: "" },
        past: [],
      });
      // Hostile reply for another client — must be ignored
      await bus.deliverFromProducer(MONTHLY_FOCUS_EVENTS.read, event.companyId, {
        requestId: p.requestId,
        client: { kind: "company", ref: "wrong-client" },
        thisMonth: "2026-12",
        state: "current",
        focus: { month: "2026-12", theme: "WRONG CLIENT", audience: "", offer: "", proof: [], metric: "", setBy: "", setAt: "" },
        past: [],
      });
      // Legitimate reply
      await bus.deliverFromProducer(MONTHLY_FOCUS_EVENTS.read, event.companyId, {
        requestId: p.requestId,
        client: p.client,
        thisMonth: "2026-12",
        state: "current",
        focus: {
          month: "2026-12",
          theme: "Velox launch",
          audience: "Runners",
          offer: "Download Velox",
          proof: ["4.9★ beta feedback"],
          targetMetric: "200 installs",
          setBy: "agent:rhea",
          setAt: "2026-12-01T08:00:00Z",
        },
        past: [],
      });
    });

    const res = await requestMonthlyFocus(bus.ctx, {
      companyId: "company-1",
      client: { kind: "company", ref: "velox-1" },
      timeoutMs: 500,
    });
    expect(res.status).toBe("read");
    if (res.status === "read") {
      expect(res.view.focus?.theme).toBe("Velox launch");
      expect(res.view.focus?.targetMetric).toBe("200 installs");
    }

    const view = await readMonthlyFocus(bus.ctx, "company-1", "company:velox-1", { timeoutMs: 500 });
    expect(view?.focus?.theme).toBe("Velox launch");
    expect(clientScopeToFocusRef("own")).toBeNull();
    expect(clientScopeToFocusRef({ kind: "company", id: "abc" })).toEqual({ kind: "company", ref: "abc" });
  });

  it("returns no_ack when Social does not answer in time and null via readMonthlyFocus on unwired ctx", async () => {
    const bus = makeBus();
    registerMonthlyFocusReplies(bus.ctx);
    const res = await requestMonthlyFocus(bus.ctx, { companyId: "company-1", client: null, timeoutMs: 25 });
    expect(res.status).toBe("no_ack");

    const unwired = makeBus();
    expect(await readMonthlyFocus(unwired.ctx, "company-1", null)).toBeNull();
  });

  it("remembers a no_ack so a missing Social plugin costs one wait, not one per read", async () => {
    const bus = makeBus();
    registerMonthlyFocusReplies(bus.ctx);
    const emit = vi.spyOn(bus.ctx.events, "emit");
    const t0 = Date.now();
    expect(await readMonthlyFocus(bus.ctx, "company-1", null, { timeoutMs: 40 })).toBeNull();
    expect(await readMonthlyFocus(bus.ctx, "company-1", null, { timeoutMs: 40 })).toBeNull();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it("builds the planning fields and tells agents not to invent an expired or missing focus", () => {
    expect(monthlyFocusFields(null)).toEqual({});
    const none = monthlyFocusFields({ focus: null, state: "none", thisMonth: "2026-11", past: [] });
    expect(none.monthlyFocusPrompt).toMatch(/do not invent/);
    const expired = monthlyFocusFields({
      focus: { month: "2026-10", theme: "Old", audience: "", offer: "", proof: [], metric: "", setBy: "u", setAt: "2026-10-01T00:00:00Z" } as never,
      state: "expired", thisMonth: "2026-11", past: [],
    });
    expect(expired.monthlyFocusPrompt).toMatch(/past month/);
    expect(MONTHLY_FOCUS_AGENT_NOTE).toMatch(/monthlyFocus/);
  });
});
