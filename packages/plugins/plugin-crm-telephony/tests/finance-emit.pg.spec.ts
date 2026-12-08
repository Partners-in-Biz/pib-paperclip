import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginFinanceEventInput } from "@paperclipai/plugin-sdk";
import { callEvent, financeUser, summaryEvent, syncFinance, transcribeEvent, type CallFinanceRow, type RecordingFinanceRow } from "../src/finance-emit.js";
import manifest from "../src/manifest.js";
import { NAMESPACE } from "../src/namespace.js";
import { readSettings, saveSettings } from "../src/settings.js";
import { startHostDb } from "./helpers/host-db.js";
import { embeddedAvailable } from "./helpers/pg.js";

const CO = "11111111-1111-4111-8111-111111111111";
const available = await embeddedAvailable();
let db: Awaited<ReturnType<typeof startHostDb>>;

type Recorder = (input: PluginFinanceEventInput) => Promise<{ id: string; created: boolean }>;

function makeCtx(recordEvent: Recorder, config: Record<string, unknown> = {}): PluginContext {
  const state = new Map<string, unknown>();
  return {
    db: db?.db,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    config: { get: async () => config },
    state: { get: async (k: { stateKey: string }) => state.get(k.stateKey), set: async (k: { stateKey: string }, v: unknown) => void state.set(k.stateKey, v) },
    finance: { recordEvent },
  } as unknown as PluginContext;
}

async function call(sid: string, opts: { user?: string; durationS?: number | null; ended?: boolean; at?: string; company?: string; direction?: string } = {}) {
  await db.db.execute(
    `INSERT INTO ${NAMESPACE}.tel_calls (company_id, user_id, direction, from_e164, to_e164, call_sid, status, ended_at, duration_s, created_at)
     VALUES ($1, $2, $3, '+27110000000', '+27820000000', $4, 'completed', $5, $6, $7)`,
    [opts.company ?? CO, opts.user ?? "u1", opts.direction ?? "outbound", sid, opts.ended === false ? null : "2026-12-02T10:05:00Z", opts.durationS === undefined ? 120 : opts.durationS, opts.at ?? "2026-12-02T10:00:00Z"],
  );
}

async function recording(sid: string, callSid: string, state: string, at = "2026-12-02T10:06:00Z", company: string | null = CO) {
  await db.db.execute(
    `INSERT INTO ${NAMESPACE}.tel_recordings (call_sid, recording_sid, twilio_url, state, company_id, created_at) VALUES ($1, $2, 'http://x', $3, $4, $5)`,
    [callSid, sid, state, company, at],
  );
}

const cr = (over: Partial<CallFinanceRow> = {}): CallFinanceRow => ({ id: "i", company_id: CO, call_sid: "CA1", user_id: "u1", direction: "outbound", duration_s: 120, created_at: "2026-12-02T10:00:00.000Z", ...over });
const rr = (over: Partial<RecordingFinanceRow> = {}): RecordingFinanceRow => ({ id: "i", company_id: CO, recording_sid: "RE1", call_sid: "CA1", user_id: "u1", duration_s: 300, created_at: "2026-12-02T10:06:00.000Z", ...over });
const RATES = { callCentsPerMinute: 2, transcribeCentsPerMinute: 1, summaryCentsPerMinute: 0.2 };

describe("mapping", () => {
  it("prices duration x rate, estimated, with the category and stored time", () => {
    expect(callEvent(cr(), RATES)).toMatchObject({ idempotencyKey: "tel:call:CA1", eventKind: "inference_charge", direction: "debit", biller: "twilio", amountCents: 4, estimated: true, currency: "USD", occurredAt: "2026-12-02T10:00:00.000Z", responsibleUserId: "u1", metadataJson: { category: "tel_call" } });
    expect(transcribeEvent(rr(), RATES)).toMatchObject({ idempotencyKey: "tel:transcribe:RE1", amountCents: 5, estimated: true, metadataJson: { category: "tel_transcribe" } });
    expect(summaryEvent(rr(), RATES)).toMatchObject({ idempotencyKey: "tel:summary:RE1", amountCents: 1, estimated: true, metadataJson: { category: "tel_summary" } });
  });
  it("sends the user 'unknown' (inbound) as null", () => {
    expect(financeUser("unknown")).toBeNull();
    expect(callEvent(cr({ user_id: "unknown", direction: "inbound" }), RATES).responsibleUserId).toBeNull();
    expect(financeUser("u1")).toBe("u1");
  });
  it("is deterministic", () => {
    expect(callEvent(cr(), RATES)).toEqual(callEvent(cr(), RATES));
  });
});

