/**
 * Why a contact in the audience is left out of a launch (W1-07). Shared by the worker (approval text) and the page
 * (People tab reason column), so both say the same words. No imports beyond types: the page bundles it.
 */
import type { OutreachReason } from "@partnersinbiz/pib-plugin-kit";

export type LeftOutReason = "suppressed" | "domain_suppressed" | "not_reachable" | "client" | "rules_unreadable" | "no_cold_lane" | "cold_gate_not_enforce" | OutreachReason;

/** The order the counts are shown in. */
export const LEFT_OUT_REASONS: readonly LeftOutReason[] = ["rules_unreadable", "client", "no_cold_lane", "cold_gate_not_enforce", "suppressed", "domain_suppressed", "not_reachable", "country_blocked", "unknown_country", "needs_consent", "no_basis"];

export const LEFT_OUT_LABELS: Record<LeftOutReason, string> = {
  no_cold_lane: "sourced for cold outreach (only a campaign built from an ICP may contact them)",
  cold_gate_not_enforce: "sourced for cold outreach (email gate not on enforce)",
  suppressed: "unsubscribed or bounced",
  domain_suppressed: "domain on the do-not-contact list",
  not_reachable: "no mobile number or no opt-in",
  client: "current or former client",
  rules_unreadable: "rules could not be read",
  country_blocked: "country does not allow it",
  unknown_country: "no country on record",
  needs_consent: "needs recorded consent",
  no_basis: "no lawful basis",
};

export type ReasonCounts = Partial<Record<LeftOutReason, number>>;

/** "2 unsubscribed or bounced, 1 no country on record", in the fixed order; empty when nobody. */
export function reasonCountsLine(counts: ReasonCounts): string {
  return LEFT_OUT_REASONS.filter((reason) => (counts[reason] ?? 0) > 0)
    .map((reason) => `${counts[reason]} ${LEFT_OUT_LABELS[reason]}`)
    .join(", ");
}

/** The approval's count per reason (W1-07): who is left out and why, and under `warn` who the gate would leave out. */
export function gateApprovalLines(audience: { eligible: readonly unknown[]; reasons: ReasonCounts | null; gate: "off" | "warn" | "enforce" | null; gateWarnings: ReasonCounts | null }): string[] {
  const lines: string[] = [];
  const counts = audience.reasons ? reasonCountsLine(audience.reasons) : null;
  lines.push(`- **Left out, by reason:** ${counts === null ? "unknown (a read failed)" : counts || "nobody"}. ${audience.eligible.length} get it.${audience.reasons?.client ? " A cold campaign never reaches a current or former client." : ""}`);
  if (audience.gate === "warn") {
    const warned = audience.gateWarnings ? reasonCountsLine(audience.gateWarnings) : null;
    lines.push(`- **Email gate (warn):** ${warned === null ? "the rules could not be read, so who they would leave out is unknown" : warned ? `they still get it, but the rules would leave out ${warned}` : "the rules leave nobody out"}.`);
  } else if (audience.gate === "enforce") lines.push("- **Email gate (enforce):** contacts without a lawful basis for their country are left out (counted above).");
  return lines;
}
