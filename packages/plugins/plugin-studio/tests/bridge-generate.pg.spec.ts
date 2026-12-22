/**
 * Estimate and generate over the Books bridge against real Postgres (PAR-20679, plan PAR-20665 (b), Q11-13).
 *
 * The kit helpers Books calls meet Studio's real route over a two-plugin bus stamped like the host's. Only the
 * membership read and the provider are fakes; the page path, cap, ledger, replay and link-on-store are real. Cases:
 * one reservation across two generate calls with one request id (in turn and in parallel), `estimate_changed`,
 * `cap_exceeded`, viewers refused, another person's request id refused, the Books row linked when the file is stored
 * (and never put in params).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginContext, PluginEvent } from "@paperclipai/plugin-sdk";
import { requestStudioEstimate, requestStudioGenerate, type StudioBridgeTarget } from "@partnersinbiz/pib-plugin-kit";
import { DEFAULT_BRIDGE_DEPS, registerStudioBridge, type BridgeDeps } from "../src/bridge-route.js";
import { estimateGeneration, processQueue, requestGeneration, resetQueueStateForTests, type Runtime } from "../src/generation.js";
import { setCap } from "../src/ledger.js";
import type { GenerationProvider, JobState } from "../src/provider.js";
import { embeddedAvailable, startPg, type Pg } from "./helpers/pg.js";

const CO = "11111111-1111-4111-8111-111111111111";
const BOOKS = "partnersinbiz.books";
const MODEL = "higgsfield-ai/soul/v2/standard";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]);
const ROLES: Record<string, string> = { owner: "owner", member: "member", viewer: "viewer" };
const available = await embeddedAvailable();
let pg: Pg;

beforeAll(async () => {
  if (available) pg = await startPg();
}, 120_000);
afterAll(async () => {
  if (available) await pg?.stop();
  vi.unstubAllGlobals();
});

class CountingProvider implements GenerationProvider {
  readonly key = "higgsfield";
  price = 0.5;
  estimates = 0;
  submits = 0;
  state: JobState = { state: "done", urls: ["https://cdn.example.com/out.png"], credits: null };
  async estimate() {
    this.estimates += 1;
    return this.price;
  }
  async submit() {
    this.submits += 1;
    return `job-${this.submits}`;
  }
  async status() {
    return this.state;
  }
}

/** Books and Studio on one bus, each emit stamped `plugin.<emitter>.<name>` with the host-set company. */
function world(db: Pg["db"]) {
  const subs: Array<{ pattern: string; handler: (e: PluginEvent) => Promise<void> }> = [];
  const match = (type: string, pattern: string) => pattern === type || (pattern.endsWith(".*") && type.startsWith(pattern.slice(0, -1)));
  const ctxFor = (pluginId: string) =>
    ({
      db,
      events: {
        on: (pattern: string, handler: (e: PluginEvent) => Promise<void>) => void subs.push({ pattern, handler }),
        emit: async (name: string, companyId: string, payload: unknown) => {
          const eventType = `plugin.${pluginId}.${name}`;
          const event = { eventId: "e", eventType, occurredAt: "", companyId, payload } as PluginEvent;
          await Promise.all(subs.filter((s) => match(eventType, s.pattern)).map((s) => s.handler(event)));
        },
      },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined },
      config: {
        get: async () => ({ r2: { accountId: "acct", bucket: "pib-private", accessKeyId: "AK", secretAccessKey: "plain-test-secret" }, higgsfield: { apiKey: "hf-test" } }),
      },
      secrets: { resolve: async () => "resolved" },
      state: { get: async () => null, set: async () => undefined, delete: async () => undefined },
      projects: { get: async (id: string) => ({ id, archivedAt: null }) },
      issues: { get: async () => null, createComment: async () => undefined, requestWakeup: async () => ({ queued: true }) },
    }) as unknown as PluginContext;
  return { books: ctxFor(BOOKS), studio: ctxFor("partnersinbiz.studio"), ctxFor };
}

const T = (name: string) => `${pg.db.namespace}.${name}`;