describe("settings and manifest", () => {
  it("asks for finance.events.create and declares the sync job", () => {
    expect(manifest.capabilities).toContain("finance.events.create");
    expect(manifest.jobs?.map((j) => j.jobKey)).toContain("sync-finance");
  });
  it("has default rates, saves valid ones and rejects bad ones", async () => {
    const ctx = makeCtx(async () => ({ id: "x", created: true }));
    expect(await readSettings(ctx, CO)).toMatchObject({ callCentsPerMinute: 2, transcribeCentsPerMinute: 1, summaryCentsPerMinute: 0.2 });
    const ok = await saveSettings(ctx, CO, { callCentsPerMinute: 3.5 });
    expect(ok.ok && ok.settings.callCentsPerMinute).toBe(3.5);
    expect((await readSettings(ctx, CO)).callCentsPerMinute).toBe(3.5);
    expect(await saveSettings(ctx, CO, { summaryCentsPerMinute: -1 })).toMatchObject({ ok: false });
    expect(await saveSettings(ctx, CO, { transcribeCentsPerMinute: "abc" })).toMatchObject({ ok: false });
  });
});

describe.skipIf(!available)("syncFinance (real Postgres)", () => {
  beforeAll(async () => {
    db = await startHostDb();
  }, 180_000);
  afterAll(async () => {
    await db?.stop();
  });
  beforeEach(async () => {
    await db.db.execute(`DELETE FROM ${NAMESPACE}.tel_recordings WHERE call_sid IS NOT NULL`, []);
    await db.db.execute(`DELETE FROM ${NAMESPACE}.tel_calls WHERE company_id IS NOT NULL`, []);
    await db.db.execute(`UPDATE ${NAMESPACE}.finance_emit_state SET cutover = '2026-12-01T00:00:00Z' WHERE id = 1`, []);
  });

  it("has a cutover row and partial indexes on unsynced rows", async () => {
    expect(await db.db.query(`SELECT cutover FROM ${NAMESPACE}.finance_emit_state WHERE id = 1`)).toHaveLength(1);
    const idx = await ((db.db as unknown as { unguardedQuery: (t: string) => Promise<{ indexdef: string }[]> }).unguardedQuery)(`SELECT indexdef FROM pg_indexes WHERE schemaname = '${NAMESPACE}' AND indexname LIKE '%finance%unsynced'`);
    expect(idx).toHaveLength(3);
    for (const i of idx) expect(i.indexdef).toContain("IS NULL");
  });

  it("sends ended calls once; skips pre-cutover, unended and zero-length calls; inbound is unattributed", async () => {
    await call("old", { at: "2026-11-30T10:00:00Z" });
    await call("live", { ended: false, durationS: null });
    await call("zero", { durationS: 0 });
    await call("out", { user: "u1", durationS: 90 });
    await call("in", { user: "unknown", direction: "inbound", durationS: 60, at: "2026-12-02T11:00:00Z" });
    const sent: PluginFinanceEventInput[] = [];
    const ctx = makeCtx(async (e) => (sent.push(e), { id: "x", created: true }));
    expect((await syncFinance(ctx)).sent).toBe(2);
    expect(sent.map((e) => e.idempotencyKey)).toEqual(["tel:call:out", "tel:call:in"]);
    expect(sent[0]).toMatchObject({ companyId: CO, responsibleUserId: "u1", amountCents: 3, estimated: true });
    expect(sent[1]).toMatchObject({ responsibleUserId: null, amountCents: 2 });
    expect((await syncFinance(ctx)).sent).toBe(0);
    expect(sent).toHaveLength(2);
  });

  it("a rate change does not alter rows already sent", async () => {
    await call("a", { durationS: 60 });
    const sent: PluginFinanceEventInput[] = [];
    const ctx = makeCtx(async (e) => (sent.push(e), { id: "x", created: true }), { callCentsPerMinute: 2 });
    await syncFinance(ctx);
    expect(sent[0]!.amountCents).toBe(2);
    await saveSettings(ctx, CO, { callCentsPerMinute: 10 });
    await call("b", { durationS: 60, at: "2026-12-02T12:00:00Z" });
    await syncFinance(ctx);
    expect(sent.map((e) => [e.idempotencyKey, e.amountCents])).toEqual([["tel:call:a", 2], ["tel:call:b", 10]]);
    const synced = await db.db.query(`SELECT call_sid FROM ${NAMESPACE}.tel_calls WHERE finance_synced_at IS NOT NULL ORDER BY call_sid`);
    expect(synced).toHaveLength(2);
  });

  it("sends a transcript event at transcribed and the summary event once summarised, each once", async () => {
    await call("c1", { user: "u1", durationS: 600 });
    await recording("r-t", "c1", "transcribed");
    const sent: PluginFinanceEventInput[] = [];
    const ctx = makeCtx(async (e) => (sent.push(e), { id: "x", created: true }));
    await syncFinance(ctx); // the call itself, plus the transcript
    expect(sent.map((e) => e.idempotencyKey).sort()).toEqual(["tel:call:c1", "tel:transcribe:r-t"]);
    expect(sent.find((e) => e.idempotencyKey === "tel:transcribe:r-t")).toMatchObject({ amountCents: 10, responsibleUserId: "u1", biller: "deepgram" });
    await db.db.execute(`UPDATE ${NAMESPACE}.tel_recordings SET state = 'summarised' WHERE recording_sid = 'r-t'`, []);
    await syncFinance(ctx);
    await syncFinance(ctx);
    expect(sent.map((e) => e.idempotencyKey).sort()).toEqual(["tel:call:c1", "tel:summary:r-t", "tel:transcribe:r-t"]);
    expect(sent.find((e) => e.idempotencyKey === "tel:summary:r-t")).toMatchObject({ amountCents: 2, biller: "anthropic", metadataJson: { category: "tel_summary" } });
  });

  it("recordings that are not yet transcribed, failed or erased send nothing; a missing recording company falls back to the call's", async () => {
    await call("c2", { durationS: 60 });
    await recording("r-recv", "c2", "downloaded");
    await recording("r-fail", "c2", "failed");
    await recording("r-null", "c2", "transcribed", "2026-12-02T10:07:00Z", null);
    const sent: PluginFinanceEventInput[] = [];
    const ctx = makeCtx(async (e) => (sent.push(e), { id: "x", created: true }));
    await syncFinance(ctx);
    expect(sent.map((e) => e.idempotencyKey).sort()).toEqual(["tel:call:c2", "tel:transcribe:r-null"]);
    expect(sent.find((e) => e.idempotencyKey === "tel:transcribe:r-null")!.companyId).toBe(CO);
  });

  it("a failing host call never throws, leaves the row unsynced, and the next tick sends it", async () => {
    await call("f", { durationS: 60 });
    let fail = true;
    const ctx = makeCtx(async () => {
      if (fail) throw new Error("host down");
      return { id: "x", created: true };
    });
    await expect(syncFinance(ctx)).resolves.toEqual({ sent: 0 });
    const pending = () => db.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${NAMESPACE}.tel_calls WHERE call_sid = 'f' AND finance_synced_at IS NULL`);
    expect((await pending())[0]!.n).toBe("1");
    fail = false;
    expect((await syncFinance(ctx)).sent).toBe(1);
    expect((await pending())[0]!.n).toBe("0");
  });

  it("a 409 marks the row sent and is not retried", async () => {
    await call("k", { durationS: 60 });
    const recordEvent = vi.fn(async () => {
      throw Object.assign(new Error("conflict"), { status: 409 });
    });
    const ctx = makeCtx(recordEvent);
    await syncFinance(ctx);
    await syncFinance(ctx);
    expect(recordEvent).toHaveBeenCalledTimes(1);
  });

  it("parks a call the host keeps rejecting after 5 attempts and keeps its error; a later call is still sent", async () => {
    await call("p", { durationS: 60, at: "2026-12-02T09:00:00Z" });
    const sent: string[] = [];
    const recordEvent = vi.fn(async (e: PluginFinanceEventInput) => {
      if (e.idempotencyKey === "tel:call:p") throw Object.assign(new Error("user not found"), { data: { httpStatus: 422 } });
      sent.push(e.idempotencyKey);
      return { id: "x", created: true };
    });
    const ctx = makeCtx(recordEvent);
    for (let i = 0; i < 6; i += 1) await syncFinance(ctx);
    await call("q", { durationS: 60, at: "2026-12-02T09:30:00Z" });
    await syncFinance(ctx);
    expect(sent).toContain("tel:call:q");
    const row = await db.db.query<{ finance_attempts: number; finance_error: string }>(`SELECT finance_attempts, finance_error FROM ${NAMESPACE}.tel_calls WHERE call_sid = 'p'`);
    expect(row[0]).toMatchObject({ finance_attempts: 5, finance_error: "422: user not found" });
    expect(recordEvent.mock.calls.filter(([e]) => e.idempotencyKey === "tel:call:p")).toHaveLength(5);
  });

  it("counts transcript and summary attempts apart on a recording", async () => {
    await call("CS", { durationS: 60 });
    await recording("RS", "CS", "summarised");
    const ctx = makeCtx(async (e) => {
      if (e.idempotencyKey === "tel:summary:RS") throw Object.assign(new Error("bad"), { status: 422 });
      return { id: "x", created: true };
    });
    await syncFinance(ctx);
    const rec = await db.db.query<Record<string, unknown>>(
      `SELECT finance_synced_at IS NOT NULL AS transcript_sent, finance_attempts, finance_summary_attempts, finance_summary_error FROM ${NAMESPACE}.tel_recordings WHERE recording_sid = 'RS'`,
    );
    expect(rec[0]).toMatchObject({ transcript_sent: true, finance_attempts: 0, finance_summary_attempts: 1, finance_summary_error: "422: bad" });
  });

  it("visits every company when more than 100 have calls to send", async () => {
    const companies = Array.from({ length: 105 }, (_, i) => `c${String(i).padStart(3, "0")}0000-0000-4000-8000-000000000000`);
    for (const [i, company] of companies.entries()) await call(`many-${i}`, { company, durationS: 60 });
    const sent: PluginFinanceEventInput[] = [];
    await syncFinance(makeCtx(async (e) => (sent.push(e), { id: "x", created: true })));
    expect(new Set(sent.map((e) => e.companyId))).toEqual(new Set(companies));
  });

  it("a host with no finance client never throws", async () => {
    await call("n", { durationS: 60 });
    const ctx = makeCtx(async () => ({ id: "x", created: true }));
    (ctx as unknown as { finance: unknown }).finance = undefined;
    await expect(syncFinance(ctx)).resolves.toEqual({ sent: 0 });
  });
});
