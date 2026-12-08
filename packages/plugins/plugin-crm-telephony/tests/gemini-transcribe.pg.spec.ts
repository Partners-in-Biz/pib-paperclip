// PAR-16199 T2b: the Gemini provider on real Postgres with a fake Gemini (no live calls, no real or tiled audio).
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginFinanceEventInput } from "@paperclipai/plugin-sdk";
import {
  GEMINI_PENDING_MAX, geminiCallBudget, makeTranscriptionStep, putPendingHandle, readPendingHandles, runGeminiSweep,
  type GeminiHandle,
} from "../src/gemini-transcribe.js";
import { syncFinance } from "../src/finance-emit.js";
import { runMediaPipeline, type PipelineStepCtx } from "../src/pipeline.js";
import type { RecordingRow } from "../src/lease.js";
import { NAMESPACE } from "../src/namespace.js";
import { startHostDb } from "./helpers/host-db.js";
import { embeddedAvailable } from "./helpers/pg.js";

const available = await embeddedAvailable();
let db: Awaited<ReturnType<typeof startHostDb>>;

const G = "https://generativelanguage.googleapis.com";
const T0 = Date.parse("2026-12-08T10:00:00Z");
const AUDIO = new Uint8Array(randomBytes(48_000)); // random bytes: never a tiled or real recording

type Job = { status: "in_progress" } | { status: "completed"; text: string } | { status: "failed" };
interface FakeGemini {
  fetch: ReturnType<typeof vi.fn<(url: string, init: RequestInit) => Promise<Response>>>;
  calls: { method: string; url: string; key: string | null; body: unknown }[];
  job: Job;
  canaryStatus: number;
  startStatus: number;
  files: { name: string; displayName: string; createTime: string }[];
  /** DELETE on these URLs answers 500 (a failed Google delete). */
  failDeletes: Set<string>;
}

function fakeGemini(): FakeGemini {
  const fake: FakeGemini = { calls: [], job: { status: "in_progress" }, canaryStatus: 200, startStatus: 200, files: [], failDeletes: new Set(), fetch: vi.fn<(url: string, init: RequestInit) => Promise<Response>>() };
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers });
  fake.fetch.mockImplementation(async (url: string, init: RequestInit) => {
    const method = init.method ?? "GET";
    const key = (init.headers as Record<string, string> | undefined)?.["x-goog-api-key"] ?? null;
    let body: unknown = init.body;
    if (typeof body === "string") body = JSON.parse(body);
    fake.calls.push({ method, url, key, body });
    if (url.startsWith("https://r2.example/")) return new Response(AUDIO, { status: 200, headers: { "content-length": String(AUDIO.byteLength) } });
    if (url === `${G}/upload/v1beta/files`) return json(200, {}, { "x-goog-upload-url": `${G}/upload/v1beta/files?upload_id=u1` });
    if (url.startsWith(`${G}/upload/v1beta/files?upload_id=`)) return json(200, { file: { name: "files/f1", uri: `${G}/v1beta/files/f1`, mimeType: "audio/wav", state: "ACTIVE" } });
    if (url === `${G}/v1beta/interactions` && method === "POST") {
      if ((body as { model?: string }).model === "gemini-4-neon") return json(fake.canaryStatus, { status: "incomplete" });
      return fake.startStatus === 200 ? json(200, { id: "job-1", status: "in_progress" }) : json(fake.startStatus, { error: { status: "RESOURCE_EXHAUSTED" } });
    }
    if (url.startsWith(`${G}/v1beta/interactions/`) && method === "GET") {
      const usage = { total_input_tokens: 14_000, total_output_tokens: 3_000, total_thought_tokens: 1_000 };
      if (fake.job.status === "completed") return json(200, { status: "completed", usage, steps: [{ type: "model_output", content: [{ type: "text", text: fake.job.text }] }] });
      return json(200, { status: fake.job.status, ...(fake.job.status === "failed" ? { usage } : {}) });
    }
    if (url.startsWith(`${G}/v1beta/files?`)) return json(200, { files: fake.files });
    if (method === "DELETE") return fake.failDeletes.has(url) ? json(500, { error: { status: "INTERNAL" } }) : json(200, {});
    return json(404, {});
  });
  return fake;
}

