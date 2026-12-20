/** Providers that can only bill through a flat subscription. A receipt from one
 * of them that omits billingType (failed or cancelled runs often do) is still
 * subscription usage, never an unknown charge. */
const SUBSCRIPTION_ONLY_PROVIDERS = new Set(["claude-subscription-directsdk-experimental"]);

/** Billing type for a receipt that reported none. Explicit billing types are
 * never overridden; without provider evidence the charge stays "unknown". */
export function missingBillingType(provider: unknown): "subscription_included" | "unknown" {
  return typeof provider === "string" && SUBSCRIPTION_ONLY_PROVIDERS.has(provider.trim()) ? "subscription_included" : "unknown";
}

/** The reported billing type, or the provider-derived one when none was reported. */
export function reportedOrDerivedBillingType(billingType: unknown, provider: unknown): string {
  return typeof billingType === "string" && billingType.trim() ? billingType : missingBillingType(provider);
}