describe.skipIf(!available)("generate from Books over the bridge (PAR-20679)", () => {
  let provider: CountingProvider;
  let runtime: Runtime;
  let books: PluginContext;
  let studio: PluginContext;

  beforeEach(async () => {
    await pg.reset();
    resetQueueStateForTests();
    provider = new CountingProvider();
    runtime = { provider: async () => provider, download: async () => new Uint8Array(PNG), now: () => Date.now() };
    ({ books, studio } = world(pg.db));
    vi.stubGlobal("fetch", vi.fn(async (_input: string | URL, init?: RequestInit) => (init?.method === "PUT" ? new Response(null, { status: 200 }) : new Response(PNG, { status: 200 }))));
    // Real route and page path; only the membership read and the provider runtime are swapped.
    const deps: BridgeDeps = {
      ...DEFAULT_BRIDGE_DEPS,
      memberRole: async (_ctx, _co, actor) => ROLES[actor.userId] ?? null,
      estimate: (ctx, co, request, actor) => estimateGeneration(ctx, co, request, actor, runtime),
      generate: (ctx, co, request, actor) => requestGeneration(ctx, co, request, actor, runtime),
    };
    registerStudioBridge(studio, deps);
    await setCap(studio, CO, "company", 100, "owner");
  });

  const who = (userId = "owner"): StudioBridgeTarget => ({ companyId: CO, userId, restriction: "unrestricted", client: null });
  const request = { model: MODEL, prompt: "A lighthouse cover, painted", ratio: "3:4" };
  const target = { type: "book" as const, id: "book-1" };
  const generate = (requestId: string, expectedCredits: number, userId = "owner") => requestStudioGenerate(books, { ...who(userId), requestId, request, expectedCredits, target });
  const ledger = () => pg.client.query(`SELECT kind, credits, generation_id FROM ${T("credit_ledger")} ORDER BY created_at`).then((r) => r.rows as Array<{ kind: string; credits: string; generation_id: string }>);
  const generations = () => pg.client.query(`SELECT id, group_id, bridge_request_id, link_target_type, link_target_id, params, user_id, issue_id, project_id FROM ${T("generations")}`).then((r) => r.rows as Array<Record<string, unknown>>);

  it("one reservation across two generate calls with the same requestId: the retry replays the first group", async () => {
    const est = await requestStudioEstimate(books, { ...who(), request });
    expect(est).toMatchObject({ status: "answered", data: { model: MODEL, creditsTotal: 0.5, monthlyCap: 100 } });
    const total = est.status === "answered" ? est.data.creditsTotal : 0;

    const first = await generate("confirm0001req", total);
    const second = await generate("confirm0001req", total);
    console.log("[PAR-20679 proof] first:", JSON.stringify(first));
    console.log("[PAR-20679 proof] second:", JSON.stringify(second));
    expect(first).toMatchObject({ status: "answered", data: { replayed: false, creditsReserved: 0.5, status: "queued" } });
    expect(second).toMatchObject({ status: "answered", data: { replayed: true, creditsReserved: 0.5 } });
    if (first.status !== "answered" || second.status !== "answered") throw new Error("unreachable");
    expect(second.data.groupId).toBe(first.data.groupId);
    expect(second.data.generationIds).toEqual(first.data.generationIds);

    const rows = await ledger();
    console.log("[PAR-20679 proof] credit_ledger after two calls:", JSON.stringify(rows.map((r) => [r.kind, r.credits])));
    expect(rows.map((r) => [r.kind, r.credits])).toEqual([["reserve", "0.5"]]);
    // The retry was never priced again: estimate + first generate only.
    expect(provider.estimates).toBe(2);
    const gens = await generations();
    expect(gens).toHaveLength(1);
    expect(gens[0]).toMatchObject({ bridge_request_id: "confirm0001req", link_target_type: "book", link_target_id: "book-1", user_id: "owner", issue_id: null, project_id: null });
    // The link target is never part of the provider body.
    expect(JSON.stringify(gens[0]!.params)).not.toMatch(/book-1|link/);
  });

  it("two retries of one confirm in flight together still reserve once", async () => {
    // One Books worker refuses a second in-flight call with the same id itself.
    const local = await Promise.all([generate("inflight1req", 0.5), generate("inflight1req", 0.5)]);
    expect(local).toEqual(expect.arrayContaining([expect.objectContaining({ status: "failed", hint: "duplicate_request_id" })]));
    // Past that, two calls that both missed the first look-up meet under the company lock: one reserves, one replays.
    const bridge = { requestId: "parallel01req", linkTargetType: "book", linkTargetId: "book-1" };
    const actor = { userId: "owner", issueId: null, projectId: null, restriction: "unrestricted" as const, expectedCredits: 0.5, bridge };
    const page = { model: MODEL, prompt: "A lighthouse cover, painted", params: { aspect_ratio: "3:4" } };
    const results = await Promise.all([requestGeneration(studio, CO, page, actor, runtime), requestGeneration(studio, CO, page, actor, runtime), requestGeneration(studio, CO, page, actor, runtime)]);
    expect(new Set(results.map((r) => r.groupId)).size).toBe(1);
    expect(results.filter((r) => "replayed" in r && r.replayed).length).toBe(2);
    expect((await ledger()).map((r) => r.kind)).toEqual(["reserve", "reserve"]);
  });

  it("a batch keeps the request id on its first row only, and a retry replays the whole group", async () => {
    const batch = { ...request, batchSize: 2 };
    const first = await requestStudioGenerate(books, { ...who(), requestId: "batch0001req", request: batch, expectedCredits: 1, target });
    const again = await requestStudioGenerate(books, { ...who(), requestId: "batch0001req", request: batch, expectedCredits: 1, target });
    if (first.status !== "answered" || again.status !== "answered") throw new Error(JSON.stringify({ first, again }));
    expect(again.data).toMatchObject({ replayed: true, batchSize: 2, creditsReserved: 1, generationIds: first.data.generationIds });
    expect((await ledger()).map((r) => r.kind)).toEqual(["reserve", "reserve"]);
    expect((await generations()).filter((g) => g.bridge_request_id).length).toBe(1);
  });

  it("a changed price is refused with estimate_changed, nothing reserved; a new id after a new estimate goes through", async () => {
    const stale = await generate("changed01req", 0.4);
    console.log("[PAR-20679 proof] stale price:", JSON.stringify(stale));
    expect(stale).toMatchObject({ status: "failed", reason: "estimate_changed" });
    expect(await ledger()).toEqual([]);
    expect(await generations()).toEqual([]);
    expect(await generate("changed02req", 0.5)).toMatchObject({ status: "answered", data: { replayed: false } });
  });

  it("over the cap is cap_exceeded, nothing reserved", async () => {
    await setCap(studio, CO, "company", 0.3, "owner");
    expect(await generate("capped001req", 0.5)).toMatchObject({ status: "failed", reason: "cap_exceeded" });
    expect(await ledger()).toEqual([]);
  });

  it("viewers are refused on estimate and generate; members may generate", async () => {
    expect(await requestStudioEstimate(books, { ...who("viewer"), request })).toMatchObject({ status: "failed", reason: "viewer" });
    expect(await generate("viewer01req", 0.5, "viewer")).toMatchObject({ status: "failed", reason: "viewer" });
    expect(await generate("member01req", 0.5, "member")).toMatchObject({ status: "answered" });
  });

  it("another person's request id is refused, never replayed to them", async () => {
    await generate("mine00001req", 0.5, "owner");
    expect(await generate("mine00001req", 0.5, "member")).toMatchObject({ status: "failed", reason: "bad_request" });
    expect((await ledger()).length).toBe(1);
  });

  it("the stored file is linked to the book it was made for", async () => {
    const out = await generate("linked01req", 0.5);
    if (out.status !== "answered") throw new Error(JSON.stringify(out));
    await processQueue(studio, runtime);
    await processQueue(studio, runtime);
    const status = (await pg.client.query(`SELECT status FROM ${T("generations")}`)).rows[0] as { status: string };
    expect(status.status).toBe("succeeded");
    const links = (await pg.client.query(`SELECT asset_id, target_type, target_id FROM ${T("asset_links")}`)).rows;
    expect(links).toEqual([{ asset_id: out.data.generationIds[0], target_type: "book", target_id: "book-1" }]);
  });
});
