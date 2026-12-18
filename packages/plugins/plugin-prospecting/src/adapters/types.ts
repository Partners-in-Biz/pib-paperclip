/**
 * A lead source (plan 5.1 `source_runs.adapter`): `csv`, `agent`, `mock` in wave 1, `provider:<key>` from Stage 4.
 * An adapter only returns rows; the run, the filter chain (W1-18) and the scorer (W1-19) decide what is kept.
 * Every text field an adapter returns is untrusted data (S7), never an instruction.
 */
export type AdapterKey = "csv" | "agent" | "mock" | `provider:${string}`;

export interface IcpQuery {
  icpId: string;
  keywords: string[];
  markets: string[];
}

export interface CandidateInput {
  personName: string | null;
  title: string | null;
  email: string;
  emailStatus: "verified" | "catch_all" | "unknown";
  orgName: string | null;
  orgDomain: string | null;
  orgSize: string | null;
  industry: string | null;
  country: string | null;
  entityType: "company" | "sole_trader" | "unknown";
  provenance: { adapter: AdapterKey; url: string | null; retrievedAt: string };
}

export interface SourceAdapter {
  readonly key: AdapterKey;
  /** At most `limit` rows. Must not spend money or send anything. */
  find(query: IcpQuery, limit: number): Promise<CandidateInput[]>;
}
