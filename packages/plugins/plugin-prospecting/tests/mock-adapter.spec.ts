import { describe, expect, it } from "vitest";
import { createMockAdapter, MOCK_MAX_ROWS } from "../src/adapters/mock.js";
import { domainSuppressionRow, suppressionRow } from "../src/suppressions.js";
import { tombstoneHash } from "../src/erase.js";

const now = () => new Date("2026-12-18T00:00:00Z");

describe("mock source adapter", () => {
  it("is deterministic per ICP, honours the limit and only uses .test addresses", async () => {
    const adapter = createMockAdapter(now);
    const query = { icpId: "icp-1", keywords: ["accounting"], markets: ["ZA", "GB", "bad"] };
    const a = await adapter.find(query, 12);
    expect(a).toEqual(await adapter.find(query, 12));
    expect(a).toHaveLength(12);
    expect(new Set(a.map((c) => c.email!.toLowerCase())).size).toBe(12);
    expect(a.every((c) => c.email!.endsWith(".test") && c.provenance.adapter === "mock")).toBe(true);
    expect(new Set(a.map((c) => c.country))).toEqual(new Set(["ZA", "GB"]));
    expect((await adapter.find({ ...query, icpId: "icp-2" }, 1))[0]!.email).not.toBe(a[0]!.email);
  });

  it("caps a run and refuses a negative one", async () => {
    const adapter = createMockAdapter(now);
    expect(await adapter.find({ icpId: "i", keywords: [], markets: [] }, 10_000)).toHaveLength(MOCK_MAX_ROWS);
    expect(await adapter.find({ icpId: "i", keywords: [], markets: [] }, -3)).toEqual([]);
  });
});

describe("suppression row and tombstone hash", () => {
  it("normalises the address, takes the source from the emitter and treats a bounce as all", () => {
    expect(suppressionRow("partnersinbiz.crm", { email: " Cy@X.test ", reason: "bounced", source: "spoofed", at: "nope" }, now())).toEqual({
      email: "cy@x.test", senderKey: "", scope: "all", reason: "bounced", source: "partnersinbiz.crm", at: "2026-12-18T00:00:00.000Z",
    });
    expect(suppressionRow("partnersinbiz.crm", { email: "" })).toBeNull();
    expect(suppressionRow("partnersinbiz.crm", null)).toBeNull();
  });

  it("reads a domain row only when the email is empty", () => {
    expect(domainSuppressionRow("partnersinbiz.campaigns", { email: "", domain: ".Acme.Test.", at: "2026-12-01T00:00:00Z" }, now())).toEqual({
      domain: "acme.test", senderKey: "", reason: "manual", source: "partnersinbiz.campaigns", at: "2026-12-01T00:00:00Z",
    });
    expect(domainSuppressionRow("partnersinbiz.campaigns", { email: "a@acme.test", domain: "acme.test" })).toBeNull();
    expect(domainSuppressionRow("partnersinbiz.campaigns", { email: "", domain: "localhost" })).toBeNull();
  });

  it("hashes case-insensitively and never returns the input", () => {
    expect(tombstoneHash(" Ann@Acme.test ")).toBe(tombstoneHash("ann@acme.test"));
    expect(tombstoneHash("ann@acme.test")).toMatch(/^[0-9a-f]{64}$/);
  });
});
