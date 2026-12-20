import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { checkLeadSpam, clearJevCache, isSuspiciousGmailDotTrick } from "../src/jev.js";

function fakeCtx(config: Record<string, unknown> = {}) {
  const executed: Array<{ sql: string; params: unknown[] }> = [];
  const ctx = {
    config: { get: vi.fn(async () => config) },
    secrets: { resolve: vi.fn(async (ref: string) => ref) },
    db: {
      namespace: "plugin_crm_test",
      execute: vi.fn(async (sql: string, params: unknown[] = []) => {
        executed.push({ sql, params });
        return { rowCount: 1 };
      }),
    },
    state: { get: vi.fn(async () => null), set: vi.fn(async () => undefined), delete: vi.fn(async () => undefined) },
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  } as unknown as PluginContext;
  return { ctx, executed };
}

beforeEach(() => {
  clearJevCache();
});

describe("isSuspiciousGmailDotTrick", () => {
  it("flags dot-stuffed Gmail bot addresses", () => {
    expect(isSuspiciousGmailDotTrick("b.e.tter.t.o.ge.th.e.rl.i.f.e@gmail.com")).toBe(true);
    expect(isSuspiciousGmailDotTrick("d.ela.n.eyc87@gmail.com")).toBe(true);
    expect(isSuspiciousGmailDotTrick("a.b.c.d.e@googlemail.com")).toBe(true);
  });

  it("allows normal Gmail and non-Gmail addresses", () => {
    expect(isSuspiciousGmailDotTrick("first.last@gmail.com")).toBe(false);
    expect(isSuspiciousGmailDotTrick("first.middle.last@gmail.com")).toBe(false);
    expect(isSuspiciousGmailDotTrick("j.smith@gmail.com")).toBe(false);
    expect(isSuspiciousGmailDotTrick("a.b.c.d.e@company.co.za")).toBe(false);
    expect(isSuspiciousGmailDotTrick(null)).toBe(false);
  });
});

describe("checkLeadSpam", () => {
  it("drops Gmail dot-trick leads deterministically without calling Gemini", async () => {
    const { ctx } = fakeCtx({ jev: { apiKey: "gemini-key" } });
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const verdict = await checkLeadSpam(ctx, "co-1", {
      key: "lead-1",
      email: "b.e.tter.t.o.ge.th.e.rl.i.f.e@gmail.com",
      name: "Promo",
      source: "email",
      text: "Hello",
      fetchImpl,
    });
    expect(verdict).toEqual({ spam: true, reason: "gmail_dot_trick", source: "rules" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("uses Gemini Decisions API to flag high-confidence spam", async () => {
    const { ctx } = fakeCtx({ jev: { apiKey: "gemini-key" } });
    const calls: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({
        url,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      return new Response(
        JSON.stringify({
          answers: { is_spam: { type: "noul", noul: 0.94, confidence: 0.94 } },
          usage: { total_input_tokens: 80 },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const verdict = await checkLeadSpam(ctx, "co-1", {
      key: "lead-2",
      email: "helenrockey@hotmail.com",
      name: "Helen",
      source: "form",
      text: "We can boost your domain authority with 500 guest posts for $99",
      fetchImpl,
    });

    expect(verdict).toMatchObject({ spam: true, reason: "gemini_spam", source: "gemini", probability: 0.94 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    expect(calls[0]!.headers["x-goog-api-key"]).toBe("gemini-key");
    expect(calls[0]!.body.model).toBe("gemini-decision-1");
  });

  it("allows genuine leads when Gemini Decisions probability is below threshold", async () => {
    const { ctx } = fakeCtx({ jev: { apiKey: "gemini-key" } });
    const fetchImpl = vi.fn(async () =>
      new Response(
        JSON.stringify({
          answers: { is_spam: { type: "noul", noul: 0.12, confidence: 0.88 } },
        }),
        { status: 200 },
      ),
    ) as unknown as typeof fetch;

    const verdict = await checkLeadSpam(ctx, "co-1", {
      key: "lead-3",
      email: "sarah@acme.co.za",
      name: "Sarah",
      company: "Acme Plumbing",
      source: "form",
      text: "Hi, we need a new website and Google Ads for our Cape Town business.",
      fetchImpl,
    });

    expect(verdict).toMatchObject({ spam: false, source: "gemini", probability: 0.12 });
  });

  it("fails open when Gemini is not configured", async () => {
    const { ctx } = fakeCtx({});
    const verdict = await checkLeadSpam(ctx, "co-1", {
      key: "lead-4",
      email: "sarah@acme.co.za",
      source: "form",
      text: "Need a quote please",
    });
    expect(verdict).toEqual({ spam: false });
  });
});
