/**
 * The vendor slot (G3, W2-18, PAR-21564; plan PAR-20807 17.3 and PAR-21470 17.11 and 17.12, decision D13: slot only).
 * A vendor is a paid lead source (`provider:<key>`), optional, per company, off by default. The slot is the registry, the
 * per-company setting (`adapter_settings`, a signed-in person writes it) and the rules in `run.ts`. No real vendor adapter
 * ships: the production registry is EMPTY, so every `provider:*` run is refused as unknown and nothing can be enabled.
 * A vendor adapter is a later ticket: it registers here (and, for its network calls, extends the allowlist of
 * `tests/no-direct-fetch.spec.ts`). The fake vendor of the conformance test lives in `tests/vendors/fake.ts`, never in `src`.
 */
import type { IcpQuery, CandidateInput } from "../adapters/types.js";
import type { Price } from "../spend.js";

export type VendorKey = `provider:${string}`;
export const VENDOR_KEY = /^provider:[a-z0-9_-]{1,40}$/;
export const isVendorKey = (value: unknown): value is VendorKey => typeof value === "string" && VENDOR_KEY.test(value);

/** A vendor run was refused or could not start. Nothing was called or spent beyond what the ledger shows. */
export class VendorError extends Error {}
/** The vendor was not called (gate closed, transport missing): the reservation is given back. */
export class VendorNotCalledError extends VendorError {}

export interface VendorResponse {
  status: number;
  text(): Promise<string>;
}
export type VendorTransport = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<VendorResponse>;

export interface VendorIo {
  /** The only way a vendor reaches the network: checks the company's `nativeDiscovery` gate (live only) on every call. */
  fetch: VendorTransport;
}

export interface VendorAdapter {
  readonly key: VendorKey;
  readonly displayName: string;
  /** Price of one returned row. The run reserves `limit` rows of it before the call and settles on the rows returned. */
  readonly unitPrice: Price;
  /** At most `limit` rows. May call the network only through `io.fetch`. Row text is untrusted data (S7). */
  find(query: IcpQuery, limit: number, io: VendorIo): Promise<CandidateInput[]>;
}

const vendors = new Map<string, VendorAdapter>();

export const getVendor = (key: string): VendorAdapter | undefined => vendors.get(key);
export const listVendorKeys = (): string[] => [...vendors.keys()].sort();

/** Registers a vendor adapter (a later ticket's own module, or a test). */
export function registerVendor(vendor: VendorAdapter): void {
  if (!isVendorKey(vendor.key)) throw new VendorError(`A vendor key is provider:<a-z, 0-9, _ or ->, got ${String(vendor.key)}.`);
  if (vendors.has(vendor.key)) throw new VendorError(`Vendor ${vendor.key} is already registered.`);
  vendors.set(vendor.key, vendor);
}

/** Tests only: empties the registry again. */
export function clearVendorsForTests(): void {
  vendors.clear();
}
