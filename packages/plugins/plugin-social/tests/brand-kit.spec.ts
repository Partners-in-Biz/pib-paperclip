import { describe, expect, it, vi, afterEach } from "vitest";
import { BRAND_KIT_EVENTS, type BrandKit } from "@partnersinbiz/pib-plugin-kit";
import { readClientBrandKit, registerSocialBrandKit } from "../src/brand-kit.js";
import { recordReviewerVerdict } from "../src/approval-flow.js";
import { approvalWorld, postRow } from "./world.js";

const SAMPLE_KIT: BrandKit = {
  brandVoice: "Direct and practical",
  audience: "Independent retailers",
  toneNotes: "No hype",
  bannedWords: ["synergy", "cheap"],
  primaryColor: "#1B4D3E",
  secondaryColor: "#F2C94C",
  accentColor: null,
  fonts: ["Plus Jakarta Sans"],
  toneExamples: [],
  hasLogo: true,
};

describe("Social client brand kit integration", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns null for own work and unregistered contexts without waiting", async () => {
    const fakeCtx = { events: { on: vi.fn(), emit: vi.fn() } } as never;
    expect(await readClientBrandKit(fakeCtx, "co", null)).toBeNull();
    expect(await readClientBrandKit(fakeCtx, "co", { kind: "company", id: "client-1" })).toBeNull();
  });

  it("reads the client's kit and formats promptText when the bus answers", async () => {
    const listeners = new Map<string, Array<(event: { companyId: string; payload: Record<string, unknown> }) => Promise<void> | void>>();
    const ctx = {
      events: {
        on: (name: string, fn: (event: { companyId: string; payload: Record<string, unknown> }) => Promise<void> | void) => {
          listeners.set(name, [...(listeners.get(name) ?? []), fn]);
          return () => undefined;
        },
        emit: async (name: string, companyId: string, payload: Record<string, unknown>) => {
          if (name === BRAND_KIT_EVENTS.requested) {
            const reply = listeners.get(`plugin.partnersinbiz.crm.${BRAND_KIT_EVENTS.read}`) ?? [];
            for (const fn of reply) {
              await fn({
                companyId,
                payload: {
                  requestId: payload.requestId,
                  clientKind: payload.clientKind,
                  clientRef: payload.clientRef,
                  kit: SAMPLE_KIT,
                },
              });
            }
          }
        },
      },
    } as never;

    registerSocialBrandKit(ctx);
    const out = await readClientBrandKit(ctx, "co-1", { kind: "company", id: "client-1" });
    expect(out).not.toBeNull();
    expect(out?.kit.bannedWords).toEqual(["synergy", "cheap"]);
    expect(out?.promptText).toContain("Brand colours: primary #1B4D3E, secondary #F2C94C.");
    expect(out?.promptText).toContain("Never use these words in any text: synergy, cheap.");
  });

  it("auto-blocks a client post during review when it uses a CRM brand kit banned word", async () => {
    const w = approvalWorld({
      reviewer: "rev-1",
      policy: { require_reviewer: true },
      playbookText: "# Playbook\n\n```media-rule\nenforce: block\n```\n",
    });

    // Wire CRM brand-kit reply onto the test world's event bus
    const listeners = new Map<string, Array<(event: { companyId: string; payload: Record<string, unknown> }) => Promise<void> | void>>();
    (w.ctx as unknown as { events: { on: unknown; emit: unknown } }).events = {
      on: (name: string, fn: (event: { companyId: string; payload: Record<string, unknown> }) => Promise<void> | void) => {
        listeners.set(name, [...(listeners.get(name) ?? []), fn]);
        return () => undefined;
      },
      emit: async (name: string, companyId: string, payload: Record<string, unknown>) => {
        if (name === BRAND_KIT_EVENTS.requested) {
          const reply = listeners.get(`plugin.partnersinbiz.crm.${BRAND_KIT_EVENTS.read}`) ?? [];
          for (const fn of reply) {
            await fn({
              companyId,
              payload: {
                requestId: payload.requestId,
                clientKind: payload.clientKind,
                clientRef: payload.clientRef,
                kit: SAMPLE_KIT,
              },
            });
          }
        }
      },
    };
    registerSocialBrandKit(w.ctx);

    w.post.client_kind = "company";
    w.post.client_ref = "client-1";
    w.post.body = "Why do teams chase cheap shortcuts?\nHere is what worked for 12 stores.\nBook a call today.";
    w.post.media = [{ kind: "image", altText: "Store dashboard" }];

    const result = await recordReviewerVerdict(w.ctx, "co", postRow(w), {
      agentId: "rev-1",
      verdict: "pass",
      toneScore: 18,
      toneReason: "Clear and specific.",
      notes: null,
    });

    expect(result.recorded).toBe(false);
    expect(result.refused).toBe(true);
    expect(result.blockers?.join(" ")).toContain('"cheap"');
  });
});
