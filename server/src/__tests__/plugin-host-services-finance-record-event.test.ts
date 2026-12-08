import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, companies, createDb, financeEvents, heartbeatRuns } from "@paperclipai/db";
import { createFinanceEventSchema, normalizeCents } from "@paperclipai/shared";
import {
  CapabilityDeniedError,
  createHostClientHandlers,
  InvocationScopeDeniedError,
} from "../../../packages/plugins/sdk/src/host-client-factory.js";
import { buildHostServices } from "../services/plugin-host-services.js";
import { financeService } from "../services/finance.js";
import { receiptFingerprint } from "../services/receipt-fingerprint.js";
import { HttpError } from "../errors.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * PAR-16288 (plan PAR-16281 Stage 2, D2 and D7): `ctx.finance.recordEvent` through the real SDK gate
 * and the real host service, on a real database.
 */

const support = await getEmbeddedPostgresTestSupport();

describe("finance.recordEvent database support", () => {
  it.runIf(Boolean(process.env.CI))("runs its database tests under CI", () => {
    expect(support.supported).toBe(true);
  });
});

function eventBusStub() {
  return { forPlugin: () => ({ emit: vi.fn(), subscribe: vi.fn(), clear: vi.fn() }) } as never;
}

(support.supported ? describe : describe.skip)("finance.recordEvent host method", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let db: ReturnType<typeof createDb>;
  let companyId = "";
  let otherCompanyId = "";
  let runId = "";
  let otherRunId = "";
  const disposers: Array<() => void> = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-finance-record-event-");
    db = createDb(tempDb.connectionString);
    const prefix = randomUUID().slice(0, 4).toUpperCase();
    const [a, b] = await db.insert(companies).values([
      { name: "Finance A", issuePrefix: `FA${prefix}` },
      { name: "Finance B", issuePrefix: `FB${prefix}` },
    ]).returning();
    companyId = a!.id;
    otherCompanyId = b!.id;
    const [agentA, agentB] = await db.insert(agents).values([
      { companyId, name: "Writer", role: "engineer", status: "idle", adapterType: "process" },
      { companyId: otherCompanyId, name: "Other", role: "engineer", status: "idle", adapterType: "process" },
    ]).returning();
    const [runA, runB] = await db.insert(heartbeatRuns).values([
      { companyId, agentId: agentA!.id, invocationSource: "on_demand", status: "completed", responsibleUserId: "user-run-person" },
      { companyId: otherCompanyId, agentId: agentB!.id, invocationSource: "on_demand", status: "completed" },
    ]).returning();
    runId = runA!.id;
    otherRunId = runB!.id;
  }, 120_000);

  afterAll(async () => {
    for (const dispose of disposers) dispose();
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  function handler(options: { pluginId?: string; pluginKey?: string; capabilities?: string[] } = {}) {
    const pluginId = options.pluginId ?? "plugin-row-studio";
    const services = buildHostServices(db, pluginId, options.pluginKey ?? "acme.studio", eventBusStub());
    disposers.push(() => services.dispose());
    return createHostClientHandlers({
      pluginId,
      capabilities: (options.capabilities ?? ["finance.events.create"]) as never,
      services,
    })["finance.recordEvent"];
  }

  const scope = () => ({ invocationScope: { companyId } });
  const payload = (key: string, extra: Record<string, unknown> = {}) => ({
    companyId,
    idempotencyKey: key,
    eventKind: "inference_charge" as const,
    biller: "higgsfield",
    amountCents: "125.5",
    estimated: true,
    occurredAt: "2026-12-01T10:00:00.000Z",
    metadataJson: { category: "studio_media" },
    ...extra,
  });
  const rowsWithKey = (key: string) =>
    db.select().from(financeEvents).where(and(eq(financeEvents.companyId, companyId), eq(financeEvents.idempotencyKey, key)));
  const refusal = async (promise: Promise<unknown>) => {
    const err = await promise.then(() => null, (error: unknown) => error);
    expect(err).toBeInstanceOf(HttpError);
    return err as HttpError;
  };

  it("refuses a plugin without finance.events.create", async () => {
    const record = handler({ capabilities: ["metrics.write"] });
    await expect(record(payload("no-cap"), scope())).rejects.toBeInstanceOf(CapabilityDeniedError);
    expect(await rowsWithKey("plugin:acme.studio:no-cap")).toEqual([]);
  });

  it("refuses another company's id, and a call with no invocation company", async () => {
    const record = handler();
    await expect(record(payload("cross", { companyId: otherCompanyId }), scope())).rejects.toBeInstanceOf(InvocationScopeDeniedError);
    await expect(record(payload("cross"), {})).rejects.toBeInstanceOf(InvocationScopeDeniedError);
    const rows = await db.select().from(financeEvents).where(eq(financeEvents.companyId, otherCompanyId));
    expect(rows).toEqual([]);
  });

  it("writes one row under the plugin-prefixed key and returns only { id, created }", async () => {
    const record = handler();
    const result = await record(payload("gen-1:reserve", { heartbeatRunId: runId, responsibleUserId: "user-alice" }), scope());
    expect(Object.keys(result).sort()).toEqual(["created", "id"]);
    expect(result.created).toBe(true);
    const [row] = await rowsWithKey("plugin:acme.studio:gen-1:reserve");
    expect(row).toMatchObject({ id: result.id, responsibleUserId: "user-alice", heartbeatRunId: runId, biller: "higgsfield", estimated: true });
    expect(await rowsWithKey("gen-1:reserve")).toEqual([]);

    const [activity] = await db.select().from(activityLog).where(eq(activityLog.entityId, result.id));
    expect(activity).toMatchObject({ action: "finance_event.reported", actorType: "plugin", actorId: "plugin-row-studio" });
    expect(Object.keys(activity!.details ?? {}).sort()).toEqual(["amountCents", "amountCentsExact", "biller", "currency", "direction", "eventKind"]);
    expect(JSON.stringify(activity!.details)).not.toContain("user-alice");
  });

  it("never copies the run's person into the row", async () => {
    const record = handler();
    const { id } = await record(payload("run-only", { heartbeatRunId: runId }), scope());
    const [row] = await db.select().from(financeEvents).where(eq(financeEvents.id, id));
    expect(row!.heartbeatRunId).toBe(runId);
    expect(row!.responsibleUserId).toBeNull();
  });

  it("same key and payload answers created: false with one row; another amount is 409", async () => {
    const record = handler();
    const first = await record(payload("replay"), scope());
    const second = await record(payload("replay"), scope());
    expect(second).toEqual({ id: first.id, created: false });
    expect(await rowsWithKey("plugin:acme.studio:replay")).toHaveLength(1);
    expect((await refusal(record(payload("replay", { amountCents: "126" }), scope()))).status).toBe(409);
    expect(await rowsWithKey("plugin:acme.studio:replay")).toHaveLength(1);
  });

  it("refuses the reserved provider_cost_report source with 422", async () => {
    const record = handler();
    const err = await refusal(record(payload("reserved", { metadataJson: { source: "provider_cost_report" } }), scope()));
    expect(err.status).toBe(422);
    expect(await rowsWithKey("plugin:acme.studio:reserved")).toEqual([]);
  });

  it("refuses a run id of another company with 422", async () => {
    const record = handler();
    const err = await refusal(record(payload("other-run", { heartbeatRunId: otherRunId }), scope()));
    expect(err.status).toBe(422);
    expect(await rowsWithKey("plugin:acme.studio:other-run")).toEqual([]);
  });

  it("refuses a missing key or a bad timestamp with 422, and ignores a plugin-chosen row id", async () => {
    const record = handler();
    expect((await refusal(record(payload("  "), scope()))).status).toBe(422);
    expect((await refusal(record(payload("bad-time", { occurredAt: "yesterday" }), scope()))).status).toBe(422);
    const chosenId = randomUUID();
    const { id } = await record({ ...payload("chosen-id"), id: chosenId } as never, scope());
    expect(id).not.toBe(chosenId);
  });

  it("two plugins sending the same raw key create two rows", async () => {
    const studio = handler({ pluginId: "plugin-row-studio", pluginKey: "acme.studio" });
    const voice = handler({ pluginId: "plugin-row-voice", pluginKey: "acme.voice" });
    const a = await studio(payload("shared-key"), scope());
    const b = await voice(payload("shared-key"), scope());
    expect(a.created && b.created).toBe(true);
    expect(a.id).not.toBe(b.id);
    expect(await rowsWithKey("plugin:acme.studio:shared-key")).toHaveLength(1);
    expect(await rowsWithKey("plugin:acme.voice:shared-key")).toHaveLength(1);
  });

  it("an old receipt (hashed before responsibleUserId existed) replays to the same row, not 409", async () => {
    const receipt = {
      idempotencyKey: "board-receipt-before-0461",
      eventKind: "inference_charge" as const,
      biller: "openai",
      amountCents: 250,
      occurredAt: new Date("2026-11-01T00:00:00.000Z"),
    };
    // Hash the pre-0461 code (origin/development at e459d3ec43) computed for this receipt.
    const OLD_RECEIPT_HASH = "adeb2d65d100734f0f173b4b03423c08a8d831698d2ac39aa9183184734127d9";
    const parsed = createFinanceEventSchema.parse({ ...receipt, occurredAt: receipt.occurredAt.toISOString() });
    expect(parsed).not.toHaveProperty("responsibleUserId");
    expect(receiptFingerprint({ ...parsed, amountCents: normalizeCents(parsed.amountCents), occurredAt: receipt.occurredAt })).toBe(OLD_RECEIPT_HASH);
    const [fixture] = await db.insert(financeEvents).values({
      companyId,
      ...receipt,
      receiptHash: OLD_RECEIPT_HASH,
    }).returning();

    const replay = await financeService(db).recordEvent(companyId, receipt);
    expect(replay).toMatchObject({ created: false, event: { id: fixture!.id } });
    const sameViaCreate = await financeService(db).createEvent(companyId, receipt);
    expect(sameViaCreate.id).toBe(fixture!.id);
    await expect(financeService(db).createEvent(companyId, { ...receipt, amountCents: 251 })).rejects.toMatchObject({ status: 409 });
  });
});
