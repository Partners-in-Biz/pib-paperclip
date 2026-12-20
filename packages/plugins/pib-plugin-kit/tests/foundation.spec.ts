import { describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { isBalanced, pluginEvent } from "../src/contracts.js";
import { backoffMinutes, enqueue, receiveOnce, redeliver, settleOutbox } from "../src/outbox.js";
import { amountBucket, confidenceOf, decide, decisionMediaPart, DECISION_PRESETS, isYes, jevEvaluate, shouldAct, summarizeQaAnswers, type JevQuestions } from "../src/decisions.js";
import { engagementRate, experimentVerdict, featureLifts, rankHypothesisTypes, recordVerdict } from "../src/experiments.js";
import { formatMoneyMinor, pdfSafe, renderDocumentPdf } from "../src/pdf.js";

/** Tiny in-memory stand-in for the host DB, enough for the outbox/inbox/decisions SQL. */
function memoryCtx() {
  const outbox = new Map<string, Record<string, unknown>>();
  const inbox = new Map<string, Record<string, unknown>>();
  const decisions: Array<Record<string, unknown>> = [];
  const emitted: Array<{ event: string; companyId: string; payload: Record<string, unknown> }> = [];
  const ctx = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    events: { emit: async (event: string, companyId: string, payload: Record<string, unknown>) => void emitted.push({ event, companyId, payload }) },
    db: {
      namespace: "plugin_test_abc",
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes(".outbox") && sql.includes("status = 'pending' AND next_attempt_at")) {
          return [...outbox.values()].filter((r) => r.status === "pending" && (r.due as number) <= Date.now());
        }
        if (sql.includes(".outbox WHERE key = $1")) return outbox.has(String(params[0])) ? [outbox.get(String(params[0]))] : [];
        if (sql.includes(".inbox WHERE key = $1")) return inbox.has(String(params[0])) ? [inbox.get(String(params[0]))] : [];
        return [];
      },
      execute: async (sql: string, params: unknown[] = []) => {
        if (sql.startsWith("INSERT INTO plugin_test_abc.outbox")) {
          const key = String(params[0]);
          if (outbox.has(key)) return { rowCount: 0 };
          outbox.set(key, { key, company_id: params[1], event: params[2], payload: JSON.parse(String(params[3])), status: "pending", attempts: 1, due: Date.now() + 60_000, result: null, last_error: null });
          return { rowCount: 1 };
        }
        if (sql.includes("SET attempts = $2")) {
          const r = outbox.get(String(params[0]))!;
          r.attempts = params[1];
          r.due = Date.now() + 60_000;
          return { rowCount: 1 };
        }
        if (sql.includes("SET status = $2, result")) {
          const r = outbox.get(String(params[0]));
          if (!r || r.status !== "pending") return { rowCount: 0 };
          r.status = params[1];
          r.result = JSON.parse(String(params[2]));
          return { rowCount: 1 };
        }
        if (sql.startsWith("INSERT INTO plugin_test_abc.inbox")) {
          inbox.set(String(params[0]), { result: JSON.parse(String(params[3])) });
          return { rowCount: 1 };
        }
        if (sql.startsWith("INSERT INTO plugin_test_abc.decisions")) {
          decisions.push({ id: params[0], question: params[5], value_text: params[7], value_num: params[8], confidence: params[9], acted: params[12] });
          return { rowCount: 1 };
        }
        return { rowCount: 0 };
      },
    },
  } as unknown as PluginContext;
  return { ctx, outbox, emitted, decisions };
}

describe("contracts", () => {
  it("names plugin events and checks journal balance", () => {
    expect(pluginEvent("partnersinbiz.billing", "ledger.post.requested")).toBe("plugin.partnersinbiz.billing.ledger.post.requested");
    expect(isBalanced([{ role: "ar", debitMinor: 115_00, creditMinor: 0 }, { role: "revenue", debitMinor: 0, creditMinor: 100_00 }, { role: "vat_output", debitMinor: 0, creditMinor: 15_00 }])).toBe(true);
    expect(isBalanced([{ role: "ar", debitMinor: 100, creditMinor: 0 }, { role: "revenue", debitMinor: 0, creditMinor: 99 }])).toBe(false);
    expect(isBalanced([{ role: "ar", debitMinor: 1.5, creditMinor: 0 }, { role: "revenue", debitMinor: 0, creditMinor: 1.5 }])).toBe(false);
  });
});