const OUTPUT = JSON.stringify({
  segments: [
    { speaker: "agent", start: 0.4, end: 3.1, text: "Good morning, Partners in Biz." },
    { speaker: "contact", start: 3.5, end: 6.0, text: "Hi, I'd like a quote." },
  ],
  summary: "The contact asked for a quote.",
  next_actions: ["Send the quote"],
  sentiment: "positive",
});

function slotKey(slot: { scopeKind: string; scopeId?: string; namespace?: string; stateKey: string }) {
  return [slot.scopeKind, slot.scopeId ?? "", slot.namespace ?? "", slot.stateKey].join("|");
}

function makeCtx(opts: { provider?: string; failState?: (ns: string | undefined) => boolean; finance?: (e: PluginFinanceEventInput) => Promise<{ id: string; created: boolean }> } = {}) {
  const state = new Map<string, unknown>();
  const warn = vi.fn();
  const ctx = {
    db: db.db,
    logger: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
    config: { get: async () => ({}) },
    state: {
      get: async (slot: { namespace?: string } & Parameters<typeof slotKey>[0]) => {
        if (opts.failState?.(slot.namespace)) throw new Error("state down");
        if (slot.namespace === "telephony-settings" && slot.stateKey === "settings") return { transcriptionProvider: opts.provider ?? "gemini" };
        return state.get(slotKey(slot)) ?? null;
      },
      set: async (slot: Parameters<typeof slotKey>[0], value: unknown) => void state.set(slotKey(slot), value),
    },
    issues: { create: vi.fn(async () => ({ id: randomUUID() })) },
    finance: { recordEvent: opts.finance ?? (async () => ({ id: "x", created: true })) },
  } as unknown as PluginContext;
  return { ctx, state, warn };
}

const keys = (over: Record<string, string | null> = {}) => async (_ctx: PluginContext, _co: string, name: string) =>
  name in over ? over[name] : ({ GEMINI_API_KEY: "gk-test", DEEPGRAM_API_KEY: "dg-test" } as Record<string, string>)[name] ?? null;

async function seed(opts: { durationS?: number | null; bytes?: number; company?: string; attempts?: number } = {}) {
  const company = opts.company ?? "11111111-1111-4111-8111-111111111111";
  const callSid = `CA${randomUUID().replace(/-/g, "")}`;
  const id = randomUUID();
  await db.db.execute(
    `INSERT INTO ${NAMESPACE}.tel_calls (company_id, contact_id, user_id, direction, from_e164, to_e164, call_sid, status, ended_at, duration_s, created_at)
     VALUES ($1, 'ct1', 'u1', 'outbound', '+27210000000', '+27820000000', $2, 'completed', $3, $4, $5)`,
    [company, callSid, "2026-12-08T09:05:00Z", opts.durationS === undefined ? 300 : opts.durationS, "2026-12-08T09:00:00Z"],
  );
  await db.db.execute(
    `INSERT INTO ${NAMESPACE}.tel_recordings (id, call_sid, recording_sid, twilio_url, r2_key, bytes, state, company_id, attempts, created_at)
     VALUES ($1::uuid, $2, $3, 'http://x', 'k/rec.wav', $4, 'twilio_deleted', $5::uuid, $6, '2026-12-08T09:06:00Z')`,
    [id, callSid, `RE${randomUUID().replace(/-/g, "")}`, opts.bytes ?? AUDIO.byteLength, company, opts.attempts ?? 0],
  );
  return { id, company, callSid };
}

async function rowOf(id: string): Promise<RecordingRow> {
  return (await db.db.query<RecordingRow>(`SELECT * FROM ${NAMESPACE}.tel_recordings WHERE id = $1::uuid`, [id]))[0];
}

