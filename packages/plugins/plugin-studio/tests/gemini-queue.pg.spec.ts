/**
 * Gemini in the generation queue against real Postgres (PAR-16131, plan PAR-16114 T3): per-row provider routing, the
 * marker and DELETE, charged outcomes, the usage settle, out-of-funds isolation, inline references and the cap race.
 * The Gemini client is the real one with an injected fetch; no key exists, no network is reached.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext } from "@paperclipai/plugin-sdk";
import { rememberClientProjects } from "@partnersinbiz/pib-plugin-kit";
import { estimateGeneration, processQueue, requestGeneration, resetQueueStateForTests, type Runtime } from "../src/generation.js";
import { geminiClient, type FetchLike } from "../src/gemini/client.js";
import { geminiProvider, MAX_REFERENCE_BYTES } from "../src/gemini/media.js";
import { geminiCapCredits, geminiUsage } from "../src/gemini/price.js";
import { currentPeriod, setCap, usage } from "../src/ledger.js";
import { FAKE_OUTPUT_PNG_BASE64, type GenerationProvider, type JobState } from "../src/provider.js";
import { embeddedAvailable, startPg, type Pg } from "./helpers/pg.js";

const CO = "11111111-1111-4111-8111-111111111111";
const OTHER_CO = "22222222-2222-4222-8222-222222222222";
const NB = "gemini-nano-banana-2.1";
const KEY = "test-gemini-key-NOT-REAL-7f3a91";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
const OUT_PNG = Buffer.from(FAKE_OUTPUT_PNG_BASE64, "base64");
const PERIOD = currentPeriod();

const available = await embeddedAvailable();
let pg: Pg;
let workdir: string;

beforeAll(async () => {
  if (available) pg = await startPg();
  workdir = mkdtempSync(join(tmpdir(), "studio-gemini-"));
  process.env.PIB_STUDIO_WORKDIR = workdir;
}, 120_000);

afterAll(async () => {
  if (available) await pg?.stop();
  if (workdir) rmSync(workdir, { recursive: true, force: true });
  delete process.env.PIB_STUDIO_WORKDIR;
});

const T = (name: string) => `${pg.db.namespace}.${name}`;
const rows = async (sql: string, params: unknown[] = []) => (await pg.db.query(sql, params)) as Array<Record<string, unknown>>;

interface World {
  ctx: PluginContext;
  stateSets: string[];
  logs: string[];
  r2Body: { bytes: Uint8Array };
}

function makeWorld(): World {
  const state = new Map<string, unknown>();
  const stateSets: string[] = [];
  const logs: string[] = [];
  const r2Body = { bytes: PNG };
  const issues: Record<string, { id: string; projectId: string | null }> = {
    "issue-acme": { id: "issue-acme", projectId: "project-acme" },
    "issue-globex": { id: "issue-globex", projectId: "project-globex" },
  };
  // R2 only: the Gemini client gets its own injected fetch.
  vi.stubGlobal("fetch", vi.fn(async (_input: string | URL, init?: RequestInit) => (init?.method === "PUT" ? new Response(null, { status: 200 }) : new Response(r2Body.bytes, { status: 200 }))));
  const log = (level: string) => (...a: unknown[]) => void logs.push(`${level} ${JSON.stringify(a)}`);
  const ctx = {
    db: pg.db,
    logger: { info: log("info"), warn: log("warn"), error: log("error"), debug: () => undefined },
    config: { get: async () => ({ r2: { accountId: "acct", bucket: "pib-private", accessKeyId: "AK", secretAccessKey: "plain-test-secret" } }) },
    secrets: { resolve: async () => "resolved" },
    state: {
      get: async (k: { stateKey: string }) => state.get(k.stateKey) ?? null,
      set: async (k: { stateKey: string }, value: unknown) => void (stateSets.push(k.stateKey), state.set(k.stateKey, value)),
      delete: async (k: { stateKey: string }) => void state.delete(k.stateKey),
    },
    projects: { get: async (id: string) => ({ id, archivedAt: null }) },
    issues: {
      get: async (id: string) => issues[id] ?? null,
      createComment: async () => undefined,
      requestWakeup: async () => ({ queued: true }),
    },
  } as unknown as PluginContext;
  return { ctx, stateSets, logs, r2Body };
}

type GCall = { method: string; url: string; body: Record<string, unknown> | null };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const completed = (id: string, usage: Record<string, number> = { total_input_tokens: 100, total_output_tokens: 1120 }, data = FAKE_OUTPUT_PNG_BASE64) => ({
  id,
  status: "completed",
  steps: [{ type: "model_output", content: [{ type: "image", mime_type: "image/png", data }] }],
  usage,
});

/** A Higgsfield stand-in for the library images and the routing checks. */
class Higgs implements GenerationProvider {
  readonly key = "higgsfield";
  submits: string[] = [];
  async estimate() {
    return 0.5;
  }
  async submit(model: string) {
    this.submits.push(model);
    return `job-${this.submits.length}`;
  }
  async status(): Promise<JobState> {
    return { state: "done", urls: ["https://cdn.example.com/out.png"], credits: null };
  }
}

