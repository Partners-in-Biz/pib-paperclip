/** Estimated spend rows on the finance ledger (PAR-16294): one shape per event, and a host failure never fails the action. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { microUsdToCents } from "../src/finance.js";

const COMPANY = "a4f00000-0000-4000-8000-000000000001";
const OWNER = "a4f00000-0000-4000-8000-000000000010";
const AGENT = "a4f00000-0000-4000-8000-0000000000a1";
const REF = (id: string) => ({ type: "secret_ref", secretId: id });
const user = { companyId: COMPANY, actor: { type: "user" as const, userId: OWNER } };
const CONFIG = { xaiApiKey: REF("x"), geminiApiKey: REF("g"), liveProvider: "gemini", liveThinkingLevel: "LOW" };

function stubFetch(answer: (url: string) => Response) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => answer(url)));
}
const geminiMint = () => new Response(JSON.stringify({ name: "auth_tokens/eph" }), { status: 200 });
const grokMint = () => new Response(JSON.stringify({ value: "eph-grok", expires_at: 99 }), { status: 200 });
const ttsOk = (url: string) =>
  url.includes("generativelanguage")
    ? new Response(JSON.stringify({ steps: [{ type: "model_output", content: [{ type: "audio", mime_type: "audio/l16", data: Buffer.alloc(100).toString("base64") }] }] }), { status: 200 })
    : new Response(Buffer.alloc(100, 7), { status: 200 });

async function setup(config: Record<string, unknown> = CONFIG) {
  const harness = createTestHarness({ manifest, config });
  const at = new Date().toISOString();
  harness.seed({
    accessMembers: [{ id: "m1", companyId: COMPANY, principalType: "user", principalId: OWNER, status: "active", membershipRole: "owner", grants: [], createdAt: at, updatedAt: at }],
    agents: [{ id: AGENT, companyId: COMPANY, name: "Ren" }] as never,
  });
  harness.ctx.secrets.resolve = vi.fn(async () => "key-value") as never;
  await plugin.definition.setup(harness.ctx);
  return harness;
}
afterEach(() => vi.unstubAllGlobals());

describe("microUsdToCents", () => {
  it("is exact", () => {
    expect(microUsdToCents(430_000)).toBe("43");
    expect(microUsdToCents(250_000)).toBe("25");
    expect(microUsdToCents(12.6)).toBe("0.0013");
    expect(microUsdToCents(0)).toBe("0");
  });
});

describe("Gemini Live slice", () => {
  it("records one estimated debit per reserved slice", async () => {
    stubFetch(geminiMint);
    const h = await setup();
    const out = await h.performAction<Record<string, unknown>>("live-session", { agentId: AGENT }, user);
    expect(out.provider).toBe("gemini");
    expect(h.financeEvents).toHaveLength(1);
    expect(h.financeEvents[0]).toMatchObject({
      companyId: COMPANY,
      eventKind: "inference_charge",
      direction: "debit",
      estimated: true,
      biller: "google",
      amountCents: "61",
      responsibleUserId: OWNER,
      agentId: AGENT,
      billingCode: "voice_live",
      metadataJson: { category: "voice_live" },
    });
    expect(h.financeEvents[0]!.idempotencyKey).toMatch(/^voice_live:[0-9a-f-]{36}$/);
  });

  it("adds a credit with the same amount when the slice is released, and uses a fresh key per slice", async () => {
    stubFetch((url) => (url.includes("generativelanguage") ? new Response("{}", { status: 500 }) : grokMint()));
    const h = await setup();
    await h.performAction("live-session", { agentId: AGENT }, user);
    await h.performAction("live-session", { agentId: AGENT }, user);
    // The fallback to Grok adds its own xAI row; this test is about the Google slice rows.
    const rows = h.financeEvents.filter((r) => r.biller === "google");
    expect(rows.map((r) => r.direction)).toEqual(["debit", "credit", "debit", "credit"]);
    expect(rows[1]).toMatchObject({ estimated: true, eventKind: "inference_charge", amountCents: "61", responsibleUserId: OWNER, billingCode: "voice_live" });
    expect(rows[1]!.idempotencyKey).toBe(`${rows[0]!.idempotencyKey}:release`);
    expect(new Set(rows.map((r) => r.idempotencyKey)).size).toBe(4);
  });
});

describe("Grok realtime", () => {
  it("records one upper-bound debit for the whole 300 s pass", async () => {
    stubFetch(grokMint);
    const h = await setup({ xaiApiKey: REF("x") });
    await h.performAction("live-session", { agentId: AGENT }, user);
    expect(h.financeEvents).toHaveLength(1);
    expect(h.financeEvents[0]).toMatchObject({
      direction: "debit",
      estimated: true,
      eventKind: "inference_charge",
      biller: "xai",
      amountCents: "25",
      responsibleUserId: OWNER,
      billingCode: "voice_live",
      metadataJson: { category: "voice_live", basis: "upper_bound", seconds: 300 },
    });
  });
});

describe("task issueId (PAR-21594)", () => {
  const ISSUE = "3d4c1d69-a222-46f2-a276-6888d72669a7";

  it("live: carries the task issueId, null without one, and never a projectId", async () => {
    stubFetch(geminiMint);
    const h = await setup();
    await h.performAction("live-session", { agentId: AGENT, issueId: ISSUE }, user);
    await h.performAction("live-session", { agentId: AGENT }, user);
    expect(h.financeEvents[0]).toMatchObject({ issueId: ISSUE });
    expect(h.financeEvents[0]).not.toHaveProperty("projectId");
    expect(h.financeEvents[1]).toMatchObject({ issueId: null });
  });

  it("speak: carries the task issueId, null without one", async () => {
    stubFetch(ttsOk);
    const h = await setup();
    await h.performAction("speak", { agentId: AGENT, text: "Hello there.", provider: "grok", issueId: ISSUE }, user);
    await h.performAction("speak", { agentId: AGENT, text: "Hello there.", provider: "grok" }, user);
    expect(h.financeEvents[0]).toMatchObject({ issueId: ISSUE });
    expect(h.financeEvents[1]).toMatchObject({ issueId: null });
  });
});

describe("TTS", () => {
  it.each([
    ["gemini", "google", "0.024"],
    ["grok", "xai", "0.005"],
  ])("%s: one debit per successful speak, characters x rate", async (provider, biller, cents) => {
    stubFetch(ttsOk);
    const h = await setup();
    await h.performAction("speak", { agentId: AGENT, text: "Hello there.", provider }, user);
    expect(h.financeEvents).toHaveLength(1);
    expect(h.financeEvents[0]).toMatchObject({
      direction: "debit",
      estimated: true,
      eventKind: "inference_charge",
      biller,
      // "Hello there." is 12 characters
      amountCents: cents,
      responsibleUserId: OWNER,
      billingCode: "voice_tts",
      metadataJson: { category: "voice_tts", characters: 12 },
    });
  });

  it("records nothing when the provider fails", async () => {
    stubFetch(() => new Response("no", { status: 500 }));
    const h = await setup();
    const out = await h.performAction<Record<string, unknown>>("speak", { agentId: AGENT, text: "Hello there.", provider: "grok" }, user);
    expect(out.error).toBeDefined();
    expect(h.financeEvents).toHaveLength(0);
  });
});

describe("a failing host call", () => {
  it("never fails the voice action", async () => {
    const boom = async () => {
      throw new Error("finance down");
    };
    stubFetch((url) => (url.includes("generativelanguage") && !url.includes("interactions") ? geminiMint() : url.includes("x.ai/v1/tts") || url.includes("interactions") ? ttsOk(url) : grokMint()));
    const h = await setup();
    (h.ctx.finance as { recordEvent: unknown }).recordEvent = boom;
    expect((await h.performAction<Record<string, unknown>>("live-session", { agentId: AGENT }, user)).provider).toBe("gemini");
    const spoken = await h.performAction<Record<string, unknown>>("speak", { agentId: AGENT, text: "Hello there.", provider: "grok" }, user);
    expect(spoken.audio).toBeTypeOf("string");
    const grok = await setup({ xaiApiKey: REF("x") });
    (grok.ctx.finance as { recordEvent: unknown }).recordEvent = boom;
    expect((await grok.performAction<Record<string, unknown>>("live-session", { agentId: AGENT }, user)).provider).toBe("grok");
  });
});