function harness(opts: { provider?: string; failState?: (ns: string | undefined) => boolean; keys?: Record<string, string | null>; now?: number } = {}) {
  const gemini = fakeGemini();
  const { ctx, state, warn } = makeCtx(opts);
  const deepgram = vi.fn(async () => ({ state: "transcribed" }));
  let now = opts.now ?? T0;
  const clock = () => now;
  const step = () => makeTranscriptionStep({ deepgram, audioUrl: async () => "https://r2.example/rec.wav?X-Amz-Signature=s", fetchImpl: gemini.fetch, resolveSecret: keys(opts.keys), clock });
  const run = async (id: string, s = step(), deadlineLeftMs = 240_000) => {
    const sc: PipelineStepCtx = { ctx, namespace: NAMESPACE, row: await rowOf(id), deadline: new Date(clock() + deadlineLeftMs), extendLease: async () => true, isErased: async () => false };
    return s(sc);
  };
  const uploads = () => gemini.calls.filter((c) => c.url === `${G}/upload/v1beta/files`).length;
  const starts = () => gemini.calls.filter((c) => c.url === `${G}/v1beta/interactions` && (c.body as { model?: string }).model === "gemini-4-hydrogen");
  return { gemini, ctx, state, warn, deepgram, step, run, uploads, starts, advance: (ms: number) => void (now += ms), clock };
}

const pendingOf = (h: ReturnType<typeof harness>) => readPendingHandles(h.ctx);
const spentDay = (h: ReturnType<typeof harness>) => h.state.get("instance||gemini-files-spend|day:2026-12-08");

