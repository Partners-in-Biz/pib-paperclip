import { describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import {
  MONTHLY_FOCUS_CONSUMER_PLUGINS,
  MONTHLY_FOCUS_EVENTS,
  MONTHLY_FOCUS_PRODUCER_PLUGIN,
  registerMonthlyFocusReplies,
  requestMonthlyFocus,
  type ClientScope,
} from "@partnersinbiz/pib-plugin-kit";
import { registerMonthlyFocusProvider, setFocusRecord } from "../src/focus.js";
import type { GrowthActor, GrowthEnv } from "../src/growth/host.js";
import type { CoreGrowthStore, Program } from "../src/growth/store.js";

function createBus() {
  const listeners = new Map<string, Array<(event: PluginEvent) => Promise<void> | void>>();
  const ctxFor = (pluginId: string): PluginContext =>
    ({
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      events: {
        on(eventType: string, handler: (event: PluginEvent) => Promise<void> | void) {
          const list = listeners.get(eventType) ?? [];
          list.push(handler);
          listeners.set(eventType, list);
        },
        async emit(eventName: string, companyId: string, payload: unknown) {
          const full = `plugin.${pluginId}.${eventName}`;
          const event = {
            eventId: "evt-1",
            eventType: full,
            companyId,
            occurredAt: new Date().toISOString(),
            payload,
          } as PluginEvent;
          for (const handler of listeners.get(full) ?? []) {
            await handler(event);
          }
        },
      },
    }) as unknown as PluginContext;
  return { ctxFor };
}

function makeProgram(overrides: Partial<Program> = {}): Program {
  return {
    id: "prog-1",
    companyId: "co-1",
    channel: "social",
    clientKind: null,
    clientRef: null,
    clientName: null,
    objective: "Grow enquiries",
    metric: "saves",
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
    ...overrides,
  } as Program;
}

describe("Social monthly focus provider & targetMetric alias (PAR-15466)", () => {
  it("answers Ads, Campaigns and SEO monthly focus requests with strict company and client scoping", async () => {
    const bus = createBus();
    const socialCtx = bus.ctxFor(MONTHLY_FOCUS_PRODUCER_PLUGIN);

    const programs = new Map<string, Program>([
      [
        "co-1:own",
        makeProgram({
          constraints: {
            focus: {
              month: "2026-11",
              theme: "Automate follow-ups",
              audience: "SA service founders",
              offer: "Book a 15-min workflow audit",
              proof: ["32% faster reply time across 4 pilot clients"],
              metric: "10 booked audits",
              targetMetric: "10 booked audits",
              setBy: "user:u1",
              setAt: "2026-11-01T08:00:00Z",
            },
          },
        }),
      ],
      [
        "co-1:company:crm-acme",
        makeProgram({
          id: "prog-acme",
          clientKind: "company",
          clientRef: "crm-acme",
          clientName: "Acme",
          constraints: {
            focus: {
              month: "2026-11",
              theme: "Year-end tax readiness",
              audience: "SME finance leads",
              offer: "Download checklist",
              proof: ["120 SMEs filed on time"],
              metric: "40 checklist downloads",
              setBy: "user:u1",
              setAt: "2026-11-02T08:00:00Z",
            },
          },
        }),
      ],
    ]);

    const store: Pick<CoreGrowthStore, "findProgram"> = {
      async findProgram(companyId: string, _channel: string, scope: ClientScope) {
        const key = `${companyId}:${scope ? `${scope.kind}:${scope.id}` : "own"}`;
        return programs.get(key) ?? null;
      },
    };

    registerMonthlyFocusProvider(socialCtx, {
      store,
      loadConfig: (async () => ({ timezone: "Africa/Johannesburg" })) as never,
      now: () => new Date("2026-11-15T10:00:00Z"),
    });

    for (const consumerId of MONTHLY_FOCUS_CONSUMER_PLUGINS) {
      const consumerCtx = bus.ctxFor(consumerId);
      registerMonthlyFocusReplies(consumerCtx);

      const ownRes = await requestMonthlyFocus(consumerCtx, { companyId: "co-1", client: null });
      expect(ownRes.status).toBe("read");
      if (ownRes.status === "read") {
        expect(ownRes.view.state).toBe("current");
        expect(ownRes.view.focus?.theme).toBe("Automate follow-ups");
        expect(ownRes.view.focus?.targetMetric).toBe("10 booked audits");
      }

      const clientRes = await requestMonthlyFocus(consumerCtx, {
        companyId: "co-1",
        client: { kind: "company", ref: "crm-acme" },
      });
      expect(clientRes.status).toBe("read");
      if (clientRes.status === "read") {
        expect(clientRes.view.focus?.theme).toBe("Year-end tax readiness");
        expect(clientRes.view.focus?.targetMetric).toBe("40 checklist downloads");
      }

      // Another company gets state: "none" — never co-1's focus
      const otherCo = await requestMonthlyFocus(consumerCtx, { companyId: "co-2", client: null });
      expect(otherCo.status).toBe("read");
      if (otherCo.status === "read") {
        expect(otherCo.view.state).toBe("none");
        expect(otherCo.view.focus).toBeNull();
      }
    }
  });

  it("emits failed when a request carries an invalid client scope", async () => {
    const bus = createBus();
    const socialCtx = bus.ctxFor(MONTHLY_FOCUS_PRODUCER_PLUGIN);
    const emitted: Array<{ name: string; companyId: string; payload: unknown }> = [];
    const origEmit = socialCtx.events.emit.bind(socialCtx.events);
    socialCtx.events.emit = async (name, companyId, payload) => {
      emitted.push({ name, companyId, payload });
      return origEmit(name, companyId, payload);
    };

    registerMonthlyFocusProvider(socialCtx, {
      store: { async findProgram() { return null; } },
      loadConfig: (async () => ({ timezone: "UTC" })) as never,
    });

    const adsCtx = bus.ctxFor("partnersinbiz.ads");
    await adsCtx.events.emit(MONTHLY_FOCUS_EVENTS.requested, "co-1", {
      requestId: "req-bad",
      client: { kind: "invalid", ref: "x" },
    });

    expect(emitted).toContainEqual({
      name: MONTHLY_FOCUS_EVENTS.failed,
      companyId: "co-1",
      payload: { requestId: "req-bad", reason: "Client scope must have kind company|contact and a valid ref" },
    });
  });

  it("accepts targetMetric as well as metric in setFocusRecord", async () => {
    let saved = makeProgram();
    const env = {
      store: {
        async updateProgram(_co: string, _id: string, patch: { constraints: Record<string, unknown> }) {
          saved = { ...saved, constraints: patch.constraints as Program["constraints"] };
        },
        async getProgram() {
          return saved;
        },
      },
    } as unknown as GrowthEnv;
    const actor: GrowthActor = { companyId: "co-1", userId: "u1", agentId: null, isAgent: false };

    const out = await setFocusRecord(env, actor, saved, "UTC", {
      theme: "Q4 conversion sprint",
      audience: "Ops directors",
      offer: "Book a 15-min demo",
      proof: ["42% faster close rate in Q3 pilot"],
      targetMetric: "15 qualified demos",
    });

    expect(out.state).toBe("current");
    expect(out.focus?.metric).toBe("15 qualified demos");
    expect(out.focus?.targetMetric).toBe("15 qualified demos");
  });
});
