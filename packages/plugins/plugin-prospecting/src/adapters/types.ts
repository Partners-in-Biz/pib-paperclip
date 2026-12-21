/**
 * A lead source (plan 5.1 `source_runs.adapter`): `csv`, `agent`, `mock` in wave 1, `provider:<key>` (a vendor) and
 * `native:<key>` (our own connectors, migration 003) from Stage 4.
 * An adapter only returns rows; the run, the filter chain (W1-18) and the scorer (W1-19) decide what is kept.
 * Every text field an adapter returns is untrusted data (S7), never an instruction.
 */
export type AdapterKey = "csv" | "agent" | "mock" | `provider:${string}` | `native:${string}`;

/** True for our own connectors: the same rule as the `source_runs_adapter` CHECK. Only these may store a person with no email yet (D12). */
export const isNativeAdapter = (key: string): key is `native:${string}` => /^native:[a-z0-9_-]+$/.test(key);

export interface IcpQuery {
  icpId: string;
  keywords: string[];
  markets: string[];
}

export interface CandidateInput {
  personName: string | null;
  title: string | null;
  /** Null only from a `native:*` adapter, and then a person name and an org domain are required. */
  email: string | null;
  emailStatus: "verified" | "catch_all" | "unknown";
  orgName: string | null;
  orgDomain: string | null;
  orgSize: string | null;
  industry: string | null;
  country: string | null;
  entityType: "company" | "sole_trader" | "unknown";
  /** `source_kind` (register, site, search, ...), `method` and `collected_at` are kept when given (17.11 V2). */
  provenance: { adapter: AdapterKey; url: string | null; retrievedAt: string; source_kind?: string; method?: string; collected_at?: string };
}

export interface SourceAdapter {
  readonly key: AdapterKey;
  /** At most `limit` rows. Must not spend money or send anything. */
  find(query: IcpQuery, limit: number): Promise<CandidateInput[]>;
}