describe("outbox", () => {
  it("emits once, redelivers until settled, and dedupes on the receiver", async () => {
    const { ctx, outbox, emitted } = memoryCtx();
    expect((await enqueue(ctx, "co", "ledger.post.requested", { key: "k1", memo: "x" })).created).toBe(true);
    expect((await enqueue(ctx, "co", "ledger.post.requested", { key: "k1", memo: "changed" })).created).toBe(false);
    expect(emitted).toHaveLength(1);
    outbox.get("k1")!.due = 0;
    expect((await redeliver(ctx)).emitted).toBe(1);
    expect(emitted).toHaveLength(2);
    expect(await settleOutbox(ctx, "k1", { journalId: "j1" })).not.toBeNull();
    expect(await settleOutbox(ctx, "k1", { journalId: "j1" })).toBeNull();
    outbox.get("k1")!.due = 0;
    expect((await redeliver(ctx)).emitted).toBe(0);

    const handler = vi.fn(async () => ({ journalId: "j1" }));
    expect((await receiveOnce(ctx, "co", "ledger.post.requested", "k1", handler)).repeat).toBe(false);
    expect((await receiveOnce(ctx, "co", "ledger.post.requested", "k1", handler)).repeat).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(backoffMinutes(1)).toBe(1);
    expect(backoffMinutes(99)).toBe(360);
  });
});