interface Script {
  create: () => Response | Promise<Response>;
  get: (id: string) => Response | Promise<Response>;
  remove: () => Response | Promise<Response>;
}

function geminiWorld(over: Partial<Script> = {}) {
  const calls: GCall[] = [];
  let n = 0;
  const script: Script = {
    create: () => json(200, { id: `v1_job${++n}`, status: "in_progress" }),
    get: (id) => json(200, completed(id)),
    remove: () => new Response(null, { status: 200 }),
    ...over,
  };
  const fetchImpl: FetchLike = async (url, init) => {
    const method = String(init.method);
    calls.push({ method, url, body: typeof init.body === "string" ? JSON.parse(init.body) : null });
    if (method === "POST") return script.create();
    if (method === "GET") return script.get(url.split("/").pop()!);
    return script.remove();
  };
  const client = geminiClient({ apiKey: KEY, fetchImpl, timeoutMs: 500 });
  const higgs = new Higgs();
  const downloads: string[] = [];
  const keys: Array<string | undefined> = [];
  const runtime: Runtime = {
    provider: async (_config, key) => (keys.push(key), key === "gemini" ? geminiProvider(client) : higgs),
    download: async (url) => (downloads.push(url), new Uint8Array(PNG)),
    now: () => Date.now(),
  };
  const posts = () => calls.filter((c) => c.method === "POST");
  return { calls, posts, script, higgs, downloads, keys, runtime };
}

const AGENT = { agentId: "agent-1", runId: "run-1" };
const work = (issueId: string, projectId: string) => ({ ...AGENT, issueId, projectId });
const acmeWork = () => work("issue-acme", "project-acme");
const PERSON = { userId: "owner-1" };
const NB_REQUEST = { model: NB, prompt: "A red chair", params: { aspect_ratio: "9:16", resolution: "1K" } };

