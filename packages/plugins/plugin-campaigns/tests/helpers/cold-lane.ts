/** The Mailbox's word on the cold lane, as Campaigns receives it (`mail.cold-lane.state`): open and healthy unless changed. */
import type { ColdLaneState } from "@partnersinbiz/pib-plugin-kit";
import { addressHash } from "../../src/tranche-approval.js";

export const LANE_DOMAIN = { domain: "getpib.test", status: "healthy" as const, reasons: [] as string[], checkedAt: new Date().toISOString(), stale: false };

export function laneState(extra: Partial<ColdLaneState> | Record<string, unknown> = {}): ColdLaneState {
  return { key: "cold-lane:test", open: true, transport: "mock", reason: null, checkedAt: new Date().toISOString(), domains: [LANE_DOMAIN], ...extra };
}

/** `icp_snapshot` of an icp campaign whose launch approval covers these contacts, each at this verified address. */
export function launchSnapshot(addresses: Record<string, string>) {
  const hash = "a".repeat(64);
  const contactIds = Object.keys(addresses).sort();
  const addressHashes = Object.fromEntries(contactIds.map((id) => [id, addressHash(id, addresses[id]!)]));
  return { launch: { kind: "launch", requestedAt: "2026-12-01T00:00:00Z", criteriaHash: hash, promotedHash: hash, promoted: contactIds.length, contactIds, addressHashes, laneOpen: true } };
}
