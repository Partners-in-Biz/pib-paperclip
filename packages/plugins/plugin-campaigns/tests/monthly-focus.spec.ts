import { describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import {
  MONTHLY_FOCUS_EVENTS,
  MONTHLY_FOCUS_PRODUCER_PLUGIN,
  registerMonthlyFocusReplies,
  type GrowthActor,
  type GrowthStore,
  type KitProgram,
} from "@partnersinbiz/pib-plugin-kit";
import { campaignsGrowthEnv, getCampaignsPlaybookRecord } from "../src/growth-host.js";
import { CAMPAIGN_SKILL } from "../src/skills.js";
import { CAMPAIGN_TOOLS } from "../src/tools.js";

function makeCtx(withBus: boolean) {
  const listeners = new Map<string, Array<(e: PluginEvent) => Promise<void> | void>>();
  const ctx = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    db: { namespace: "plugin_campaigns_test" },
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
              theme: "Reactivate dormant leads",
              audience: "Past proposal prospects",
              offer: "10-minute savings review",
              proof: ["24% reply rate on plain-text follow-ups"],
              metric: "18 replies",
              targetMetric: "18 replies",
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

function makeStore(program: KitProgram): GrowthStore {
  return {
    findProgram: vi.fn(async () => program),
    getProgram: vi.fn(async () => program),
    insertProgram: vi.fn(async () => undefined),
    updateProgram: vi.fn(async () => undefined),
    listPlaybookVersions: vi.fn(async () => []),
    insertPlaybookVersion: vi.fn(async () => undefined),
    listChanges: vi.fn(async () => []),
    getChange: vi.fn(async () => null),
    insertChange: vi.fn(async () => undefined),
    updateChange: vi.fn(async () => false),
    listExperiments: vi.fn(async () => []),
    getExperiment: vi.fn(async () => null),
    insertExperiment: vi.fn(async () => undefined),
    updateExperiment: vi.fn(async () => undefined),
  } as unknown as GrowthStore;
}

describe("Campaigns shared monthly focus consumer (PAR-15466)", () => {
  const program = {
    id: "prog-1",
    companyId: "co-1",
    channel: "campaigns",
    clientKind: null,
    clientRef: null,
    clientName: null,
    objective: "Replies",
    metric: "reply_rate",
    autopilot: "safe",
    playbook: "# Playbook",
    playbookVersion: 1,
    constraints: {},
    featureQuestions: [],
    scoreboard: {},
    ownerUserId: null,
    approvalIssueId: null,
    approvalWeek: null,
    createdAt: "2026-11-01T00:00:00Z",
    updatedAt: "2026-11-01T00:00:00Z",
  } as unknown as KitProgram;
  const actor: GrowthActor = { companyId: "co-1", userId: null, agentId: "ag-1", isAgent: true };

  it("attaches monthlyFocus on get-playbook when bus is registered", async () => {
    const ctx = makeCtx(true);
    const env = campaignsGrowthEnv(ctx, makeStore(program));
    const res = (await getCampaignsPlaybookRecord(env, actor, {})) as Record<string, unknown>;

    expect((res.monthlyFocus as { state?: string; focus?: { theme?: string; targetMetric?: string } })?.state).toBe("current");
    expect((res.monthlyFocus as { focus?: { theme?: string } })?.focus?.theme).toBe("Reactivate dormant leads");
    expect((res.monthlyFocus as { focus?: { targetMetric?: string } })?.focus?.targetMetric).toBe("18 replies");
  });

  it("omits monthlyFocus cleanly when event bus is not registered", async () => {
    const ctx = makeCtx(false);
    const env = campaignsGrowthEnv(ctx, makeStore(program));
    const res = (await getCampaignsPlaybookRecord(env, actor, {})) as Record<string, unknown>;

    expect("monthlyFocus" in res).toBe(false);
  });

  it("names monthlyFocus in the skill and tool text and returns a prompt", async () => {
    expect(CAMPAIGN_SKILL).toContain("monthlyFocus");
    expect(CAMPAIGN_TOOLS.find((t) => t.name === "get-playbook")?.description).toContain("monthlyFocus");
    const env = campaignsGrowthEnv(makeCtx(true), makeStore(program));
    const res = (await getCampaignsPlaybookRecord(env, actor, {})) as Record<string, unknown>;
    expect(res.monthlyFocusPrompt).toContain("Reactivate dormant leads");
  });
});