describe.skipIf(!available)("telephony Gemini provider (real Postgres, fake Gemini)", () => {
  beforeAll(async () => {
    db = await startHostDb();
  }, 180_000);
  afterAll(async () => {
    await db?.stop();
  });
  beforeEach(async () => {
    await db.db.execute(`DELETE FROM ${NAMESPACE}.tel_transcripts WHERE recording_id IS NOT NULL`, []);
    await db.db.execute(`DELETE FROM ${NAMESPACE}.tel_recordings WHERE call_sid IS NOT NULL`, []);
    await db.db.execute(`DELETE FROM ${NAMESPACE}.tel_calls WHERE company_id IS NOT NULL`, []);
  });

  it("deepgram (the default) runs the Deepgram step and never calls Gemini", async () => {
    const h = harness({ provider: "deepgram" });
    const { id } = await seed();
    expect(await h.run(id)).toEqual({ state: "transcribed" });
    expect(h.deepgram).toHaveBeenCalledTimes(1);
    expect(h.gemini.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["setting", "telephony-settings"],
    ["pending state", "telephony-gemini"],
  ])("a throwing read of the %s defers with no Gemini call", async (_what, ns) => {
    const h = harness({ failState: (n) => n === ns });
    const { id } = await seed();
    const res = await h.run(id);
    expect(res.defer?.until.getTime()).toBe(T0 + 10 * 60_000);
    expect(h.gemini.fetch).not.toHaveBeenCalled();
    expect(h.deepgram).not.toHaveBeenCalled();
  });

  it("a throwing key read defers with no Gemini call", async () => {
    const h = harness();
    const s = makeTranscriptionStep({ deepgram: h.deepgram, audioUrl: async () => "https://r2.example/a", fetchImpl: h.gemini.fetch, resolveSecret: async () => { throw new Error("vault down"); }, clock: h.clock });
    const { id } = await seed();
    expect((await h.run(id, s)).defer?.reason).toMatch(/unreadable/);
    expect(h.gemini.fetch).not.toHaveBeenCalled();
  });

  it("a throwing spend read defers with no upload or job", async () => {
    const h = harness({ failState: (n) => n === "gemini-files-spend" });
    const { id } = await seed();
    const res = await h.run(id);
    expect(res.defer?.reason).toMatch(/spend state/);
    expect(h.uploads()).toBe(0);
    expect(h.starts()).toHaveLength(0);
  });

  it("a failed canary (or an unreadable canary cache) defers an hour with no upload", async () => {
    const h = harness();
    h.gemini.canaryStatus = 429;
    const { id } = await seed();
    expect((await h.run(id)).defer?.until.getTime()).toBe(T0 + 60 * 60_000);
    const h2 = harness({ failState: (n) => n === "gemini-files-canary" });
    expect((await h2.run(id)).defer?.reason).toMatch(/paid tier/);
    expect(h.uploads() + h2.uploads()).toBe(0);
  });

  it("recordings over 30 min or 64 MB never go to Gemini: Deepgram with its key, else deferred", async () => {
    const h = harness();
    const long = await seed({ durationS: 31 * 60 });
    const big = await seed({ bytes: 64 * 1024 * 1024 + 1 });
    expect(await h.run(long.id)).toEqual({ state: "transcribed" });
    expect(await h.run(big.id)).toEqual({ state: "transcribed" });
    const noDg = harness({ keys: { DEEPGRAM_API_KEY: null } });
    expect((await noDg.run(long.id)).defer?.reason).toBe("too long for Gemini");
    expect(h.uploads() + noDg.uploads()).toBe(0);
  });

  it("tick 1: one upload, one background job with the plan's budget, the handle saved before the row defers", async () => {
    const h = harness();
    const { id, company } = await seed({ durationS: 300 });
    const res = await h.run(id);
    expect(res.defer?.until.getTime()).toBe(T0 + 60_000);
    expect(h.uploads()).toBe(1);
    const [start] = h.starts();
    expect(start.body).toMatchObject({ background: true, store: true, generation_config: { max_output_tokens: 4_000 + 700 * 5, thinking_level: "low" } });
    expect(JSON.stringify(start.body)).toContain('"type":"audio"');
    const handle = (await pendingOf(h))[id];
    expect(handle).toMatchObject({ recordingId: id, companyId: company, fileName: "files/f1", interactionId: "job-1", reservation: { amount: geminiCallBudget(5).reserveMicroUsd } });
    expect(spentDay(h)).toBe(geminiCallBudget(5).reserveMicroUsd);
    // R2 bytes went out with redirect:"error"; the R2 URL never reaches a log.
    expect(h.gemini.calls.every((c) => c.url.startsWith("https://"))).toBe(true);
    expect(JSON.stringify(h.warn.mock.calls)).not.toContain("r2.example");
  });

  it("at most one new upload per tick; extra rows defer to now and are released (engine, no attempt)", async () => {
    const h = harness();
    const a = await seed();
    const b = await seed();
    await db.db.execute(`UPDATE ${NAMESPACE}.tel_recordings SET next_attempt_at = now() - interval '1 minute'`, []);
    const result = await runMediaPipeline(h.ctx, { namespace: NAMESPACE, steps: { twilio_deleted: h.step() }, clock: h.clock });
    expect(result.deferred).toBe(2);
    expect(h.uploads()).toBe(1);
    const rows = await db.db.query<{ attempts: number; lease_token: string | null; state: string }>(`SELECT attempts, lease_token, state FROM ${NAMESPACE}.tel_recordings WHERE id IN ($1::uuid, $2::uuid)`, [a.id, b.id]);
    expect(rows.every((r) => r.attempts === 0 && r.lease_token === null && r.state === "twilio_deleted")).toBe(true);
  });

  it("reading a running job does not count as an upload; running defers 60 s", async () => {
    const h = harness();
    const a = await seed();
    await h.run(a.id);
    const b = await seed();
    const s = h.step();
    expect((await h.run(a.id, s)).defer?.reason).toBe("Gemini job running");
    expect((await h.run(b.id, s)).defer?.reason).toBe("Gemini job started");
    expect(h.uploads()).toBe(2);
  });

  it("done: stores provider gemini with channel + speaker + labelledBy, deletes job and file, settles, removes the handle", async () => {
    const h = harness();
    const { id } = await seed();
    await h.run(id);
    h.gemini.job = { status: "completed", text: OUTPUT };
    h.advance(60_000);
    expect(await h.run(id)).toEqual({ state: "summarised" });
    const [t] = await db.db.query<{ provider: string; text: string; segments: any; summary: string; next_actions: any }>(`SELECT provider, text, segments, summary, next_actions FROM ${NAMESPACE}.tel_transcripts WHERE recording_id = $1::uuid`, [id]);
    expect(t.provider).toBe("gemini");
    expect(t.segments[0]).toEqual({ channel: 0, speaker: "agent", start: 0.4, end: 3.1, text: "Good morning, Partners in Biz.", labelledBy: "model" });
    expect(t.segments[1]).toMatchObject({ channel: 1, speaker: "contact" });
    expect(t.text).toBe("Agent: Good morning, Partners in Biz.\nContact: Hi, I'd like a quote.");
    expect(t.summary).toBe("The contact asked for a quote.");
    const cost = Math.ceil(14_000 * 1.5 + 4_000 * 7.5);
    expect(t.next_actions).toEqual({ items: ["Send the quote"], sentiment: "positive", costMicroUsd: cost, costSettled: true });
    const deletes = h.gemini.calls.filter((c) => c.method === "DELETE").map((c) => c.url);
    expect(deletes).toEqual([`${G}/v1beta/interactions/job-1`, `${G}/v1beta/files/f1`]);
    expect(spentDay(h)).toBe(cost);
    expect(await pendingOf(h)).toEqual({});
  });

  it("invalid summary output: summary NULL plus a warning, the transcript is still stored", async () => {
    const h = harness();
    const { id } = await seed();
    await h.run(id);
    h.gemini.job = { status: "completed", text: JSON.stringify({ ...JSON.parse(OUTPUT), sentiment: "furious" }) };
    expect(await h.run(id)).toEqual({ state: "summarised" });
    const [t] = await db.db.query<{ summary: string | null; text: string }>(`SELECT summary, text FROM ${NAMESPACE}.tel_transcripts WHERE recording_id = $1::uuid`, [id]);
    expect(t.summary).toBeNull();
    expect(t.text).toContain("Agent:");
    expect(h.warn).toHaveBeenCalledWith("Bad output from Gemini summary", {});
  });

  it("failed job ('maybe'): deletes both, never Gemini again, falls back to Deepgram; without its key the row goes dead", async () => {
    const h = harness();
    const { id } = await seed();
    await h.run(id);
    h.gemini.job = { status: "failed" };
    expect(await h.run(id)).toEqual({ state: "transcribed" });
    expect(h.gemini.calls.filter((c) => c.method === "DELETE")).toHaveLength(2);
    expect(await pendingOf(h)).toEqual({});
    // Next tick: the row is Deepgram's, no new upload.
    expect(await h.run(id)).toEqual({ state: "transcribed" });
    expect(h.uploads()).toBe(1);

    const n = harness({ keys: { DEEPGRAM_API_KEY: null } });
    const other = await seed();
    await n.run(other.id);
    n.gemini.job = { status: "failed" };
    expect(await n.run(other.id)).toMatchObject({ state: "dead", error: expect.stringContaining("no Deepgram key") });
  });

  const JOB_URL = `${G}/v1beta/interactions/job-1`;
  const FILE_URL = `${G}/v1beta/files/f1`;

  it.each([["job", JOB_URL], ["file", FILE_URL]])("done: a failed %s delete keeps the handle (the row is still summarised)", async (_what, url) => {
    const h = harness();
    const { id } = await seed();
    await h.run(id);
    h.gemini.job = { status: "completed", text: OUTPUT };
    h.gemini.failDeletes.add(url);
    expect(await h.run(id)).toEqual({ state: "summarised" });
    expect((await pendingOf(h))[id]).toMatchObject({ interactionId: "job-1", fileName: "files/f1" });
  });

  it.each([["job", JOB_URL], ["file", FILE_URL]])("failed: a failed %s delete keeps the handle; the row still moves to Deepgram and never re-uploads", async (_what, url) => {
    const h = harness();
    const { id } = await seed();
    await h.run(id);
    h.gemini.job = { status: "failed" };
    h.gemini.failDeletes.add(url);
    expect(await h.run(id)).toEqual({ state: "transcribed" });
    expect((await pendingOf(h))[id]).toMatchObject({ interactionId: "job-1" });
    expect(await h.run(id)).toEqual({ state: "transcribed" });
    expect(h.uploads()).toBe(1);
  });

  it.each([["job", `${G}/v1beta/interactions/job-old`], ["file", `${G}/v1beta/files/old`]])("sweeper: a failed %s delete keeps the stale handle; the next sweep clears it", async (_what, url) => {
    const h = harness();
    const co = "11111111-1111-4111-8111-111111111111";
    await seed({ company: co });
    const reservation = { amount: 1, companyId: co, day: "day:2026-12-08", month: "month:2026-12" };
    await putPendingHandle(h.ctx, { recordingId: "old", companyId: co, fileName: "files/old", interactionId: "job-old", reservation, startedAt: T0 - 31 * 60_000 });
    const key = async () => "key-11";
    h.gemini.failDeletes.add(url);
    expect(await runGeminiSweep(h.ctx, { namespace: NAMESPACE, fetchImpl: h.gemini.fetch, clock: h.clock, resolveSecret: key })).toMatchObject({ handlesCleared: 0 });
    expect(Object.keys(await pendingOf(h))).toEqual(["old"]);
    h.gemini.failDeletes.clear();
    expect(await runGeminiSweep(h.ctx, { namespace: NAMESPACE, fetchImpl: h.gemini.fetch, clock: h.clock, resolveSecret: key })).toMatchObject({ handlesCleared: 1 });
    expect(await pendingOf(h)).toEqual({});
  });

  it("sweeper: a failed no-gemini marker write keeps the stale handle and deletes nothing (PAR-17448)", async () => {
    const h = harness();
    const co = "11111111-1111-4111-8111-111111111111";
    await seed({ company: co });
    const reservation = { amount: 1, companyId: co, day: "day:2026-12-08", month: "month:2026-12" };
    await putPendingHandle(h.ctx, { recordingId: "old", companyId: co, fileName: "files/old", interactionId: "job-old", reservation, startedAt: T0 - 31 * 60_000 });
    const realSet = h.ctx.state.set.bind(h.ctx.state);
    (h.ctx.state as { set: typeof realSet }).set = async (slot, value) => {
      if (slot.stateKey.startsWith("no-gemini:")) throw new Error("state down");
      return realSet(slot, value);
    };
    const r = await runGeminiSweep(h.ctx, { namespace: NAMESPACE, fetchImpl: h.gemini.fetch, clock: h.clock, resolveSecret: async () => "key-11" });
    expect(r).toMatchObject({ handlesCleared: 0, errors: 1 });
    expect(Object.keys(await pendingOf(h))).toEqual(["old"]);
    expect(h.gemini.calls.filter((c) => c.method === "DELETE" && c.url.includes("old"))).toHaveLength(0);
  });

  it("a slow R2 read that leaves under 60 s defers with no upload, no attempt and the spend released (PAR-17448)", async () => {
    const h = harness();
    const { id } = await seed();
    const slowR2 = (url: string, init: RequestInit) => {
      if (url.startsWith("https://r2.example/")) h.advance(200_000);
      return h.gemini.fetch(url, init);
    };
    const s = makeTranscriptionStep({ deepgram: h.deepgram, audioUrl: async () => "https://r2.example/rec.wav?X-Amz-Signature=s", fetchImpl: slowR2, resolveSecret: keys(), clock: h.clock });
    const res = await h.run(id, s);
    expect(res).toMatchObject({ state: "twilio_deleted", defer: { reason: "tick deadline" } });
    expect(h.uploads()).toBe(0);
    expect(h.starts()).toHaveLength(0);
    expect(spentDay(h)).toBe(0);
    expect(await pendingOf(h)).toEqual({});
  });

  it("a failed R2 read throws (counts an attempt) with the spend released and the slot freed", async () => {
    const h = harness();
    const { id } = await seed();
    const badR2 = (url: string, init: RequestInit) =>
      url.startsWith("https://r2.example/") ? Promise.resolve(new Response("no", { status: 503 })) : h.gemini.fetch(url, init);
    const s = makeTranscriptionStep({ deepgram: h.deepgram, audioUrl: async () => "https://r2.example/rec.wav?X-Amz-Signature=s", fetchImpl: badR2, resolveSecret: keys(), clock: h.clock });
    await expect(h.run(id, s)).rejects.toThrow();
    expect(h.uploads()).toBe(0);
    expect(spentDay(h)).toBe(0);
    expect(await pendingOf(h)).toEqual({});
  });

  it("a failed upload throws with the spend released and the slot freed", async () => {
    const h = harness();
    const { id } = await seed();
    const badUpload = (url: string, init: RequestInit) =>
      url === `${G}/upload/v1beta/files` ? Promise.resolve(new Response("{}", { status: 500 })) : h.gemini.fetch(url, init);
    const s = makeTranscriptionStep({ deepgram: h.deepgram, audioUrl: async () => "https://r2.example/rec.wav?X-Amz-Signature=s", fetchImpl: badUpload, resolveSecret: keys(), clock: h.clock });
    await expect(h.run(id, s)).rejects.toThrow();
    expect(h.starts()).toHaveLength(0);
    expect(spentDay(h)).toBe(0);
    expect(await pendingOf(h)).toEqual({});
  });

  it("a slow upload that leaves under 60 s deletes the file and defers with the spend released and the slot freed", async () => {
    const h = harness();
    const { id } = await seed();
    const slowUpload = (url: string, init: RequestInit) => {
      if (url.startsWith(`${G}/upload/v1beta/files?upload_id=`)) h.advance(200_000);
      return h.gemini.fetch(url, init);
    };
    const s = makeTranscriptionStep({ deepgram: h.deepgram, audioUrl: async () => "https://r2.example/rec.wav?X-Amz-Signature=s", fetchImpl: slowUpload, resolveSecret: keys(), clock: h.clock });
    expect(await h.run(id, s)).toMatchObject({ defer: { reason: "tick deadline" } });
    expect(h.gemini.calls.filter((c) => c.method === "DELETE").map((c) => c.url)).toEqual([`${G}/v1beta/files/f1`]);
    expect(h.starts()).toHaveLength(0);
    expect(spentDay(h)).toBe(0);
    expect(await pendingOf(h)).toEqual({});
  });

  it("a no-gemini row without a Deepgram key goes dead with the marker's reason (PAR-17448)", async () => {
    const h = harness({ keys: { DEEPGRAM_API_KEY: null } });
    const { id, company } = await seed();
    h.state.set(`company|${company}|telephony-gemini|no-gemini:${id}`, { at: new Date(T0).toISOString(), reason: "swept" });
    expect(await h.run(id)).toEqual({ state: "dead", error: expect.stringContaining("(swept)") });
    expect(h.deepgram).not.toHaveBeenCalled();
    expect(h.gemini.fetch).not.toHaveBeenCalled();
    // With the key, the same row goes to Deepgram.
    const withKey = harness();
    withKey.state.set(`company|${company}|telephony-gemini|no-gemini:${id}`, { at: new Date(T0).toISOString(), reason: "swept" });
    expect(await withKey.run(id)).toEqual({ state: "transcribed" });
  });

  it("a job still running after 20 min counts as 'maybe' and deletes both", async () => {
    const h = harness();
    const { id } = await seed();
    await h.run(id);
    h.advance(20 * 60_000 + 1);
    expect(await h.run(id)).toEqual({ state: "transcribed" });
    expect(h.gemini.calls.filter((c) => c.method === "DELETE")).toHaveLength(2);
  });

  it("a refusal Google did not bill ('no') releases the spend and retries once, then falls back", async () => {
    const h = harness();
    h.gemini.startStatus = 429;
    const first = await seed({ attempts: 0 });
    await expect(h.run(first.id)).rejects.toThrow(/rate limited/);
    expect(spentDay(h)).toBe(0);
    expect(await pendingOf(h)).toEqual({});
    const second = await seed({ attempts: 1 });
    expect(await h.run(second.id)).toEqual({ state: "transcribed" });
  });

  it("the pending map refuses a 21st entry and the row defers without an upload", async () => {
    const h = harness();
    const reservation = { amount: 1, companyId: "c", day: "day:2026-12-08", month: "month:2026-12" };
    for (let i = 0; i < GEMINI_PENDING_MAX; i++) {
      expect(await putPendingHandle(h.ctx, { recordingId: `r${i}`, companyId: "c", fileName: null, interactionId: null, reservation, startedAt: T0 })).toBe("saved");
    }
    expect(await putPendingHandle(h.ctx, { recordingId: "r21", companyId: "c", fileName: null, interactionId: null, reservation, startedAt: T0 })).toBe("full");
    const { id } = await seed();
    expect((await h.run(id)).defer?.reason).toBe("gemini-pending is full");
    expect(h.uploads()).toBe(0);
  });

  it("erasure is re-checked before upload and before store", async () => {
    const h = harness();
    const a = await seed();
    await db.db.execute(`UPDATE ${NAMESPACE}.tel_recordings SET erased_at = now() WHERE id = $1::uuid`, [a.id]);
    expect(await h.run(a.id)).toEqual({ state: "erased" });
    expect(h.uploads()).toBe(0);

    const b = await seed();
    await h.run(b.id);
    h.gemini.job = { status: "completed", text: OUTPUT };
    await db.db.execute(`UPDATE ${NAMESPACE}.tel_recordings SET erased_at = now() WHERE id = $1::uuid`, [b.id]);
    expect(await h.run(b.id)).toEqual({ state: "erased" });
    expect(await db.db.query(`SELECT 1 FROM ${NAMESPACE}.tel_transcripts WHERE recording_id = $1::uuid`, [b.id])).toHaveLength(0);
    expect(h.gemini.calls.filter((c) => c.method === "DELETE")).toHaveLength(2);
  });

  it("defers without a request when under 60 s of the tick are left", async () => {
    const h = harness();
    const { id } = await seed();
    expect((await h.run(id, h.step(), 79_000)).defer?.reason).toBe("tick deadline");
    expect(h.gemini.fetch).not.toHaveBeenCalled();
  });

  it("sweeper: per company with its own key, own-prefix files older than 10 min, handles older than 30 min", async () => {
    const h = harness();
    const co1 = "11111111-1111-4111-8111-111111111111";
    const co2 = "22222222-2222-4222-8222-222222222222";
    await seed({ company: co1 });
    await seed({ company: co2 });
    const reservation = { amount: 1, companyId: co1, day: "day:2026-12-08", month: "month:2026-12" };
    const old: GeminiHandle = { recordingId: "old", companyId: co1, fileName: "files/old", interactionId: "job-old", reservation, startedAt: T0 - 31 * 60_000 };
    const fresh: GeminiHandle = { ...old, recordingId: "fresh", fileName: "files/fresh", interactionId: "job-fresh", startedAt: T0 - 60_000 };
    await putPendingHandle(h.ctx, old);
    await putPendingHandle(h.ctx, fresh);
    h.gemini.files = [
      { name: "files/mine", displayName: "pib-crm-telephony-11111111-a", createTime: new Date(T0 - 11 * 60_000).toISOString() },
      { name: "files/young", displayName: "pib-crm-telephony-11111111-b", createTime: new Date(T0 - 60_000).toISOString() },
      { name: "files/other", displayName: "pib-accounting-11111111-c", createTime: new Date(T0 - 60 * 60_000).toISOString() },
    ];
    const perCompany = async (_c: PluginContext, companyId: string, name: string) => (name === "GEMINI_API_KEY" ? `key-${companyId.slice(0, 2)}` : null);
    const r = await runGeminiSweep(h.ctx, { namespace: NAMESPACE, fetchImpl: h.gemini.fetch, clock: h.clock, resolveSecret: perCompany });
    expect(r).toMatchObject({ companies: 2, handlesCleared: 1, errors: 0 });
    expect(Object.keys(await pendingOf(h))).toEqual(["fresh"]);
    const deletes = h.gemini.calls.filter((c) => c.method === "DELETE");
    expect(deletes.map((c) => c.url)).toEqual(expect.arrayContaining([`${G}/v1beta/interactions/job-old`, `${G}/v1beta/files/old`, `${G}/v1beta/files/mine`]));
    expect(deletes.map((c) => c.url)).not.toContain(`${G}/v1beta/files/young`);
    expect(deletes.map((c) => c.url)).not.toContain(`${G}/v1beta/files/other`);
    const lists = h.gemini.calls.filter((c) => c.url.startsWith(`${G}/v1beta/files?`));
    expect(lists.map((c) => c.key).sort()).toEqual(["key-11", "key-22"]);
  });

  it("Finance: a Gemini recording sends one transcript event with biller google and the settled cost, no summary event", async () => {
    const events: PluginFinanceEventInput[] = [];
    const h = harness();
    const { id } = await seed();
    await h.run(id);
    h.gemini.job = { status: "completed", text: OUTPUT };
    await h.run(id);
    await db.db.execute(`UPDATE ${NAMESPACE}.tel_recordings SET state = 'summarised' WHERE id = $1::uuid`, [id]);
    await db.db.execute(`UPDATE ${NAMESPACE}.finance_emit_state SET cutover = '2026-12-01T00:00:00Z' WHERE id = 1`, []);
    const fin = makeCtx({ finance: async (e) => (events.push(e), { id: "x", created: true }) });
    await syncFinance(fin.ctx);
    const recordingEvents = events.filter((e) => String(e.idempotencyKey).startsWith("tel:transcribe") || String(e.idempotencyKey).startsWith("tel:summary"));
    expect(recordingEvents).toHaveLength(1);
    expect(recordingEvents[0]).toMatchObject({ biller: "google", amountCents: Math.ceil(14_000 * 1.5 + 4_000 * 7.5) / 10_000, estimated: false, metadataJson: { provider: "gemini" } });
  });
});
