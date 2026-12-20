import { describe, expect, it } from "vitest";
import { missingBillingType, reportedOrDerivedBillingType } from "./ledger-billing-type.js";
import { normalizeLedgerBillingType } from "./heartbeat/run-state.js";

describe("ledger billing type for receipts without billingType", () => {
  it("derives subscription_included only from a subscription-only provider", () => {
    expect(missingBillingType("claude-subscription-directsdk-experimental")).toBe("subscription_included");
    expect(missingBillingType(undefined)).toBe("unknown");
    expect(missingBillingType(null)).toBe("unknown");
    expect(missingBillingType("unknown")).toBe("unknown");
    // A router can pick a paid endpoint: it proves nothing about billing.
    expect(missingBillingType("auto")).toBe("unknown");
    expect(missingBillingType("anthropic")).toBe("unknown");
  });

  it("never overrides a reported billing type", () => {
    expect(reportedOrDerivedBillingType("metered_api", "claude-subscription-directsdk-experimental")).toBe("metered_api");
    expect(reportedOrDerivedBillingType("", "claude-subscription-directsdk-experimental")).toBe("subscription_included");
    expect(reportedOrDerivedBillingType(null, "openai")).toBe("unknown");
    expect(normalizeLedgerBillingType("api", "claude-subscription-directsdk-experimental")).toBe("metered_api");
    expect(normalizeLedgerBillingType(undefined, "claude-subscription-directsdk-experimental")).toBe("subscription_included");
    expect(normalizeLedgerBillingType(undefined)).toBe("unknown");
  });
});
