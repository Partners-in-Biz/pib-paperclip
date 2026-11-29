import { describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { MONTHLY_FOCUS_EVENTS, MONTHLY_FOCUS_PRODUCER_PLUGIN, registerMonthlyFocusReplies } from "@partnersinbiz/pib-plugin-kit";
import { getPlaybookTool } from "../src/service/playbook.js";
import type { Actor, Env } from "../src/service/common.js";
import { SKILL_BODY } from "../src/skills.js";
import { SEO_TOOLS } from "../src/tools.js";

function makeCtx(withBus: boolean) {
  const listeners = new Map<string, Array<(e: PluginEvent) => Promise<void> | void>>();
  const ctx = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    db: {
      namespace: "plugin_seo_test",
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
              theme: "Rank comparison landing pages",
              audience: "SA B2B buyers",
              offer: "Free migration assessment",
              proof: ["3x non-branded clicks in 60 days"],
              metric: "500 organic clicks",
              targetMetric: "500 organic clicks",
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

function makeEnv(ctx: PluginContext): Env {
  const pb = {
    id: "pb-1",
    companyId: "co-1",
    scopeKey: "own",
    clientKind: null,
    clientRef: null,
    clientName: null,
    version: 1,
    playbook: "# SEO Playbook",
    updatedAt: "2026-11-01T00:00:00Z",
  };
  return {
    ctx,
    now: () => new Date("2026-11-15T10:00:00Z"),
    fetch: vi.fn() as never,
    site: vi.fn() as never,
    skills: {} as never,
    playbooks: {
      findPlaybook: vi.fn(async () => pb),
      getPlaybook: vi.fn(async () => pb),
      insertPlaybook: vi.fn(async () => true),
      savePlaybook: vi.fn(async () => true),
      setClientName: vi.fn(async () => undefined),
      listVersions: vi.fn(async () => []),
      insertVersion: vi.fn(async () => undefined),
      listChanges: vi.fn(async () => []),
      getChange: vi.fn(async () => null),
      insertChange: vi.fn(async () => true),
      updateChange: vi.fn(async () => true),
      pendingForSprint: vi.fn(async () => []),
    } as never,
    announcements: {} as never,
  };
}

describe("SEO shared monthly focus consumer (PAR-15466)", () => {
  const actor: Actor = { kind: "agent", agentId: "ag-1", runId: "run-1", responsibleUserId: null };

  it("attaches monthlyFocus on getPlaybookTool when bus is registered", async () => {
    const env = makeEnv(makeCtx(true));
    const res = await getPlaybookTool(env, "co-1", actor, { client: "own" });

    expect(res.monthlyFocus?.state).toBe("current");
    expect(res.monthlyFocus?.focus?.theme).toBe("Rank comparison landing pages");
    expect(res.monthlyFocus?.focus?.targetMetric).toBe("500 organic clicks");
  });

  it("omits monthlyFocus cleanly when event bus is not registered", async () => {
    const env = makeEnv(makeCtx(false));
    const res = await getPlaybookTool(env, "co-1", actor, { client: "own" });

    expect("monthlyFocus" in res).toBe(false);
  });

  it("names monthlyFocus in the skill and tool text and returns a prompt", async () => {
    expect(SKILL_BODY).toContain("monthlyFocus");
    expect(SEO_TOOLS.find((t) => t.name === "get-playbook")?.description).toContain("monthlyFocus");
    const res = await getPlaybookTool(makeEnv(makeCtx(true)), "co-1", actor, { client: "own" });
    expect(res.monthlyFocusPrompt).toContain("Rank comparison landing pages");
  });
});
