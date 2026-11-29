import { describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { MONTHLY_FOCUS_EVENTS, MONTHLY_FOCUS_PRODUCER_PLUGIN, registerMonthlyFocusReplies } from "@partnersinbiz/pib-plugin-kit";
import { summaryRecord } from "../src/records.js";
import { runtimeFromRaw } from "../src/runtime.js";
import { ADS_BODY } from "../src/skills.js";
import { ADS_TOOLS } from "../src/tools.js";

function makeCtx(withBus: boolean) {
  const listeners = new Map<string, Array<(e: PluginEvent) => Promise<void> | void>>();
  const ctx = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    db: {
      namespace: "plugin_ads_test",
      query: vi.fn(async () => []),
      execute: vi.fn(async () => ({ rowCount: 0 })),
    },
    events: {
      on(eventType: string, handler: (e: PluginEvent) => Promise<void> | void) {
        const list = listeners.get(eventType) ?? [];
        list.push(handler);
        listeners.set(eventType, list);
      },
      async emit(eventName: string, companyId: string, payload: unknown) {
        if (eventName !== MONTHLY_FOCUS_EVENTS.requested) return;
        const req = payload as { requestId: string; client: { kind: string; ref: string } | null };
        const replyEvent = {
          eventId: "evt-reply",
          eventType: `plugin.${MONTHLY_FOCUS_PRODUCER_PLUGIN}.${MONTHLY_FOCUS_EVENTS.read}`,
          companyId,
          occurredAt: new Date().toISOString(),
          payload: {
            requestId: req.requestId,
            client: req.client,
            state: "current",
            thisMonth: "2026-11",
            focus: {
              month: "2026-11",
              theme: "Automate client intake",
              audience: "Boutique agency founders",
              offer: "Book a 15-min workflow audit",
              proof: ["38% faster onboarding across 6 firms"],
              metric: "12 audits",
              targetMetric: "12 audits",
              setBy: "user:u1",
              setAt: "2026-11-01T08:00:00Z",
            },
            past: [],
          },
        } as PluginEvent;
        for (const handler of listeners.get(replyEvent.eventType) ?? []) {
          await handler(replyEvent);
        }
      },
    },
  } as unknown as PluginContext;
  if (withBus) registerMonthlyFocusReplies(ctx);
  return ctx;
}

describe("Ads shared monthly focus consumer (PAR-15466)", () => {
  it("attaches monthlyFocus on single-scope get-ads-summary when bus is registered", async () => {
    const ctx = makeCtx(true);
    const rt = runtimeFromRaw(ctx, "co-1", { timezone: "Africa/Johannesburg" }, { now: () => new Date("2026-11-15T10:00:00Z") });
    const summary = await summaryRecord(rt, { client: "own" });

    expect(summary.scope).toBe("own");
    expect(summary.monthlyFocus?.state).toBe("current");
    expect(summary.monthlyFocus?.focus?.theme).toBe("Automate client intake");
    expect(summary.monthlyFocus?.focus?.targetMetric).toBe("12 audits");
  });

  it("omits monthlyFocus for all-scopes summary and when the event bus is not registered", async () => {
    const wired = makeCtx(true);
    const allScopes = await summaryRecord(runtimeFromRaw(wired, "co-1", {}), {});
    expect(allScopes.scope).toBe("all scopes");
    expect("monthlyFocus" in allScopes).toBe(false);

    const unwired = makeCtx(false);
    const single = await summaryRecord(runtimeFromRaw(unwired, "co-1", {}), { client: "own" });
    expect("monthlyFocus" in single).toBe(false);
  });

  it("names monthlyFocus in the skill and tool text and returns a prompt", async () => {
    expect(ADS_BODY).toContain("monthlyFocus");
    expect(ADS_TOOLS.find((t) => t.name === "get-ads-summary")?.description).toContain("monthlyFocus");
    const summary = await summaryRecord(runtimeFromRaw(makeCtx(true), "co-1", {}), { client: "own" });
    expect(summary.monthlyFocusPrompt).toContain("Monthly focus");
  });
});
