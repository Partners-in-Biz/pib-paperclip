/**
 * The fake vendor of the conformance test (W2-18, PAR-21564). Tests only: it lives under `tests/`, never in `src/`, and the
 * production registry stays empty. It prices each returned row at R1.00 and reaches its "service" only through the
 * `io.fetch` it is given, so a test can count the calls and see the gate stop them.
 */
import type { CandidateInput } from "../../src/adapters/types.js";
import type { VendorAdapter } from "../../src/vendors/registry.js";

export const FAKE_KEY = "provider:fake" as const;
export const FAKE_UNIT_CENTS = 100;

export interface FakeVendorOptions {
  /** Runs just before the vendor's network call (a test flips the gate here). */
  beforeFetch?: () => Promise<void>;
  /** Rows the "service" holds; the vendor returns at most `limit` of them. */
  rows?: number;
}

export const fakeRow = (i: number): CandidateInput => ({
  personName: `Fake Person ${i}`,
  title: "Owner",
  email: `person${i}@fake-vendor-co${i}.test`,
  emailStatus: "verified",
  orgName: `Fake Vendor Co ${i}`,
  orgDomain: `fake-vendor-co${i}.test`,
  orgSize: "11-50",
  industry: "Dental",
  country: "GB",
  entityType: "company",
  // The vendor claims a source kind; the run overrides it with `vendor`.
  provenance: { adapter: FAKE_KEY, url: `https://fake-vendor.test/people/${i}`, retrievedAt: "2026-12-22T00:00:00.000Z", source_kind: "register" },
});

export function createFakeVendor(options: FakeVendorOptions = {}): VendorAdapter {
  return {
    key: FAKE_KEY,
    displayName: "Fake vendor (tests)",
    unitPrice: { currency: "ZAR", amountMinor: FAKE_UNIT_CENTS },
    async find(_query, limit, io) {
      await options.beforeFetch?.();
      const res = await io.fetch(`https://fake-vendor.test/search?limit=${limit}`);
      const body = JSON.parse(await res.text()) as { rows: number };
      return Array.from({ length: Math.min(limit, options.rows ?? body.rows) }, (_v, i) => fakeRow(i + 1));
    },
  };
}
