import { describe, expect, it } from "vitest";

import { createHostClientHandlers } from "../src/host-client-factory.js";
import { createTestHarness } from "../src/testing.js";
import type { PaperclipPluginManifestV1 } from "../src/types.js";

// PAR-16288: ctx.finance.recordEvent in the test harness mirrors the host's answers,
// so plugin outboxes (Stages 4-6) can test 409-is-final without a server.

const manifest = {
  id: "paperclip.test-finance",
  apiVersion: 1,
  version: "1.0.0",
  displayName: "Test Finance",
  description: "Test plugin",
  author: "Paperclip",
  categories: ["automation"],
  capabilities: ["finance.events.create"],
  entrypoints: { worker: "./worker.js" },
} satisfies PaperclipPluginManifestV1;

const event = {
  companyId: "company-1",
  idempotencyKey: "gen-1:reserve",
  eventKind: "inference_charge" as const,
  biller: "higgsfield",
  amountCents: "125.5",
  occurredAt: "2026-12-01T10:00:00.000Z",
};

describe("ctx.finance.recordEvent in the test harness", () => {
  it("needs the capability", async () => {
    const harness = createTestHarness({ manifest, capabilities: [] });
    await expect(harness.ctx.finance.recordEvent(event)).rejects.toThrow("finance.events.create");
  });

  it("replays the same key and payload, refuses a changed payload with 409 and the reserved source with 422", async () => {
    const harness = createTestHarness({ manifest });
    const first = await harness.ctx.finance.recordEvent(event);
    expect(first.created).toBe(true);
    expect(await harness.ctx.finance.recordEvent({ ...event })).toEqual({ id: first.id, created: false });
    await expect(harness.ctx.finance.recordEvent({ ...event, amountCents: "126" })).rejects.toMatchObject({ data: { httpStatus: 409 } });
    await expect(harness.ctx.finance.recordEvent({ ...event, idempotencyKey: "x", metadataJson: { source: "provider_cost_report" } }))
      .rejects.toMatchObject({ data: { httpStatus: 422 } });
    expect(harness.financeEvents).toHaveLength(1);
  });
});

describe("finance.recordEvent host gate", () => {
  const services = { finance: { recordEvent: async () => ({ id: "row-1", created: true }) } } as never;

  it("maps to finance.events.create and keeps the call inside the invocation's company", async () => {
    const denied = createHostClientHandlers({ pluginId: "p", capabilities: [], services })["finance.recordEvent"];
    await expect(denied(event, { invocationScope: { companyId: "company-1" } })).rejects.toThrow("finance.events.create");

    const record = createHostClientHandlers({ pluginId: "p", capabilities: ["finance.events.create"], services })["finance.recordEvent"];
    await expect(record(event, { invocationScope: { companyId: "company-1" } })).resolves.toEqual({ id: "row-1", created: true });
    await expect(record({ ...event, companyId: "company-2" }, { invocationScope: { companyId: "company-1" } }))
      .rejects.toThrow(/scoped to company "company-1"/);
  });
});