describe("decisions", () => {
  const questions: JevQuestions = {
    urgent: { type: "noul", instructions: "Is it urgent?" },
    team: { type: "choice", instructions: "Which team?", criteria: { billing: "Money", tech: "Bugs" } },
  };
  const okResponse = {
    answers: {
      urgent: { type: "noul", noul: 0.95, confidence: 0.95 },
      team: { type: "choice", choice: "billing", probabilities: { billing: 0.9, tech: 0.1 }, confidence: 0.85 },
    },
    usage: { total_input_tokens: 120 },
  };

  it("calls the Gemini Decisions API with gemini-decision-1 and retries 429", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown>; apiKey: string }> = [];
    let n = 0;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)), apiKey: String((init.headers as Record<string, string>)["x-goog-api-key"]) });
      n += 1;
      if (n === 1) return new Response("slow down", { status: 429, headers: { "retry-after": "0" } });
      return new Response(JSON.stringify(okResponse), { status: 200 });
    }) as unknown as typeof fetch;
    const res = await jevEvaluate({ apiKey: "k", spend: TEST_SPEND, model: "jev-1.13.0" }, { text: "Help" }, questions, { fetchImpl });
    expect(res.answers.team).toMatchObject({ choice: "billing" });
    expect(res.model).toBe("gemini-decision-1");
    expect(res.usage?.input_tokens).toBe(120);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    expect(calls[0]!.body.model).toBe("gemini-decision-1");
    expect(calls[0]!.body.input).toBe(JSON.stringify({ text: "Help" }));
    expect(calls[0]!.apiKey).toBe("k");
  });

  it("does not retry client errors", async () => {
    const fetchImpl = vi.fn(async () => new Response("bad", { status: 400 })) as unknown as typeof fetch;
    await expect(jevEvaluate({ apiKey: "k", spend: TEST_SPEND }, "x", questions, { fetchImpl })).rejects.toThrow("400");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("reads confidence and thresholds", () => {
    expect(confidenceOf({ type: "noul", noul: 0.95 })).toBeCloseTo(0.9);
    expect(confidenceOf({ type: "noul", noul: 0.5 })).toBe(0);
    expect(isYes({ type: "noul", noul: 0.95 }, "money")).toBe(true);
    expect(isYes({ type: "noul", noul: 0.7 }, "update")).toBe(false);
    expect(shouldAct({ type: "choice", choice: "a", probabilities: {}, confidence: 0.75 }, "update")).toBe(true);
    expect(shouldAct({ type: "choice", choice: "a", probabilities: {}, confidence: 0.75 }, "money")).toBe(false);
    expect(amountBucket(1_234_56)).toBe("R1k–R10k");
  });

  it("logs answers, and returns null without a key or on failure", async () => {
    const { ctx, decisions } = memoryCtx();
    const fetchImpl = (async () => new Response(JSON.stringify(okResponse), { status: 200 })) as unknown as typeof fetch;
    const result = await decide(ctx, "co", { config: { apiKey: "k", spend: TEST_SPEND }, purpose: "mail.triage", subject: { kind: "message", id: "m1" }, state: "x", questions, acting: ["team"], fetchImpl });
    expect(result?.answers.urgent).toMatchObject({ noul: 0.95 });
    expect(decisions.map((d) => d.question)).toEqual(["urgent", "team"]);
    expect(decisions.find((d) => d.question === "team")!.acted).toBe(true);
    expect(await decide(ctx, "co", { config: null, purpose: "p", subject: { kind: "k", id: "1" }, state: "x", questions })).toBeNull();
    const failing = (async () => new Response("no", { status: 401 })) as unknown as typeof fetch;
    expect(await decide(ctx, "co", { config: { apiKey: "k", spend: TEST_SPEND }, purpose: "p", subject: { kind: "k", id: "1" }, state: "x", questions, fetchImpl: failing })).toBeNull();
  });

  it("normalizes noul criteria to true_description/false_description and passes multimodal input arrays intact", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ answers: { visual_artifacts: { type: "noul", noul: 0.91 } } }), { status: 200 });
    }) as unknown as typeof fetch;

    const parts = [
      { type: "text" as const, text: "Brief: sleek coffee pour" },
      decisionMediaPart({ mimeType: "video/quicktime", data: "AAAA", resolution: "medium" }),
      decisionMediaPart({ mimeType: "application/pdf", uri: "https://example.com/doc.pdf" }),
    ];
    await jevEvaluate(
      { apiKey: "k", spend: TEST_SPEND },
      parts,
      { visual_artifacts: { type: "noul", instructions: "Any defects?", criteria: { true: "Warped", false: "Clean" } } },
      { fetchImpl },
    );

    expect(sent).toHaveLength(1);
    expect(sent[0]!.input).toEqual([
      { type: "text", text: "Brief: sleek coffee pour" },
      { type: "video", mime_type: "video/mov", data: "AAAA", resolution: "medium" },
      { type: "document", mime_type: "application/pdf", uri: "https://example.com/doc.pdf" },
    ]);
    expect((sent[0]!.questions as Record<string, unknown>).visual_artifacts).toEqual({
      type: "noul",
      instructions: "Any defects?",
      criteria: { true_description: "Warped", false_description: "Clean" },
    });
  });

  it("summarizes video-qa preset answers into pass/warn/fail with exact failing checks", () => {
    expect(Object.keys(DECISION_PRESETS["video-qa"].questions)).toContain("lip_sync_off");
    const failed = summarizeQaAnswers("video-qa", {
      visual_artifacts: { type: "noul", noul: 0.05 },
      garbled_text: { type: "noul", noul: 0.92 },
      lip_sync_off: { type: "noul", noul: 0.84 },
      matches_brief: { type: "noul", noul: 0.9 },
      client_ready: { type: "score", score: 1.0, probabilities: { "1": 0.8, "2": 0.2 }, confidence: 0.8 },
    });
    expect(failed.verdict).toBe("fail");
    expect(failed.failedChecks.map((f) => f.key)).toEqual(["garbled_text", "lip_sync_off"]);
    expect(failed.score).toMatchObject({ key: "client_ready", value: 1, max: 3 });

    const passed = summarizeQaAnswers("video-qa", {
      visual_artifacts: { type: "noul", noul: 0.04 },
      garbled_text: { type: "noul", noul: 0.03 },
      flicker_or_glitch: { type: "noul", noul: 0.05 },
      lip_sync_off: { type: "noul", noul: 0.02 },
      audio_defect: { type: "noul", noul: 0.04 },
      watermark_or_border: { type: "noul", noul: 0.02 },
      matches_brief: { type: "noul", noul: 0.94 },
      client_ready: { type: "score", score: 2.85, probabilities: { "3": 0.85, "2": 0.15 }, confidence: 0.85 },
    });
    expect(passed.verdict).toBe("pass");
    expect(passed.failedChecks).toEqual([]);
  });
});

describe("experiments", () => {
  it("gives win, loss, no change and inconclusive verdicts", () => {
    expect(experimentVerdict({ control: [1, 1.1, 0.9], variant: [1.4, 1.5, 1.2] }).verdict).toBe("win");
    expect(experimentVerdict({ control: [1, 1.1, 0.9], variant: [0.5, 0.6, 0.7] }).verdict).toBe("loss");
    expect(experimentVerdict({ control: [1, 1.1, 0.9], variant: [1.02, 0.98, 1.05] }).verdict).toBe("no_change");
    expect(experimentVerdict({ control: [1, 1.1], variant: [2, 2, 2] }).verdict).toBe("inconclusive");
  });

  it("explores untried hypothesis types first, then balances reward and tries", () => {
    let board = recordVerdict({}, "hook:question", "win");
    board = recordVerdict(board, "hook:question", "win");
    board = recordVerdict(board, "format:carousel", "loss");
    const ranked = rankHypothesisTypes(board, ["hook:question", "format:carousel", "time:evening"]);
    expect(ranked[0]!.type).toBe("time:evening");
    expect(ranked[1]!.type).toBe("hook:question");
  });

  it("computes engagement rate and feature lifts", () => {
    expect(engagementRate({ likes: 10, comments: 2, reach: 100 })).toBeCloseTo(0.16);
    expect(engagementRate({ likes: 10 })).toBeNull();
    const lifts = featureLifts([
      { lift: 0.5, features: { hook: "question" } },
      { lift: 0.4, features: { hook: "question" } },
      { lift: 0.6, features: { hook: "question" } },
      { lift: -0.2, features: { hook: "claim" } },
    ]);
    expect(lifts).toEqual([{ key: "hook=question", count: 3, medianLift: 0.5 }]);
  });
});