describe.skipIf(!available)("Gemini in the generation queue against real Postgres", () => {
  let world: World;

  beforeEach(async () => {
    await pg.reset();
    resetQueueStateForTests();
    world = makeWorld();
    const now = new Date().toISOString();
    for (const [id, name] of [["acme", "Acme Ltd"], ["globex", "Globex Inc"]] as const) {
      await pg.client.query(`INSERT INTO ${T("crm_companies")} (id, company_id, name, updated_at) VALUES ($1, $2, $3, $4)`, [id, CO, name, now]);
    }
    await rememberClientProjects(world.ctx, CO, { clientKind: "company", clientRef: "acme", projects: [{ projectId: "project-acme", kind: null }], updatedAt: now });
    await rememberClientProjects(world.ctx, CO, { clientKind: "company", clientRef: "globex", projects: [{ projectId: "project-globex", kind: null }], updatedAt: now });
    for (const co of [CO, OTHER_CO]) await setCap(world.ctx, co, "company", 100, "owner-1");
  });

  afterEach(() => vi.unstubAllGlobals());

  const ledger = (id?: string) => rows(`SELECT kind, credits::float AS credits FROM ${T("credit_ledger")}${id ? " WHERE generation_id = $1" : ""} ORDER BY kind`, id ? [id] : []);
  const gen = async (id: string) => (await rows(`SELECT * FROM ${T("generations")} WHERE id = $1`, [id]))[0]!;
  /** Seeds Gemini spend this period (another company's), for the cap. */
  const useGemini = async (credits: number) => {
    const id = `00000000-0000-4000-8000-${String(Math.floor(Math.random() * 1e12)).padStart(12, "0")}`;
    await pg.db.execute(`INSERT INTO ${T("generations")} (id, group_id, company_id, provider, model, prompt, period, estimated_credits, status) VALUES ($1, $1, $2, 'gemini', $3, 'p', $4, $5, 'succeeded')`, [id, OTHER_CO, NB, PERIOD, credits]);
    await pg.db.execute(`INSERT INTO ${T("credit_ledger")} (generation_id, kind, company_id, period, credits) VALUES ($1, 'reserve', $2, $3, $4)`, [id, OTHER_CO, PERIOD, credits]);
  };
  async function libraryImage(g: ReturnType<typeof geminiWorld>, issueId = "issue-acme", projectId = "project-acme") {
    const out = await requestGeneration(world.ctx, CO, { model: "higgsfield-ai/soul/v2/standard", prompt: "a chair" }, work(issueId, projectId), g.runtime);
    await processQueue(world.ctx, g.runtime);
    await processQueue(world.ctx, g.runtime);
    resetQueueStateForTests();
    return out.generationIds[0]!;
  }

  describe("AC1/AC2/AC8: routing, marker, fetchOutput and DELETE", () => {
    it("runs NB2.1 on Gemini end to end: provider gemini, marker never downloaded, asset stored, interaction deleted", async () => {
      const g = geminiWorld();
      const ref = await libraryImage(g);
      const out = await requestGeneration(world.ctx, CO, { ...NB_REQUEST, referenceAssetIds: [ref] }, acmeWork(), g.runtime);
      const id = out.generationIds[0]!;
      expect(await gen(id)).toMatchObject({ provider: "gemini", params: { prompt: "A red chair", aspect_ratio: "9:16", resolution: "1K", licence: "gemini-api-terms", synthid: true } });
      await processQueue(world.ctx, g.runtime);
      const sent = g.posts();
      expect(sent).toHaveLength(1);
      expect(JSON.stringify(sent[0]!.body)).toBe(
        `{"model":"${NB}","input":[{"type":"text","text":"A red chair"},{"type":"image","mime_type":"image/png","data":"${Buffer.from(PNG).toString("base64")}"}],"response_format":{"type":"image","aspect_ratio":"9:16","image_size":"1K"},"background":true}`,
      );
      await processQueue(world.ctx, g.runtime);
      const row = await gen(id);
      expect(row).toMatchObject({ status: "succeeded", asset_id: id, output_url: "gemini:interaction/v1_job1", provider_job_id: "v1_job1" });
      expect(g.downloads.filter((u) => u.startsWith("gemini:"))).toEqual([]);
      expect(g.calls.filter((c) => c.method === "DELETE").map((c) => c.url)).toEqual(["https://generativelanguage.googleapis.com/v1beta/interactions/v1_job1"]);
      expect((await rows(`SELECT id FROM ${T("assets")} WHERE id = $1`, [id]))).toHaveLength(1);
      expect(g.keys).toContain("gemini");
      expect(JSON.stringify([row, world.logs])).not.toContain(KEY);
    });

    it("T5: Omni Flash video runs in_progress, then completed, stores an mp4 and DELETEs the interaction", async () => {
      const mp4 = Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31]);
      let reads = 0;
      const g = geminiWorld({
        get: (id) => (++reads === 1 ? json(200, { id, status: "in_progress" }) : json(200, { id, status: "completed", steps: [{ type: "model_output", content: [{ type: "video", mime_type: "video/mp4", data: mp4.toString("base64") }] }], usage: { total_input_tokens: 10, total_output_tokens: 57920 } })),
      });
      const out = await requestGeneration(world.ctx, CO, { model: "gemini-omni-1.2-flash", prompt: "A dog runs", params: { aspect_ratio: "9:16", resolution: "720p", duration: 10 } }, PERSON, g.runtime);
      const id = out.generationIds[0]!;
      expect(out.creditsReserved).toBeCloseTo(11.1206 + 0.0004, 3);
      await processQueue(world.ctx, g.runtime);
      expect(JSON.stringify(g.posts()[0]!.body)).toBe('{"model":"gemini-omni-1.2-flash","input":[{"type":"text","text":"A dog runs"}],"response_format":{"type":"video","aspect_ratio":"9:16","duration":"10s","resolution":"720p"},"background":true}');
      await processQueue(world.ctx, g.runtime);
      expect((await gen(id)).status).toBe("submitted");
      expect(g.calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
      await processQueue(world.ctx, g.runtime);
      expect(await gen(id)).toMatchObject({ status: "succeeded", provider: "gemini", asset_id: id });
      expect(g.calls.filter((c) => c.method === "DELETE").map((c) => c.url)).toEqual(["https://generativelanguage.googleapis.com/v1beta/interactions/v1_job1"]);
      expect(await rows(`SELECT mime FROM ${T("asset_versions")} WHERE asset_id = $1`, [id])).toEqual([{ mime: "video/mp4" }]);
    });

    it("a DELETE failure is logged without the key and never fails the row", async () => {
      const g = geminiWorld({ remove: () => new Response(null, { status: 500 }) });
      const out = await requestGeneration(world.ctx, CO, NB_REQUEST, acmeWork(), g.runtime);
      await processQueue(world.ctx, g.runtime);
      await processQueue(world.ctx, g.runtime);
      expect((await gen(out.generationIds[0]!)).status).toBe("succeeded");
      expect(world.logs.some((l) => l.includes("studio.provider_cleanup_failed"))).toBe(true);
      expect(world.logs.join("\n")).not.toContain(KEY);
    });

    it("an unknown gemini-foo id goes to Higgsfield and never reaches the Gemini client", async () => {
      const g = geminiWorld();
      const out = await requestGeneration(world.ctx, CO, { model: "gemini-foo", prompt: "x" }, acmeWork(), g.runtime);
      expect((await gen(out.generationIds[0]!)).provider).toBe("higgsfield");
      await processQueue(world.ctx, g.runtime);
      expect(g.higgs.submits).toEqual(["gemini-foo"]);
      expect(g.calls).toHaveLength(0);
      expect(g.keys.every((k) => k !== "gemini")).toBe(true);
    });

    it("a runtime that answers a Gemini model with another provider is refused, nothing written", async () => {
      const g = geminiWorld();
      const wrong: Runtime = { ...g.runtime, provider: async () => g.higgs };
      await expect(requestGeneration(world.ctx, CO, NB_REQUEST, acmeWork(), wrong)).rejects.toMatchObject({ code: "not_configured" });
      expect(await rows(`SELECT id FROM ${T("generations")}`)).toHaveLength(0);
    });

    it("a result that is text labelled image/png is refused at store and, after the last try, kept as store_failed", async () => {
      const g = geminiWorld({ get: (id) => json(200, completed(id, undefined, Buffer.from("just text, not an image").toString("base64"))) });
      const out = await requestGeneration(world.ctx, CO, NB_REQUEST, acmeWork(), g.runtime);
      const id = out.generationIds[0]!;
      await processQueue(world.ctx, g.runtime);
      await processQueue(world.ctx, g.runtime);
      expect(await gen(id)).toMatchObject({ status: "storing", attempts: 1 });
      await pg.db.execute(`UPDATE ${T("generations")} SET attempts = 9 WHERE id = $1`, [id]);
      await processQueue(world.ctx, g.runtime);
      expect(await gen(id)).toMatchObject({ status: "failed", error_code: "store_failed" });
      expect(await ledger(id)).toEqual([{ kind: "reserve", credits: num((await gen(id)).estimated_credits) }]);
      expect(g.downloads).toEqual([]);
      // The failed store still removes Google's copy (best effort), once.
      expect(g.calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
    });
  });

  describe("AC2b: charged outcomes", () => {
    it("503 on create: one create across two passes, failed unknown_submission, reserve kept", async () => {
      const g = geminiWorld({ create: () => json(503, { error: { status: "UNAVAILABLE" } }) });
      const out = await requestGeneration(world.ctx, CO, NB_REQUEST, acmeWork(), g.runtime);
      const id = out.generationIds[0]!;
      await processQueue(world.ctx, g.runtime);
      await processQueue(world.ctx, g.runtime);
      expect(g.posts()).toHaveLength(1);
      expect(await gen(id)).toMatchObject({ status: "failed", error_code: "unknown_submission" });
      expect(await ledger(id)).toEqual([{ kind: "reserve", credits: out.creditsReserved }]);
    });

    it("400 on create is refunded", async () => {
      const g = geminiWorld({ create: () => json(400, { error: { status: "INVALID_ARGUMENT" } }) });
      const out = await requestGeneration(world.ctx, CO, NB_REQUEST, acmeWork(), g.runtime);
      await processQueue(world.ctx, g.runtime);
      expect(await gen(out.generationIds[0]!)).toMatchObject({ status: "failed", error_code: "rejected" });
      expect(await usage(world.ctx, CO, PERIOD)).toBe(0);
    });

    it.each([429, 403])("AC7: %s is refunded and never marks the Higgsfield balance empty or pauses the company", async (status) => {
      const g = geminiWorld({ create: () => json(status, { error: { status: "RESOURCE_EXHAUSTED" } }) });
      await requestGeneration(world.ctx, CO, { ...NB_REQUEST, batchSize: 2 }, acmeWork(), g.runtime);
      await processQueue(world.ctx, g.runtime);
      // Both rows were sent in the same pass: no pause after the first refusal.
      expect(g.posts()).toHaveLength(2);
      expect((await rows(`SELECT status, error_code FROM ${T("generations")}`)).map((r) => [r.status, r.error_code])).toEqual([["failed", "rejected"], ["failed", "rejected"]]);
      expect(world.stateSets.filter((k) => k.includes("out-of-funds"))).toEqual([]);
      expect(await usage(world.ctx, CO, PERIOD)).toBe(0);
      // A Higgsfield row in the same company still goes out.
      await requestGeneration(world.ctx, CO, { model: "higgsfield-ai/soul/v2/standard", prompt: "x" }, acmeWork(), g.runtime);
      await processQueue(world.ctx, g.runtime);
      expect(g.higgs.submits).toHaveLength(1);
    });

    it.each(["failed", "cancelled"])("background %s keeps the credits and still deletes the interaction", async (status) => {
      const g = geminiWorld({ get: (id) => json(200, { id, status }) });
      const out = await requestGeneration(world.ctx, CO, NB_REQUEST, acmeWork(), g.runtime);
      const id = out.generationIds[0]!;
      await processQueue(world.ctx, g.runtime);
      await processQueue(world.ctx, g.runtime);
      expect(await gen(id)).toMatchObject({ status: "failed", error_code: "provider_failed" });
      expect(await ledger(id)).toEqual([{ kind: "reserve", credits: out.creditsReserved }]);
      expect(g.calls.filter((c) => c.method === "DELETE")).toHaveLength(1);
    });

    it("a status read that keeps answering 404 ends as status_refused with the credits kept", async () => {
      const g = geminiWorld({ get: () => json(404, { error: { status: "NOT_FOUND" } }) });
      const out = await requestGeneration(world.ctx, CO, NB_REQUEST, acmeWork(), g.runtime);
      const id = out.generationIds[0]!;
      await processQueue(world.ctx, g.runtime);
      await pg.db.execute(`UPDATE ${T("generations")} SET attempts = 19 WHERE id = $1`, [id]);
      await processQueue(world.ctx, g.runtime);
      expect(await gen(id)).toMatchObject({ status: "failed", error_code: "status_refused" });
      expect(await ledger(id)).toEqual([{ kind: "reserve", credits: out.creditsReserved }]);
    });

    it("usage above the estimate adds one adjust row of the difference", async () => {
      const usageHigh = { total_input_tokens: 100, total_output_tokens: 2000, total_thought_tokens: 100 };
      const g = geminiWorld({ get: (id) => json(200, completed(id, usageHigh)) });
      const out = await requestGeneration(world.ctx, CO, NB_REQUEST, acmeWork(), g.runtime);
      const id = out.generationIds[0]!;
      await processQueue(world.ctx, g.runtime);
      await processQueue(world.ctx, g.runtime);
      // (100 x 1.50 + 2,100 x 30) / 1M = USD 0.06315 = 1.0104 credits.
      expect(await ledger(id)).toEqual([{ kind: "adjust", credits: Math.round((1.0104 - out.creditsReserved) * 10_000) / 10_000 }, { kind: "reserve", credits: out.creditsReserved }]);
      expect(await usage(world.ctx, CO, PERIOD)).toBe(1.0104);
      expect(await geminiUsage(world.ctx, PERIOD)).toBe(1.0104);
    });

    it("usage below the estimate adds no adjust row", async () => {
      const g = geminiWorld({ get: (id) => json(200, completed(id, { total_input_tokens: 1, total_output_tokens: 10 })) });
      const out = await requestGeneration(world.ctx, CO, NB_REQUEST, acmeWork(), g.runtime);
      const id = out.generationIds[0]!;
      await processQueue(world.ctx, g.runtime);
      await processQueue(world.ctx, g.runtime);
      expect((await gen(id)).status).toBe("succeeded");
      expect(await ledger(id)).toEqual([{ kind: "reserve", credits: out.creditsReserved }]);
    });
  });

  describe("AC5: reference images", () => {
    it("two scopes: acme's reference in globex's request, or in another company, is refused before any cost or send", async () => {
      const g = geminiWorld();
      const acme = await libraryImage(g);
      await expect(requestGeneration(world.ctx, CO, { ...NB_REQUEST, referenceAssetIds: [acme] }, work("issue-globex", "project-globex"), g.runtime)).rejects.toMatchObject({ code: "wrong_client" });
      await expect(requestGeneration(world.ctx, OTHER_CO, { ...NB_REQUEST, referenceAssetIds: [acme] }, AGENT, g.runtime)).rejects.toMatchObject({ code: "unknown_asset" });
      expect(g.posts()).toHaveLength(0);
      expect(await rows(`SELECT id FROM ${T("generations")} WHERE provider = 'gemini'`)).toHaveLength(0);
    });

    it("a reference moved to another client by send time fails refunded, unsent", async () => {
      const g = geminiWorld();
      const ref = await libraryImage(g);
      const out = await requestGeneration(world.ctx, CO, { ...NB_REQUEST, referenceAssetIds: [ref] }, acmeWork(), g.runtime);
      await pg.client.query(`UPDATE ${T("assets")} SET client_ref = 'globex' WHERE id = $1`, [ref]);
      await processQueue(world.ctx, g.runtime);
      expect(g.posts()).toHaveLength(0);
      expect(await gen(out.generationIds[0]!)).toMatchObject({ status: "failed", error_code: "reference_unavailable" });
      expect(await ledger(out.generationIds[0]!)).toEqual([{ kind: "refund", credits: -out.creditsReserved }, { kind: "reserve", credits: out.creditsReserved }]);
    });

    it("over 14 MB: refused at request when the library says so, and failed refunded at send when the bytes say so", async () => {
      const g = geminiWorld();
      const ref = await libraryImage(g);
      await pg.client.query(`UPDATE ${T("asset_versions")} SET bytes = $2 WHERE asset_id = $1`, [ref, MAX_REFERENCE_BYTES + 1]);
      await expect(requestGeneration(world.ctx, CO, { ...NB_REQUEST, referenceAssetIds: [ref] }, acmeWork(), g.runtime)).rejects.toMatchObject({ code: "reference_too_large" });
      expect(await rows(`SELECT id FROM ${T("generations")} WHERE provider = 'gemini'`)).toHaveLength(0);

      await pg.client.query(`UPDATE ${T("asset_versions")} SET bytes = 16 WHERE asset_id = $1`, [ref]);
      const out = await requestGeneration(world.ctx, CO, { ...NB_REQUEST, referenceAssetIds: [ref] }, acmeWork(), g.runtime);
      const big = new Uint8Array(MAX_REFERENCE_BYTES + 1);
      big.set(PNG);
      world.r2Body.bytes = big;
      await processQueue(world.ctx, g.runtime);
      expect(g.posts()).toHaveLength(0);
      expect(await gen(out.generationIds[0]!)).toMatchObject({ status: "failed", error_code: "reference_unavailable" });
      expect(await usage(world.ctx, CO, PERIOD)).toBe(0.5); // only the library image
    });
  });

  describe("AC6: the Gemini cap under the provider:gemini lock", () => {
    it("gives the last Gemini credits to only one of several requests at once", async () => {
      const g = geminiWorld();
      const each = (await estimateGeneration(world.ctx, CO, NB_REQUEST, PERSON, g.runtime)).creditsEach;
      await useGemini(geminiCapCredits() - each * 1.5);
      const results = await Promise.allSettled(Array.from({ length: 5 }, () => requestGeneration(world.ctx, CO, NB_REQUEST, acmeWork(), g.runtime)));
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      for (const r of results.filter((r): r is PromiseRejectedResult => r.status === "rejected")) expect(r.reason).toMatchObject({ code: "provider_cap_reached" });
      expect(await geminiUsage(world.ctx, PERIOD)).toBeLessThanOrEqual(geminiCapCredits());
    });

    it("refuses at the estimate (precheck) once the cap is used up; Higgsfield models are unaffected", async () => {
      const g = geminiWorld();
      await useGemini(geminiCapCredits());
      await expect(estimateGeneration(world.ctx, CO, NB_REQUEST, PERSON, g.runtime)).rejects.toMatchObject({ code: "provider_cap_reached" });
      await expect(requestGeneration(world.ctx, CO, NB_REQUEST, acmeWork(), g.runtime)).rejects.toMatchObject({ code: "provider_cap_reached" });
      expect(await rows(`SELECT id FROM ${T("generations")} WHERE company_id = $1`, [CO])).toHaveLength(0);
      await expect(requestGeneration(world.ctx, CO, { model: "higgsfield-ai/soul/v2/standard", prompt: "x" }, acmeWork(), g.runtime)).resolves.toMatchObject({ status: "queued" });
    });
  });
});

function num(value: unknown): number {
  return Number(value);
}