describe("pdf", () => {
  it("renders a multi-page document and cleans text", async () => {
    const bytes = await renderDocumentPdf({
      title: "Tax invoice",
      number: "LUM-001",
      details: [["Date", "2026-09-26"], ["Due", "2026-10-10"]],
      parties: [{ heading: "From", lines: ["Partners in Biz", "VAT 4123456789"] }, { heading: "Bill to", lines: ["Lumen – Ltd"] }],
      columns: [{ key: "d", label: "Description", width: 5 }, { key: "a", label: "Amount", width: 2, align: "right" }],
      rows: Array.from({ length: 80 }, (_, i) => ({ d: `Line ${i} with a “quoted” note`, a: formatMoneyMinor(12_345_00, "ZAR") })),
      totals: [{ label: "Total", value: formatMoneyMinor(12_345_00, "ZAR"), bold: true }],
      sections: [{ heading: "Payment", lines: ["FNB 12345"] }],
      footer: "Partners in Biz",
      stamp: "draft",
    });
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe("%PDF-");
    expect(bytes.length).toBeGreaterThan(2000);
    expect(pdfSafe("a – b “c” … €5")).toBe('a - b "c" ... €5');
    expect(formatMoneyMinor(-1_50, "ZAR")).toBe("-R 1.50");
  });

  it("renders the same bytes for the same document at different times", async () => {
    const spec = {
      title: "Tax invoice",
      number: "LUM-002",
      details: [["Date", "2026-09-26"]] as Array<[string, string]>,
      parties: [{ heading: "From", lines: ["Partners in Biz"] }],
      columns: [{ key: "d", label: "Description", width: 5 }],
      rows: [{ d: "Work" }],
      totals: [{ label: "Total", value: "R 1.00", bold: true }],
    };
    // Only Date is faked: pdf-lib's save() yields with setTimeout, which must keep running.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-11-08T10:00:00Z"));
      const a = await renderDocumentPdf(spec);
      vi.setSystemTime(new Date("2026-11-09T11:30:07Z"));
      const b = await renderDocumentPdf(spec);
      expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
      expect(new TextDecoder("latin1").decode(a)).not.toMatch(/CreationDate|ModDate/);
    } finally {
      vi.useRealTimers();
    }
  });
});

import { moduleOfPlugin, setupProgress, settingsItem, isModuleEnabled } from "../src/setup.js";

/** Test spend config: a no-op state and caps far above any test call (PAR-17829 T2b made `spend` required). */
const TEST_SPEND = {
  state: { state: { get: async () => null, set: async () => undefined, delete: async () => undefined } } as never,
  companyId: "co-1",
  caps: { monthCapMicroUsd: 1e12, dayCapMicroUsd: 1e12, companyShare: 1 },
  namespace: "gemini-decisions-spend",
};
describe("setup", () => {
  it("maps plugins to modules and counts progress", async () => {
    expect(moduleOfPlugin("partnersinbiz.seo")).toBe("seo");
    expect(moduleOfPlugin("other")).toBeNull();
    const items = [settingsItem({ saved: true, pluginId: "p" }), { ...settingsItem({ saved: false, pluginId: "p" }), key: "x" }, { key: "o", title: "o", status: "missing" as const, required: false }];
    expect(setupProgress(items)).toMatchObject({ done: 1, total: 2 });
    const store = new Map<string, unknown>();
    const ctx = { state: { get: async () => store.get("m") ?? null, set: async (_k: unknown, v: unknown) => void store.set("m", v) } } as never;
    expect(await isModuleEnabled(ctx, "co", "partnersinbiz.seo")).toBe(true);
    store.set("m", { modules: { seo: false } });
    expect(await isModuleEnabled(ctx, "co", "partnersinbiz.seo")).toBe(false);
    expect(await isModuleEnabled(ctx, "co", "partnersinbiz.crm")).toBe(true);
  });
});
